# createQuota

[README](../README.md) · [createLimiter](limiter.md) · [createQuota](quota.md) · [createCounter](counter.md) · [Several limiters](compose.md) · [Reference](api.md)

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

## Peek, then commit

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

## Reference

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
