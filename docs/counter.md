# createCounter

[README](../README.md) · [createLimiter](limiter.md) · [createQuota](quota.md) · [createCounter](counter.md) · [Several limiters](compose.md) · [Reference](api.md)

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

## Reference

### `createCounter(options)`

| Option   | Description                                                                                          |
| -------- | ---------------------------------------------------------------------------------------------------- |
| `window` | Length of the fixed window in milliseconds                                                           |
| `limit`  | Requests all the callers together may make over a window                                             |
| `start`  | Time at which the first window opens, in milliseconds; the first call when omitted (a finite number) |

`counter.check(now, limit?)`, `counter.peek(now, limit?)`, `counter.commit(now)` and `counter.used(now)` work as the methods of a quota, without a key. A window that ended opens again at the first call after it, `peek` and `used` included, and a `commit` counts in the window of `now`. `window` and `limit` are safe integers of 1 or more and `start` is a finite number, else a `RangeError` is thrown; so is a `now` that is not finite. A `start` later than the time of a call is the start of the window that call belongs to: the calls before it count in that window and wait for its end.
