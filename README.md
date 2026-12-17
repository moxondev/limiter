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

A request that passes is counted, a request that is refused counts nowhere, unless `countRefused` says otherwise (see [createLimiter](docs/limiter.md)).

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

## Limiters

| Limiter         | Window                                                               | Documentation                    |
| --------------- | -------------------------------------------------------------------- | -------------------------------- |
| `createLimiter` | Sliding window per key, with an optional global cap                  | [createLimiter](docs/limiter.md) |
| `createQuota`   | Fixed window per key, aligned on the clock, with `peek` and `commit` | [createQuota](docs/quota.md)     |
| `createCounter` | One fixed window for all the requests, with `peek` and `commit`      | [createCounter](docs/counter.md) |

- [Several limiters](docs/compose.md): one request through a burst window, an hourly quota, a network quota and a global budget, and tests with a fake clock
- [Reference](docs/api.md): how the windows work, what `reset` means in each limiter, the answers, the notes, the exports and the types

## Scripts

| Script           | Description                               |
| ---------------- | ----------------------------------------- |
| `npm run build`  | Compile TypeScript to `dist/`             |
| `npm test`       | Build, then run the tests (`node --test`) |
| `npm run check`  | Type check, ESLint and Prettier           |
| `npm run format` | Prettier and ESLint, writing the changes  |
