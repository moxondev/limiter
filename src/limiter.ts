import type { Decision, Limiter, LimiterOptions } from './types.js';

export type { Allowed, Decision, Limiter, LimiterOptions, Refused } from './types.js';

interface Hits {
    times: number[];
    head: number;
}

/**
 * Checks that a cap is a positive integer.
 *
 * @param value - Cap to check
 * @param name - Name of the cap, for the message
 * @throws RangeError when the value is not an integer of 1 or more
 */
function assertCap(value: number, name: string): void {
    if (!Number.isInteger(value) || value < 1) throw new RangeError(`${name} must be an integer of 1 or more.`);
}

/**
 * Checks that an option is a boolean.
 *
 * @param value - Option to check
 * @param name - Name of the option, for the message
 * @throws RangeError when the value is neither true nor false
 */
function assertFlag(value: boolean, name: string): void {
    if (typeof value !== 'boolean') throw new RangeError(`${name} must be true or false.`);
}

/**
 * Checks that a time is a finite number.
 *
 * @param now - Time to check, in milliseconds
 * @throws RangeError when the time is NaN or infinite, which would stop the windows from ever moving on
 */
function assertTime(now: number): void {
    if (!Number.isFinite(now)) throw new RangeError('now must be a finite number of milliseconds.');
}

/**
 * Converts a wait in milliseconds into the whole seconds a header carries.
 *
 * @param milliseconds - Wait, which is zero for a fractional clock that lands exactly on the end of a window
 * @param window - Length of the window in milliseconds, which no wait goes past
 * @returns At least 1 second and at most the window rounded up to whole seconds
 */
function seconds(milliseconds: number, window: number): number {
    return Math.min(Math.ceil(window / 1000), Math.max(1, Math.ceil(milliseconds / 1000)));
}

/**
 * Moves the start of a key past the requests that left the window. The times are in the order of the clock, so the
 * expired ones are all at the front, and the front moves instead of the array being copied: a key that is flooded
 * with requests it counts anyway costs one step per request, not one pass over everything it holds.
 *
 * @param hits - Request times of one key, moved in place
 * @param now - Current time in milliseconds
 * @param window - Length of the window in milliseconds
 */
function advance(hits: Hits, now: number, window: number): void {
    while (hits.head < hits.times.length && now - hits.times[hits.head]! >= window) hits.head++;

    if (hits.head >= 64 && hits.head * 2 >= hits.times.length) {
        hits.times = hits.times.slice(hits.head);
        hits.head = 0;
    }
}

/**
 * Drops the keys left with no request inside the window, so that the map does not grow without bound.
 * Every check moves the start of its own key again, so a sweep frees memory but never changes a decision.
 *
 * @param hits - Request times per key, pruned in place
 * @param now - Current time in milliseconds
 * @param window - Length of the window in milliseconds
 */
function sweep(hits: Map<string, Hits>, now: number, window: number): void {
    for (const [key, { times, head }] of hits) {
        let live = false;
        for (let index = head; index < times.length && !live; index++) live = now - times[index]! < window;
        if (!live) hits.delete(key);
    }
}

/**
 * Creates a limiter, capped per key over a sliding window and, optionally, over all the keys over a fixed window.
 * The caller gives the clock, so the limiter reads no time, runs no timer and works on any JavaScript runtime. The
 * global cap protects the server and the per-key cap keeps one noisy client from using it all. Idle keys are swept by
 * the checks themselves, once per window, or by a call to sweep. A refused request counts nowhere, so a client that
 * keeps asking is let through again as soon as its window empties; with countRefused, a request the key's cap
 * refuses counts in the key's window as well, so that a client that keeps asking keeps being refused. Without a
 * global cap, the keys of one window are the only thing that can grow, which a cap on the keys of the caller should
 * bound, and with countRefused a key also holds one time for each request it made in the window.
 *
 * @param options - Window, per-key cap, optional global cap and whether the refused requests of a key count
 * @returns A limiter whose counters belong to it alone
 * @throws RangeError when a cap or the window is not an integer of 1 or more, or countRefused is not a boolean
 */
export function createLimiter(options: LimiterOptions): Limiter {
    const { window, client, global, countRefused = false } = options;
    assertCap(window, 'window');
    assertCap(client, 'client');
    if (global !== undefined) assertCap(global, 'global');
    assertFlag(countRefused, 'countRefused');

    const hits = new Map<string, Hits>();
    let requests = 0;
    let windowEnd: number | null = null;
    let sweepTime: number | null = null;

    return {
        check(key, now, limit = client): Decision {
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

            const record = hits.get(key) ?? { times: [], head: 0 };
            advance(record, now, window);

            const count = record.times.length - record.head;
            if (count >= limit) {
                if (countRefused) {
                    record.times.push(now);
                    hits.set(key, record);
                }

                // A refused request that counts is in the window too, so one more time has to leave
                const leaving = record.times[record.head + count - limit + (countRefused ? 1 : 0)]!;

                return { ok: false, scope: 'client', limit, retryAfter: seconds(leaving + window - now, window) };
            }

            record.times.push(now);
            hits.set(key, record);
            requests++;

            return {
                ok: true,
                limit,
                remaining: limit - count - 1,
                reset: seconds(record.times[record.head]! + window - now, window),
            };
        },

        sweep(now): void {
            assertTime(now);
            sweep(hits, now, window);
        },

        get size(): number {
            return hits.size;
        },
    };
}
