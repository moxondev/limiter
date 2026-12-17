# Reference shared by the limiters

[README](../README.md) · [createLimiter](limiter.md) · [createQuota](quota.md) · [createCounter](counter.md) · [Several limiters](compose.md) · [Reference](api.md)

## How it works

A key of `createLimiter` is counted over a sliding window: a request stays counted until it is `window` milliseconds old. With `window: 10_000` and `client: 3`, requests at 0, 2000 and 4000 fill the cap, a request at 5000 is refused with `retryAfter: 5`, and a request at 10_000 passes because the first one left.

The global cap of `createLimiter` is counted over a fixed window instead: it opens at the first check and again at the first check after it ended, and every request that passes counts in it.

A key of `createQuota` is counted over a fixed window aligned on the clock: all the keys change window at the same instant, a multiple of `window` since the epoch. `createCounter` counts over a fixed window too, which opens when you say and not on the clock.

Idle keys are swept by the checks themselves, once per window, so no timer runs.

## What `reset` means

`reset` is not the same moment in every limiter, because the windows are not the same. `resetAt` is always that moment in epoch seconds:

| Limiter         | `reset` and `retryAfter` are the seconds until...                                        |
| --------------- | ---------------------------------------------------------------------------------------- |
| `createLimiter` | the oldest request of the key leaves the sliding window (the global window for `global`) |
| `createQuota`   | the fixed window of the key ends, the next full hour for an hour                         |
| `createCounter` | the fixed window of the counter ends                                                     |

## Answers of a quota and of a counter

| Answer                                                    | Meaning                                                                                                 |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `{ ok: true, limit, remaining, reset, resetAt }`          | Let through; `remaining` requests are left once this one is counted, the window ends in `reset` seconds |
| `{ ok: false, limit, remaining: 0, retryAfter, resetAt }` | The cap is reached; the window ends in `retryAfter` seconds                                             |

`reset` and `retryAfter` are whole seconds, at least 1, and the real time left until the window ends: no more than the window, unless the clock went back or a counter is given a `start` that is later than `now`. `resetAt` is the end of the window in epoch seconds, rounded up, ready for `X-RateLimit-Reset`. A `limit` that applies to the call is the one in the answer.

## Notes

- A key is any string, `__proto__` included.
- A request that is refused counts nowhere by default, neither for its key nor for the global cap.
- A request that is refused because a lowered `limit` is below the count of the key gets a `retryAfter` that waits for enough requests to leave.
- A key keeps one time per request in the window, so a cap of 100 holds at most 100 times per key; with `countRefused` a key holds one time for each request it made in the window, refused ones included, and the number of keys of one window is only bounded by what the caller sends.
- A quota keeps one number per key and window, and forgets the keys of a past window.
- On the very instant of a full hour, a quota is in the new hour: its end is a whole hour away, not the instant itself.

## Public exports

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
