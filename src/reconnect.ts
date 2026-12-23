import { AsyncLocalStorage } from 'node:async_hooks';
import { RECONNECT_DELAY_MAX, RECONNECT_DELAY_MIN, RECONNECT_STABLE } from './constants';
import type { ClientWebSocket, ConnectBehavior, ConnectError, RecognizedString, TemplatedClient } from './types';


type Connection = {
    /** Carries on with this url and behavior. Returns false when they are for a connection of their own. */
    take: <UserData>(client: TemplatedClient, url: RecognizedString, behavior: ConnectBehavior<UserData>) => boolean;
};


/** Sockets the application closed itself, which must stay closed. */
const ended = new WeakSet<object>();

/** The connection whose close or failed handler led to the running code, also after an await or a timer. */
const handling = new AsyncLocalStorage<Connection>();

const tracked = new WeakSet<object>();


/** The native layer reports every close alike, so note the ones that came from ws.close() and ws.end().
 * All sockets of a kind share one prototype, which makes this a one-time patch. */
function track<UserData>(ws: ClientWebSocket<UserData>): void {
    let prototype = Object.getPrototypeOf(ws) as Pick<ClientWebSocket<unknown>, 'close' | 'end'>;

    if (tracked.has(prototype)) {
        return;
    }

    tracked.add(prototype);

    let { close, end } = prototype;

    prototype.close = function (this: ClientWebSocket<unknown>) {
        ended.add(this);

        return close.call(this);
    };
    prototype.end = function (this: ClientWebSocket<unknown>, ...args) {
        ended.add(this);

        return end.apply(this, args);
    };
}

/** An invalid handler is handed on as it is, for the native layer to reject. */
function valid(handler: unknown): boolean {
    return handler === undefined || typeof handler === 'function';
}


/** Makes connect() dial again after a drop or a failed attempt, until the application closes the socket or the client. */
export default (client: TemplatedClient): TemplatedClient => {
    let close = client.close.bind(client),
        closed = false,
        connect = client.connect.bind(client) as TemplatedClient['connect'],
        waiting = new Set<() => void>();

    client.close = () => {
        closed = true;

        for (let cancel of waiting) {
            cancel();
        }

        waiting.clear();

        return close();
    };

    client.connect = <UserData>(url: RecognizedString, behavior: ConnectBehavior<UserData>): TemplatedClient => {
        if (behavior === null || typeof behavior !== 'object') {
            return connect(url, behavior);
        }

        // Code that reconnects by hand calls connect() from close or failed. This connection already
        // comes back by itself, so it takes over the new settings instead of being joined by a second one.
        if (handling.getStore()?.take(client, url, behavior)) {
            return client;
        }

        if (behavior.reconnect === false) {
            return connect(url, behavior);
        }

        let attempts = 0,
            connection: Connection = {
                take: (from, to, next) => {
                    // Once it is back up, another url can only be meant for something else.
                    if (from !== client || closed || !live || (up && to !== url)) {
                        return false;
                    }

                    settings = wrap(next as unknown as ConnectBehavior<UserData>);
                    url = to;

                    return true;
                }
            },
            live = true,
            openedAt = 0,
            settings = wrap(behavior),
            timer: ReturnType<typeof setTimeout> | undefined,
            up = false;

        function cancel(): void {
            clearTimeout(timer);
        }

        // Scheduled before the application's handler runs, so client.close() in there still cancels it.
        function lost(handler: () => void): void {
            live = !closed && settings.reconnect !== false;

            if (!live) {
                handler();
                return;
            }

            let delay = Math.min(RECONNECT_DELAY_MAX, RECONNECT_DELAY_MIN * 2 ** attempts++);

            timer = setTimeout(() => {
                waiting.delete(cancel);
                connect(url, settings);
            }, delay / 2 + Math.random() * delay / 2);
            waiting.add(cancel);
            handling.run(connection, handler);
        }

        /** Inherits every other setting, so getters are read again for each attempt. */
        function wrap(behavior: ConnectBehavior<UserData>): ConnectBehavior<UserData> {
            let { close: onClose, failed: onFailed, open: onOpen } = behavior;

            return Object.create(behavior, {
                close: {
                    value: !valid(onClose) ? onClose : (ws: ClientWebSocket<UserData>, code: number, message: ArrayBuffer) => {
                        up = false;

                        if (ended.has(ws)) {
                            live = false;
                            onClose?.(ws, code, message);
                            return;
                        }

                        if (performance.now() - openedAt >= RECONNECT_STABLE) {
                            attempts = 0;
                        }

                        lost(() => { onClose?.(ws, code, message); });
                    }
                },
                failed: {
                    value: !valid(onFailed) ? onFailed : (error: ConnectError) => {
                        lost(() => { onFailed?.(error); });
                    }
                },
                open: {
                    value: !valid(onOpen) ? onOpen : (ws: ClientWebSocket<UserData>) => {
                        openedAt = performance.now();
                        up = true;
                        track(ws);

                        return onOpen?.(ws);
                    }
                }
            }) as ConnectBehavior<UserData>;
        }

        return connect(url, settings);
    };

    return client;
};
