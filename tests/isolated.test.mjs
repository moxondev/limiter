import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

const source = readFileSync(new URL('../dist/limiter.js', import.meta.url), 'utf-8');

test('runs in a context that holds no Node global', () => {
    const context = vm.createContext({});
    // The context only has the JavaScript built-ins, so a module that needed a Node API would throw here
    const { createLimiter, node } = vm.runInContext(
        `${source.replace(/^export /gm, '')}\n({ createLimiter, node: [typeof process, typeof require, typeof setTimeout, typeof Buffer] })`,
        context,
    );
    const limiter = createLimiter({ window: 10_000, client: 1 });
    const first = limiter.check('a', 0);
    const second = limiter.check('a', 1);

    assert.deepEqual(Array.from(node), ['undefined', 'undefined', 'undefined', 'undefined']);
    assert.equal(first.ok, true);
    assert.equal(second.ok, false);
    assert.equal(second.retryAfter, 10);
});
