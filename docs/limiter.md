# createLimiter

[README](../README.md) · [createLimiter](limiter.md) · [createQuota](quota.md) · [createCounter](counter.md) · [Several limiters](compose.md) · [Reference](api.md)

A sliding window per key, with an optional global cap over a fixed window. A request that passes is counted, a request that is refused counts nowhere, unless `countRefused` says otherwise.

## Global cap

The global cap is looked at first and counts over a fixed window, which opens at the first check and again at the first check after it ended. Without `global`, only the keys are capped.

```js
const decision = limiter.check(ip, Date.now());

if (!decision.ok && decision.scope === 'global') {
    // Every key is refused until the window of the server ends
}
```

## Per-call limit

The third argument replaces the `client` cap for one call, for a plan per token for instance.

```js
const plan = plans[token] ?? plans.free;
const decision = limiter.check(ip, Date.now(), plan.perWindow);
```

## Answer with `fetch`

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

## Count the refused requests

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

## Sweep and size

Idle keys are swept by the checks, once per window. `limiter.sweep(now)` does it on demand, for a process that wants to free the memory of an idle server, and `limiter.size` is the number of keys held:

```js
setInterval(() => burst.sweep(Date.now()), 60_000).unref();

burst.size; // Keys held right now, the ones that left the window and were not swept yet included
```

`quota.sweep(now)` and `quota.size` work the same way.

## Reference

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
