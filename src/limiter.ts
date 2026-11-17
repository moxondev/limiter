import type {
    Counter,
    CounterOptions,
    Decision,
    FixedDecision,
    Limiter,
    LimiterOptions,
    Quota,
    QuotaOptions,
} from './types.js';

export type {
    Allowed,
    Counter,
    CounterOptions,
    Decision,
    FixedAllowed,
    FixedDecision,
    FixedRefused,
    Limiter,
    LimiterOptions,
    Quota,
    QuotaOptions,
    Refused,
} from './types.js';

interface Hits {
    times: number[];
    head: number;
    sorted: boolean;
}

interface Slot {
    start: number;
    count: number;
}

/**
 * Checks that a cap is a positive integer that a number holds exactly.
 *
 * @param value - Cap to check
 * @param name - Name of the cap, for the message
 * @throws RangeError when the value is not an integer of 1 or more, or is too large to be counted exactly
 */
function assertCap(value: number, name: string): void {
    if (!Number.isSafeInteger(value) || value < 1) throw new RangeError(`${name} must be an integer of 1 or more.`);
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
 * @param name - Name of the time, for the message
 * @throws RangeError when the time is NaN or infinite, which would stop the windows from ever moving on
 */
function assertTime(now: number, name = 'now'): void {
    if (!Number.isFinite(now)) throw new RangeError(`${name} must be a finite number of milliseconds.`);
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
 * Moves the start of a key past the requests that left the window. While the times are in the order of the clock, the
 * expired ones are all at the front, and the front moves instead of the array being copied: a key that is flooded
 * with requests it counts anyway costs one step per request, not one pass over everything it holds. After a clock
 * that went back the times are no longer in order, so the expired ones are filtered out of the whole array, as
 * version 1.0.1 did, until the times are in order again.
 *
 * @param hits - Request times of one key, moved in place
 * @param now - Current time in milliseconds
 * @param window - Length of the window in milliseconds
 */
function advance(hits: Hits, now: number, window: number): void {
    if (!hits.sorted) {
        hits.times = hits.times.slice(hits.head).filter((time) => now - time < window);
        hits.head = 0;
        hits.sorted = hits.times.every((time, index) => index === 0 || hits.times[index - 1]! <= time);

        return;
    }

    while (hits.head < hits.times.length && now - hits.times[hits.head]! >= window) hits.head++;

    if (hits.head >= 64 && hits.head * 2 >= hits.times.length) {
        hits.times = hits.times.slice(hits.head);
        hits.head = 0;
    }
}

/**
 * Adds a request time to a key.
 *
 * @param hits - Request times of one key, changed in place
 * @param now - Current time in milliseconds
 */
function record(hits: Hits, now: number): void {
    if (hits.sorted && hits.times.length > hits.head && now < hits.times[hits.times.length - 1]!) hits.sorted = false;
    hits.times.push(now);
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
 * Gives the start of the fixed window a time falls in, the windows being the multiples of their length.
 *
 * @param now - Current time in milliseconds
 * @param window - Length of the window in milliseconds
 * @returns The latest multiple of the window that is not after the time
 */
function align(now: number, window: number): number {
    return Math.floor(now / window) * window;
}

/**
 * Builds the answer of a fixed window from what it holds.
 *
 * @param count - Requests counted in the window so far
 * @param limit - Cap of the window for this call
 * @param end - Time at which the window ends, in milliseconds
 * @param now - Current time in milliseconds
 * @returns Let through with what is left, or refused with the wait, and the end of the window in epoch seconds
 */
function judge(count: number, limit: number, end: number, now: number): FixedDecision {
    const wait = Math.max(1, Math.ceil((end - now) / 1000));
    const resetAt = Math.ceil(end / 1000);

    if (count >= limit) return { ok: false, limit, remaining: 0, retryAfter: wait, resetAt };

    return { ok: true, limit, remaining: limit - count - 1, reset: wait, resetAt };
}

/**
 * Drops the keys whose window ended, so that the map does not grow without bound.
 *
 * @param slots - Count and start of the window per key, pruned in place
 * @param now - Current time in milliseconds
 * @param window - Length of the window in milliseconds
 */
function expire(slots: Map<string, Slot>, now: number, window: number): void {
    for (const [key, slot] of slots) {
        if (slot.start + window <= now) slots.delete(key);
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
                return {
                    ok: false,
                    scope: 'global',
                    limit: global,
                    retryAfter: seconds(windowEnd - now, window),
                    resetAt: Math.ceil(windowEnd / 1000),
                };
            }

            const stored = hits.get(key);

            // Without countRefused a refusal leaves the key as it was, and a copy keeps what advance moves
            const entry = stored && !countRefused ? { ...stored } : (stored ?? { times: [], head: 0, sorted: true });
            advance(entry, now, window);

            const count = entry.times.length - entry.head;
            if (count >= limit) {
                if (countRefused) {
                    record(entry, now);
                    hits.set(key, entry);
                }

                // A refused request that counts is in the window too, so one more time has to leave
                const leaving = entry.times[entry.head + count - limit + (countRefused ? 1 : 0)]!;

                return {
                    ok: false,
                    scope: 'client',
                    limit,
                    retryAfter: seconds(leaving + window - now, window),
                    resetAt: Math.ceil((leaving + window) / 1000),
                };
            }

            record(entry, now);
            hits.set(key, entry);
            requests++;

            const oldest = entry.times[entry.head]!;

            return {
                ok: true,
                limit,
                remaining: limit - count - 1,
                reset: seconds(oldest + window - now, window),
                resetAt: Math.ceil((oldest + window) / 1000),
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

/**
 * Creates a quota, which caps each key over a fixed window aligned on the clock: the windows start at the multiples
 * of the window since the epoch, so an hour is the calendar hour in UTC, the same for every key and every process.
 * The caller gives the clock, so nothing here reads time or runs a timer. A decision can be taken without counting
 * (peek) and the request counted afterwards (commit), which is what a request that has to pass several limiters
 * needs: it only counts in the ones whose turn it reached. Idle keys are swept by the calls themselves, once per
 * window, or by a call to sweep. With countRefused, a request that the cap refuses counts as well, so the count of
 * a window is the number of requests the key made in it; otherwise a refused request counts nowhere. The clock is
 * expected not to go back; if it does, a key already counted in a later window stays in that window until the clock
 * catches up, so that a jump back never gives it a new quota.
 *
 * @param options - Window, per-key cap and whether the refused requests of a key count
 * @returns A quota whose counters belong to it alone
 * @throws RangeError when the window or the cap is not an integer of 1 or more, or countRefused is not a boolean
 */
export function createQuota(options: QuotaOptions): Quota {
    const { window, limit: cap, countRefused = false } = options;
    assertCap(window, 'window');
    assertCap(cap, 'limit');
    assertFlag(countRefused, 'countRefused');

    const slots = new Map<string, Slot>();
    let sweptStart: number | null = null;

    /**
     * Gives the start of the window of a time and, at the first call of a window, frees the keys of the ones before.
     */
    const open = (now: number): number => {
        assertTime(now);
        const start = align(now, window);

        if (start !== sweptStart) {
            if (sweptStart !== null) expire(slots, now, window);
            sweptStart = start;
        }

        return start;
    };

    /**
     * Gives the start of the window a key is counted in: the one of the clock, unless the key was already counted in a
     * later one because the clock went back, in which case it stays in that one so that its count is not lost.
     */
    const locate = (key: string, now: number): number => {
        const start = open(now);
        const slot = slots.get(key);

        return slot && slot.start > start ? slot.start : start;
    };

    /**
     * Counts the requests of a key in the window that starts at start.
     */
    const counted = (key: string, start: number): number => {
        const slot = slots.get(key);

        return slot?.start === start ? slot.count : 0;
    };

    /**
     * Adds one request to the window of a key.
     */
    const add = (key: string, start: number): void => {
        const slot = slots.get(key);

        if (slot?.start === start) slot.count++;
        else slots.set(key, { start, count: 1 });
    };

    const peek = (key: string, now: number, limit = cap): FixedDecision => {
        assertCap(limit, 'limit');
        const start = locate(key, now);

        return judge(counted(key, start), limit, start + window, now);
    };

    return {
        peek,

        check(key, now, limit = cap): FixedDecision {
            const decision = peek(key, now, limit);
            if (decision.ok || countRefused) add(key, locate(key, now));

            return decision;
        },

        commit(key, now): void {
            add(key, locate(key, now));
        },

        used(key, now): number {
            return counted(key, locate(key, now));
        },

        sweep(now): void {
            assertTime(now);
            expire(slots, now, window);
        },

        get size(): number {
            return slots.size;
        },
    };
}

/**
 * Creates a counter, which caps all the requests together over a fixed window that is not aligned on the clock: it
 * opens at the time given as start or, without one, at the first call, and again at the first call after it ended.
 * It decides without counting (peek) and counts afterwards (commit), so that a global budget is only used by the
 * requests that every other limiter let through, and the cap can be given for each call, for a budget that depends
 * on the plan of the request. The caller gives the clock, so nothing here reads time or runs a timer. A peek, like any
 * other call, opens the next window when the current one ended, so the window starts at the first call after the
 * end, whether or not that request is then counted.
 *
 * @param options - Window, cap and optional time at which the first window opens
 * @returns A counter whose count belongs to it alone
 * @throws RangeError when the window or the cap is not an integer of 1 or more, or start is not a finite number
 */
export function createCounter(options: CounterOptions): Counter {
    const { window, limit: cap, start } = options;
    assertCap(window, 'window');
    assertCap(cap, 'limit');
    if (start !== undefined) assertTime(start, 'start');

    let opened = start ?? null;
    let count = 0;

    /**
     * Opens a new window when the current one ended, or when none was open yet.
     */
    const roll = (now: number): number => {
        assertTime(now);

        if (opened === null || now >= opened + window) {
            opened = now;
            count = 0;
        }

        return opened + window;
    };

    const peek = (now: number, limit = cap): FixedDecision => {
        assertCap(limit, 'limit');
        const end = roll(now);

        return judge(count, limit, end, now);
    };

    return {
        peek,

        check(now, limit = cap): FixedDecision {
            const decision = peek(now, limit);
            if (decision.ok) count++;

            return decision;
        },

        commit(now): void {
            roll(now);
            count++;
        },

        used(now): number {
            roll(now);

            return count;
        },
    };
}
