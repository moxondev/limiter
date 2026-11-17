import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { createQuota } from '../dist/limiter.js';
import { pick, seeded } from './random.mjs';

const HOUR = 3_600_000;

// 10:15:00 UTC, so the hour ends 45 minutes later
const START = Date.UTC(2026, 0, 1, 10, 15, 0);
const NEXT_HOUR = Date.UTC(2026, 0, 1, 11) / 1000;

/**
 * Makes a quota over the hour.
 *
 * @param limit - Per-key cap
 * @param countRefused - Whether the refused requests count
 * @returns The quota
 */
const make = (limit, countRefused) => createQuota({ window: HOUR, limit, countRefused });

describe('options', () => {
    test('refuse a window or a cap that is not an integer of 1 or more', () => {
        for (const bad of [0, -1, 1.5, NaN, Infinity, '10', null, 1e308, 2 ** 53]) {
            assert.throws(() => make(1).peek('a', 0, bad), /limit must be/, `peek message ${bad}`);
            assert.throws(() => make(1).check('a', 0, bad), /limit must be/, `check message ${bad}`);
            assert.throws(() => createQuota({ window: bad, limit: 1 }), RangeError, `window ${bad}`);
            assert.throws(() => createQuota({ window: 1, limit: bad }), RangeError, `limit ${bad}`);
            assert.throws(() => make(1).check('a', 0, bad), RangeError, `check ${bad}`);
            assert.throws(() => make(1).peek('a', 0, bad), RangeError, `peek ${bad}`);
        }
    });

    test('name the option in the message', () => {
        assert.throws(() => createQuota({ window: 0, limit: 1 }), /window must be/);
        assert.throws(() => createQuota({ window: 1, limit: 0 }), /limit must be/);
        assert.throws(() => createQuota({ window: 1, limit: 1, countRefused: 'yes' }), /countRefused must be/);
    });

    test('refuse a time that is not finite, in every method', () => {
        const quota = make(1);

        for (const bad of [NaN, Infinity, -Infinity, undefined]) {
            for (const method of ['check', 'peek', 'commit', 'used', 'sweep']) {
                assert.throws(() => quota[method]('a', bad), /now must be/, `${method} ${bad}`);
            }
        }
        assert.throws(() => quota.sweep(NaN), /now must be/);
        assert.equal(quota.check('a', START).ok, true);
    });
});

describe('fixed hour', () => {
    test('give the end of the hour in whole seconds and in epoch seconds', () => {
        assert.deepEqual(make(3).check('a', START), {
            ok: true,
            limit: 3,
            remaining: 2,
            reset: 2700,
            resetAt: NEXT_HOUR,
        });
    });

    test('count down to the cap, then refuse until the next full hour', () => {
        const quota = make(2);

        assert.equal(quota.check('a', START).remaining, 1);
        assert.equal(quota.check('a', START + 1000).remaining, 0);
        assert.deepEqual(quota.check('a', START + 2000), {
            ok: false,
            limit: 2,
            remaining: 0,
            retryAfter: 2698,
            resetAt: NEXT_HOUR,
        });
    });

    test('open every key at the same instant, whatever its first request', () => {
        const quota = make(1);
        quota.check('early', Date.UTC(2026, 0, 1, 10, 0, 1));
        quota.check('late', Date.UTC(2026, 0, 1, 10, 59, 59));

        assert.equal(quota.check('early', Date.UTC(2026, 0, 1, 10, 59, 59, 999)).ok, false);
        assert.equal(quota.check('late', Date.UTC(2026, 0, 1, 10, 59, 59, 999)).ok, false);
        assert.equal(quota.check('early', Date.UTC(2026, 0, 1, 11)).ok, true);
        assert.equal(quota.check('late', Date.UTC(2026, 0, 1, 11)).ok, true);
    });

    test('end the hour on the last millisecond, with a wait of one second', () => {
        const quota = make(1);
        const last = Date.UTC(2026, 0, 1, 10, 59, 59, 999);
        quota.check('a', START);

        assert.deepEqual(quota.check('a', last), {
            ok: false,
            limit: 1,
            remaining: 0,
            retryAfter: 1,
            resetAt: NEXT_HOUR,
        });
    });

    test('start the next hour on the full hour, whose end is a whole hour away', () => {
        const quota = make(1);
        quota.check('a', START);

        assert.deepEqual(quota.check('a', NEXT_HOUR * 1000), {
            ok: true,
            limit: 1,
            remaining: 0,
            reset: 3600,
            resetAt: NEXT_HOUR + 3600,
        });
        assert.equal(quota.check('a', NEXT_HOUR * 1000).ok, false);
    });

    test('answer a request on the very first instant of the epoch', () => {
        assert.deepEqual(make(1).check('a', 0), { ok: true, limit: 1, remaining: 0, reset: 3600, resetAt: 3600 });
    });

    test('align on the multiples of a window that is not a whole number of seconds', () => {
        const quota = createQuota({ window: 1500, limit: 1 });

        assert.deepEqual(quota.check('a', 1700), { ok: true, limit: 1, remaining: 0, reset: 2, resetAt: 3 });
        assert.deepEqual(quota.check('a', 2999), { ok: false, limit: 1, remaining: 0, retryAfter: 1, resetAt: 3 });
        assert.equal(quota.check('a', 3000).ok, true);
    });

    test('work with a window of one millisecond', () => {
        const quota = createQuota({ window: 1, limit: 1 });

        assert.deepEqual(quota.check('a', 5), { ok: true, limit: 1, remaining: 0, reset: 1, resetAt: 1 });
        assert.equal(quota.check('a', 5).ok, false);
        assert.equal(quota.check('a', 6).ok, true);
    });

    test('align a fractional time on the whole window it falls in', () => {
        const quota = make(1);

        assert.equal(quota.check('a', HOUR - 0.5).ok, true);
        assert.equal(quota.check('a', HOUR - 0.25).ok, false);
        assert.equal(quota.check('a', HOUR).ok, true);
    });

    test('count the requests of one instant, however many', () => {
        const quota = make(4);
        const remaining = Array.from({ length: 6 }, () => quota.check('a', START)).map((answer) => answer.remaining);

        assert.deepEqual(remaining, [3, 2, 1, 0, 0, 0]);
        assert.equal(quota.used('a', START), 4);
    });

    test('tell the same answer at the same time for the same sequence', () => {
        const run = () => {
            const quota = make(2);
            return [0, 1, 2, HOUR - 1, HOUR, HOUR + 1].map((time, index) => quota.check(`k${index % 2}`, START + time));
        };

        assert.deepEqual(run(), run());
    });
});

describe('per-call limit', () => {
    test('replace the cap of the options for that call and report it', () => {
        const quota = make(5);

        assert.deepEqual(quota.check('a', START, 1), {
            ok: true,
            limit: 1,
            remaining: 0,
            reset: 2700,
            resetAt: NEXT_HOUR,
        });
        assert.equal(quota.check('a', START, 1).ok, false);
        assert.equal(quota.check('a', START, 3).ok, true);
        assert.equal(quota.check('a', START, 3).ok, true);
        assert.equal(quota.check('a', START, 3).ok, false);
    });

    test('count the requests of every plan together', () => {
        const quota = make(10);
        for (let index = 0; index < 4; index++) quota.check('a', START);

        assert.equal(quota.check('a', START, 4).ok, false);
        assert.equal(quota.check('a', START, 5).remaining, 0);
    });

    test('report no more than zero left when the limit fell below the count', () => {
        const quota = make(10, true);
        for (let index = 0; index < 6; index++) quota.check('a', START);

        assert.equal(quota.peek('a', START, 2).remaining, 0);
        assert.equal(quota.peek('a', START, 2).ok, false);
    });
});

describe('refused requests', () => {
    test('count nowhere by default, so the key stays at its cap', () => {
        const quota = make(2);
        for (let index = 0; index < 50; index++) quota.check('a', START + index);

        assert.equal(quota.used('a', START), 2);
        assert.equal(quota.check('a', START, 3).ok, true);
    });

    test('count when countRefused is on, so a plan raised later still sees them', () => {
        const quota = make(2, true);
        for (let index = 0; index < 5; index++) quota.check('a', START + index);

        assert.equal(quota.used('a', START), 5);
        assert.deepEqual(quota.check('a', START, 7), {
            ok: true,
            limit: 7,
            remaining: 1,
            reset: 2700,
            resetAt: NEXT_HOUR,
        });
    });

    test('count the refused requests of a key only', () => {
        const quota = make(1, true);
        quota.check('a', START);
        quota.check('a', START);

        assert.equal(quota.used('a', START), 2);
        assert.equal(quota.used('b', START), 0);
        assert.equal(quota.size, 1);
    });

    test('start the next hour from zero, refused requests or not', () => {
        for (const countRefused of [false, true]) {
            const quota = make(1, countRefused);
            for (let index = 0; index < 5; index++) quota.check('a', START);

            assert.equal(quota.check('a', NEXT_HOUR * 1000).remaining, 0, String(countRefused));
            assert.equal(quota.used('a', NEXT_HOUR * 1000), 1);
        }
    });
});

describe('peek and commit', () => {
    test('decide without counting, however many times it is asked', () => {
        const quota = make(1);
        const first = quota.peek('a', START);

        for (let index = 0; index < 10; index++) assert.deepEqual(quota.peek('a', START), first);
        assert.equal(quota.used('a', START), 0);
        assert.equal(quota.size, 0);
    });

    test('give the answer a check gives, as if the request were counted', () => {
        for (let seed = 1; seed <= 10; seed++) {
            const random = seeded(seed);
            const checked = make(4, seed % 2 === 0);
            const peeked = make(4, seed % 2 === 0);

            for (let index = 0, time = START; index < 200; index++) {
                time += pick(random, HOUR / 40);
                const key = `k${pick(random, 3)}`;
                const decision = peeked.peek(key, time);
                if (decision.ok || seed % 2 === 0) peeked.commit(key, time);

                assert.deepEqual(decision, checked.check(key, time), `seed ${seed}, request ${index}`);
            }
        }
    });

    test('count one request for each commit, and let a commit go past the cap', () => {
        const quota = make(1);
        quota.commit('a', START);
        quota.commit('a', START);

        assert.equal(quota.used('a', START), 2);
        assert.deepEqual(quota.peek('a', START), {
            ok: false,
            limit: 1,
            remaining: 0,
            retryAfter: 2700,
            resetAt: NEXT_HOUR,
        });
    });

    test('count a commit in the hour it is made in', () => {
        const quota = make(3);
        quota.commit('a', START);

        assert.equal(quota.used('a', START), 1);
        assert.equal(quota.used('a', NEXT_HOUR * 1000), 0);
        quota.commit('a', NEXT_HOUR * 1000);
        assert.equal(quota.used('a', NEXT_HOUR * 1000), 1);
    });

    test('let a request pass one quota and be refused by the next, which then counts in the first only', () => {
        const client = make(2);
        const network = make(1);
        network.commit('net', START);

        const mine = client.check('a', START);
        const theirs = network.peek('net', START);

        assert.equal(mine.ok, true);
        assert.equal(theirs.ok, false);
        assert.equal(client.used('a', START), 1);
        assert.equal(network.used('net', START), 1);
    });
});

describe('keys', () => {
    test('treat the names of Object.prototype as plain keys', () => {
        const quota = make(1);

        for (const key of ['__proto__', 'constructor', 'prototype', 'toString', 'hasOwnProperty', '']) {
            assert.equal(quota.check(key, START).ok, true, `${key} first`);
            assert.equal(quota.check(key, START).ok, false, `${key} second`);
            assert.equal(quota.used(key, START), 1, `${key} used`);
        }
        assert.equal(Object.keys(Object.prototype).length, 0);
    });

    test('share no counter between two quotas', () => {
        const first = make(1);
        const second = make(1);

        assert.equal(first.check('a', START).ok, true);
        assert.equal(first.check('a', START).ok, false);
        assert.equal(second.check('a', START).ok, true);
    });
});

describe('sweep', () => {
    test('drop the keys of a past hour on the first call of the next one', () => {
        const quota = make(5);
        for (let index = 0; index < 100; index++) quota.check(`idle${index}`, START);

        assert.equal(quota.size, 100);
        quota.check('busy', NEXT_HOUR * 1000);
        assert.equal(quota.size, 1);
    });

    test('keep the keys of the current hour', () => {
        const quota = make(5);
        quota.check('a', START);
        quota.check('b', START + HOUR / 2 - 1);
        quota.sweep(START + 1000);

        assert.equal(quota.size, 2);
    });

    test('free the keys of a past hour without a check, and not before the hour ended', () => {
        const quota = make(5);
        quota.check('a', START);
        quota.sweep(NEXT_HOUR * 1000 - 1);
        assert.equal(quota.size, 1);

        quota.sweep(NEXT_HOUR * 1000);
        assert.equal(quota.size, 0);
    });

    test('change no decision', () => {
        const swept = make(2);
        const plain = make(2);

        for (const time of [0, HOUR / 3, HOUR / 2, HOUR, HOUR + 5, 2 * HOUR - 1, 2 * HOUR, 5 * HOUR]) {
            swept.sweep(time);

            assert.deepEqual(swept.check('a', time), plain.check('a', time), `at ${time}`);
        }
    });

    test('start a key again from nothing once its hour is gone', () => {
        const quota = make(1);
        quota.check('idle', START);

        assert.equal(quota.check('idle', START + 10 * HOUR).remaining, 0);
        assert.equal(quota.used('idle', START + 10 * HOUR), 1);
    });
});

describe('many clients', () => {
    test('count each of 200000 keys on its own, and hold none of them in the next hour', () => {
        const quota = make(2);

        for (let index = 0; index < 200_000; index++) assert.equal(quota.check(`client-${index}`, START).remaining, 1);
        assert.equal(quota.size, 200_000);
        assert.equal(quota.check('client-0', START).remaining, 0);
        assert.equal(quota.check('client-0', START).ok, false);

        assert.equal(quota.check('late', NEXT_HOUR * 1000).ok, true);
        assert.equal(quota.size, 1);
    });

    test('hold one entry for each key whatever the number of requests of a key', () => {
        const quota = make(3, true);
        for (let index = 0; index < 50_000; index++) quota.check(`client-${index % 50}`, START + (index % 1000));

        assert.equal(quota.size, 50);
        assert.equal(quota.used('client-0', START), 1000);
    });
});

describe('clock', () => {
    test('keep the count of a key when the clock goes back across a window, without throwing', () => {
        const quota = make(2);
        quota.check('a', START + 5 * HOUR);
        quota.check('a', START + 5 * HOUR);

        const back = quota.check('a', START + 5 * HOUR - 1);

        assert.equal(back.ok, false);
        assert.equal(back.resetAt, NEXT_HOUR + 5 * 3600);
        assert.equal(quota.peek('a', START).ok, false);
        assert.equal(quota.used('a', START), 2);
        assert.equal(quota.used('a', START + 6 * HOUR), 0);
    });

    test('count a request in the window of the key when the clock went back', () => {
        const quota = make(3);
        quota.check('a', START + 5 * HOUR);
        quota.commit('a', START);
        quota.check('a', START + 100);

        assert.equal(quota.used('a', START + 5 * HOUR), 3);
        assert.equal(quota.check('a', START).ok, false);
        assert.equal(quota.size, 1);
    });

    test('count a key in its own window when the clock goes back for another key only', () => {
        const quota = make(1);
        quota.check('a', START + 5 * HOUR);

        assert.equal(quota.check('b', START).ok, true);
        assert.equal(quota.check('b', START).ok, false);
    });

    test('tell the wait until the window of the key ends when the clock went back', () => {
        const quota = make(1);
        quota.check('a', START + 5 * HOUR);
        const answer = quota.check('a', START);

        assert.equal(answer.ok, false);
        assert.equal(answer.retryAfter, 5 * 3600 + 45 * 60);
        assert.equal(quota.check('a', START + 6 * HOUR).ok, true);
    });

    test('never wait more than the window nor less than a second', () => {
        for (const time of [0, 1, HOUR - 1, HOUR, 7 * HOUR + 123_456, 1e15]) {
            const quota = make(1);
            quota.check('a', time);
            const answer = quota.check('a', time);

            assert.ok(answer.retryAfter >= 1 && answer.retryAfter <= 3600, `${time}: ${answer.retryAfter}`);
        }
    });
});
