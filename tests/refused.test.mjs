import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { createLimiter } from '../dist/limiter.js';
import { plain } from './plain.mjs';
import { pick, seeded } from './random.mjs';

const WINDOW = 10_000;

/**
 * Makes a limiter over the window of the tests, whose refused requests count.
 *
 * @param client - Per-key cap
 * @param countRefused - Whether the requests the key's cap refuses count, which is the point of this file
 * @returns The limiter
 */
const make = (client, countRefused = true) => createLimiter({ window: WINDOW, client, countRefused });

/**
 * Decides requests the slow and plain way, with a filter over every time the key ever made, to tell what the
 * limiter must answer.
 *
 * @param client - Per-key cap
 * @param countRefused - Whether the refused requests count
 * @returns A function that takes a key, a time and a limit, and answers whether the request passes
 */
function model(client, countRefused) {
    const times = new Map();

    return (key, now, limit = client) => {
        const recent = (times.get(key) ?? []).filter((time) => now - time < WINDOW);
        const ok = recent.length < limit;
        if (ok || countRefused) recent.push(now);
        times.set(key, recent);

        return ok;
    };
}

describe('caps', () => {
    test('refuse a cap that a number cannot hold exactly', () => {
        for (const bad of [1e308, 2 ** 53, Number.MAX_VALUE]) {
            assert.throws(() => createLimiter({ window: bad, client: 1 }), /window must be/, `window ${bad}`);
            assert.throws(() => createLimiter({ window: 1, client: bad }), /client must be/, `client ${bad}`);
            assert.throws(
                () => createLimiter({ window: 1, client: 1, global: bad }),
                /global must be/,
                `global ${bad}`,
            );
            assert.throws(() => createLimiter({ window: 1, client: 1 }).check('a', 0, bad), /limit must be/, `${bad}`);
        }
        assert.doesNotThrow(() => createLimiter({ window: 1, client: Number.MAX_SAFE_INTEGER }));
    });
});

describe('countRefused option', () => {
    test('refuse a value that is not a boolean', () => {
        for (const bad of [1, 0, 'true', null, {}]) {
            assert.throws(() => createLimiter({ window: 1, client: 1, countRefused: bad }), /countRefused must be/);
        }
        assert.doesNotThrow(() => createLimiter({ window: 1, client: 1, countRefused: undefined }));
    });

    test('leave the refused requests out of the window by default, as before', () => {
        const limiter = createLimiter({ window: WINDOW, client: 1 });
        limiter.check('a', 0);
        for (let time = 1; time < WINDOW; time += 500) limiter.check('a', time);

        assert.equal(limiter.check('a', WINDOW).ok, true);
    });

    test('count the refused requests of a key, so that asking again extends the refusal', () => {
        const limiter = make(2);

        assert.equal(limiter.check('a', 0).ok, true);
        assert.equal(limiter.check('a', 1000).ok, true);
        assert.equal(limiter.check('a', 2000).ok, false);
        assert.equal(limiter.check('a', 10_000).ok, false);
        assert.equal(limiter.check('a', 11_000).ok, false);
        assert.equal(limiter.check('a', 12_000).ok, false);

        const quiet = make(2);
        for (const time of [0, 1000, 2000]) quiet.check('a', time);
        assert.equal(quiet.check('a', 11_000).ok, true);
    });

    test('count a request in the window of its key only once the key is reached', () => {
        const limiter = make(1, true);
        limiter.check('a', 0);

        assert.equal(limiter.check('b', 1).ok, true);
        assert.equal(limiter.check('b', 2).ok, false);
        assert.equal(limiter.check('a', 3).ok, false);
        assert.equal(limiter.check('c', 4).ok, true);
    });

    test('tell the key to wait until the refused request itself has left the window', () => {
        const limiter = make(2);
        limiter.check('a', 0);
        limiter.check('a', 1000);

        assert.deepEqual(plain(limiter.check('a', 2000)), { ok: false, scope: 'client', limit: 2, retryAfter: 9 });
        assert.equal(limiter.check('a', 11_000).ok, true);
    });

    test('tell a key of a cap of one to wait for a whole window after each refusal', () => {
        const limiter = make(1);
        limiter.check('a', 0);

        assert.deepEqual(plain(limiter.check('a', 4000)), { ok: false, scope: 'client', limit: 1, retryAfter: 10 });
        assert.deepEqual(plain(limiter.check('a', 5000)), { ok: false, scope: 'client', limit: 1, retryAfter: 10 });
        assert.equal(limiter.check('a', 15_000).ok, true);
    });

    test('let a key through when it waits for its retryAfter, whatever the sequence before', () => {
        for (let seed = 1; seed <= 40; seed++) {
            const random = seeded(seed);
            const client = 1 + pick(random, 4);
            const requests = [];
            for (let index = 0, time = 0; index < 30; index++) {
                time += pick(random, 3000);
                requests.push([`k${pick(random, 2)}`, time]);
            }

            for (let end = 1; end <= requests.length; end++) {
                const limiter = make(client);
                let last;
                for (const [key, time] of requests.slice(0, end)) last = limiter.check(key, time);
                if (last.ok) continue;

                const [key, time] = requests[end - 1];
                assert.equal(
                    limiter.check(key, time + last.retryAfter * 1000).ok,
                    true,
                    `seed ${seed}, request ${end}`,
                );
            }
        }
    });

    test('keep one time for each request of a flooded key, and still answer in one step', () => {
        const limiter = make(10);
        let passed = 0;
        for (let index = 0; index < 300_000; index++) {
            if (limiter.check('flood', Math.floor(index / 100)).ok) passed++;
        }

        assert.equal(passed, 10);
        assert.equal(limiter.check('flood', 2999 + WINDOW - 1).ok, false);
        assert.equal(limiter.check('flood', 2999 + WINDOW).ok, true);
    });

    test('decide like a filter over every request, with a per-call limit and two caps in turn', () => {
        for (const countRefused of [true, false]) {
            for (let seed = 1; seed <= 25; seed++) {
                const random = seeded(seed * 7 + (countRefused ? 1 : 0));
                const limiter = make(3, countRefused);
                const expected = model(3, countRefused);

                for (let index = 0, time = 0; index < 400; index++) {
                    time += pick(random, 2500);
                    const key = `k${pick(random, 3)}`;
                    const limit = pick(random, 4) === 0 ? 1 + pick(random, 6) : undefined;

                    assert.equal(limiter.check(key, time, limit).ok, expected(key, time, limit), `seed ${seed}`);
                }
            }
        }
    });
});

describe('sweep method', () => {
    test('free the keys that left the window without a check', () => {
        const limiter = make(5);
        for (let index = 0; index < 100; index++) limiter.check(`idle${index}`, 0);
        limiter.check('busy', WINDOW - 1);

        assert.equal(limiter.size, 101);
        limiter.sweep(WINDOW);
        assert.equal(limiter.size, 1);
    });

    test('change no decision', () => {
        const swept = make(2);
        const plain = make(2);

        for (const time of [0, 3000, 6000, 9000, 12_000, 15_000, 21_000]) {
            swept.sweep(time);

            assert.deepEqual(swept.check('a', time), plain.check('a', time), `at ${time}`);
        }
    });

    test('refuse a time that is not finite', () => {
        for (const bad of [NaN, Infinity, undefined]) assert.throws(() => make(1).sweep(bad), /now must be/);
    });

    test('keep a key whose only requests are refused ones that count', () => {
        const limiter = make(1);
        limiter.check('a', 0);
        limiter.check('a', 9000);
        limiter.sweep(WINDOW);

        assert.equal(limiter.size, 1);
        assert.equal(limiter.check('a', WINDOW).ok, false);
    });
});

describe('many clients', () => {
    test('count each of 200000 keys on its own, and forget them all once the window ended', () => {
        const limiter = createLimiter({ window: WINDOW, client: 2 });

        for (let index = 0; index < 200_000; index++) {
            assert.equal(limiter.check(`client-${index}`, index % 5000).ok, true);
        }
        assert.equal(limiter.size, 200_000);
        assert.equal(limiter.check('client-0', 1).ok, true);
        assert.equal(limiter.check('client-0', 2).ok, false);

        assert.equal(limiter.check('late', 10_000 + 4999 + WINDOW).ok, true);
        assert.equal(limiter.size, 1);
    });

    test('hold one entry for each key whatever the number of requests a key makes', () => {
        const limiter = make(3);
        for (let index = 0; index < 50_000; index++) limiter.check(`client-${index % 50}`, index % 100);

        assert.equal(limiter.size, 50);
    });
});

describe('times before the epoch', () => {
    test('roll the global window and sweep the idle keys on negative times', () => {
        const limiter = createLimiter({ window: WINDOW, client: 5, global: 1 });

        assert.equal(limiter.check('a', -50_000).ok, true);
        assert.deepEqual(plain(limiter.check('b', -49_999)), { ok: false, scope: 'global', limit: 1, retryAfter: 10 });
        assert.equal(limiter.check('b', -40_000).ok, true);
        assert.equal(limiter.size, 1);
        assert.equal(limiter.check('c', -20_000).ok, true);
        assert.equal(limiter.size, 1);
    });

    test('sweep the idle keys of a limiter without a global cap on negative times', () => {
        const limiter = make(5);
        for (let index = 0; index < 10; index++) limiter.check(`idle${index}`, -30_000);
        limiter.check('busy', -25_000);

        assert.equal(limiter.size, 11);
        limiter.check('busy', -20_000);
        assert.equal(limiter.size, 1);
    });
});
