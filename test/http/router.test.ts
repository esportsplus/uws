import { describe, expect, it } from 'vitest';
import { App } from '../../src/index';
import { boundedMap, listen, request } from '../harness';


type Node = {
    children: Map<string, Node>;
    route?: number;
};

type Visit = [route: number, ...parameters: string[]];


const PATTERNS = 600;

const SEGMENTS = ['', ':', '*', ...Array.from({ length: 80 }, (_, i) => `${'zyxab'[i % 5]}${i}`)];

const URLS = 800;


/** The routes for a url in the order they are tried: static segments, then parameters, then wildcards. */
function match(node: Node, segments: string[], parameters: string[] = []): Visit[] {
    let [segment, ...rest] = segments;

    if (segment === undefined) {
        return node.route === undefined ? [] : [[node.route, ...parameters]];
    }

    let parameter = node.children.get(':'),
        fixed = node.children.get(segment),
        visits = fixed && segment !== '*' && segment !== ':' ? match(fixed, rest, parameters) : [],
        wildcard = node.children.get('*');

    if (parameter && segment) {
        visits.push(...match(parameter, rest, [...parameters, segment]));
    }

    if (wildcard?.route !== undefined) {
        visits.push([wildcard.route, ...parameters]);
    }

    return visits;
}


describe('router', () => {
    it('tries every matching route in order, among hundreds of them', async () => {
        let app = App(),
            seed = 1,
            next = (max: number): number => {
                seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;

                return (seed >> 8) % max;
            },
            path = (): string[] => Array.from({ length: 1 + next(3) }, () => SEGMENTS[next(3) ? next(SEGMENTS.length) : next(8)]),
            root: Node = { children: new Map() },
            visits: Visit[] = [];

        for (let i = 0; i < PATTERNS; i++) {
            let node = root,
                segments = path(),
                parameters = segments.filter((segment) => segment === ':').length;

            for (let segment of segments) {
                let child = node.children.get(segment) ?? { children: new Map<string, Node>() };

                node.children.set(segment, child);
                node = child;
            }

            // Adding a route again replaces it.
            node.route = i;
            app.get(`/${segments.join('/')}`, (_res, req) => {
                visits.push([i, ...Array.from({ length: parameters }, (_, j) => req.getParameter(j) ?? '')]);
                req.setYield(true);
            });

            // WebSocket routes are tried before all others, and pass on what is not an upgrade.
            if (i % 20 === 0) {
                app.ws(`/${path().join('/')}`, {});
            }
        }

        app.any('/*', (res) => {
            res.end(JSON.stringify(visits.splice(0)));
        });

        let server = listen(app);

        try {
            let urls = Array.from({ length: URLS }, path),
                visited = 0;

            await boundedMap(urls, async (segments) => {
                let expected = match(root, segments);

                visited += expected.length;
                expect(JSON.parse((await request(`${server.url}/${segments.join('/')}`)).body.toString()), segments.join('/')).toEqual(expected);
            });
            expect(visited).toBeGreaterThan(URLS);
        }
        finally {
            server.close();
        }
    });
});
