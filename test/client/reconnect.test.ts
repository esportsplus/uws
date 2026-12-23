import { afterEach, describe, expect, it, vi } from 'vitest';
import { App, SSLApp, SSLWebSocketClient, us_socket_local_port, WebSocketClient } from '../../src/index';
import { listen, text } from '../harness';
import type { ClientWebSocket, ConnectBehavior, ConnectError } from '../../src/index';
import type { TemplatedApp, TemplatedClient, us_listen_socket } from '../../src/index';


type Events<UserData> = {
    closed: () => Promise<number>;
    failed: () => Promise<ConnectError>;
    message: () => Promise<string>;
    opened: () => Promise<ClientWebSocket<UserData>>;
};


const TLS_OPTIONS = { cert_file_name: '.tmp/cert.pem', key_file_name: '.tmp/key.pem', passphrase: '1234' };

const UNREACHABLE = 'ws://127.0.0.1:1/';


let cleanup: (() => void)[] = [];


function client(): TemplatedClient {
    let created = WebSocketClient();

    cleanup.push(() => { created.close(); });

    return created;
}

/** Connects, and hands out what happens one event at a time, across reconnects. */
function connect<UserData>(target: TemplatedClient, url: string, behavior: ConnectBehavior<UserData> = {}): Events<UserData> {
    let closed = queue<number>(),
        failed = queue<ConnectError>(),
        message = queue<string>(),
        opened = queue<ClientWebSocket<UserData>>();

    target.connect<UserData>(url, {
        ...behavior,
        close: (ws, code, reason) => {
            behavior.close?.(ws, code, reason);
            closed.put(code);
        },
        failed: (error) => {
            behavior.failed?.(error);
            failed.put(error);
        },
        message: (_ws, data) => { message.put(text(data)); },
        open: (ws) => { opened.put(ws); }
    });

    return { closed: closed.next, failed: failed.next, message: message.next, opened: opened.next };
}

/** Echoes, except that 'drop' makes the server cut the connection. */
function echo(app: TemplatedApp = App()): TemplatedApp {
    return app.ws('/*', {
        message: (ws, data, isBinary) => {
            if (text(data) === 'drop') {
                ws.close();
            }
            else {
                ws.send(data, isBinary);
            }
        }
    });
}

/** The sockets stay real, so the only timers left are the scheduled reconnects. */
function fakeClock(): void {
    vi.useFakeTimers({ toFake: ['clearTimeout', 'performance', 'setTimeout'] });
}

function queue<T>(): { next: () => Promise<T>; put: (value: T) => void; waiting: () => boolean } {
    let values: T[] = [],
        waiters: ((value: T) => void)[] = [];

    return {
        next: () => new Promise((resolve) => {
            if (values.length) {
                resolve(values.shift()!);
            }
            else {
                waiters.push(resolve);
            }
        }),
        put: (value) => {
            let waiter = waiters.shift();

            if (waiter) {
                waiter(value);
            }
            else {
                values.push(value);
            }
        },
        waiting: () => waiters.length > 0
    };
}

/** Unlike the harness, picks the port and closes open connections too, like a server that goes away. */
function serve(port = 0): { port: number; stop: () => void; url: string } {
    let app = echo(),
        socket: us_listen_socket | false = false,
        stopped = false,
        stop = (): void => {
            if (!stopped) {
                stopped = true;
                app.close();
            }
        };

    app.listen('127.0.0.1', port, (token) => { socket = token; });
    expect(socket).toBeTruthy();
    cleanup.push(stop);
    port = us_socket_local_port(socket as unknown as us_listen_socket);

    return { port, stop, url: `ws://127.0.0.1:${port}/` };
}


afterEach(async () => {
    vi.useRealTimers();
    // A test may end inside a server handler, where the next one could not register its routes.
    await new Promise((resolve) => { setImmediate(resolve); });

    for (let fn of cleanup.splice(0)) {
        fn();
    }
});


describe('reconnect', () => {
    it('connects again after the server drops the connection', async () => {
        let events = connect(client(), serve().url, { userData: { id: 7 } }),
            sockets = new Set<ClientWebSocket<{ id: number }>>();

        for (let i = 0; i < 3; i++) {
            let ws = await events.opened();

            sockets.add(ws);
            expect(ws.getUserData()).toEqual({ id: 7 });
            ws.send(`hello ${i}`);
            expect(await events.message()).toBe(`hello ${i}`);
            ws.send('drop');
            expect(await events.closed()).toBe(1006);
        }

        expect(sockets.size).toBe(3);
    });

    it('waits for a server that is down, then returns to it after a restart', async () => {
        let server = serve();

        server.stop();

        let events = connect(client(), server.url);

        expect((await events.failed()).code).toBe('ECONNREFUSED');
        expect((await events.failed()).code).toBe('ECONNREFUSED');

        server = serve(server.port);
        await events.opened();
        server.stop();
        await events.closed();

        serve(server.port);
        (await events.opened()).send('back');
        expect(await events.message()).toBe('back');
    });

    it('works without any handlers', async () => {
        let accepted = queue<void>(),
            server = listen(App().ws('/*', {
                open: (ws) => {
                    accepted.put();
                    ws.close();
                }
            }));

        cleanup.push(server.close);
        client().connect(`ws://127.0.0.1:${server.port}/`, {});
        await accepted.next();
        await accepted.next();
    });

    it('connects again over TLS', async () => {
        let secure = SSLWebSocketClient({ reject_unauthorized: false }),
            server = listen(echo(SSLApp(TLS_OPTIONS)), { secure: true });

        cleanup.push(() => { secure.close(); }, server.close);

        let events = connect(secure, `wss://127.0.0.1:${server.port}/`);

        (await events.opened()).send('drop');
        await events.closed();
        (await events.opened()).send('back');
        expect(await events.message()).toBe('back');
    });

    it('stays closed after ws.close() and ws.end(), also on a later connection', async () => {
        fakeClock();

        for (let [code, stop] of <[number, (ws: ClientWebSocket<unknown>) => void][]>[
            [1006, (ws) => { ws.close(); }],
            [1000, (ws) => { ws.end(1000, 'done'); }]
        ]) {
            let events = connect(client(), serve().url);

            (await events.opened()).send('drop');
            await events.closed();
            expect(vi.getTimerCount()).toBe(1);
            vi.runOnlyPendingTimers();

            stop(await events.opened());
            expect(await events.closed()).toBe(code);
            expect(vi.getTimerCount()).toBe(0);
        }
    });

    it('stops waiting when the client is closed', async () => {
        fakeClock();

        let target = client(),
            events = connect(target, UNREACHABLE);

        await events.failed();
        expect(vi.getTimerCount()).toBe(1);
        target.close();
        expect(vi.getTimerCount()).toBe(0);
    });

    it('stops when failed or close closes the client', async () => {
        fakeClock();

        let dropped = client(),
            refused = client(),
            refusedEvents = connect(refused, UNREACHABLE, { failed: () => { refused.close(); } });

        await refusedEvents.failed();
        expect(vi.getTimerCount()).toBe(0);

        let droppedEvents = connect(dropped, serve().url, { close: () => { dropped.close(); } });

        (await droppedEvents.opened()).send('drop');
        await droppedEvents.closed();
        expect(vi.getTimerCount()).toBe(0);
    });

    it('does not reconnect sockets that the client itself closes', async () => {
        fakeClock();

        let target = client(),
            events = connect(target, serve().url);

        await events.opened();
        target.close();
        await events.closed();
        expect(vi.getTimerCount()).toBe(0);
    });

    it('tries once with reconnect: false', async () => {
        fakeClock();

        await connect(client(), UNREACHABLE, { reconnect: false }).failed();
        expect(vi.getTimerCount()).toBe(0);

        let events = connect(client(), serve().url, { reconnect: false });

        (await events.opened()).send('drop');
        await events.closed();
        expect(vi.getTimerCount()).toBe(0);
    });

    it('reads the other settings again for every attempt', async () => {
        let seen = queue<string>(),
            token = 0,
            server = listen(App().ws('/*', {
                open: (ws) => { ws.close(); },
                upgrade: (res, req, context) => {
                    seen.put(req.getHeader('authorization'));
                    res.upgrade(
                        {},
                        req.getHeader('sec-websocket-key'),
                        req.getHeader('sec-websocket-protocol'),
                        req.getHeader('sec-websocket-extensions'),
                        context
                    );
                }
            }));

        cleanup.push(server.close);
        client().connect(`ws://127.0.0.1:${server.port}/`, {
            get headers() { return { authorization: `token ${++token}` }; }
        });

        for (let i = 1; i <= 3; i++) {
            expect(await seen.next()).toBe(`token ${i}`);
        }
    });

    it('doubles the wait up to 30 s, and starts over after a stable connection', async () => {
        fakeClock();

        let events = connect(client(), serve().url),
            drop = async (): Promise<void> => {
                (await events.opened()).send('drop');
                await events.closed();
            },
            waits = (longest: number): void => {
                vi.advanceTimersByTime(longest / 2 - 1);
                expect(vi.getTimerCount(), `${longest}: too early`).toBe(1);
                vi.advanceTimersByTime(longest / 2 + 1);
                expect(vi.getTimerCount(), `${longest}: too late`).toBe(0);
            };

        // Dropping right after open does not count as success, or a crashing server would be hammered.
        for (let longest of [250, 500, 1000, 2000, 4000, 8000, 16_000, 30_000, 30_000]) {
            await drop();
            waits(longest);
        }

        let ws = await events.opened();

        vi.advanceTimersByTime(10_000);
        ws.send('drop');
        await events.closed();
        waits(250);
        await drop();
        waits(500);
    });
});

describe('connect() from close or failed', () => {
    /** Counts the connections a server accepts. */
    function counting(): { accepted: () => number; url: string } {
        let count = 0,
            server = listen(App().ws('/*', {
                message: (ws) => { ws.close(); },
                open: () => { count++; }
            }));

        cleanup.push(server.close);

        return { accepted: () => count, url: `ws://127.0.0.1:${server.port}/` };
    }

    it.each<[string, (again: () => void) => void]>([
        ['at once', (again) => { again(); }],
        ['after an await', (again) => { void Promise.resolve().then(again); }],
        ['from a timer, before the reconnect', (again) => { setTimeout(again, 1); }],
        ['from a timer, after the reconnect', (again) => { setTimeout(again, 400); }]
    ])('keeps a single connection when called %s', async (_name, schedule) => {
        // Real timers, as fake ones do not remember which handler started them.
        let called = queue<void>(),
            opened = queue<ClientWebSocket<unknown>>(),
            target = client(),
            { accepted, url } = counting(),
            settings: ConnectBehavior<unknown> = {
                close: () => {
                    if (called.waiting()) {
                        schedule(() => {
                            target.connect(url, settings);
                            called.put();
                        });
                    }
                },
                open: (ws) => { opened.put(ws); }
            };

        target.connect(url, settings);

        let ws = await opened.next(),
            again = called.next();

        ws.send('drop');
        await Promise.all([again, opened.next()]);
        // Longer than the first reconnect can take, so a second connection would show up as a third one here.
        await expect(vi.waitFor(() => { expect(accepted()).toBeGreaterThan(2); }, { interval: 10, timeout: 300 })).rejects.toThrow();
        expect(accepted()).toBe(2);
    });

    it('carries on with the new settings', async () => {
        let seen = queue<string>(),
            target = client(),
            server = listen(App().ws('/*', {
                open: (ws) => { ws.end(); },
                upgrade: (res, req, context) => {
                    seen.put(req.getHeader('authorization'));
                    res.upgrade(
                        {},
                        req.getHeader('sec-websocket-key'),
                        req.getHeader('sec-websocket-protocol'),
                        req.getHeader('sec-websocket-extensions'),
                        context
                    );
                }
            })),
            start = (attempt: number): void => {
                target.connect(`ws://127.0.0.1:${server.port}/`, {
                    close: () => {
                        if (attempt < 3) {
                            start(attempt + 1);
                        }
                    },
                    headers: { authorization: `token ${attempt}` }
                });
            };

        cleanup.push(server.close);
        start(1);

        for (let i = 1; i <= 3; i++) {
            expect(await seen.next()).toBe(`token ${i}`);
        }
    });

    it('moves to a backup server', async () => {
        fakeClock();

        let backup = serve(),
            opened = queue<ClientWebSocket<unknown>>(),
            target = client(),
            events = connect(target, UNREACHABLE, {
                failed: () => { target.connect(backup.url, { open: (ws) => { opened.put(ws); } }); }
            });

        await events.failed();
        expect(vi.getTimerCount()).toBe(1);
        vi.runOnlyPendingTimers();
        await opened.next();
        // The unreachable server is not tried any more.
        expect(vi.getTimerCount()).toBe(0);
    });

    it('can turn reconnecting off', async () => {
        fakeClock();

        let failures = queue<void>(),
            target = client(),
            events = connect(target, UNREACHABLE, {
                failed: () => { target.connect(UNREACHABLE, { failed: () => { failures.put(); }, reconnect: false }); }
            });

        await events.failed();
        vi.runOnlyPendingTimers();
        await failures.next();
        expect(vi.getTimerCount()).toBe(0);
    });

    it('connects anew when the application had closed the socket, or reconnects by hand', async () => {
        let target = client(),
            { url } = serve(),
            again = queue<ClientWebSocket<unknown>>(),
            settings: ConnectBehavior<unknown> = { open: (ws) => { again.put(ws); } };

        (await connect(target, url, { close: () => { target.connect(url, settings); } }).opened()).end();
        await again.next();

        (await connect(target, url, { close: () => { target.connect(url, settings); }, reconnect: false }).opened()).send('drop');
        await again.next();
    });

    it('leaves other connections alone', async () => {
        let target = client(),
            { url } = serve(),
            other = serve(),
            first = connect(target, url),
            second = connect(target, url);

        // Two on purpose, outside any handler.
        expect(await first.opened()).not.toBe(await second.opened());

        // Started by a handler, but for another server after this one is back.
        let elsewhere = queue<ClientWebSocket<unknown>>(),
            back!: () => void,
            restored = new Promise<void>((resolve) => { back = resolve; }),
            events = connect(target, url, {
                close: () => {
                    if (elsewhere.waiting()) {
                        void restored.then(() => { target.connect(other.url, { open: (ws) => { elsewhere.put(ws); } }); });
                    }
                }
            });

        let dropped = await events.opened(),
            moved = elsewhere.next();

        dropped.send('drop');
        await events.closed();

        let ws = await events.opened();

        back();
        await moved;
        ws.send('still here');
        expect(await events.message()).toBe('still here');
    });

    it('leaves connections of another client alone', async () => {
        fakeClock();

        let { url } = serve(),
            opened = queue<ClientWebSocket<unknown>>(),
            other = client(),
            events = connect(client(), UNREACHABLE, {
                failed: () => { other.connect(url, { open: (ws) => { opened.put(ws); } }); }
            });

        await events.failed();
        // Opens without waiting for the first client, which still has its own reconnect scheduled.
        await opened.next();
        expect(vi.getTimerCount()).toBe(1);
    });

    it('throws CLIENT_CLOSED once the client is closed', async () => {
        let error: unknown,
            target = client(),
            events = connect(target, UNREACHABLE, {
                failed: () => {
                    target.close();

                    try {
                        target.connect(UNREACHABLE, {});
                    }
                    catch (e) {
                        error = e;
                    }
                }
            });

        await events.failed();
        expect(String(error)).toContain('CLIENT_CLOSED');
    });
});

describe('large messages', () => {
    it('accepts messages far over the 16 KB of a server route', async () => {
        let payload = 'snapshot '.repeat(500_000),
            server = listen(App().ws('/*', { open: (ws) => { ws.send(payload); } }));

        cleanup.push(server.close);

        let events = connect(client(), `ws://127.0.0.1:${server.port}/`, { reconnect: false }),
            received = await Promise.race([events.message(), events.closed()]);

        expect(received === payload).toBe(true);
    });
});
