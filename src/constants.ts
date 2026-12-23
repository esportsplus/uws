const MAX_U8 = 2 ** 8 - 1;

const MAX_U16 = 2 ** 16 - 1;

const PACKAGE_NAME = 'uws';

/** Longest wait between two connection attempts, in milliseconds. */
const RECONNECT_DELAY_MAX = 30_000;

/** Wait before the first reconnect, in milliseconds. Doubles with every attempt that does not last. */
const RECONNECT_DELAY_MIN = 250;

/** How long a connection must stay open, in milliseconds, before the next drop starts over at RECONNECT_DELAY_MIN. */
const RECONNECT_STABLE = 10_000;


export { MAX_U8, MAX_U16, PACKAGE_NAME, RECONNECT_DELAY_MAX, RECONNECT_DELAY_MIN, RECONNECT_STABLE };
