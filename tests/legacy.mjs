/**
 * Checks that a cap is a positive integer.
 *
 * @param value - Cap to check
 * @param name - Name of the cap, for the message
 * @throws RangeError when the value is not an integer of 1 or more
 */
function assertCap(value, name) {
    if (!Number.isInteger(value) || value < 1) throw new RangeError(`${name} must be an integer of 1 or more.`);
}

/**
 * Checks that a time is a finite number.
 *
 * @param now - Time to check, in milliseconds
 * @throws RangeError when the time is NaN or infinite
 */
function assertTime(now) {
    if (!Number.isFinite(now)) throw new RangeError('now must be a finite number of milliseconds.');
}

/**
 * Converts a wait in milliseconds into whole seconds.
 *
 * @param milliseconds - Wait
 * @param window - Length of the window in milliseconds
 * @returns At least 1 second and at most the window rounded up to whole seconds
 */
function seconds(milliseconds, window) {
    return Math.min(Math.ceil(window / 1000), Math.max(1, Math.ceil(milliseconds / 1000)));
}

/**
 * Drops the keys left with no request inside the window.
 *
 * @param hits - Request times per key, pruned in place
 * @param now - Current time in milliseconds
 * @param window - Length of the window in milliseconds
 */
function sweep(hits, now, window) {
    for (const [key, times] of hits) {
        if (!times.some((time) => now - time < window)) hits.delete(key);
    }
}

/**
 * Creates the limiter of version 1.0.1, copied as it was published: a filter of the times of a key at every check,
 * and no option beyond the window and the caps. The tests play the same requests on it and on the current limiter,
 * which has to answer the same for every one of them.
 *
 * @param options - Window, per-key cap and optional global cap
 * @returns A limiter with a check method only
 */
export function createLegacyLimiter(options) {
    const { window, client, global } = options;
    assertCap(window, 'window');
    assertCap(client, 'client');
    if (global !== undefined) assertCap(global, 'global');

    const hits = new Map();
    let requests = 0;
    let windowEnd = null;
    let sweepTime = null;

    return {
        check(key, now, limit = client) {
            assertTime(now);
            assertCap(limit, 'limit');

            if (sweepTime === null || now >= sweepTime) {
                if (sweepTime !== null) sweep(hits, now, window);
                sweepTime = now + window;
            }
            if (windowEnd === null || now >= windowEnd) {
                requests = 0;
                windowEnd = now + window;
            }

            if (global !== undefined && requests >= global) {
                return { ok: false, scope: 'global', limit: global, retryAfter: seconds(windowEnd - now, window) };
            }

            const recent = (hits.get(key) ?? []).filter((time) => now - time < window);
            if (recent.length >= limit) {
                return {
                    ok: false,
                    scope: 'client',
                    limit,
                    retryAfter: seconds(recent[recent.length - limit] + window - now, window),
                };
            }

            recent.push(now);
            hits.set(key, recent);
            requests++;

            return {
                ok: true,
                limit,
                remaining: limit - recent.length,
                reset: seconds(recent[0] + window - now, window),
            };
        },
    };
}
