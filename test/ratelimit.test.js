import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { clientKey, createLimiter } from '../ratelimit.js';

describe('clientKey', () => {
  const req = (forwarded, socket = '10.0.0.1') => ({
    headers: forwarded ? { 'x-forwarded-for': forwarded } : {},
    socket: { remoteAddress: socket },
  });

  it('ignores X-Forwarded-For unless the deployment opts in', () => {
    delete process.env.TRUST_PROXY;
    // Otherwise anyone could mint a fresh rate-limit budget per request just by
    // sending a header.
    assert.equal(clientKey(req('1.2.3.4')), '10.0.0.1');
  });

  it('uses the first forwarded address when trusted', () => {
    process.env.TRUST_PROXY = '1';
    try {
      assert.equal(clientKey(req('1.2.3.4, 10.0.0.9')), '1.2.3.4');
      assert.equal(clientKey(req(null)), '10.0.0.1', 'falls back when the header is absent');
    } finally {
      delete process.env.TRUST_PROXY;
    }
  });

  it('never returns undefined', () => {
    assert.equal(clientKey({ headers: {}, socket: {} }), 'unknown');
  });
});

// A controllable clock, so these tests assert refill behaviour without sleeping.
function fakeClock(start = 1_000_000) {
  let t = start;
  return { now: () => t, advance: (ms) => (t += ms) };
}

describe('createLimiter', () => {
  it('allows a burst up to capacity then refuses', () => {
    const clock = fakeClock();
    const take = createLimiter({ capacity: 3, refillMs: 1000, now: clock.now });

    assert.equal(take('a').ok, true);
    assert.equal(take('a').ok, true);
    assert.equal(take('a').ok, true);

    const denied = take('a');
    assert.equal(denied.ok, false);
    assert.ok(denied.retryAfter >= 1, 'must tell the caller when to come back');
  });

  it('refills one token per interval, not all at once', () => {
    const clock = fakeClock();
    const take = createLimiter({ capacity: 3, refillMs: 1000, now: clock.now });
    for (let i = 0; i < 3; i++) take('a');

    clock.advance(1000);
    assert.equal(take('a').ok, true, 'one token should be back');
    assert.equal(take('a').ok, false, 'but only one');

    clock.advance(2000);
    assert.equal(take('a').ok, true);
    assert.equal(take('a').ok, true);
    assert.equal(take('a').ok, false);
  });

  it('never refills beyond capacity', () => {
    const clock = fakeClock();
    const take = createLimiter({ capacity: 2, refillMs: 1000, now: clock.now });
    take('a');
    take('a');

    // Ten intervals' worth of tokens earned, but the bucket only holds two. Kept
    // under the sweep interval deliberately: if the bucket were dropped as idle,
    // this would pass whether or not the cap works.
    clock.advance(10_000);
    assert.equal(take('a').ok, true);
    assert.equal(take('a').ok, true);
    assert.equal(take('a').ok, false, 'capacity is still 2, not ten seconds of tokens');
  });

  it('does not let a partial interval leak an extra token', () => {
    const clock = fakeClock();
    const take = createLimiter({ capacity: 1, refillMs: 1000, now: clock.now });
    take('a');

    clock.advance(999);
    assert.equal(take('a').ok, false);
    clock.advance(1);
    assert.equal(take('a').ok, true);
  });

  it('carries the remainder of an interval toward the next token', () => {
    const clock = fakeClock();
    const take = createLimiter({ capacity: 1, refillMs: 1000, now: clock.now });
    take('a');

    clock.advance(1500); // one token earned, half an interval banked
    assert.equal(take('a').ok, true);

    // Only 500ms more, but with the banked half that completes a full interval.
    // Resetting the clock to "now" on refill would silently discard that credit.
    clock.advance(500);
    assert.equal(take('a').ok, true, 'the leftover 500ms must not be thrown away');
  });

  it('keeps clients independent', () => {
    const clock = fakeClock();
    const take = createLimiter({ capacity: 1, refillMs: 1000, now: clock.now });

    assert.equal(take('a').ok, true);
    assert.equal(take('a').ok, false);
    assert.equal(take('b').ok, true, "one noisy client must not spend another's budget");
  });

  it('forgets idle clients instead of growing without bound', () => {
    const clock = fakeClock();
    const take = createLimiter({ capacity: 2, refillMs: 1000, now: clock.now });

    for (let i = 0; i < 500; i++) take(`client-${i}`);
    clock.advance(10 * 60_000); // past the sweep interval and the idle threshold
    take('trigger-sweep');

    // Every earlier client should have been dropped, so each gets a full burst again.
    assert.equal(take('client-0').ok, true);
    assert.equal(take('client-0').ok, true);
    assert.equal(take('client-0').ok, false);
  });
});
