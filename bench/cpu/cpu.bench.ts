import { fork } from 'node:child_process';
import { once } from 'node:events';
import { readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { connect as netConnect } from 'node:net';
import { join, resolve } from 'node:path';
import { setImmediate as tick } from 'node:timers/promises';
import { connect as tlsConnect } from 'node:tls';
import { table } from '../harness';
import type { ChildProcess } from 'node:child_process';
import type { Socket } from 'node:net';
import type * as uWS from '../../src/index';


/*
 * CPU time that the server spends on one operation. Unlike throughput it does not depend on how fast the clients are,
 * which are far slower than the server. With two addons, runs alternate so that both see the same machine.
 */

type Addon = Pick<typeof uWS, 'App' | 'SSLApp' | 'us_socket_local_port'>;

/** Clients send request, and every operation has one MARKER in what they get back. */
type Requests = {
    app: (uws: Addon) => uWS.TemplatedApp;
    /** Operations per request. */
    operations?: number;
    request: Buffer;
    secure?: boolean;
    websocket?: boolean;
};

/** Clients subscribe to topics in turn and the server publishes to all of them. An operation is one delivery. */
type Publishes = {
    compress?: boolean;
    message: string;
    perTick: number;
    secure?: boolean;
    ticks: number;
    topics?: number;
};

type Usage = {
    cpu: number;
    operations: number;
};


const CONNECTIONS = 32;

const MARKER = '~';

const PIPELINING = 8;

const SUBSCRIBERS = 200;

const TLS = { cert_file_name: '.tmp/cert.pem', key_file_name: '.tmp/key.pem' };

const WEBSOCKET = { compression: false, idleTimeout: 0, maxBackpressure: 0 };


const SCENARIOS: Record<string, Publishes | Requests> = {
    'http': {
        app: (uws) => uws.App().get('/*', (res) => { res.end(`Hello World${MARKER}`); }),
        request: get('/')
    },
    'http, TLS': {
        app: (uws) => uws.SSLApp(TLS).get('/*', (res) => { res.end(`Hello World${MARKER}`); }),
        request: get('/'),
        secure: true
    },
    'http, 1000 routes': {
        app: (uws) => {
            let app = uws.App();

            for (let i = 0; i < 1000; i++) {
                app.get(`/route${i}`, (res) => { res.end(MARKER); });
            }

            return app;
        },
        request: get('/route500')
    },
    'ws echo': {
        app: echo,
        request: frame('x'.repeat(63) + MARKER),
        websocket: true
    },
    'ws publish, then 20 replies': {
        app: (uws) => {
            let app = uws.App(),
                sockets = 0;

            return app.ws('/', {
                ...WEBSOCKET,
                message: (ws, message) => {
                    app.publish(ws.getTopics()[0], 'published');

                    for (let i = 0; i < 20; i++) {
                        ws.send(message);
                    }
                },
                // A publish from outside of any handler once turned off the batching of these replies.
                open: (ws) => {
                    let topic = `topic${sockets++}`;

                    ws.subscribe(topic);
                    setImmediate(() => { app.publish(topic, 'published'); });
                }
            });
        },
        operations: 20,
        request: frame(MARKER),
        websocket: true
    },
    'publish, 1 per tick': { message: 'x'.repeat(100), perTick: 1, ticks: 200 },
    'publish, 100 per tick': { message: 'x'.repeat(100), perTick: 100, ticks: 60 },
    'publish, 100 per tick, 2 topics': { message: 'x'.repeat(100), perTick: 100, ticks: 60, topics: 2 },
    'publish, 100 per tick, TLS': { message: 'x'.repeat(100), perTick: 100, secure: true, ticks: 60 },
    'publish, 100 per tick, compressed': { compress: true, message: 'compressible '.repeat(160), perTick: 100, ticks: 60 },
    'publish, 1000 per tick': { message: 'x'.repeat(100), perTick: 1000, ticks: 8 }
};


function echo(uws: Addon): uWS.TemplatedApp {
    return uws.App().ws('/', { ...WEBSOCKET, message: (ws, message, isBinary) => { ws.send(message, isBinary); } });
}

function frame(text: string): Buffer {
    // A mask of zeros leaves the payload as it is.
    return Buffer.concat([Buffer.from([0x81, 0x80 | text.length, 0, 0, 0, 0]), Buffer.from(text)]);
}

function get(path: string): Buffer {
    return Buffer.from(`GET ${path} HTTP/1.1\r\nHost: localhost\r\n\r\n`);
}


/* In the server process */

async function serve(path: string, name: string): Promise<void> {
    let scenario = SCENARIOS[name],
        uws = createRequire(import.meta.url)(path) as Addon,
        app = 'app' in scenario ? scenario.app(uws) : publisher(uws, scenario),
        port = await new Promise<number>((done, fail) => {
            app.listen(0, (socket) => {
                if (socket) {
                    done(uws.us_socket_local_port(socket));
                }
                else {
                    fail(new Error('bench: failed to listen'));
                }
            });
        });

    process.send?.({ port });
    await once(process, 'message');

    let before = process.cpuUsage(),
        operations = 0;

    if ('app' in scenario) {
        await once(process, 'message');
    }
    else {
        operations = await publish(app, scenario);
    }

    let { system, user } = process.cpuUsage(before);

    process.send?.({ cpu: system + user, operations } satisfies Usage);
}

async function publish(app: uWS.TemplatedApp, { compress = false, message, perTick, ticks, topics = 1 }: Publishes): Promise<number> {
    for (let i = 0; i < ticks; i++) {
        for (let j = 0; j < perTick; j++) {
            app.publish(`topic${j % topics}`, message, false, compress);
        }

        await tick();
    }

    return SUBSCRIBERS * perTick * ticks / topics;
}

function publisher(uws: Addon, { compress = false, secure, topics = 1 }: Publishes): uWS.TemplatedApp {
    let subscribers = 0;

    return (secure ? uws.SSLApp(TLS) : uws.App()).ws('/', {
        ...WEBSOCKET,
        compression: compress,
        open: (ws) => { ws.subscribe(`topic${subscribers++ % topics}`); }
    });
}


/* In the client process */

async function dial(port: number, secure: boolean, websocket: boolean): Promise<Socket> {
    let socket = secure ? tlsConnect({ host: '127.0.0.1', port, rejectUnauthorized: false }) : netConnect(port, '127.0.0.1');

    await once(socket, secure ? 'secureConnect' : 'connect');
    socket.setNoDelay(true);

    if (websocket) {
        socket.write([
            'GET / HTTP/1.1', 'Host: localhost', 'Connection: Upgrade', 'Upgrade: websocket', 'Sec-WebSocket-Version: 13',
            'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==', 'Sec-WebSocket-Extensions: permessage-deflate', '', ''
        ].join('\r\n'));

        let [response] = await once(socket, 'data') as [Buffer];

        if (!response.toString().startsWith('HTTP/1.1 101')) {
            throw new Error('bench: no upgrade');
        }
    }

    return socket;
}

/** Keeps PIPELINING requests going on each socket and returns the number of finished operations. */
async function load(sockets: Socket[], { operations = 1, request }: Requests, seconds: number): Promise<number> {
    let batch = Buffer.concat(Array<Buffer>(PIPELINING).fill(request)),
        finished = 0,
        marker = MARKER.charCodeAt(0),
        running = true,
        idle = sockets.map((socket) => new Promise<void>((done) => {
            let waiting = PIPELINING * operations;

            socket.on('data', (data: Buffer) => {
                for (let i = data.indexOf(marker); i !== -1; i = data.indexOf(marker, i + 1)) {
                    finished++;
                    waiting--;
                }

                if (waiting === 0) {
                    if (running) {
                        waiting = PIPELINING * operations;
                        socket.write(batch);
                    }
                    else {
                        done();
                    }
                }
            });
            socket.write(batch);
        }));

    setTimeout(() => { running = false; }, seconds * 1000);
    await Promise.all(idle);

    return finished;
}

async function measure(addon: string, name: string, seconds: number): Promise<number> {
    let scenario = SCENARIOS[name],
        server = fork(import.meta.filename, ['serve', addon, name], { stdio: 'inherit' }),
        sockets: Socket[] = [];

    try {
        let { port } = await reply<{ port: number }>(server),
            requests = 'app' in scenario;

        for (let i = 0, n = requests ? CONNECTIONS : SUBSCRIBERS; i < n; i++) {
            sockets.push(await dial(port, !!scenario.secure, !('app' in scenario) || !!scenario.websocket));
        }

        let usage = reply<Usage>(server),
            operations = 0;

        server.send('start');

        if ('app' in scenario) {
            operations = await load(sockets, scenario, seconds);
            server.send('stop');
        }
        else {
            sockets.forEach((socket) => { socket.resume(); });
        }

        let { cpu, operations: published } = await usage;

        return cpu / (operations || published);
    }
    finally {
        sockets.forEach((socket) => { socket.on('error', () => {}).destroy(); });
        server.kill();
    }
}

async function reply<T>(server: ChildProcess): Promise<T> {
    let exited = new AbortController(),
        exit = (code: number | null): void => { exited.abort(new Error(`bench: the server exited with ${code}`)); };

    server.once('exit', exit);

    try {
        return (await once(server, 'message', { signal: exited.signal }) as [T])[0];
    }
    finally {
        server.off('exit', exit);
    }
}

function median(samples: number[]): number {
    return samples.toSorted((a, b) => a - b)[Math.floor(samples.length / 2)];
}

function range(samples: number[]): string {
    return `${Math.min(...samples).toFixed(3)} - ${Math.max(...samples).toFixed(3)}`;
}

/** Only calls it a difference if every run of one was faster than every run of the other. */
function verdict(before: number[], after: number[]): string {
    if (Math.max(...after) < Math.min(...before)) {
        return `${(median(before) / median(after)).toFixed(2)}x faster`;
    }

    if (Math.min(...after) > Math.max(...before)) {
        return `${(median(after) / median(before)).toFixed(2)}x SLOWER`;
    }

    return 'same';
}

async function main(argv: string[]): Promise<void> {
    let settings = Object.fromEntries(argv.map((argument) => argument.replace(/^--/, '').split('='))) as Record<string, string | undefined>,
        directory = join(import.meta.dirname, '..', '..', 'dist'),
        built = (): string => {
            let file = readdirSync(directory).find((name) => name.startsWith(`uws_${process.platform}_${process.arch}`) && name.endsWith(`_${process.versions.modules}.node`));

            if (!file) {
                throw new Error('bench: run pnpm build:native first');
            }

            return join(directory, file);
        },
        addons = [...(settings.before ? [resolve(settings.before)] : []), built()],
        reps = Number(settings.reps ?? 5),
        rows: Record<string, string>[] = [],
        seconds = Number(settings.duration ?? 1);

    for (let name of Object.keys(SCENARIOS)) {
        if (settings.only && !name.includes(settings.only)) {
            continue;
        }

        let samples = addons.map((): number[] => []);

        for (let i = 0; i < reps; i++) {
            for (let j of i % 2 ? [...addons.keys()].reverse() : addons.keys()) {
                samples[j].push(await measure(addons[j], name, seconds));
            }
        }

        let after = samples[addons.length - 1],
            row: Record<string, string> = { 'µs per operation': name };

        if (addons.length > 1) {
            row.before = median(samples[0]).toFixed(3);
            row['before, range'] = range(samples[0]);
        }

        row.now = median(after).toFixed(3);
        row['now, range'] = range(after);

        if (addons.length > 1) {
            row.verdict = verdict(samples[0], after);
        }

        rows.push(row);
    }

    console.log(`Server CPU: median of ${reps} runs\n`);
    console.log(table(rows));
}


if (process.argv[2] === 'serve') {
    await serve(process.argv[3], process.argv[4]);
}
else {
    await main(process.argv.slice(2));
}
