import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createQueue } from '../places.js';

describe('outbound request queue', () => {
  it('spaces calls by at least the minimum gap', async () => {
    const gap = 40;
    const enqueue = createQueue(gap);
    const at = [];

    await Promise.all([1, 2, 3].map(() => enqueue(async () => at.push(Date.now()))));

    assert.equal(at.length, 3);
    for (let i = 1; i < at.length; i++) {
      // Timers can fire a hair early; allow a couple of ms of slack.
      assert.ok(at[i] - at[i - 1] >= gap - 2, `gap ${i} was ${at[i] - at[i - 1]}ms, wanted ${gap}`);
    }
  });

  it('runs work in the order it was queued', async () => {
    const enqueue = createQueue(1);
    const order = [];
    await Promise.all(
      ['a', 'b', 'c', 'd'].map((label) => enqueue(async () => order.push(label)))
    );
    assert.deepEqual(order, ['a', 'b', 'c', 'd']);
  });

  it('returns each caller its own result', async () => {
    const enqueue = createQueue(1);
    const results = await Promise.all([1, 2, 3].map((n) => enqueue(async () => n * 10)));
    assert.deepEqual(results, [10, 20, 30]);
  });

  it('keeps going after a failed call', async () => {
    // One bad lookup must not wedge the queue for every room created afterwards.
    const enqueue = createQueue(1);
    const failure = enqueue(async () => {
      throw new Error('upstream exploded');
    });

    await assert.rejects(failure, /upstream exploded/);
    assert.equal(await enqueue(async () => 'still working'), 'still working');
  });

  it('reports the failure to the caller that caused it, not the next one', async () => {
    const enqueue = createQueue(1);
    const bad = enqueue(async () => {
      throw new Error('boom');
    });
    const good = enqueue(async () => 'fine');

    await assert.rejects(bad, /boom/);
    assert.equal(await good, 'fine');
  });
});
