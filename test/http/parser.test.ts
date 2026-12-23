import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { App, getParts, SSLApp } from '../../src/index';
import { boundedMap, listen, raw, request, text } from '../harness';
import type { HttpResponse, TemplatedApp } from '../../src/index';
import type { Server } from '../harness';


type Probe = {
    body?: string;
    headers?: string[];
    line?: (path: string) => string;
    split?: { at: number; from: 'body' | 'start' };
};


const PROXY_V2 = Buffer.concat([
    Buffer.from([0x0d, 0x0a, 0x0d, 0x0a, 0x00, 0x0d, 0x0a, 0x51, 0x55, 0x49, 0x54, 0x0a]),
    Buffer.from([0x21, 0x11, 0x00, 0x0c]),
    Buffer.from([10, 0, 0, 1, 10, 0, 0, 2]),
    Buffer.from([0x30, 0x39, 0x00, 0x50])
]);

const REJECTED = { ended: true, status: ['HTTP/1.1 400 Bad Request'] };

const TLS_OPTIONS = { cert_file_name: '.tmp/cert.pem', key_file_name: '.tmp/key.pem', passphrase: '1234' };


let completed = new Set<string>();
let dispatched = new Set<string>();
let server: Server;
let helloRequests = 0;
let probes = 0;
let secondDispatched = false;


function build(): TemplatedApp {
    return App()
        .get('/hello', (res) => {
            helloRequests++;
            res.end('Hello World!');
        })
        .get('/header', (res, req) => {
            res.end(`[${req.getHeader('x-a')}]`);
        })
        .get('/query', (res, req) => {
            res.end(JSON.stringify(['a', 'a+b', '', 'missing'].map((key) => req.getQuery(key))));
        })
        .get('/bin', (res, req) => {
            let value = req.getHeader('x-bin');

            res.end(`${value.length}:${Array.from(value, (char) => char.charCodeAt(0)).join(',')}`);
        })
        .get('/remote', (res) => {
            res.end(`${res.getProxiedRemoteAddressAsText()}:${res.getProxiedRemotePort()}:${res.getProxiedRemoteAddress().byteLength}`);
        })
        .get('/begin', (res) => {
            res.beginWrite();
            res.write('x');
            res.end();
        })
        .get('/closeconn', (res) => {
            res.end('bye', true);
        })
        .post('/echo', (res) => {
            echo(res);
        })
        .post('/ondata', (res) => {
            let chunks: string[] = [];

            res.onAborted(() => {});
            res.onData((chunk, isLast) => {
                chunks.push(`${chunk.byteLength}${isLast ? '!' : ''}`);

                if (isLast) {
                    res.cork(() => {
                        res.end(chunks.join(','));
                    });
                }
            });
        })
        .post('/closer', (res) => {
            res.onData(() => {
                res.close();
            });
        })
        .post('/chunk-close', (res) => {
            res.onAborted(() => {});
            res.onData(() => {
                res.close();
            });
        })
        .get('/second-after-chunk', (res) => {
            secondDispatched = true;
            res.end('second');
        })
        .post('/reject-expect', (res) => {
            res.writeStatus('413 Payload Too Large').end();
        })
        .any('/probe/:id', (res, req) => {
            let id = req.getParameter(0) ?? '',
                encoding = req.getHeader('transfer-encoding');

            dispatched.add(id);
            res.onAborted(() => {});
            res.collectBody(1 << 20, (body) => {
                completed.add(id);
                res.cork(() => {
                    res.end(`[${encoding}] got ${body === null ? 'null' : text(body)}`);
                });
            });
        });
}

function echo(res: HttpResponse): void {
    res.onAborted(() => {});
    res.collectBody(1 << 20, (body) => {
        res.cork(() => {
            res.end(body === null ? 'null' : `got ${text(body)}`);
        });
    });
}

function get(path: string, headers: string[] = ['Host: x']): string {
    return `GET ${path} HTTP/1.1\r\n${headers.join('\r\n')}\r\n\r\n`;
}

/** Sends one request with another pipelined behind it, optionally in two segments, and reports how far each got. */
async function probe({ body = '', headers = [], line = (path) => `POST ${path} HTTP/1.1`, split }: Probe) {
    let id = `${++probes}`,
        head = `${line(`/probe/${id}`)}\r\n${['Host: x', ...headers].join('\r\n')}\r\n\r\n`,
        data = Buffer.from(head + body + get(`/probe/${id}-second`), 'latin1'),
        at = split === undefined ? 0 : split.from === 'body' ? head.length + split.at : split.at,
        result = await raw(server.port, at ? [data.subarray(0, at), data.subarray(at)] : data, { delay: 25 });

    return {
        completed: completed.has(id),
        dispatched: dispatched.has(id),
        ended: result.ended,
        second: dispatched.has(`${id}-second`),
        status: status(result.data),
        text: result.data.toString('latin1')
    };
}

function status(data: Buffer): string[] {
    return data.toString('latin1').match(/HTTP\/1\.1 \d{3}[^\r]*/g) ?? [];
}


/** Expects a request that is rejected before its handler runs. */
async function expectRefused(input: Probe): Promise<void> {
    expect(await probe(input), JSON.stringify(input)).toMatchObject({ ...REJECTED, dispatched: false, second: false });
}

/** Expects a request whose chunked body is rejected, after its handler ran but before the body is reported complete. */
async function expectBodyRefused(body: string, split?: number): Promise<void> {
    let input: Probe = { body, headers: ['Transfer-Encoding: chunked'], split: split === undefined ? undefined : { at: split, from: 'body' } };

    expect(await probe(input), JSON.stringify(input).slice(0, 200)).toMatchObject({ ...REJECTED, completed: false, second: false });
}

/** Expects both the request and the one pipelined behind it to be answered. */
async function expectAccepted(input: Probe, received = ''): Promise<void> {
    let result = await probe(input),
        label = JSON.stringify(input).slice(0, 200);

    expect(result, label).toMatchObject({ completed: true, ended: false, second: true, status: ['HTTP/1.1 200 OK', 'HTTP/1.1 200 OK'] });
    expect(result.text, label).toContain(`] got ${received}`);
}

function offsets(length: number): number[] {
    return Array.from({ length: length - 1 }, (_, i) => i + 1);
}


beforeAll(() => {
    server = listen(build());
});

afterAll(() => {
    server.close();
});


describe('request line', () => {
    it('answers pipelined requests in order', async () => {
        let result = await raw(server.port, get('/hello') + get('/header', ['Host: x', 'X-A: 2']));

        expect(status(result.data)).toEqual(['HTTP/1.1 200 OK', 'HTTP/1.1 200 OK']);
        expect(result.data.toString()).toContain('Hello World!');
        expect(result.data.toString()).toContain('[2]');
        expect(result.ended).toBe(false);
    });

    it('rejects HTTP/1.0 with 505 and closes', async () => {
        let result = await raw(server.port, 'GET /hello HTTP/1.0\r\nHost: x\r\n\r\n');

        expect(status(result.data)).toEqual(['HTTP/1.1 505 HTTP Version Not Supported']);
        expect(result.data.toString()).toContain('This server does not support HTTP/1.0.');
        expect(result.ended).toBe(true);
    });

    it('rejects absolute-form targets with 400', async () => {
        let result = await raw(server.port, 'GET http://x/hello HTTP/1.1\r\nHost: x\r\n\r\n');

        expect(status(result.data)).toEqual(['HTTP/1.1 400 Bad Request']);
        expect(result.ended).toBe(true);
    });

    it('parses a request split across segments', async () => {
        let result = await raw(server.port, ['GET /hello HTTP/1.1\r\nHo', 'st: x\r\n\r\n']);

        expect(status(result.data)).toEqual(['HTTP/1.1 200 OK']);
        expect(result.data.toString()).toContain('Hello World!');
    });

    it('does not map HEAD onto GET routes and answers HEAD without a body', async () => {
        let result = await raw(server.port, 'HEAD /hello HTTP/1.1\r\nHost: x\r\n\r\n');

        expect(status(result.data)).toEqual(['HTTP/1.1 404 File Not Found']);
        expect(result.data.toString()).not.toContain('<html><body>');
    });

    it('rejects a space in the request target with 400', async () => {
        let space = await raw(server.port, 'GET /a b HTTP/1.1\r\nHost: x\r\n\r\n');

        expect(status(space.data)).toEqual(['HTTP/1.1 400 Bad Request']);
    });

    it('rejects LF-only request lines with 400', async () => {
        let lf = await raw(server.port, 'GET / HTTP/1.1\nHost: x\n\n');

        expect(status(lf.data)).toEqual(['HTTP/1.1 400 Bad Request']);
    });

    it('rejects a NUL in the request target with 400', async () => {
        let nul = await raw(server.port, Buffer.from('GET /a\0b HTTP/1.1\r\nHost: x\r\n\r\n'));

        expect(status(nul.data)).toEqual(['HTTP/1.1 400 Bad Request']);
    });

    it('rejects bytes outside printable ASCII at any position in the request target', async () => {
        await boundedMap(['\x7f', '\x80', '\xe9', '\xff', '\t', '\x01'].flatMap((byte) => offsets(18).map((at) => [byte, at] as const)), ([byte, at]) => {
            return expectRefused({ line: (path) => `GET ${path}?${'a'.repeat(at)}${byte}aaaaaaaaaaaa HTTP/1.1` });
        });
    }, 20000);

    it('accepts all printable ASCII in the request target', async () => {
        let printable = Array.from({ length: 126 - 33 + 1 }, (_, i) => String.fromCharCode(33 + i)).join('');

        await expectAccepted({ line: (path) => `GET ${path}?${printable} HTTP/1.1` });
    });

    it('rejects malformed request lines with 400', async () => {
        await boundedMap<(path: string) => string, void>([
            (path) => `GET  ${path} HTTP/1.1`,
            (path) => `GET ${path}  HTTP/1.1`,
            (path) => `GET ${path} HTTP/1.1 `,
            (path) => `GET ${path} http/1.1`,
            (path) => `GET ${path} HTTP/1`,
            (path) => `GET ${path} HTTP/1.10`,
            (path) => `GET ${path} HTTP/x.1`,
            (path) => `GET ${path} HTTPS/1.1`,
            (path) => `GET ${path}`,
            (path) => `GET\t${path} HTTP/1.1`,
            (path) => ` ${path} HTTP/1.1`,
            (path) => `G@T ${path} HTTP/1.1`,
            (path) => `G\xc9T ${path} HTTP/1.1`,
            () => 'GET',
            () => 'OPTIONS * HTTP/1.1',
            () => 'CONNECT x:80 HTTP/1.1',
            /* Another version does not make a malformed line well formed */
            (path) => `GET ${path} b HTTP/1.0`,
            (path) => `GET http://x${path} HTTP/1.0`,
            (path) => `GET ${path}\xe9 HTTP/1.0`
        ], (line) => expectRefused({ line }));
    });

    it('rejects well formed request lines of other versions with 505', async () => {
        await boundedMap(['0.9', '1.0', '1.2', '2.0', '9.9'], async (version) => {
            expect(await probe({ line: (path) => `GET ${path} HTTP/${version}` })).toMatchObject({
                dispatched: false, ended: true, second: false, status: ['HTTP/1.1 505 HTTP Version Not Supported']
            });
        });
    });

    it('gives the same answer when request lines and headers are split at every offset', async () => {
        let length = 'POST /probe/1234 HTTP/1.1\r\nHost: x\r\nX-A: b\r\n\r\n'.length;

        await boundedMap(offsets(length), (at) => expectAccepted({ headers: ['X-A: b'], split: { at, from: 'start' } }));
        await boundedMap(offsets(length), async (at) => {
            expect((await probe({ line: (path) => `GET ${path} HTTP/1.0`, split: { at, from: 'start' } })).status).toEqual(['HTTP/1.1 505 HTTP Version Not Supported']);
        });
        await boundedMap(offsets(length), (at) => expectRefused({ line: (path) => `GET ${path} HTTP/1.1x`, split: { at, from: 'start' } }));
        await boundedMap(offsets(length), (at) => expectRefused({ headers: [': b'], split: { at, from: 'start' } }));
    }, 30000);

    it('routes a 100-segment URL to 404', async () => {
        let deep = await raw(server.port, get('/' + Array.from({ length: 100 }, () => 'x').join('/')));

        /* S22 intentionally treats routes beyond the segment cap as unmatched. */
        expect(status(deep.data)).toEqual(['HTTP/1.1 404 File Not Found']);
    });
});

describe('headers', () => {
    it('rejects requests without a host header with 400', async () => {
        let result = await raw(server.port, 'GET /hello HTTP/1.1\r\n\r\n');

        expect(status(result.data)).toEqual(['HTTP/1.1 400 Bad Request']);
        expect(result.ended).toBe(true);
    });

    it('rejects duplicate host headers with 400', async () => {
        expect(status((await raw(server.port, get('/hello', ['Host: x', 'Host: y']))).data)).toEqual(['HTTP/1.1 400 Bad Request']);
    });

    it('rejects duplicate content-length headers with 400', async () => {
        expect(status((await raw(server.port, get('/hello', ['Host: x', 'Content-Length: 5', 'Content-Length: 6']))).data)).toEqual(['HTTP/1.1 400 Bad Request']);
        expect(status((await raw(server.port, get('/hello', ['Host: x', 'Content-Length: 5', 'Content-Length: 5']))).data)).toEqual(['HTTP/1.1 400 Bad Request']);
    });

    it('rejects duplicate transfer-encoding headers with 400', async () => {
        expect(status((await raw(server.port, get('/hello', ['Host: x', 'Transfer-Encoding: chunked', 'Transfer-Encoding: chunked']))).data)).toEqual(['HTTP/1.1 400 Bad Request']);
    });

    it('rejects both content-length and transfer-encoding with 400', async () => {
        expect(status((await raw(server.port, get('/hello', ['Host: x', 'Content-Length: 0', 'Transfer-Encoding: chunked']))).data)).toEqual(['HTTP/1.1 400 Bad Request']);
    });

    it('rejects control characters in header values with 400', async () => {
        expect(status((await raw(server.port, get('/hello', ['Host: x', 'X-A: a\x01b']))).data)).toEqual(['HTTP/1.1 400 Bad Request']);
    });

    it('rejects whitespace before the colon with 400', async () => {
        expect(status((await raw(server.port, get('/hello', ['Host: x', 'X-A : v']))).data)).toEqual(['HTTP/1.1 400 Bad Request']);
    });

    it('rejects header blocks over 16384 bytes with 431', async () => {
        let result = await raw(server.port, get('/hello', ['Host: x', `X-A: ${'v'.repeat(17000)}`]));

        expect(status(result.data)).toEqual(['HTTP/1.1 431 Request Header Fields Too Large']);
        expect(result.ended).toBe(true);
    });

    it('accepts header blocks between 4096 and 16384 bytes', async () => {
        let value = 'v'.repeat(8000),
            result = await raw(server.port, get('/header', ['Host: x', `X-A: ${value}`]));

        expect(status(result.data)).toEqual(['HTTP/1.1 200 OK']);
        expect(result.data.toString()).toContain(`[${value}]`);
    });

    it('accepts a header block of exactly 16384 bytes and rejects one byte more', async () => {
        let prefix = 'GET /header HTTP/1.1\r\nHost: x\r\nX-A: ',
            suffix = '\r\n\r\n',
            atLimit = prefix + 'v'.repeat(16384 - prefix.length - suffix.length) + suffix,
            overLimit = prefix + 'v'.repeat(16385 - prefix.length - suffix.length) + suffix;

        expect(atLimit.length).toBe(16384);
        expect(overLimit.length).toBe(16385);

        expect(status((await raw(server.port, atLimit)).data)).toEqual(['HTTP/1.1 200 OK']);
        expect(status((await raw(server.port, overLimit)).data)).toEqual(['HTTP/1.1 431 Request Header Fields Too Large']);
    });

    it('rejects more than 98 headers with 431', async () => {
        let headers = ['Host: x'];

        for (let i = 0; i < 120; i++) {
            headers.push(`H${i}: v`);
        }

        expect(status((await raw(server.port, get('/hello', headers))).data)).toEqual(['HTTP/1.1 431 Request Header Fields Too Large']);
    });

    it('trims whitespace around header values', async () => {
        expect((await raw(server.port, get('/header', ['Host: x', 'X-A:   v  ']))).data.toString()).toContain('[v]');
    });

    it('lowercases header names for lookup', async () => {
        expect((await raw(server.port, get('/header', ['Host: x', 'X-A: upper']))).data.toString()).toContain('[upper]');
    });

    it('decodes header bytes as latin1', async () => {
        let result = await raw(server.port, Buffer.from(get('/bin', ['Host: x', 'X-Bin: ca\xe9f']), 'latin1'));

        expect(result.data.toString()).toMatch(/\r\n\r\n4:99,97,233,102$/);
    });

    it('keeps high bytes at the ends of header values', async () => {
        let result = await raw(server.port, Buffer.from(get('/bin', ['Host: x', 'X-Bin: \xe9caf\xe9']), 'latin1'));

        expect(result.data.toString()).toMatch(/\r\n\r\n5:233,99,97,102,233$/);
    });

    it('closes the connection after a connection close request', async () => {
        expect((await raw(server.port, get('/hello', ['Host: x', 'Connection: close']))).ended).toBe(true);
    });

    it('adds a connection close header when the handler asks to close', async () => {
        let result = await raw(server.port, get('/closeconn'));

        expect(result.data.toString()).toContain('\r\nConnection: close\r\n');
        expect(result.data.toString()).toMatch(/\r\n\r\nbye$/);
        expect(result.ended).toBe(true);
    });

    it('keeps the connection open otherwise', async () => {
        expect((await raw(server.port, get('/hello', ['Host: x', 'Connection: keep-alive']))).ended).toBe(false);
    });

    it('closes only when the connection header is close', async () => {
        expect((await raw(server.port, get('/hello', ['Host: x', 'Connection: nope!']))).ended).toBe(false);
        expect((await raw(server.port, get('/hello', ['Host: x', 'Connection: CLOSE']))).ended).toBe(true);
    });

    it('writes 100 continue before invoking the handler for expect requests', async () => {
        let result = await raw(server.port, 'POST /echo HTTP/1.1\r\nHost: x\r\nContent-Length: 5\r\nExpect: 100-continue\r\n\r\nhello');

        expect(result.data.toString().startsWith('HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 200 OK')).toBe(true);
        expect(result.data.toString()).toContain('got hello');
    });

    it('does not hang when an Expect request is rejected before its body is read', async () => {
        let result = await raw(server.port, 'POST /reject-expect HTTP/1.1\r\nHost: x\r\nContent-Length: 5\r\nExpect: 100-continue\r\n\r\nhello');

        expect(status(result.data).at(-1)).toBe('HTTP/1.1 413 Payload Too Large');
    });

    it('accepts transfer-encodings that end with chunked, and passes the value on unchanged', async () => {
        await boundedMap(['chunked', 'CHUNKED', 'gzip, chunked', 'GZip ,\tChunked', 'gzip,chunked', 'x;a="b, c\\", chunked", chunked', ', chunked,'], async (value) => {
            let input = { body: '5\r\nhello\r\n0\r\n\r\n', headers: [`Transfer-Encoding: ${value}`] };

            await expectAccepted(input, 'hello');
            expect((await probe(input)).text).toContain(`[${value}] got hello`);
        });
    });

    it('rejects transfer-encodings that do not end with exactly one chunked', async () => {
        await boundedMap([
            '', ' ', ',', 'identity', 'gzip', 'xchunked', 'x-chunked', 'gzip, xchunked', 'gzip chunked', 'chunkedx', 'chunked, identity', 'chunked, gzip',
            'chunked, chunked', 'chunked, gzip, chunked', 'Chunked,CHUNKED', 'chunked;a=b', 'chunked;a=b, chunked', '"chunked"', 'x;a="b, chunked'
        ], (value) => expectRefused({ body: '0\r\n\r\n', headers: [`Transfer-Encoding: ${value}`] }));
    });

    it('rejects content-length together with transfer-encoding even when either is empty', async () => {
        await boundedMap([['5', 'chunked'], ['', 'chunked'], ['5', ''], ['', '']], async ([length, encoding]) => {
            await expectRefused({ body: '0\r\n\r\n', headers: [`Content-Length: ${length}`, `Transfer-Encoding: ${encoding}`] });
            await expectRefused({ body: '0\r\n\r\n', headers: [`Transfer-Encoding: ${encoding}`, `Content-Length: ${length}`] });
        });
    });

    it('rejects invalid content-lengths before the handler runs', async () => {
        await boundedMap(['', ' ', '+5', '-5', '5a', '0x5', '5 5', '5, 5', '5.0', '1234567890123456789'], (value) => {
            return expectRefused({ body: 'hello', headers: [`Content-Length: ${value}`] });
        });
    });

    it('accepts valid content-lengths', async () => {
        await expectAccepted({ headers: ['Content-Length: 0'] });
        await expectAccepted({ body: 'hello', headers: ['Content-Length: 5'] }, 'hello');
        await expectAccepted({ body: 'hello', headers: ['Content-Length:  005\t'] }, 'hello');

        /* The largest value must not reach the bits that hold chunked state: all that follows is body */
        expect(await probe({ headers: ['Content-Length: 999999999999999999'] })).toMatchObject({ completed: false, dispatched: true, second: false, status: [] });
    });

    it('rejects empty header names', async () => {
        await boundedMap([
            [':'],
            [': v'],
            [': v', 'X-A: 1'],
            ['X-A: 1', ': v'],
            /* These must not be hidden from the duplicate and framing checks */
            [': v', 'Host: y'],
            [': v', 'Transfer-Encoding: chunked']
        ], (headers) => expectRefused({ body: '0\r\n\r\n', headers }));

        expect(status((await raw(server.port, get('/hello', [': v', 'Host: x']))).data)).toEqual(['HTTP/1.1 400 Bad Request']);
    });

    it('rejects a bare CR in header values', async () => {
        await boundedMap(['X-A: a\rb', 'X-A: a\r', 'X-A: \rb', 'X-A: a\r\rb', 'X-A: a\rX-B: b'], async (header) => {
            await expectRefused({ headers: [header] });
            await expectRefused({ headers: [header, 'X-C: c'] });
        });
    });

    it('rejects a bare CR in header values split at every offset', async () => {
        let before = helloRequests,
            length = 'POST /probe/1234 HTTP/1.1\r\nHost: x\r\nX-A: a\rb\r\n\r\n'.length;

        await boundedMap(['X-A: a\rb', 'X-A: a\r'].flatMap((header) => offsets(length).map((at) => [header, at] as const)), ([header, at]) => {
            return expectRefused({ headers: [header], split: { at, from: 'start' } });
        });
        await boundedMap(['a\rb', 'a\r'].flatMap((host) => offsets(get('/hello', [`Host: ${host}`]).length).map((at) => [host, at] as const)), async ([host, at]) => {
            let data = get('/hello', [`Host: ${host}`]) + get('/hello'),
                result = await raw(server.port, [data.slice(0, at), data.slice(at)], { delay: 25 });

            expect({ ended: result.ended, status: status(result.data) }, JSON.stringify([host, at])).toEqual(REJECTED);
        });

        expect(helloRequests).toBe(before);
    }, 20000);

    it('waits for the LF when header lines are split between CR and LF', async () => {
        let request = get('/header', ['Host: x', 'X-A: a', 'X-B: b']);

        for (let at = request.indexOf('\r'); at >= 0; at = request.indexOf('\r', at + 1)) {
            let result = await raw(server.port, [request.slice(0, at + 1), request.slice(at + 1)], { delay: 25 });

            expect(status(result.data), `${at}`).toEqual(['HTTP/1.1 200 OK']);
            expect(result.data.toString(), `${at}`).toContain('[a]');
        }
    });

    it('rejects invalid host values with 400', async () => {
        let before = helloRequests;

        await boundedMap(['', ' ', 'a b', 'a\tb', 'a,b', 'a, b', 'user@a', 'a/b', 'http://a', 'a?b', 'a#b', 'a\\b', 'a\rb', 'a\r', 'a\x7f', 'a\x80', '\xe9'], async (host) => {
            let result = await raw(server.port, Buffer.from(get('/hello', [`Host: ${host}`]) + get('/hello'), 'latin1'));

            expect({ ended: result.ended, status: status(result.data) }, host).toEqual(REJECTED);
        });

        expect(helloRequests).toBe(before);
    });

    it('accepts valid host values', async () => {
        await boundedMap(['x', 'example.com', 'example.com:8080', '127.0.0.1', '[::1]:3000', '[::1]', 'a_b-c.d', 'xn--bcher-kva.example', 'a%20b', '  x\t'], async (host) => {
            expect(status((await raw(server.port, get('/hello', [`Host: ${host}`]))).data), host).toEqual(['HTTP/1.1 200 OK']);
        });
    });
});

describe('maxHeaderSize', () => {
    function app(limit?: number): TemplatedApp {
        return App(limit === undefined ? {} : { maxHeaderSize: limit }).get('/hello', (res) => {
            res.end('Hello World!');
        });
    }

    it('rejects blocks over a custom limit', async () => {
        let server = listen(app(2048));

        try {
            let result = await raw(server.port, get('/hello', ['Host: x', `X-A: ${'v'.repeat(3000)}`]));

            expect(status(result.data)).toEqual(['HTTP/1.1 431 Request Header Fields Too Large']);
            expect(result.ended).toBe(true);
        }
        finally {
            server.close();
        }
    });

    it('accepts blocks under a custom limit larger than the default', async () => {
        let server = listen(app(65536));

        try {
            let result = await raw(server.port, get('/hello', ['Host: x', `X-A: ${'v'.repeat(40000)}`]));

            expect(status(result.data)).toEqual(['HTTP/1.1 200 OK']);
            expect(result.data.toString()).toContain('Hello World!');
        }
        finally {
            server.close();
        }
    });

    it('limits are independent per app', async () => {
        let small = listen(app(2048)),
            large = listen(app(65536));

        try {
            let request = get('/hello', ['Host: x', `X-A: ${'v'.repeat(3000)}`]);

            expect(status((await raw(small.port, request)).data)).toEqual(['HTTP/1.1 431 Request Header Fields Too Large']);
            expect(status((await raw(large.port, request)).data)).toEqual(['HTTP/1.1 200 OK']);
        }
        finally {
            small.close();
            large.close();
        }
    });

    it('caps fragmented header blocks by the same limit', async () => {
        let server = listen(app(2048)),
            request = get('/hello', ['Host: x', `X-A: ${'v'.repeat(3500)}`]),
            split = Math.floor(request.length / 2);

        try {
            let result = await raw(server.port, [request.slice(0, split), request.slice(split)], { delay: 50 });

            expect(status(result.data)).toEqual(['HTTP/1.1 431 Request Header Fields Too Large']);
            expect(result.ended).toBe(true);
        }
        finally {
            server.close();
        }
    });

    it('rejects invalid values', () => {
        expect(() => App({ maxHeaderSize: 0 })).toThrow();
        expect(() => App({ maxHeaderSize: -1 })).toThrow();
        expect(() => App({ maxHeaderSize: 1.5 })).toThrow();
        expect(() => App({ maxHeaderSize: 'big' as unknown as number })).toThrow();
        expect(() => App({ maxHeaderSize: 2 * 1024 * 1024 })).toThrow();
    });

    it('applies accept and reject limits on SSLApp', async () => {
        let accepted = listen(SSLApp({ ...TLS_OPTIONS, maxHeaderSize: 65536 }).get('/hello', (res) => {
                res.end('Hello World!');
            }), { secure: true }),
            rejected = listen(SSLApp({ ...TLS_OPTIONS, maxHeaderSize: 2048 }).get('/hello', (res) => {
                res.end('Hello World!');
            }), { secure: true });

        try {
            let large = await request(`${accepted.url}/hello`, { headers: { 'X-A': 'v'.repeat(40000) } }),
                small = await request(`${rejected.url}/hello`, { headers: { 'X-A': 'v'.repeat(3000) } });

            expect(large.status).toBe(200);
            expect(small.status).toBe(431);
        }
        finally {
            accepted.close();
            rejected.close();
        }
    });
});

describe('query parser', () => {
    it('pins malformed escapes, key decoding, and empty query fields', async () => {
        let malformed = await request(`${server.url}/query?a=%2`),
            invalid = await request(`${server.url}/query?a=%zz`),
            percent = await request(`${server.url}/query?a=%`),
            keys = await request(`${server.url}/query?a+b=v&a=first&a=second`),
            empty = await request(`${server.url}/query?a&=&`);

        /* Malformed escapes and absent values return undefined, serialized as null in arrays. */
        expect(JSON.parse(malformed.body.toString())).toEqual([null, null, null, null]);
        expect(JSON.parse(invalid.body.toString())).toEqual([null, null, null, null]);
        expect(JSON.parse(percent.body.toString())).toEqual([null, null, null, null]);
        expect(JSON.parse(keys.body.toString())).toEqual(['first', 'v', null, null]);
        expect(JSON.parse(empty.body.toString())).toEqual([null, null, null, null]);
    });
});

describe('bodies', () => {
    it('does not dispatch a pipelined request after an inline body handler closes', async () => {
        let before = helloRequests,
            result = await raw(server.port, 'POST /closer HTTP/1.1\r\nHost: x\r\nContent-Length: 1\r\n\r\nx' + get('/hello'));

        expect(status(result.data)).not.toContain('HTTP/1.1 200 OK');
        expect(result.data.toString()).not.toContain('Hello World!');
        expect(helloRequests).toBe(before);

        expect((await request(`${server.url}/hello`)).body.toString()).toBe('Hello World!');
    });

    it('does not dispatch a pipelined request after a split chunked body handler closes', async () => {
        secondDispatched = false;
        let result = await raw(server.port, [
            'POST /chunk-close HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n',
            '5\r\nhello\r\n0\r\n\r\n' + get('/second-after-chunk')
        ], { delay: 25 });

        expect(secondDispatched).toBe(false);
        expect(result.ended).toBe(true);

        expect((await request(`${server.url}/hello`)).status).toBe(200);
    });

    it('keeps a fixed-length body across segments', async () => {
        let result = await raw(server.port, ['POST /echo HTTP/1.1\r\nHost: x\r\nContent-Length: 10\r\n\r\n01234', '56789']);

        expect(result.data.toString()).toContain('got 0123456789');
    });

    it('reports chunk boundaries as they arrive', async () => {
        let result = await raw(server.port, ['POST /ondata HTTP/1.1\r\nHost: x\r\nContent-Length: 10\r\n\r\n01234', '56789']);

        expect(result.data.toString()).toMatch(/\r\n\r\n(0,)?5,5!$/);
    });

    it('emits an empty last chunk for bodyless requests', async () => {
        expect((await raw(server.port, 'POST /ondata HTTP/1.1\r\nHost: x\r\n\r\n')).data.toString()).toMatch(/\r\n\r\n0!$/);
    });

    it('decodes chunked bodies with lowercase and uppercase hex sizes', async () => {
        let result = await raw(server.port, 'POST /echo HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\na\r\n0123456789\r\nB\r\n0123456789A\r\n0\r\n\r\n');

        expect(result.data.toString()).toContain('got 01234567890123456789A');
    });

    it('decodes chunked bodies split across segments', async () => {
        let result = await raw(server.port, ['POST /echo HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhel', 'lo\r\n5\r\nwor', 'ld\r\n0\r\n\r\n']);

        expect(result.data.toString()).toContain('got helloworld');
    });

    it('rejects chunk data without a CRLF terminator with 400', async () => {
        let result = await raw(server.port, 'POST /echo HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhelloXX0\r\n\r\n', { timeout: 2000 });

        expect(status(result.data)).toEqual(['HTTP/1.1 400 Bad Request']);
        expect(result.ended).toBe(true);
    }, 3000);

    it('ignores chunk extensions', async () => {
        let result = await raw(server.port, 'POST /echo HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n5;ext=1\r\nhello\r\n0\r\n\r\n');

        expect(status(result.data)).toEqual(['HTTP/1.1 200 OK']);
        expect(result.data.toString()).toContain('got hello');
    });

    it('rejects non-hex chunk sizes with 400', async () => {
        let result = await raw(server.port, 'POST /echo HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\ng\r\n0123456789abcdef\r\n0\r\n\r\n');

        expect(status(result.data)).toEqual(['HTTP/1.1 400 Bad Request']);
    });

    it('consumes chunked trailers', async () => {
        let result = await raw(server.port, 'POST /echo HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n0\r\nX-Trailer: 1\r\n\r\n');

        expect(status(result.data)).toEqual(['HTTP/1.1 200 OK']);
        expect(result.data.toString()).toContain('got hello');
    });

    it('consumes a split chunked terminator before a pipelined request', async () => {
        let result = await raw(server.port, ['POST /echo HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n0\r\n\r', '\n' + get('/hello')]);

        expect(status(result.data)).toEqual(['HTTP/1.1 200 OK', 'HTTP/1.1 200 OK']);
        expect(result.data.toString()).toContain('got hello');
        expect(result.data.toString()).toContain('Hello World!');
    });

    it('consumes chunked terminators and trailers split at every offset', async () => {
        let request = 'POST /echo HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n',
            terminator = '0\r\n\r\n',
            trailer = '0\r\nX-T: 1\r\n\r\n';

        for (let i = 0; i < terminator.length; i++) {
            let result = await raw(server.port, [request + terminator.slice(0, i), terminator.slice(i) + get('/hello')]);

            expect(status(result.data)).toEqual(['HTTP/1.1 200 OK', 'HTTP/1.1 200 OK']);
            expect(result.data.toString()).toContain('got hello');
            expect(result.data.toString()).toContain('Hello World!');
        }

        for (let i = 0; i < trailer.length; i++) {
            let result = await raw(server.port, [request + trailer.slice(0, i), trailer.slice(i) + get('/hello')]);

            expect(status(result.data)).toEqual(['HTTP/1.1 200 OK', 'HTTP/1.1 200 OK']);
            expect(result.data.toString()).toContain('got hello');
            expect(result.data.toString()).toContain('Hello World!');
        }
    });

    it('consumes a chunked trailer block larger than one segment', async () => {
        let trailer = `X-Long: ${'x'.repeat(3000)}\r\n\r\n`,
            split = Math.floor(trailer.length / 2),
            result = await raw(server.port, ['POST /echo HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n0\r\n' + trailer.slice(0, split), trailer.slice(split) + get('/hello')]);

        expect(status(result.data)).toEqual(['HTTP/1.1 200 OK', 'HTTP/1.1 200 OK']);
        expect(result.data.toString()).toContain('got hello');
        expect(result.data.toString()).toContain('Hello World!');
    });

    it('rejects chunk size lines without a size', async () => {
        await boundedMap(['\r\n\r\n', ';x\r\n\r\n', ' \r\n\r\n', '5\r\nhello\r\n\r\n\r\n', '5\r\nhello\r\n;x\r\n\r\n'], (body) => expectBodyRefused(body));
    });

    it('rejects chunk size lines that do not end in CRLF', async () => {
        await boundedMap([
            '5\nhello\r\n0\r\n\r\n', '5;x\nhello\r\n0\r\n\r\n', '5\rhello\r\n0\r\n\r\n', '5\r\rhello\r\n0\r\n\r\n', '5\r\r\nhello\r\n0\r\n\r\n',
            '5;x\rhello\r\n0\r\n\r\n', '5;x\ry\r\nhello\r\n0\r\n\r\n', '5\r\nhello\r\n0\n\r\n', '5\r\nhello\r\n0\r\r\n', '5\r\nhello\n0\r\n\r\n'
        ], (body) => expectBodyRefused(body));
    });

    it('rejects control characters in chunk extensions', async () => {
        await boundedMap(['\0', '\x01', '\x08', '\n', '\x0b', '\x1f', '\x7f', '\r'], async (byte) => {
            await expectBodyRefused(`5;a=${byte}b\r\nhello\r\n0\r\n\r\n`);
            await expectBodyRefused(`5;a="${byte}b"\r\nhello\r\n0\r\n\r\n`);
        });

        /* CVE-2026-2332: a quoted CRLF ends the line all the same, so the rest is chunk data */
        await expectBodyRefused('1;a="\r\nXX\r\n0\r\n\r\n"\r\nhello\r\n0\r\n\r\n');
    });

    it('ignores valid chunk extensions', async () => {
        await boundedMap([';a', ';a=b', ';a="b;c, \\"d\\""', ';a=\t"b"', ';a;b=c;d="\xe9"'], (extension) => {
            return expectAccepted({ body: `5${extension}\r\nhello\r\n0${extension}\r\n\r\n`, headers: ['Transfer-Encoding: chunked'] }, 'hello');
        });
    });

    it('limits the chunk extensions of a request to 16 KB', async () => {
        let headers = ['Transfer-Encoding: chunked'],
            chunk = (bytes: number): string => `1;${'a'.repeat(bytes - 1)}\r\nx\r\n`,
            end = '0\r\n\r\n';

        await expectAccepted({ body: chunk(16384) + end, headers }, 'x');
        await expectAccepted({ body: chunk(8192) + chunk(8192) + end, headers }, 'xx');
        await expectBodyRefused(chunk(16385) + end);
        await expectBodyRefused(chunk(8192) + chunk(8193) + end);
        await expectBodyRefused(chunk(1000).repeat(17) + end);
        await expectBodyRefused(chunk(16385) + end, 9000);

        /* Refused as soon as the limit is passed, without waiting for the end of the line */
        expect((await raw(server.port, `POST /echo HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n1;${'a'.repeat(17000)}`)).ended).toBe(true);
    });

    it('resets the chunk extension and trailer limits for every request', async () => {
        let request = `POST /echo HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n1;${'a'.repeat(10000)}\r\nx\r\n0\r\nX: ${'a'.repeat(10000)}\r\n\r\n`,
            result = await raw(server.port, request.repeat(3));

        expect(status(result.data)).toEqual(['HTTP/1.1 200 OK', 'HTTP/1.1 200 OK', 'HTTP/1.1 200 OK']);
    });

    it('rejects malformed trailers', async () => {
        await boundedMap([
            '\n', '\r\r\n', '\rX: 1\r\n\r\n', 'X: 1\n\r\n', 'X: 1\r\n\n', 'X: 1\n\n', 'X: 1\rY: 2\r\n\r\n', 'X: 1\r\r\n\r\n', 'X: 1\r\n\rY: 2\r\n\r\n',
            'X: \0\r\n\r\n', '\0\r\n\r\n', 'X: 1\r\nY: \0\r\n\r\n'
        ], (trailers) => expectBodyRefused(`5\r\nhello\r\n0\r\n${trailers}`));
    });

    it('limits the trailer section to 16 KB', async () => {
        let headers = ['Transfer-Encoding: chunked'],
            line = (bytes: number): string => `X: ${'a'.repeat(bytes - 5)}\r\n`;

        await expectAccepted({ body: `1\r\nx\r\n0\r\n${line(16384)}\r\n`, headers }, 'x');
        await expectAccepted({ body: `1\r\nx\r\n0\r\n${line(8192)}${line(8192)}\r\n`, headers }, 'x');
        await expectBodyRefused(`1\r\nx\r\n0\r\n${line(16385)}\r\n`);
        await expectBodyRefused(`1\r\nx\r\n0\r\n${line(8192)}${line(8193)}\r\n`);
        await expectBodyRefused(`1\r\nx\r\n0\r\n${line(16385)}\r\n`, 9000);
    });

    it('accepts chunk size lines with an extension and trailers split at every offset', async () => {
        let body = '5;a="b"\r\nhello\r\n0;c\r\nX-T: 1\r\nX-U: 2\r\n\r\n';

        await boundedMap(offsets(body.length), (at) => expectAccepted({ body, headers: ['Transfer-Encoding: chunked'], split: { at, from: 'body' } }, 'hello'));
    });

    it('accepts a chunked request sent one byte at a time', async () => {
        let id = `${++probes}`,
            request = `POST /probe/${id} HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n05;a="b"\r\nhello\r\n0\r\nX-T: 1\r\n\r\n`,
            // Timers on Windows fire every 15 ms or so, which leaves long gaps between the two responses.
            result = await raw(server.port, Array.from(request + get('/hello', ['Host: x', 'Connection: close'])), { delay: 3, idle: 2000, timeout: 8000 });

        expect(status(result.data)).toEqual(['HTTP/1.1 200 OK', 'HTTP/1.1 200 OK']);
        expect(result.data.toString()).toContain('got hello');
    });

    it('rejects malformed chunked bodies split at every offset', async () => {
        let bodies = [
                '5\nhello\r\n0\r\n\r\n', '5;a="b"\nhello\r\n0\r\n\r\n', '5\rXhello\r\n0\r\n\r\n', '\r\n\r\n', ';x\r\n\r\n', '5\r\nhello\r\n0\r\nX: 1\n\r\n', '5\r\nhello\r\n0\r\nX: 1\r\n\n',
                '5\r\nhello\r\n0\r\n\rX\r\n\r\n'
            ];

        await boundedMap(bodies.flatMap((body) => offsets(body.length).map((at) => [body, at] as const)), ([body, at]) => expectBodyRefused(body, at));
    }, 20000);

    it('does not report a chunked body as complete until its trailers are', async () => {
        let id = `${++probes}`;

        await raw(server.port, `POST /probe/${id} HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n0\r\nX: 1\r\n`, { timeout: 300 });

        expect(dispatched.has(id)).toBe(true);
        expect(completed.has(id)).toBe(false);
    });

    it('rejects chunk sizes that would reach the chunk state bits', async () => {
        await boundedMap(['FFFFFFFFFFFFFFE', 'FFFFFFFFFFFFFFF', '1000000000000000', 'FFFFFFFFFFFFFFFF', '10000000000000000'], (size) => expectBodyRefused(`${size}\r\n`));

        /* The chunk data must not be dispatched as a request, also when the response was sent before the body arrived */
        let before = helloRequests,
            chunk = `GET /hello HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\nFFFFFFFFFFFFFFF\r\n`,
            result = await raw(server.port, chunk + get('/hello'));

        expect(result.ended).toBe(true);
        expect(helloRequests).toBe(before + 1);

        /* The largest size: all that follows is body */
        expect(await probe({ body: '0FFFFFFFFFFFFFFD\r\n', headers: ['Transfer-Encoding: chunked'] })).toMatchObject({ completed: false, dispatched: true, second: false, status: [] });
    });

    it('rejects non-numeric content lengths with 400', async () => {
        expect(status((await raw(server.port, 'POST /echo HTTP/1.1\r\nHost: x\r\nContent-Length: 12a\r\n\r\n')).data)).toEqual(['HTTP/1.1 400 Bad Request']);
    });
});

describe('proxy protocol', () => {
    it('reads PROXY protocol v2 headers', async () => {
        let result = await raw(server.port, Buffer.concat([PROXY_V2, Buffer.from(get('/remote'))]));

        expect(result.data.toString()).toContain('10.0.0.1:12345:4');
    });

    it('serves plain requests on the same context', async () => {
        expect((await raw(server.port, get('/remote'))).data.toString()).toMatch(/\r\n\r\n:0:0$/);
    });
});

describe('chunked responses', () => {
    it('frames beginWrite output without an extra CRLF', async () => {
        let result = await raw(server.port, get('/begin'));

        expect(result.data.toString()).toMatch(/Transfer-Encoding: chunked\r\n\r\n1\r\nx\r\n0\r\n\r\n$/);
    });
});

describe('multipart parser', () => {
    it('accepts an 11-header part and handles boundary edge cases', () => {
        let boundary = 'space boundary',
            headers = Array.from({ length: 10 }, (_, i) => `X-${i}: v`).join('\r\n'),
            body = `--${boundary}\r\nContent-Disposition: form-data; name="upload"; filename="semi;colon.txt"\r\n${headers}\r\n\r\npayload\r\n--${boundary}--\r\n`,
            longBoundary = 'x'.repeat(70),
            completeLong = `--${longBoundary}\r\nContent-Disposition: form-data; name="a"\r\n\r\nb\r\n--${longBoundary}--\r\n`;

        /* S22 raises the per-part header cap, so this 11-header part is accepted. */
        let parts = getParts(body, `multipart/form-data; boundary="${boundary}"`);
        expect(parts).toHaveLength(1);
        expect(parts?.[0].filename).toBe('semi;colon.txt');
        expect(text(parts![0].data)).toBe('payload');
        /* A valid boundary with no complete part yields an empty array; undefined is reserved for a missing boundary. */
        expect(getParts(`--${boundary}\r\nContent-Disposition: form-data; name="a"\r\n\r\nx`, `multipart/form-data; boundary="${boundary}"`)).toEqual([]);
        expect(getParts(completeLong, `multipart/form-data; boundary=${longBoundary}`)).toHaveLength(1);
        expect(getParts('--short', 'multipart/form-data; boundary=much-longer-boundary')).toEqual([]);
    });
});
