# @moxon/limiter

Small rate limiters that compose: a per-key sliding window, a per-key fixed window aligned on the clock, and a global counter that decides first and counts later. The caller gives the clock, so they read no time, run no timer and work on any JavaScript runtime.

## Features

- **Per-key sliding window**: a key may make `client` requests over any window of `window` milliseconds
- **Global cap**: `global` limits all the keys together over a fixed window, and is looked at first
- **Per-call limit**: a limit given to one call replaces the cap of the key, for a plan per token for instance
- **Answers made for headers**: `reset` and `retryAfter` come in whole seconds and `remaining` in requests, ready for `Retry-After` and `X-RateLimit-*`
- **Refused requests count nowhere**: a client that keeps asking is let through again as soon as its window empties, unless `countRefused` says they count
- **Fixed windows aligned on the clock**: `createQuota` caps each key per calendar hour, whose end is the next full hour, in seconds and in epoch seconds
- **Two steps, peek then commit**: `createQuota` and `createCounter` decide without counting, so a request only uses the budgets of the limiters it passed
- **A global counter with a cap for each call**: `createCounter` opens its window when you say, and the cap can depend on the plan of the request
- **Composable**: several limiters run on the same clock, the caller picks which `retryAfter` to send
- **The caller gives the clock**: no time is read and no timer runs, so a test drives it with any number
- **TypeScript types** included, ESM only, zero runtime dependencies

## Requirements

- Node.js 22.12 or later, or any runtime that runs ES2022 modules: the code uses no Node API

## Installation

```console
npm install @moxon/limiter
```

## Usage

### Import

```js
import { createLimiter } from '@moxon/limiter';
```

### Create a limiter

```js
const limiter = createLimiter({
    window: 10_000, // Length of the window in milliseconds
    client: 100, // Requests one key may make over any window
    global: 1000, // Requests all the keys together may make over a fixed window, none if omitted
});
```

### Check a request

```js
const decision = limiter.check(ip, Date.now());

if (decision.ok) {
    // Let it through: decision.remaining requests are left, the oldest leaves the window in decision.reset seconds
} else {
    // Refuse it: decision.scope is 'client' or 'global', decision.retryAfter is the seconds to wait
}
```

A request that passes is counted, a request that is refused counts nowhere, unless `countRefused` says otherwise (see below).

### Global cap

The global cap is looked at first and counts over a fixed window, which opens at the first check and again at the first check after it ended. Without `global`, only the keys are capped.

```js
const decision = limiter.check(ip, Date.now());

if (!decision.ok && decision.scope === 'global') {
    // Every key is refused until the window of the server ends
}
```

### Per-call limit

The third argument replaces the `client` cap for one call, for a plan per token for instance.

```js
const plan = plans[token] ?? plans.free;
const decision = limiter.check(ip, Date.now(), plan.perWindow);
```

### Answer an HTTP request

With `node:http`, the address of the connection names the client:

```js
import http from 'node:http';

http.createServer((req, res) => {
    const decision = limiter.check(req.socket.remoteAddress, Date.now());

    if (!decision.ok) {
        res.writeHead(429, { 'Retry-After': decision.retryAfter });
        res.end('Too many requests.');
        return;
    }

    res.setHeader('X-RateLimit-Limit', decision.limit);
    res.setHeader('X-RateLimit-Remaining', decision.remaining);
    res.end('ok');
});
```

With a handler that speaks `fetch`, behind a proxy that rewrites a header with the address of the client:

```js
export default async function handler(request) {
    const decision = limiter.check(request.headers.get('x-client-ip') ?? '', Date.now());

    if (!decision.ok) {
        return new Response('Too many requests.', {
            status: 429,
            headers: { 'Retry-After': String(decision.retryAfter) },
        });
    }

    return new Response('ok');
}
```

No message is built: the text of a refusal belongs to the caller.

### Count the refused requests

By default a refused request counts nowhere. With `countRefused`, a request that the cap of the key refuses counts in the window of the key as well, so a client that keeps asking keeps being refused: the burst window of a server that wants to punish a flood works this way.

```js
const burst = createLimiter({ window: 10_000, client: 3, countRefused: true });

burst.check('a', 0); // passes
burst.check('a', 1000); // passes
burst.check('a', 2000); // passes
burst.check('a', 3000); // refused and counted, retryAfter is 8
burst.check('a', 10_000); // refused: the requests of 1000, 2000 and 3000 fill the cap, retryAfter is 2
burst.check('a', 14_000).ok; // true, the requests of 1000, 2000 and 3000 left the window
```

Without `countRefused`, the request at 10_000 would pass, because the one at 3000 would not count. The refused request at 3000 takes a place in the window, so `retryAfter` waits for one more request to leave than it would without `countRefused` (8 instead of 7): a client that stops asking for that long is let through.

### Sweep and size

Idle keys are swept by the checks, once per window. `limiter.sweep(now)` does it on demand, for a process that wants to free the memory of an idle server, and `limiter.size` is the number of keys held:

```js
setInterval(() => burst.sweep(Date.now()), 60_000).unref();

burst.size; // Keys held right now, the ones that left the window and were not swept yet included
```

`quota.sweep(now)` and `quota.size` work the same way.

### Fixed quota per key

`createQuota` caps each key over a fixed window aligned on the clock: the windows start at the multiples of `window` since the epoch, so with an hour they are the calendar hours in UTC, whatever the first request of a key. The window ends at the next full hour, and the answer gives that end in whole seconds from now (`reset`) and in epoch seconds (`resetAt`), which is what `X-RateLimit-Reset` carries. The clock must not go back: if it does, a key that was already counted in a later window stays in that window until the clock catches up, so a jump back never gives it a new quota. Use a monotonic clock, or a wall clock that you do not set back, such as `Date.now` on a server whose time is kept by NTP.

```js
import { createQuota } from '@moxon/limiter';

const hourly = createQuota({ window: 3_600_000, limit: 2000 });

const decision = hourly.check(ip, Date.now(), plan.hourly);

res.setHeader('X-RateLimit-Limit', decision.limit);
res.setHeader('X-RateLimit-Remaining', decision.remaining);
res.setHeader('X-RateLimit-Reset', decision.resetAt);

if (!decision.ok) {
    res.setHeader('Retry-After', decision.retryAfter);
    // Refuse it: remaining is 0 and retryAfter is the seconds until the next full hour
}
```

At 10:15 the hour ends at 11:00, so `reset` is 2700 and `resetAt` is the epoch second of 11:00. On the very instant of 11:00 a new hour opens and its end is 12:00, a whole hour away. The third argument of `check` replaces the `limit` option for one call, as for `createLimiter`. A refused request counts nowhere unless `countRefused` is on, in which case the count of a window is the number of requests the key made in it, which is what a plan raised during the hour compares its cap with.

### Peek, then commit

A request that has to pass several limiters should only count in the ones whose turn it reached. `peek(key, now, limit?)` gives the answer `check` would give without counting, and `commit(key, now)` counts one request when the caller has decided:

```js
const network = createQuota({ window: 3_600_000, limit: 1000 });

const area = network.peek(networkKey, now, plan.hourly * 4);
if (!area.ok) {
    // Refused: nothing was counted for this network
}

// ... every other check passed ...
network.commit(networkKey, now);
```

`quota.used(key, now)` is the number of requests counted for the key in the window of `now`. `commit` does not look at any cap: the caller decided.

### Global counter

`createCounter` caps all the requests together over a single fixed window. Unlike a quota, the window is not aligned on the clock: it opens at `start` (the time given to the options) or at the first call, and opens again at the first call after it ended, a `peek` included: the window rolls over at the first call after its end, whether or not that request is then counted. It has no key, and the cap of the options can be replaced for each call:

```js
import { createCounter } from '@moxon/limiter';

const budget = createCounter({ window: 3_600_000, limit: 50_000, start: Date.now() });

// The budget of the instance, or the quota of the plan of the request if it is larger
const total = budget.peek(now, Math.max(50_000, plan.hourly));

if (!total.ok) {
    res.setHeader('Retry-After', total.retryAfter);
    // Refused, and nothing was counted
}

// ... every other check passed ...
budget.commit(now);
```

`budget.check(now, limit?)` decides and counts at once, `budget.used(now)` is the count of the window of `now`.

### Several limiters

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

### Test with a fake clock

The clock is a number you give, so a test needs no timer to cross a window:

```js
const limiter = createLimiter({ window: 1000, client: 1 });

limiter.check('a', 0).ok; // true
limiter.check('a', 999).ok; // false, retryAfter is 1
limiter.check('a', 1000).ok; // true, the first request is a whole window old
```

## How it works

A key of `createLimiter` is counted over a sliding window: a request stays counted until it is `window` milliseconds old. With `window: 10_000` and `client: 3`, requests at 0, 2000 and 4000 fill the cap, a request at 5000 is refused with `retryAfter: 5`, and a request at 10_000 passes because the first one left.

The global cap of `createLimiter` is counted over a fixed window instead: it opens at the first check and again at the first check after it ended, and every request that passes counts in it.

A key of `createQuota` is counted over a fixed window aligned on the clock: all the keys change window at the same instant, a multiple of `window` since the epoch. `createCounter` counts over a fixed window too, which opens when you say and not on the clock.

Idle keys are swept by the checks themselves, once per window, so no timer runs.

## Details

### `createLimiter(options)`

| Option         | Description                                                                                         |
| -------------- | --------------------------------------------------------------------------------------------------- |
| `window`       | Length of the window in milliseconds                                                                |
| `client`       | Requests one key may make over any window (sliding)                                                 |
| `global`       | Requests all the keys together may make over a fixed window; none if omitted                        |
| `countRefused` | `true` to count in the window of a key the requests its cap refuses, `false` by default (a boolean) |

`window`, `client` and `global` are safe integers of 1 or more and `countRefused` is a boolean, else a `RangeError` is thrown.

### `limiter.check(key, now, limit?)`

Decides one request and, when it passes, counts it. `now` is a finite time in milliseconds from a clock that does not go back. `limit` replaces the `client` cap for this call. A `now` that is not finite, or a `limit` that is not a safe integer of 1 or more (at most 2^53 - 1), throws a `RangeError`.

| Answer                                                       | Meaning                                                                                        |
| ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------- |
| `{ ok: true, limit, remaining, reset, resetAt }`             | Let through; `remaining` requests are left and the oldest leaves the window in `reset` seconds |
| `{ ok: false, scope: 'client', limit, retryAfter, resetAt }` | The key reached its cap                                                                        |
| `{ ok: false, scope: 'global', limit, retryAfter, resetAt }` | All the keys reached the global cap, which is looked at first                                  |

`reset` and `retryAfter` are whole seconds, at least 1 and at most the window rounded up to whole seconds, ready for a `Retry-After` header. `resetAt` is the same moment in epoch seconds, rounded up, ready for `X-RateLimit-Reset`: when the oldest request of the key leaves the window for a request that passes or is refused by the key, and when the global window ends for a request the global cap refuses, after which the key itself may still be refused.

`limiter.sweep(now)` frees the keys that have no request in the window of `now`, and `limiter.size` is the number of keys held.

### `createQuota(options)`

| Option         | Description                                                                                    |
| -------------- | ---------------------------------------------------------------------------------------------- |
| `window`       | Length of the fixed window in milliseconds; the windows start at its multiples since the epoch |
| `limit`        | Requests one key may make over a window                                                        |
| `countRefused` | `true` to count the requests the cap refuses, `false` by default (a boolean)                   |

`window` and `limit` are safe integers of 1 or more (at most 2^53 - 1) and `countRefused` is a boolean, else a `RangeError` is thrown. `now` must be a finite number in every method, and `limit` a safe integer of 1 or more when it is given, else a `RangeError` is thrown too.

| Method                          | Description                                                                                    |
| ------------------------------- | ---------------------------------------------------------------------------------------------- |
| `quota.check(key, now, limit?)` | Decides one request and counts it when it passes (and when it is refused, with `countRefused`) |
| `quota.peek(key, now, limit?)`  | Gives the answer `check` would give, and counts nothing                                        |
| `quota.commit(key, now)`        | Counts one request for the key in the window of `now`, whatever the cap                        |
| `quota.used(key, now)`          | Requests counted for the key in the window of `now`                                            |
| `quota.sweep(now)`              | Frees the keys whose window ended                                                              |
| `quota.size`                    | Number of keys held                                                                            |

### `createCounter(options)`

| Option   | Description                                                                                          |
| -------- | ---------------------------------------------------------------------------------------------------- |
| `window` | Length of the fixed window in milliseconds                                                           |
| `limit`  | Requests all the callers together may make over a window                                             |
| `start`  | Time at which the first window opens, in milliseconds; the first call when omitted (a finite number) |

`counter.check(now, limit?)`, `counter.peek(now, limit?)`, `counter.commit(now)` and `counter.used(now)` work as the methods of a quota, without a key. A window that ended opens again at the first call after it, `peek` and `used` included, and a `commit` counts in the window of `now`. `window` and `limit` are safe integers of 1 or more and `start` is a finite number, else a `RangeError` is thrown; so is a `now` that is not finite. A `start` later than the time of a call is the start of the window that call belongs to: the calls before it count in that window and wait for its end.

### What `reset` means

`reset` is not the same moment in every limiter, because the windows are not the same. `resetAt` is always that moment in epoch seconds:

| Limiter         | `reset` and `retryAfter` are the seconds until...                                        |
| --------------- | ---------------------------------------------------------------------------------------- |
| `createLimiter` | the oldest request of the key leaves the sliding window (the global window for `global`) |
| `createQuota`   | the fixed window of the key ends, the next full hour for an hour                         |
| `createCounter` | the fixed window of the counter ends                                                     |

### Answers of a quota and of a counter

| Answer                                                    | Meaning                                                                                                 |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `{ ok: true, limit, remaining, reset, resetAt }`          | Let through; `remaining` requests are left once this one is counted, the window ends in `reset` seconds |
| `{ ok: false, limit, remaining: 0, retryAfter, resetAt }` | The cap is reached; the window ends in `retryAfter` seconds                                             |

`reset` and `retryAfter` are whole seconds, at least 1, and the real time left until the window ends: no more than the window, unless the clock went back or a counter is given a `start` that is later than `now`. `resetAt` is the end of the window in epoch seconds, rounded up, ready for `X-RateLimit-Reset`. A `limit` that applies to the call is the one in the answer.

### Notes

- A key is any string, `__proto__` included.
- A request that is refused counts nowhere by default, neither for its key nor for the global cap.
- A request that is refused because a lowered `limit` is below the count of the key gets a `retryAfter` that waits for enough requests to leave.
- A key keeps one time per request in the window, so a cap of 100 holds at most 100 times per key; with `countRefused` a key holds one time for each request it made in the window, refused ones included, and the number of keys of one window is only bounded by what the caller sends.
- A quota keeps one number per key and window, and forgets the keys of a past window.
- On the very instant of a full hour, a quota is in the new hour: its end is a whole hour away, not the instant itself.

### Public exports

```js
import {
    createCounter, // Create a counter, a fixed window for all the requests together, with peek and commit
    createLimiter, // Create a limiter from a window, a per-key cap and an optional global cap
    createQuota, // Create a per-key quota over a fixed window aligned on the clock, with peek and commit
} from '@moxon/limiter';
```

**TypeScript types:**

```ts
import type {
    Allowed, // Answer of a request that passes a limiter
    Counter, // The object that createCounter returns
    CounterOptions, // Options of createCounter
    Decision, // Allowed or Refused
    FixedAllowed, // Answer of a request that passes a quota or a counter
    FixedDecision, // FixedAllowed or FixedRefused
    FixedRefused, // Answer of a request that is refused by a quota or a counter
    Limiter, // The object that createLimiter returns
    LimiterOptions, // Options of createLimiter
    Quota, // The object that createQuota returns
    QuotaOptions, // Options of createQuota
    Refused, // Answer of a request that is refused by a limiter
} from '@moxon/limiter';
```

## Scripts

| Script           | Description                               |
| ---------------- | ----------------------------------------- |
| `npm run build`  | Compile TypeScript to `dist/`             |
| `npm test`       | Build, then run the tests (`node --test`) |
| `npm run check`  | Type check, ESLint and Prettier           |
| `npm run format` | Prettier and ESLint, writing the changes  |
