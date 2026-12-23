import { isMainThread, parentPort, workerData } from 'node:worker_threads';
import { WebSocketClient } from '../../src/index';
import { report, spawn, start } from '../harness';
import type { Options, WorkerData } from '../harness';


type Result = {
    connections: number;
    'msg/s': number;
    server: string;
    size: number;
};


function client(data: WorkerData): void {
    let count = 0,
        payload = Buffer.alloc(data.size, 1),
        client = WebSocketClient();

    for (let i = 0; i < data.connections; i++) {
        client.connect(`ws://127.0.0.1:${data.port}/`, {
            message: (ws) => {
                count++;
                ws.send(payload);
            },
            open: (ws) => {
                for (let j = 0; j < data.pipelining; j++) {
                    ws.send(payload);
                }
            }
        });
    }

    setTimeout(() => {
        parentPort?.postMessage(count);
        client.close();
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
    await report('WebSocket client echo', run);
}
else {
    client(workerData as WorkerData);
}
