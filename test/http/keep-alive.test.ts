import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createConnection } from 'node:net';
import { App } from '../../src/index';
import { listen } from '../harness';
import type { Socket } from 'node:net';
import type { TemplatedApp } from '../../src/index';
import type { Server } from '../harness';


type Connection = {
    closed: Promise<void>;
    /** Resolves once the text has arrived the given number of times in total. */
    received: (text: string, times?: number) => Promise<void>;
    socket: Socket;
};


const BIG = Buffer.alloc(32 * 1024 * 1024, 'x');

const GET = 'GET /hello HTTP/1.1\r\nHost: x\r\n\r\n';


let standard: Server,
    waiting: Server;


function build(app: TemplatedApp): TemplatedApp {
    return app
        .get('/async', (res) => {
            res.onAborted(() => {});
            setTimeout(() => { res.cork(() => { res.end('hello'); }); }, 20);
        })
        .get('/async-uncorked', (res) => {
            res.onAborted(() => {});
            setTimeout(() => { res.end('hello'); }, 20);
        })
        .get('/big', (res) => {
            res.end(BIG);
        })
        .get('/chunked', (res) => {
            res.write('hel');
            res.end('lo');
        })
        .get('/hello', (res) => {
            res.end('hello');
        })
        .head('/hello', (res) => {
            res.endWithoutBody(5);
        })
        .get('/last', (res) => {
            res.end('last');
        })
        .post('/early', (res) => {
            res.end('hello');
        })
        .post('/upload', (res) => {
            res.onAborted(() => {});
            res.onData((_chunk, isLast) => {
                if (isLast) {
                    res.end('hello');
                }
            });
        });
}

function open(server: Server): Connection {
    let socket = createConnection({ host: '127.0.0.1', port: server.port }),
        seen = '',
        waiter: (() => void) | undefined;

    socket.on('data', (chunk) => {
        // The large body is only worth its end.
        seen = (seen + chunk.toString()).slice(-4096);
        waiter?.();
    });
    socket.on('error', () => {});

    return {
        closed: new Promise((resolve) => { socket.on('close', () => { resolve(); }); }),
        received: (text, times = 1) => new Promise((resolve) => {
            waiter = () => {
                if (seen.split(text).length > times) {
                    waiter = undefined;
                    resolve();
                }
            };
            waiter();
        }),
        socket
    };
}

/** Writes the parts one by one, with a pause that makes them arrive separately. */
function parts({ socket }: Connection, ...data: string[]): void {
    socket.setNoDelay(true);
    data.forEach((part, i) => { setTimeout(() => { socket.write(part); }, i * 50); });
}


beforeAll(() => {
    standard = listen(build(App()));
    waiting = listen(build(App({ keepAliveTimeout: 60 })));
});

afterAll(() => {
    standard.close();
    waiting.close();
});


describe('keepAliveTimeout', () => {
    it('rejects invalid values', () => {
        for (let value of [-1, 0, 7, 961, 5000, '60' as unknown as number, null as unknown as number]) {
            expect(() => App({ keepAliveTimeout: value }), String(value)).toThrow();
        }

        for (let value of [undefined, 8, 960]) {
            App({ keepAliveTimeout: value }).close();
        }
    });

    it('throws what a getter throws', () => {
        expect(() => App({ get keepAliveTimeout(): number { throw new Error('getter'); } })).toThrow('getter');
    });
});

describe.skipIf(!process.env.UWS_SLOW_TESTS)('keepAliveTimeout over time', () => {
    it.concurrent.each<[string, (connection: Connection) => Promise<void> | void, string?]>([
        ['a response', ({ socket }) => { socket.write(GET); }],
        ['a response without a body', ({ socket }) => { socket.write('HEAD /hello HTTP/1.1\r\nHost: x\r\n\r\n'); }, 'Content-Length: 5\r\n\r\n'],
        ['a chunked response', ({ socket }) => { socket.write('GET /chunked HTTP/1.1\r\nHost: x\r\n\r\n'); }, '0\r\n\r\n'],
        ['an asynchronous response', ({ socket }) => { socket.write('GET /async HTTP/1.1\r\nHost: x\r\n\r\n'); }],
        ['an asynchronous response that is not corked', ({ socket }) => { socket.write('GET /async-uncorked HTTP/1.1\r\nHost: x\r\n\r\n'); }],
        ['a request in two parts', (connection) => { parts(connection, GET.slice(0, 9), GET.slice(9)); }],
        ['an upload in parts', (connection) => { parts(connection, 'POST /upload HTTP/1.1\r\nHost: x\r\nContent-Length: 6\r\n\r\n', 'abc', 'def'); }],
        ['a chunked upload', (connection) => { parts(connection, 'POST /upload HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc\r\n', '0\r\n\r\n'); }],
        ['an upload that was responded to early', (connection) => { parts(connection, 'POST /early HTTP/1.1\r\nHost: x\r\nContent-Length: 6\r\n\r\nabc', 'def'); }],
        ['pipelined requests', async (connection) => {
            connection.socket.write(GET + GET);
            await connection.received('hello', 2);
        }],
        ['a response that was slow to read', ({ socket }) => {
            socket.pause();
            socket.write('GET /big HTTP/1.1\r\nHost: x\r\n\r\n');
            setTimeout(() => { socket.resume(); }, 200);
        }, 'xxxxxxxx']
    ])('keeps a connection open after %s', async (_name, exchange, response = 'hello') => {
        let short = open(standard),
            long = open(waiting);

        await Promise.all([short, long].map(async (connection) => {
            await exchange(connection);
            await connection.received(response);
        }));

        // The default has run out by then, so the other connection is only open thanks to the option.
        await short.closed;
        long.socket.write('GET /last HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n');
        await long.received('last');
        await long.closed;
    }, 25000);

    it.concurrent.each<[string, (connection: Connection) => Promise<void> | void]>([
        ['sends no request', () => {}],
        ['stalls in its first request', ({ socket }) => { socket.write(GET.slice(0, 9)); }],
        ['stalls in its next request', async (connection) => {
            connection.socket.write(GET);
            await connection.received('hello');
            connection.socket.write(GET.slice(0, 9));
        }],
        ['stalls in a pipelined request', ({ socket }) => { socket.write(GET + GET.slice(0, 9)); }],
        ['sends its next request byte by byte', async (connection) => {
            connection.socket.write(GET);
            await connection.received('hello');

            let timer = setInterval(() => { connection.socket.write('G'); }, 500);

            void connection.closed.then(() => { clearInterval(timer); });
        }],
        ['sends the rest of an upload byte by byte', async (connection) => {
            connection.socket.write('POST /early HTTP/1.1\r\nHost: x\r\nContent-Length: 6000\r\n\r\n');
            await connection.received('hello');

            let timer = setInterval(() => { connection.socket.write('x'); }, 500);

            void connection.closed.then(() => { clearInterval(timer); });
        }]
    ])('still closes a connection that %s', async (_name, exchange) => {
        let connection = open(waiting);

        await exchange(connection);
        await connection.closed;
    }, 20000);
});
