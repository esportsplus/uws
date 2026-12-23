import { App, SSLApp } from '../../src/index';


type Settings = {
    compression: boolean;
    port: number;
    pubsub: boolean;
    secure: boolean;
};


/** The ports are those of fuzzingclient.json. */
function listen({ compression, port, pubsub, secure }: Settings): void {
    let app = secure ? SSLApp({ cert_file_name: '.tmp/cert.pem', key_file_name: '.tmp/key.pem' }) : App();

    app.ws('/*', {
        compression,
        idleTimeout: 60,
        maxBackpressure: 16 * 1024 * 1024,
        maxPayloadLength: 16 * 1024 * 1024,
        message: (ws, message, isBinary) => {
            if (pubsub) {
                app.publish('broadcast', message, isBinary);
            }
            else {
                ws.send(message, isBinary, true);
            }
        },
        open: (ws) => {
            if (pubsub) {
                ws.subscribe('broadcast');
            }
        }
    }).listen(port, (socket) => {
        if (!socket) {
            console.error(`autobahn-echo: failed to listen on ${port}`);
            process.exit(1);
        }

        console.log(`autobahn-echo: listening on ${port}`);
    });
}


listen({ compression: false, port: 9001, pubsub: false, secure: false });
listen({ compression: true, port: 9002, pubsub: false, secure: true });
listen({ compression: true, port: 9003, pubsub: false, secure: false });
listen({ compression: false, port: 9004, pubsub: true, secure: false });
listen({ compression: false, port: 9005, pubsub: true, secure: true });
