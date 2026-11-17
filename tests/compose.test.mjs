import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { createCounter, createLimiter, createQuota } from '../dist/limiter.js';
import { pick, seeded } from './random.mjs';

const HOUR = 3_600_000;
const BURST_WINDOW = 10_000;
const FACTOR = 4;
const PLANS = [
    { hourly: 4, burst: 3 },
    { hourly: 9, burst: 6 },
    { hourly: 15, burst: 12 },
];

// Each client belongs to a network, but for the last one
const NETWORKS = { c0: 'n0', c1: 'n0', c2: 'n0', c3: 'n1', c4: 'n1', c5: null };

/**
 * Answers requests with the algorithm of a server that wrote its own counters, which is what the limiters are
 * composed to replace: the instance budget first, then a burst window that counts every request, then an hourly
 * quota that counts every request that gets there, then a quota of the network. Only a request that passes all of
 * them uses the instance budget and the budget of its network.
 *
 * @param options - Instance budget, time at which the instance started, and whether the burst window is on
 * @returns A function that takes a client, a time and a plan, and returns the status and the headers in order
 */
function reference({ global, started, burst }) {
    const bursts = new Map();
    const hours = new Map();
    const networks = new Map();
    let requests = 0;
    let resetTime = started + HOUR;

    return (client, time, plan) => {
        const epoch = Math.floor(time / HOUR);
        const network = NETWORKS[client];

        if (time > resetTime) {
            requests = 0;
            resetTime = time + HOUR;
        }
        if (requests >= Math.max(global, plan.hourly)) {
            return { status: 429, headers: [['Retry-After', Math.ceil((resetTime - time) / 1000)]], why: 'global' };
        }

        if (burst) {
            const recent = (bursts.get(client) ?? []).filter((t) => time - t < BURST_WINDOW);
            recent.push(time);
            bursts.set(client, recent);
            if (recent.length > plan.burst) {
                return { status: 429, headers: [['Retry-After', BURST_WINDOW / 1000]], why: 'burst' };
            }
        }

        const counts = hours.get(client) ?? new Map();
        hours.set(client, counts);
        counts.set(epoch, (counts.get(epoch) ?? 0) + 1);
        const total = counts.get(epoch);
        const end = Math.ceil(time / HOUR) * HOUR;
        const headers = [
            ['X-RateLimit-Limit', plan.hourly],
            ['X-RateLimit-Remaining', Math.max(0, plan.hourly - total)],
            ['X-RateLimit-Reset', Math.floor(end / 1000)],
        ];
        if (total > plan.hourly) {
            return {
                status: 429,
                headers: [...headers, ['Retry-After', Math.ceil((end - time) / 1000)]],
                why: 'hourly',
            };
        }
        for (const other of counts.keys()) if (other !== epoch) counts.delete(other);

        const used = network ? networks.get(network) : undefined;
        const networkTotal = used?.epoch === epoch ? used.count : 0;
        if (network && networkTotal >= plan.hourly * FACTOR) {
            return {
                status: 429,
                headers: [...headers, ['Retry-After', Math.ceil((end - time) / 1000)]],
                why: 'network',
            };
        }

        requests++;
        if (network) networks.set(network, { epoch, count: networkTotal + 1 });

        return { status: 200, headers, why: 'passed' };
    };
}

/**
 * Answers the same requests with the limiters of this package, composed in the same order.
 *
 * @param options - Instance budget, time at which the instance started, and whether the burst window is on
 * @returns A function with the signature of the one reference returns
 */
function composed({ global, started, burst }) {
    const budget = createCounter({ window: HOUR, limit: 1, start: started });
    const bursts = createLimiter({ window: BURST_WINDOW, client: 1, countRefused: true });
    const hourly = createQuota({ window: HOUR, limit: 1, countRefused: true });
    const networks = createQuota({ window: HOUR, limit: 1 });

    return (client, time, plan) => {
        const network = NETWORKS[client];

        const overall = budget.peek(time, Math.max(global, plan.hourly));
        if (!overall.ok) return { status: 429, headers: [['Retry-After', overall.retryAfter]], why: 'global' };

        if (burst && !bursts.check(client, time, plan.burst).ok) {
            return { status: 429, headers: [['Retry-After', BURST_WINDOW / 1000]], why: 'burst' };
        }

        const mine = hourly.check(client, time, plan.hourly);
        const headers = [
            ['X-RateLimit-Limit', mine.limit],
            ['X-RateLimit-Remaining', mine.remaining],
            ['X-RateLimit-Reset', mine.resetAt],
        ];
        if (!mine.ok) return { status: 429, headers: [...headers, ['Retry-After', mine.retryAfter]], why: 'hourly' };

        const area = network ? networks.peek(network, time, plan.hourly * FACTOR) : null;
        if (area && !area.ok)
            return { status: 429, headers: [...headers, ['Retry-After', area.retryAfter]], why: 'network' };

        budget.commit(time);
        if (network) networks.commit(network, time);

        return { status: 200, headers, why: 'passed' };
    };
}

/**
 * Makes a time that is never a multiple of the hour nor the end of the instance window, the one instant where the
 * two sides are not meant to agree: the old counters read the end of the hour as the time itself there.
 *
 * @param time - Time to move off the edge
 * @param started - Time at which the instance started
 * @returns The time, or the next millisecond
 */
function offEdge(time, started) {
    return time % HOUR === 0 || (time - started) % HOUR === 0 ? time + 1 : time;
}

describe('limiters composed like a server that counts for itself', () => {
    test('answer with the same status and the same headers, in the same order, for 250 random sequences', () => {
        const outcomes = new Set();

        for (let seed = 1; seed <= 250; seed++) {
            const random = seeded(seed * 17);
            const options = {
                global: [0, 5, 20, 60][pick(random, 4)],
                started: pick(random, 5 * HOUR),
                burst: random() < 0.8,
            };
            const before = reference(options);
            const after = composed(options);

            for (let index = 0, time = options.started + pick(random, HOUR); index < 400; index++) {
                const roll = random();
                time += roll < 0.6 ? pick(random, 2000) : roll < 0.9 ? pick(random, 400_000) : pick(random, 2 * HOUR);
                time = offEdge(time, options.started);
                const client = `c${pick(random, 6)}`;
                const plan = PLANS[pick(random, PLANS.length)];

                const expected = before(client, time, plan);
                outcomes.add(expected.why);

                assert.deepEqual(after(client, time, plan), expected, `seed ${seed}, request ${index}`);
            }
        }
        assert.deepEqual([...outcomes].sort(), ['burst', 'global', 'hourly', 'network', 'passed']);
    });

    test('leave a refused request out of the instance budget and the network budget', () => {
        const options = { global: 6, started: 0, burst: true };
        const answer = composed(options);
        const plan = { hourly: 1, burst: 1 };

        assert.equal(answer('c0', 1, plan).why, 'passed');
        for (let index = 0; index < 20; index++) assert.notEqual(answer('c0', 2 + index, plan).why, 'passed');

        for (const client of ['c1', 'c2', 'c3', 'c4', 'c5'])
            assert.equal(answer(client, 100, plan).why, 'passed', client);
        assert.equal(answer('c5', 101, plan).why, 'global');
    });

    test('use the budget of a network only for the requests that passed everything', () => {
        const answer = composed({ global: 1000, started: 0, burst: false });
        const plan = { hourly: 1, burst: 1 };

        assert.equal(answer('c0', 1, plan).why, 'passed');
        assert.equal(answer('c1', 2, plan).why, 'passed');
        assert.equal(answer('c2', 3, plan).why, 'passed');
        for (let index = 0; index < 10; index++) assert.equal(answer('c0', 4 + index, plan).why, 'hourly');

        assert.equal(answer('c3', 20, plan).why, 'passed');
    });

    test('count a request the network refuses in the hourly quota of its client, which it already passed', () => {
        const answer = composed({ global: 1000, started: 0, burst: false });
        const big = { hourly: 15, burst: 1 };
        const small = { hourly: 4, burst: 1 };

        for (let index = 0; index < 15; index++) assert.equal(answer('c3', 1 + index, big).why, 'passed');
        assert.equal(answer('c4', 20, small).why, 'passed');

        const first = answer('c4', 21, small);
        const second = answer('c4', 22, small);
        assert.equal(first.why, 'network');
        assert.equal(second.why, 'network');
        assert.deepEqual(
            [first, second].map((outcome) => outcome.headers[1][1]),
            [2, 1],
        );
    });
});
