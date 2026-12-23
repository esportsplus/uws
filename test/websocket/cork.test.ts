import { describe, expect, it } from 'vitest';
import { SSLApp } from '../../src/index';
import { closed, connect, listen, message } from '../harness';
import type { Socket } from 'node:net';


const REPLIES = 20;


describe('corking', () => {
    /* Over TLS every write is a record of its own, and the client reads one record at a time. So the number of
     * reads tells how many writes the replies took. */
    it('still batches the replies of a handler that publishes, after the event loop has delivered a publish', async () => {
        let app = SSLApp({ cert_file_name: '.tmp/cert.pem', key_file_name: '.tmp/key.pem' }).ws('/', {
                message: (ws) => {
                    app.publish('topic', 'published');

                    for (let i = 0; i < REPLIES; i++) {
                        ws.send(`reply ${i}`);
                    }
                },
                open: (ws) => {
                    ws.subscribe('topic');
                }
            }),
            server = listen(app, { secure: true }),
            ws = await connect(`wss://127.0.0.1:${server.port}/`, { rejectUnauthorized: false }),
            reads = 0,
            roundtrip = async (): Promise<number> => {
                reads = 0;
                ws.send('go');

                for (let i = 0; i <= REPLIES; i++) {
                    await message(ws);
                }

                return reads;
            };

        (ws as typeof ws & { _socket: Socket })._socket.on('data', () => { reads++; });

        let before = await roundtrip();

        app.publish('topic', 'from outside of any handler');
        await message(ws);

        expect(before).toBeLessThan(REPLIES / 2);
        expect(await roundtrip()).toBe(before);

        let done = closed(ws);

        ws.close();
        await done;
        server.close();
    });

    it('delivers everything published in one go with one write', async () => {
        let app = SSLApp({ cert_file_name: '.tmp/cert.pem', key_file_name: '.tmp/key.pem' }).ws('/', {
                open: (ws) => {
                    ws.subscribe('topic');
                }
            }),
            server = listen(app, { secure: true }),
            ws = await connect(`wss://127.0.0.1:${server.port}/`, { rejectUnauthorized: false }),
            reads = 0;

        (ws as typeof ws & { _socket: Socket })._socket.on('data', () => { reads++; });

        for (let i = 0; i < 500; i++) {
            app.publish('topic', `published ${i}`);
        }

        for (let i = 0; i < 500; i++) {
            expect((await message(ws)).data.toString()).toBe(`published ${i}`);
        }

        // All of it fits in one TLS record.
        expect(reads).toBe(1);
        ws.terminate();
        server.close();
    });
});
