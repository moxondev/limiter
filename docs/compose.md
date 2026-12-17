# Several limiters

[README](../README.md) · [createLimiter](limiter.md) · [createQuota](quota.md) · [createCounter](counter.md) · [Several limiters](compose.md) · [Reference](api.md)

Each limiter has one window, so a burst limit, an hourly limit per client, an hourly limit per network and a global budget are four limiters on the same clock, checked one after the other. The caller gives the same `now` to all of them and decides what to send. This is the order of a server that only wants the requests that passed everything to use the global budget and the budget of the network:

```js
import { createCounter, createLimiter, createQuota } from '@moxon/limiter';

const HOUR = 3_600_000;
const budget = createCounter({ window: HOUR, limit: 50_000, start: Date.now() });
const burst = createLimiter({ window: 10_000, client: 50, countRefused: true });
const hourly = createQuota({ window: HOUR, limit: 2000, countRefused: true });
const networks = createQuota({ window: HOUR, limit: 8000 });

/**
 * Decides one request.
 *
 * @param client - Key of the client, an IPv4 address or an IPv6 /64
 * @param network - Key of its IPv6 /48 network, or null
 * @param plan - Plan of the request, with the hourly quota and the burst size of its token
 * @param now - Time of the request in milliseconds
 * @returns The status to answer and the headers to send
 */
function decide(client, network, plan, now) {
    const total = budget.peek(now, Math.max(50_000, plan.hourly));
    if (!total.ok) return { status: 429, headers: { 'Retry-After': total.retryAfter } };

    if (!burst.check(client, now, plan.burst).ok) return { status: 429, headers: { 'Retry-After': 10 } };

    const mine = hourly.check(client, now, plan.hourly);
    const headers = {
        'X-RateLimit-Limit': mine.limit,
        'X-RateLimit-Remaining': mine.remaining,
        'X-RateLimit-Reset': mine.resetAt,
    };
    if (!mine.ok) return { status: 429, headers: { ...headers, 'Retry-After': mine.retryAfter } };

    const area = network ? networks.peek(network, now, plan.hourly * 4) : null;
    if (area && !area.ok) return { status: 429, headers: { ...headers, 'Retry-After': area.retryAfter } };

    budget.commit(now);
    if (network) networks.commit(network, now);

    return { status: 200, headers };
}
```

Here the burst window counts the requests it refuses (a flood that keeps going keeps being refused), the hourly quota of the client counts them too, and the global budget and the budget of the network only count the requests that passed everything. The `Retry-After` of the burst is a constant here: the caller picks which `retryAfter` to send, and the decision of each limiter carries its own, in whole seconds.

The values of the options (2000, 8000, 50) are defaults: every call here gives the cap of the plan of the request, and the network cap is four times the hourly quota because all the /64 blocks of one IPv6 /48 network share it. `createLimiter` has no `peek` and `commit`, so a request that passes `burst` counts in it even when a limiter after it refuses the request, which is what a burst window wants; the budgets that must only count the requests that passed everything are the counter and the quota of the network.

## Test with a fake clock

The clock is a number you give, so a test needs no timer to cross a window:

```js
const limiter = createLimiter({ window: 1000, client: 1 });

limiter.check('a', 0).ok; // true
limiter.check('a', 999).ok; // false, retryAfter is 1
limiter.check('a', 1000).ok; // true, the first request is a whole window old
```
