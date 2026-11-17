import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { createLimiter } from '../dist/limiter.js';
import { pick, seeded } from './random.mjs';

const WINDOW = 10_000;

describe('resetAt', () => {
    test('tell when the oldest request of the key leaves the window, in epoch seconds', () => {
        const limiter = createLimiter({ window: WINDOW, client: 2 });

        assert.equal(limiter.check('a', 1_000_000).resetAt, 1010);
        assert.equal(limiter.check('a', 1_004_000).resetAt, 1010);
        assert.equal(limiter.check('a', 1_005_000).resetAt, 1010);
    });

    test('round the end of the window up to the next second', () => {
        const limiter = createLimiter({ window: WINDOW, client: 1 });

        assert.equal(limiter.check('a', 1_000_001).resetAt, 1011);
        assert.equal(limiter.check('a', 1_000_002).resetAt, 1011);
    });

    test('move on when the oldest request leaves the window', () => {
        const limiter = createLimiter({ window: WINDOW, client: 2 });
        limiter.check('a', 0);
        limiter.check('a', 4000);

        assert.equal(limiter.check('a', 10_000).resetAt, 14);
    });

    test('give the end of the window of the client that refuses', () => {
        const limiter = createLimiter({ window: WINDOW, client: 1 });
        limiter.check('a', 2_000_000);
        const refused = limiter.check('a', 2_003_000);

        assert.equal(refused.scope, 'client');
        assert.equal(refused.resetAt, 2010);
    });

    test('give the end of the window that counts the refused requests when they count', () => {
        const limiter = createLimiter({ window: WINDOW, client: 1, countRefused: true });
        limiter.check('a', 0);
        limiter.check('a', 4000);

        assert.equal(limiter.check('a', 5000).resetAt, 15);
    });

    test('give the end of the global window that refuses', () => {
        const limiter = createLimiter({ window: WINDOW, client: 5, global: 1 });
        limiter.check('a', 3_000_000);
        const refused = limiter.check('b', 3_004_500);

        assert.equal(refused.scope, 'global');
        assert.equal(refused.retryAfter, 6);
        assert.equal(refused.resetAt, 3010);
    });

    test('use the cap of the call and tell the same end as the wait', () => {
        const limiter = createLimiter({ window: WINDOW, client: 10 });
        limiter.check('a', 0);
        const refused = limiter.check('a', 1500, 1);

        assert.equal(refused.limit, 1);
        assert.equal(refused.retryAfter, 9);
        assert.equal(refused.resetAt, 10);
    });

    test('let a refused client through at the time given, whatever the sequence', () => {
        for (let seed = 1; seed <= 60; seed++) {
            const random = seeded(seed);
            const requests = [];
            let time = 1_700_000_000_000 + pick(random, 1000);

            for (let index = 0; index < 40; index++) {
                time += pick(random, 3) === 0 ? 0 : pick(random, 4000);
                requests.push([`key-${pick(random, 3)}`, time]);
            }

            const options = { window: WINDOW, client: 3, global: 6, countRefused: seed % 2 === 0 };
            const limiter = createLimiter(options);

            requests.forEach(([key, now], index) => {
                const answer = limiter.check(key, now);

                // The answer says when the request would pass, so it has to pass there on a copy that saw the same
                const replay = createLimiter(options);
                for (const [past, before] of requests.slice(0, index)) replay.check(past, before);

                assert.ok(answer.resetAt * 1000 >= now, `seed ${seed}, ${index}: ${answer.resetAt} is in the past`);

                // A global refusal tells when the global window ends, after which the key may still be refused
                if (!answer.ok && answer.scope === 'client') {
                    assert.equal(replay.check(key, answer.resetAt * 1000).ok, true, `seed ${seed}, ${index}`);
                }
            });
        }
    });
});
