import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { createLimiter } from '../dist/limiter.js';
import { createLegacyLimiter } from './legacy.mjs';
import { plain } from './plain.mjs';
import { pick, seeded } from './random.mjs';

/**
 * Plays the same requests on the limiter of version 1.0.1 and on the current one, and compares every answer.
 *
 * @param options - Options both limiters are made from
 * @param requests - Requests to play, each a key, a time and an optional limit
 * @param label - What to say when an answer differs
 */
function replay(options, requests, label) {
    const before = createLegacyLimiter(options);
    const after = createLimiter(options);

    requests.forEach(([key, now, limit], index) => {
        assert.deepEqual(
            plain(after.check(key, now, limit)),
            before.check(key, now, limit),
            `${label}, request ${index}`,
        );
    });
}

/**
 * Makes a sequence of requests from a seed, with times that never go back, some that repeat, and some that land on
 * the edge of a window.
 *
 * @param seed - Seed of the generator
 * @param window - Length of the window the edges are taken from
 * @param keys - Number of different keys
 * @param count - Number of requests
 * @returns The requests
 */
function sequence(seed, window, keys, count) {
    const random = seeded(seed);
    const requests = [];
    let time = pick(random, 1000);

    for (let index = 0; index < count; index++) {
        const roll = random();
        if (roll < 0.25) time += 0;
        else if (roll < 0.5) time += 1;
        else if (roll < 0.7) time = Math.ceil((time + 1) / window) * window + pick(random, 3) - 1;
        else time += pick(random, window / 2);

        time = Math.max(time, requests.length ? requests[requests.length - 1][1] : 0);
        const limit = random() < 0.2 ? 1 + pick(random, 8) : undefined;
        requests.push([`key${pick(random, keys)}`, time, limit]);
    }

    return requests;
}

describe('the limiter of 1.0.1 and the current one', () => {
    test('answer the same for 300 random sequences, with and without a global cap', () => {
        for (let seed = 1; seed <= 300; seed++) {
            const random = seeded(seed * 31);
            const window = [1, 2, 7, 1000, 1500, 10_000, 60_000][pick(random, 7)];
            const client = 1 + pick(random, 6);
            const global = random() < 0.5 ? 1 + pick(random, 25) : undefined;

            replay({ window, client, global }, sequence(seed, window, 1 + pick(random, 5), 200), `seed ${seed}`);
        }
    });

    test('answer the same when a client makes a request at every edge of its window', () => {
        for (const window of [1, 1000, 10_000]) {
            const requests = [];
            for (let index = 0; index < 60; index++) {
                for (const offset of [-1, 0, 1])
                    requests.push(['edge', Math.max(0, index * window + offset), undefined]);
            }
            requests.sort((a, b) => a[1] - b[1]);

            replay({ window, client: 3 }, requests, `window ${window}`);
        }
    });

    test('answer the same when every request has the same time', () => {
        replay(
            { window: 10_000, client: 5 },
            Array.from({ length: 40 }, () => ['a', 42, undefined]),
            'one key',
        );
        replay(
            { window: 10_000, client: 5, global: 12 },
            Array.from({ length: 40 }, (_, index) => [`k${index % 4}`, 42, undefined]),
            'four keys',
        );
    });

    test('answer the same with a very large number of clients', () => {
        const requests = [];
        for (let index = 0; index < 20_000; index++) requests.push([`client-${index % 3000}`, index * 3, undefined]);

        replay({ window: 10_000, client: 3, global: 5000 }, requests, 'many clients');
    });

    test('answer the same on a clock that goes back', () => {
        replay(
            { window: 2500, client: 2, global: 4 },
            [
                ['a', 50_000],
                ['a', 0],
                ['b', 0],
                ['a', 100_000],
                ['c', 49_999],
                ['a', 50_000],
            ],
            'clock back',
        );
    });

    test('answer the same on 300 random sequences whose clock goes back now and then', () => {
        for (let seed = 1; seed <= 300; seed++) {
            const random = seeded(seed * 13);
            const window = [1, 7, 1000, 10_000][pick(random, 4)];
            const requests = [];

            for (let index = 0, time = 5 * window; index < 200; index++) {
                time += random() < 0.2 ? -pick(random, 3 * window) : pick(random, window);
                const limit = random() < 0.2 ? 1 + pick(random, 6) : undefined;
                requests.push([`key${pick(random, 3)}`, time, limit]);
            }

            replay(
                { window, client: 1 + pick(random, 5), global: random() < 0.5 ? 1 + pick(random, 20) : undefined },
                requests,
                `seed ${seed}`,
            );
        }
    });

    test('answer the same when a sweep runs between the requests', () => {
        for (let seed = 1; seed <= 40; seed++) {
            const requests = sequence(seed, 10_000, 4, 150);
            const before = createLegacyLimiter({ window: 10_000, client: 3, global: 40 });
            const after = createLimiter({ window: 10_000, client: 3, global: 40 });

            requests.forEach(([key, now, limit], index) => {
                if (index % 7 === 0) after.sweep(now);

                assert.deepEqual(
                    plain(after.check(key, now, limit)),
                    before.check(key, now, limit),
                    `seed ${seed}, ${index}`,
                );
            });
        }
    });

    test('throw the same errors for the same wrong input', () => {
        for (const bad of [0, -1, 1.5, NaN, Infinity, '10', null]) {
            for (const options of [
                { window: bad, client: 1 },
                { window: 1, client: bad },
                { window: 1, client: 1, global: bad },
            ]) {
                const message = (make) => {
                    try {
                        make(options);
                    } catch (error) {
                        return `${error.name}: ${error.message}`;
                    }
                    return 'no error';
                };

                assert.equal(message(createLimiter), message(createLegacyLimiter), JSON.stringify(options));
            }
        }
    });
});
