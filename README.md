# @esportsplus/uws

A fast HTTP and WebSocket server for Node.js, with an outbound WebSocket client. It is a private fork of [uWebSockets.js](https://github.com/uNetworking/uWebSockets.js) with the C++ engine in this repository.

- [Install](#install)
- [HTTP](#http)
- [WebSockets](#websockets)
- [TLS](#tls)
- [Behind Cloudflare](#behind-cloudflare)
- [WebSocket client](#websocket-client)
- [Limits and strict parsing](#limits-and-strict-parsing)
- [Differences from uWebSockets.js](#differences-from-uwebsocketsjs)
- [Development](#development)
- [Origin](#origin)

The full API is documented in [`src/types.ts`](src/types.ts), and [`storage/examples/`](storage/examples) has a runnable example of most features.

## Install

Needs Node.js 26 and an npm account with access to this private package.

```
pnpm add @esportsplus/uws
```

It ships compiled for Windows x64, macOS x64 and ARM64, Linux x64 and ARM64 with glibc 2.38 or newer (Debian 13, Ubuntu 24.04), and Linux x64 with musl (Alpine).

## HTTP

```ts
import { App } from '@esportsplus/uws';

App()
    .get('/users/:id', (res, req) => {
        res.end(`User ${req.getParameter('id')}`);
    })
    .get('/report', async (res) => {
        let aborted = false;

        res.onAborted(() => { aborted = true; });

        let report = await createReport();

        if (!aborted) {
            res.cork(() => { res.writeHeader('content-type', 'application/json').end(report); });
        }
    })
    .listen(9001, (socket) => {
        console.log(socket ? 'Listening on port 9001' : 'Could not listen on port 9001');
    });
```

- **`req` is only valid until the handler returns or awaits.** Read what you need from it first.
- **A handler that does not respond right away must call `res.onAborted`**, and must not touch `res` once that has run.
- **Request bodies** are read with `res.collectBody(maxSize, handler)`, or in chunks with `res.onData`. Copy a chunk with `slice(0)` to keep it.

## WebSockets

```ts
app.ws('/*', {
    open: (ws) => { ws.subscribe('prices'); },
    message: (ws, message, isBinary) => { ws.send(message, isBinary); }
});

app.publish('prices', JSON.stringify(prices));
```

`app.publish` reaches every subscriber of a topic, and `ws.publish` every subscriber but itself. Both only reach connections of the same app, so with worker threads, pass the message to each thread and publish it there.

These settings are per route:

| Setting | Default | |
|---|---|---|
| `maxPayloadLength` | 16 KB | A client that sends a larger message is disconnected |
| `maxBackpressure` | 64 KB | Messages to a client that is this far behind are dropped |
| `idleTimeout` | 120 seconds | Pings are sent automatically to keep healthy connections open |
| `compression` | `true` | See below |

### Sending a lot

Every write to a socket costs far more than the message in it, so send several messages with one write:

- **In a handler** this is automatic. In a timer or after an `await`, wrap the sends to one socket: `ws.cork(() => { for (let message of messages) { ws.send(message); } })`.
- **What is published in one go** is written together. If a topic gets a steady stream of small messages and may lag a little, collect them and publish them every 20 to 100 ms.

### Compression

There is nothing to configure. It is used with every client that supports it, and needs no compression memory per connection.

- **`publish`** compresses text of 1 KB or more, once for all subscribers. Smaller text and binary are sent as they are.
- **`send`** does not compress, as every send would pay for its own compression. Pass `true` as its third argument for a large one-off message: `ws.send(snapshot, false, true)`.
- **Received messages** are compressed if the client chooses to. Browsers compress all of them.

Set `compression: false` on a route that receives a very large number of small messages, as unpacking costs about 2 µs each. Also do so where one message holds both a secret and text that a user controls, since its compressed size can leak the secret.

## TLS

```ts
import { SSLApp } from '@esportsplus/uws';

SSLApp({ cert_file_name: 'cert.pem', key_file_name: 'key.pem' });
```

Use `addServerName` to serve other domains with certificates of their own.

`SSLApp({ ca_file_name })` turns on mutual TLS: the handshake is refused unless the client has a certificate signed by a CA in that PEM file, for server names added with `addServerName` too, unless they are given a `ca_file_name` of their own. An empty string leaves it off. Pass `reject_unauthorized: false` to also accept clients that send no certificate, and tell them apart with `res.getX509Certificate()`.

## Behind Cloudflare

- **Set `keepAliveTimeout: 920`** in `App()` or `SSLApp()`. This is how many seconds a connection may wait for its next request, from 8 to 960. Cloudflare reuses connections for up to 900 seconds, so this saves TLS handshakes and avoids closing a connection just as it is reused. Keep the default of 10 if clients connect directly, as every idle connection costs memory. New connections and slow or stalled requests always get 10 seconds.
- **Read the visitor's IP from `req.getHeader('cf-connecting-ip')`.** `res.getRemoteAddressAsText()` returns Cloudflare's. Anyone who can reach the server directly can forge this header, so the next point matters.
- **Only accept connections from Cloudflare** by turning on its Authenticated Origin Pulls with a certificate of your own, and passing the CA that signed it as `ca_file_name`. The certificate that Cloudflare uses by default is shared by all its customers, so it does not prove that a request came through your account.

## WebSocket client

Connects to another WebSocket server. That server sees an ordinary connection. Use `WebSocketClient` for `ws://` and `SSLWebSocketClient` for `wss://`.

```ts
import { SSLWebSocketClient } from '@esportsplus/uws';

const client = SSLWebSocketClient();

client.connect('wss://exchange.example/feed', {
    open: (ws) => { ws.send('subscribe:prices'); },
    message: (_ws, message, isBinary) => { app.publish('prices', message, isBinary); },
    failed: (error) => { console.error(error.code, error.message); }
});
```

It has the handlers and methods of a server connection, except for topics and compression. Pass messages on to your own users with `app.publish`, as above.

- **Reconnecting** is automatic after a drop or a failed attempt. The wait starts at 250 ms or less and grows to 30 seconds at most. `open` runs on every new connection, so subscribe in there. Messages from while it was disconnected are lost.
- **It stops** when your code calls `ws.close()`, `ws.end()` or `client.close()`. Pass `reconnect: false` for a one-off connection.
- **To switch to a backup server**, call `connect()` with its URL from `close` or `failed`. This redirects the connection rather than adding a second one.
- **Messages up to 100 MB** are accepted. Change that with `maxPayloadLength`.
- **Certificates** are verified against those that Node trusts, including `NODE_EXTRA_CA_CERTS`. Pass `ca_file_name` or `ca_pem` to use your own, or `reject_unauthorized: false` for a self-signed development server.
- **Timeouts:** `connectTimeout` and `handshakeTimeout` are 10,000 ms each.
- **Proxies:** pass `proxy: 'http://user:pass@host:port'` to the client or to `connect()`. With `wss://`, the proxy cannot read the traffic.
- **Errors** before a connection opens go to `failed`, with a `code` listed under `ConnectError` in `src/types.ts`. An invalid URL or header, or `connect()` after `client.close()`, throws instead. Redirects are not followed; the target is in `error.headers.location`.

In a worker thread, a DNS lookup that is still running delays the thread's exit until it finishes.

## Limits and strict parsing

Request headers may take up 16 KB, which `maxHeaderSize` in `App()` or `SSLApp()` changes, and there may be 98 of them. Anything over is answered with `431`. Like `keepAliveTimeout`, it cannot be set per domain with `addServerName`.

A request that is malformed, or unclear about where it ends, is answered with `400` and the connection is closed. This keeps the server and a proxy in front of it from reading the same bytes as different requests.

- **Request line:** `METHOD /target HTTP/1.1`, with single spaces. The target must start with `/` and be printable ASCII, so `GET http://host/path` and `OPTIONS *` are refused. Other versions, such as `HTTP/1.0`, get `505`.
- **Headers:** names cannot be empty, and values cannot contain control characters other than tab.
- **`Host`** is required exactly once. It cannot be empty or contain whitespace, control or non-ASCII characters, or any of `, @ / ? # \`.
- **`Content-Length`** must be 1 to 18 digits. It cannot be repeated or combined with `Transfer-Encoding`.
- **`Transfer-Encoding`** must end with `chunked`, listed once and without parameters. `gzip, chunked` is accepted, but the body is not decompressed.
- **Chunked bodies:** sizes must be hexadecimal and lines must end in CRLF. Extensions are ignored and trailers discarded, up to 16 KB each.

A chunked body arrives after its handler has started. If it turns out to be malformed, the handler gets `onAborted` instead of a last chunk.

## Differences from uWebSockets.js

- `WebSocketClient` and `SSLWebSocketClient` are new.
- Compression is on by default and `compression` is a boolean. Constants such as `SHARED_COMPRESSOR` are gone.
- `keepAliveTimeout`, `maxHeaderSize` and `res.collectBody` are new. The `UWS_HTTP_MAX_HEADERS_SIZE` environment variable is gone.
- `res.tryEnd` returns a number: bit 0 is set if the write succeeded, bit 1 if the response is complete.
- `getRemoteAddressAsText` and `getProxiedRemoteAddressAsText` return strings.
- The cached `get` overload, descriptor apps and child apps are gone.
- Request parsing is stricter, as described above.

On Linux, several worker threads can listen on the same port and the kernel spreads connections over them. Windows does not do this; run one port per worker behind a proxy there.

## Development

```
native/addon/          Node addon, between JavaScript and C++
native/uwebsockets/    HTTP, WebSocket, topics and routing (C++)
native/usockets/       event loop, sockets and TLS (C)
src/                   TypeScript entry point and types
src/native.ts          downloads BoringSSL and the Node headers, compiles dist/*.node
test/                  tests, plus the Autobahn servers and client
bench/                 benchmarks
storage/examples/      examples
```

### Build

Use pnpm 11.10.0. The addon also needs clang 18 or newer, CMake, Ninja, Git and Go, and on Windows a Visual Studio developer prompt and NASM.

```
pnpm build:native    # dist/*.node for this machine
pnpm build           # JavaScript and types in build/
```

Set `UWS_CC`, `UWS_CXX` and `UWS_LD` if clang has another name or the system linker cannot do LTO. On Linux they default to `clang-18`, `clang++-18` and the system linker.

### Test

Build the addon first.

```
pnpm typecheck
pnpm test
pnpm smoke
```

`UWS_SLOW_TESTS=1` adds the tests that wait for timeouts, and `UWS_NET_TESTS=1` those that need more of the network, such as IPv6.

### Bench

```
pnpm bench:cpu       # CPU time the server spends per request, message or delivery
pnpm bench:http      # requests per second, against node:http
pnpm bench:ws        # messages per second
pnpm bench:ws-client
```

Use `bench:cpu` to see what a change does. The others mostly measure the benchmark's own clients, which are slower than the server. Build before the change, copy `dist/*.node` somewhere, build again and pass the copy: runs of the two alternate, and only a difference larger than the variation between runs is reported.

```
pnpm bench:cpu --before=old/uws_linux_x64_147.node
```

It needs the test certificates (`pnpm certs`) and also accepts `--reps=`, `--duration=` and `--only=`, which is part of a name. The others accept `--connections=`, `--duration=`, `--pipelining=`, `--servers=`, `--size=` and `--workers=`.

### Release

A push to `main` bumps the version, builds and tests every platform, and publishes to npm if all of that passes. A commit starting with `feat` or `refactor` bumps the minor version, any other the patch version.

- **To retry only the publishing**, run the `publish to npm` workflow with the ID of the successful build.
- **To build and publish again**, run the `build` workflow on `main`.

The `extended tests` workflow runs the full Autobahn suites and the benchmarks every night. It does not hold up releases.

## Origin

Forked from the versions below, by Alex Hultman and uNetworking AB, and maintained independently since. Their Git history is not included. Versions of this package started over at `0.0.1`; the older `20.67.x` releases on npm are from before that.

| Component | Upstream commit | Date |
|---|---|---|
| [uWebSockets.js](https://github.com/uNetworking/uWebSockets.js) v20.67.0 | `faf115275bb9c55edf739a06406849e42e89ec04` | 2026-07-08 |
| [uWebSockets](https://github.com/uNetworking/uWebSockets) | `fe7c01a477b688a7743f754fee33bdd78d52ad91` | 2026-07-07 |
| [uSockets](https://github.com/uNetworking/uSockets) | `86097c490263ab662d62e8e7b541390bdec7d149` | 2026-04-13 |
