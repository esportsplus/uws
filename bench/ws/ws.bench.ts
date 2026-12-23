import { isMainThread, parentPort, workerData } from 'node:worker_threads';
import { report, spawn, start } from '../harness';
import type { Options, WorkerData } from '../harness';

import WebSocket from 'ws';


type Result = {
    connections: number;
    'msg/s': number;
    server: string;
    size: number;
};


function client(data: WorkerData): void {
    let count = 0,
        payload = Buffer.alloc(data.size, 1),
        sockets: WebSocket[] = [];

    for (let i = 0; i < data.connections; i++) {
        let ws = new WebSocket(`ws://127.0.0.1:${data.port}/`);

        ws.on('error', () => {});
        ws.on('message', () => {
            count++;
            ws.send(payload);
        });
        ws.on('open', () => {
            for (let j = 0; j < data.pipelining; j++) {
                ws.send(payload);
            }
        });
        sockets.push(ws);
    }

    setTimeout(() => {
        parentPort?.postMessage(count);

        for (let i = 0, n = sockets.length; i < n; i++) {
            sockets[i].terminate();
        }
    }, data.duration * 1000);
}

async function run(server: string, config: Options): Promise<Result> {
    let started = await start(server),
        perWorker = Math.max(1, Math.floor(config.connections / config.workers)),
        counts = await Promise.all(Array.from({ length: config.workers }, () => spawn(import.meta.filename, {
            connections: perWorker,
            duration: config.duration,
            pipelining: config.pipelining,
            port: started.port,
            size: config.size
        }))),
        total = counts.reduce((sum, count) => sum + count, 0);

    started.stop();

    return {
        connections: perWorker * config.workers,
        'msg/s': Math.round(total / config.duration),
        server,
        size: config.size
    };
}


if (isMainThread) {
    await report('WebSocket echo', run);
}
else {
    client(workerData as WorkerData);
}
