import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { createCounter } from '../dist/limiter.js';
import { pick, seeded } from './random.mjs';

const WINDOW = 3_600_000;

/**
 * Makes a counter over the hour.
 *
 * @param limit - Cap of the window
 * @param start - Time at which the first window opens, the first call when omitted
 * @returns The counter
 */
const make = (limit, start) => createCounter({ window: WINDOW, limit, start });

describe('options', () => {
    test('refuse a window or a cap that is not an integer of 1 or more', () => {
        for (const bad of [0, -1, 1.5, NaN, Infinity, '10', null, 1e308, 2 ** 53]) {
            assert.throws(() => createCounter({ window: bad, limit: 1 }), RangeError, `window ${bad}`);
            assert.throws(() => createCounter({ window: 1, limit: bad }), RangeError, `limit ${bad}`);
            assert.throws(() => make(1).check(0, bad), RangeError, `check ${bad}`);
            assert.throws(() => make(1).peek(0, bad), RangeError, `peek ${bad}`);
        }
    });

    test('refuse a start that is not finite, and name it', () => {
        for (const bad of [NaN, Infinity, -Infinity, '0', null]) {
            assert.throws(() => make(1, bad), /start must be/, String(bad));
        }
        assert.doesNotThrow(() => make(1, 0));
        assert.doesNotThrow(() => make(1, undefined));
    });

    test('refuse a time that is not finite, in every method', () => {
        const counter = make(1);

        for (const bad of [NaN, Infinity, -Infinity, undefined]) {
            for (const method of ['check', 'peek', 'commit', 'used']) {
                assert.throws(() => counter[method](bad), /now must be/, `${method} ${bad}`);
            }
        }
        assert.equal(counter.check(0).ok, true);
    });
});

describe('window', () => {
    test('open at the first call, not at the creation', () => {
        const counter = make(1);

        assert.deepEqual(counter.check(5000), { ok: true, limit: 1, remaining: 0, reset: 3600, resetAt: 3605 });
        assert.deepEqual(counter.check(5001), { ok: false, limit: 1, remaining: 0, retryAfter: 3600, resetAt: 3605 });
    });

    test('open at the start when one is given, even if the first call comes later', () => {
        const counter = make(1, 1000);

        assert.deepEqual(counter.check(61_000), { ok: true, limit: 1, remaining: 0, reset: 3540, resetAt: 3601 });
        assert.deepEqual(counter.check(61_001), { ok: false, limit: 1, remaining: 0, retryAfter: 3540, resetAt: 3601 });
        assert.equal(counter.check(1000 + WINDOW - 1).ok, false);
        assert.equal(counter.check(1000 + WINDOW).ok, true);
    });

    test('open again at the first call after the end, and not at the end', () => {
        const counter = make(1, 0);
        counter.check(1);

        assert.deepEqual(counter.check(WINDOW + 90_000), {
            ok: true,
            limit: 1,
            remaining: 0,
            reset: 3600,
            resetAt: 3690 + 3600,
        });
        assert.equal(counter.check(WINDOW + 90_001).ok, false);
        assert.equal(counter.check(2 * WINDOW + 89_999).ok, false);
        assert.equal(counter.check(2 * WINDOW + 90_000).ok, true);
    });

    test('start a new window on the very millisecond the old one ends', () => {
        const counter = make(1);
        counter.check(0);

        assert.equal(counter.check(WINDOW - 1).ok, false);
        assert.deepEqual(counter.check(WINDOW), { ok: true, limit: 1, remaining: 0, reset: 3600, resetAt: 7200 });
    });

    test('tell to wait at least a second and at most the window', () => {
        const counter = createCounter({ window: 1500, limit: 1 });
        counter.check(0);

        assert.equal(counter.check(1499).retryAfter, 1);
        assert.equal(counter.check(1).retryAfter, 2);
        assert.equal(counter.check(0).retryAfter, 2);
    });

    test('tell the real wait when the clock went back before the window, even if it is longer than the window', () => {
        const counter = createCounter({ window: 2500, limit: 1 });
        counter.check(50_000);

        assert.deepEqual(counter.check(0), { ok: false, limit: 1, remaining: 0, retryAfter: 53, resetAt: 53 });
    });

    test('tell the real wait before a start that is later than the call, so waiting for it is enough', () => {
        const counter = createCounter({ window: 1000, limit: 1, start: 10_000 });
        counter.commit(0);

        assert.deepEqual(counter.peek(0), { ok: false, limit: 1, remaining: 0, retryAfter: 11, resetAt: 11 });
        assert.equal(counter.peek(10_999).ok, false);
        assert.equal(counter.peek(11_000).ok, true);
    });

    test('work with a window of one millisecond', () => {
        const counter = createCounter({ window: 1, limit: 1 });

        assert.equal(counter.check(0).ok, true);
        assert.equal(counter.check(0).ok, false);
        assert.equal(counter.check(1).ok, true);
    });
});

describe('peek and commit', () => {
    test('decide without counting, however many times it is asked', () => {
        const counter = make(2, 0);
        const first = counter.peek(10);

        for (let index = 0; index < 10; index++) assert.deepEqual(counter.peek(10), first);
        assert.equal(counter.used(10), 0);
        assert.deepEqual(first, { ok: true, limit: 2, remaining: 1, reset: 3600, resetAt: 3600 });
    });

    test('count one request for each commit, so the next peek sees it', () => {
        const counter = make(2, 0);
        counter.commit(1);

        assert.equal(counter.peek(2).remaining, 0);
        counter.commit(2);
        assert.equal(counter.used(3), 2);
        assert.equal(counter.peek(3).ok, false);
    });

    test('count in the window of the commit, which opens a new one when the old one ended', () => {
        const counter = make(2, 0);
        counter.commit(1);
        counter.commit(WINDOW + 5);

        assert.equal(counter.used(WINDOW + 6), 1);
        assert.deepEqual(counter.peek(WINDOW + 6), {
            ok: true,
            limit: 2,
            remaining: 0,
            reset: 3600,
            resetAt: 3600 + 3600 + 1,
        });
    });

    test('decide on the new window and not on the old count when it peeks after the end', () => {
        const counter = make(1, 0);
        counter.commit(1);

        assert.equal(counter.peek(2).ok, false);
        assert.equal(counter.peek(WINDOW).ok, true);
        assert.equal(counter.used(WINDOW), 0);
    });

    test('let a commit go past the cap, as the caller decides', () => {
        const counter = make(1, 0);
        counter.commit(1);
        counter.commit(2);

        assert.equal(counter.used(3), 2);
        assert.equal(counter.peek(3).ok, false);
    });

    test('give the answer a check gives, as if the request were counted', () => {
        for (let seed = 1; seed <= 10; seed++) {
            const random = seeded(seed);
            const checked = make(25);
            const peeked = make(25);

            for (let index = 0, time = 0; index < 300; index++) {
                time += pick(random, WINDOW / 30);
                const decision = peeked.peek(time);
                if (decision.ok) peeked.commit(time);

                assert.deepEqual(decision, checked.check(time), `seed ${seed}, request ${index}`);
            }
        }
    });
});

describe('refused requests', () => {
    test('count nowhere, so the count stays at the cap', () => {
        const counter = make(3);
        for (let index = 0; index < 100; index++) counter.check(index);

        assert.equal(counter.used(100), 3);
    });

    test('use the budget only once every other limiter let the request through', () => {
        const counter = make(2, 0);
        const decisions = [];

        for (const passes of [false, false, true, false, true, true]) {
            const decision = counter.peek(5);
            if (decision.ok && passes) counter.commit(5);
            decisions.push(decision.ok);
        }

        assert.deepEqual(decisions, [true, true, true, true, true, false]);
        assert.equal(counter.used(5), 2);
    });
});

describe('per-call limit', () => {
    test('replace the cap of the options for that call and report it', () => {
        const counter = make(10, 0);
        counter.commit(1);
        counter.commit(1);

        assert.deepEqual(counter.peek(2, 2), { ok: false, limit: 2, remaining: 0, retryAfter: 3600, resetAt: 3600 });
        assert.deepEqual(counter.peek(2, 5), { ok: true, limit: 5, remaining: 2, reset: 3600, resetAt: 3600 });
        assert.equal(counter.check(2, 3).remaining, 0);
    });

    test('judge each call against its own cap, whatever the caps of the calls before', () => {
        const counter = make(2, 0);
        const answers = [2, 5, 2, 7, 3].map((limit) => counter.check(1, limit).ok);

        assert.deepEqual(answers, [true, true, false, true, false]);
        assert.equal(counter.used(1), 3);
        assert.equal(counter.check(1, 4).ok, true);
    });
});

describe('independence', () => {
    test('share no count between two counters', () => {
        const first = make(1);
        const second = make(1);

        assert.equal(first.check(0).ok, true);
        assert.equal(first.check(1).ok, false);
        assert.equal(second.check(1).ok, true);
    });

    test('answer the same for the same sequence', () => {
        const run = () => {
            const counter = make(3, 100);
            return [100, 101, 102, 103, 100 + WINDOW, 100 + WINDOW + 1].map((time) => counter.check(time));
        };

        assert.deepEqual(run(), run());
    });
});
