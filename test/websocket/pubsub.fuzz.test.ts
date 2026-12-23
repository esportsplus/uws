import { once } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { App, SSLApp } from '../../src/index';
import { listen, sleep } from '../harness';
import type { Socket } from 'node:net';
import type { WebSocket as UwsWebSocket } from '../../src/index';

import WebSocket from 'ws';


type UserData = {
    id: number;
};


const CLIENTS = 24;

const SEEDS = process.env.UWS_SLOW_TESTS ? 20 : 2;

const SIZES = [0, 3, 90, 200, 1500, 5000, 20000];

const TICKS = 100;

const TOPICS = 6;


/** Same numbers for the same seed, so that a failure can be repeated. */
function random(seed: number): (max: number) => number {
    return (max) => {
        seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;

        return (seed >> 8) % max;
    };
}


describe('pubsub fuzz', () => {
    /* Subscribes, unsubscribes, sends and publishes at random while clients stop reading for a while. Every client must
     * get exactly what it was subscribed to, in order. */
    it.each(Array.from({ length: SEEDS }, (_, i) => i + 1))('delivers everything once and in order, seed %i', async (seed) => {
        let next = random(seed),
            secure = seed % 2 === 0,
            app = secure ? SSLApp({ cert_file_name: '.tmp/cert.pem', key_file_name: '.tmp/key.pem' }) : App(),
            clients: WebSocket[] = [],
            expected: string[][] = [],
            id = 0,
            received: number[] = [],
            sockets: UwsWebSocket<UserData>[] = [],
            subscriptions: Set<string>[] = [],
            wrong: string[] = [];

        app.ws<UserData>('/', {
            idleTimeout: 0,
            // Nothing may be dropped.
            maxBackpressure: 0,
            open: (ws) => {
                sockets[ws.getUserData().id] = ws;
            },
            upgrade: (res, req, context) => {
                res.upgrade<UserData>(
                    { id: Number(req.getQuery('id')) },
                    req.getHeader('sec-websocket-key'),
                    req.getHeader('sec-websocket-protocol'),
                    req.getHeader('sec-websocket-extensions'),
                    context
                );
            }
        });

        let server = listen(app, { secure });

        try {
            for (let i = 0; i < CLIENTS; i++) {
                // Not connect, which keeps every message.
                let ws = new WebSocket(`${server.url.replace('http', 'ws')}/?id=${i}`, { perMessageDeflate: i % 2 === 0, rejectUnauthorized: false });

                clients.push(ws);
                expected.push([]);
                received.push(0);
                subscriptions.push(new Set());
                ws.on('message', (data: Buffer) => {
                    let message = expected[i][received[i]++];

                    if (message !== data.toString()) {
                        wrong.push(`client ${i}: ${data.toString().slice(0, 20)} instead of ${message?.slice(0, 20)}`);
                    }
                });
                await once(ws, 'open');
            }

            for (let tick = 0; tick < TICKS; tick++) {
                if (tick % 10 === 0) {
                    let socket = (clients[next(CLIENTS)] as WebSocket & { _socket: Socket })._socket;

                    socket.pause();
                    setTimeout(() => { socket.resume(); }, 30);
                }

                // Now and then more than a subscriber has room for, but small, as nothing is dropped.
                let burst = tick % 50 === 49;

                for (let n = burst ? 1500 : next(120); n >= 0; n--) {
                    let action = next(20),
                        from = next(CLIENTS),
                        topic = `topic ${next(TOPICS)}`;

                    if (action < 2) {
                        sockets[from].subscribe(topic);
                        subscriptions[from].add(topic);
                    }
                    else if (action === 2) {
                        sockets[from].unsubscribe(topic);
                        subscriptions[from].delete(topic);
                    }
                    else if (action === 3) {
                        let message = `direct ${id++}`;

                        sockets[from].send(message);
                        expected[from].push(message);
                    }
                    else {
                        let compress = next(2) === 1,
                            message = `${id++}:`.padEnd(SIZES[next(burst ? 4 : SIZES.length)], 'abcdefgh'),
                            // A socket can only publish while it is subscribed to something, and leaves itself out.
                            own = action < 9 && subscriptions[from].size > 0;

                        if (own) {
                            sockets[from].publish(topic, message, false, compress);
                        }
                        else {
                            app.publish(topic, message, false, compress);
                        }

                        for (let i = 0; i < CLIENTS; i++) {
                            if (subscriptions[i].has(topic) && !(own && i === from)) {
                                expected[i].push(message);
                            }
                        }
                    }
                }

                await (next(4) ? new Promise(setImmediate) : sleep(2));
            }

            await vi.waitFor(() => {
                expect(received).toEqual(expected.map((messages) => messages.length));
            }, 10000);
            expect(wrong.slice(0, 5)).toEqual([]);
        }
        finally {
            clients.forEach((ws) => { ws.terminate(); });
            server.close();
        }
    }, 30000);
});
