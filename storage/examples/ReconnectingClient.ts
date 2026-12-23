/* This process has its own users, and gets its data from another server.
 * The client connects again by itself whenever that server drops or cannot be reached. */

import { App, WebSocketClient } from '../../src/index';

const app = App();
const client = WebSocketClient();

app.ws('/*', {
    open: (ws) => {
        ws.subscribe('prices');
    }
}).listen(9002, (listenSocket) => {
    console.log(listenSocket ? 'Listening to port 9002' : 'Failed to listen to port 9002');
});

client.connect('ws://127.0.0.1:9001', {
    open: (_ws) => {
        // Runs after every reconnect too, so ask the server for what you need in here.
        console.log('Connected');
    },
    message: (_ws, message, isBinary) => {
        app.publish('prices', message, isBinary);
    },
    failed: (error) => {
        console.error(`Connection failed: ${error.code}: ${error.message}`);
    },
    close: (_ws, code, _message) => {
        console.log(`Connection closed: ${code}`);
    }
});
