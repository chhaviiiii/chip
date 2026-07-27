import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { buildCurve, rankVenues, summarize } from '../curve.js';

describe('buildCurve', () => {
  it('scores every rung of the ladder against the submitted amounts', () => {
    const curve = buildCurve([20, 30, 35, 60, 90]);

    assert.equal(curve.n, 5);
    assert.equal(curve.step, 10); // 90 / 10 rows -> 9, rounded up to a nice 10
    assert.deepEqual(
      curve.points.map((p) => [p.price, p.count, p.total]),
      [
        [10, 5, 50],
        [20, 5, 100],
        [30, 4, 120],
        [40, 2, 80],
        [50, 2, 100],
        [60, 2, 120],
        [70, 1, 70],
        [80, 1, 80],
        [90, 1, 90],
      ]
    );
  });

  it('breaks a tie on total toward the cheaper price', () => {
    // $30 and $60 both raise $120. The cheaper one asks less of everyone.
    const curve = buildCurve([20, 30, 35, 60, 90]);
    assert.equal(curve.sweetSpot.price, 30);
    assert.equal(curve.sweetSpot.total, 120);
  });

  it('reports the highest price that excludes nobody', () => {
    const curve = buildCurve([20, 30, 35, 60, 90]);
    assert.equal(curve.allIn.price, 20);
    assert.equal(curve.allIn.count, 5);
  });

  it('has no all-in price when somebody opted out', () => {
    const curve = buildCurve([0, 25, 30, 40]);
    assert.equal(curve.allIn, null);
    assert.equal(curve.optOuts, 1);
  });

  it('handles everybody naming the same number', () => {
    const curve = buildCurve([40, 40, 40, 40]);
    assert.equal(curve.allIn.price, 40);
    assert.equal(curve.sweetSpot.price, 40);
    assert.equal(curve.sweetSpot.total, 160);
  });

  it('degrades gracefully when nobody can contribute', () => {
    const curve = buildCurve([0, 0, 0, 0]);
    assert.deepEqual(curve.points, []);
    assert.equal(curve.sweetSpot, null);
    assert.equal(curve.allIn, null);
  });
});

describe('anonymity of the ladder', () => {
  // The reason the curve is evaluated on round numbers at all: if breakpoints sat on
  // the submitted values, a reader could recover individual answers from the chart.
  it('never places a rung on an arbitrary submitted amount', () => {
    const sets = [
      [23, 47, 61, 88],
      [5, 5, 17, 33, 91, 122],
      [13, 14, 15, 16],
      [7, 199, 200, 3],
    ];

    for (const amounts of sets) {
      const { step, points } = buildCurve(amounts);
      for (const point of points) {
        assert.equal(point.price % step, 0, `${point.price} is not a multiple of ${step}`);
      }
    }
  });

  it('keeps the ladder short enough to read', () => {
    for (const max of [40, 90, 200, 500, 1000]) {
      const { points } = buildCurve([1, max]);
      assert.ok(points.length <= 12, `${max} produced ${points.length} rows`);
    }
  });
});

describe('summarize, gift', () => {
  it('leads with the amount that raises the most', () => {
    const summary = summarize(buildCurve([30, 35, 40, 45]), 'Priya', 'gift');
    assert.match(summary, /^\$30 each\. All 4 of you are in, \$120 total\./);
  });

  it('mentions the all-in price when it is close to the sweet spot', () => {
    assert.match(summarize(buildCurve([20, 30, 35, 60, 90]), 'Priya', 'gift'), /fine up to \$20/);
  });

  it('drops the all-in price when one low answer drags it to the floor', () => {
    // $10 is true but useless here -- it is just the bottom rung.
    const summary = summarize(buildCurve([10, 50, 60, 70]), 'Priya', 'gift');
    assert.doesNotMatch(summary, /fine up to/);
  });

  it('says so when nobody can contribute', () => {
    assert.match(summarize(buildCurve([0, 0, 0, 0]), 'Priya', 'gift'), /Nobody can chip in/);
  });
});

describe('summarize, plan', () => {
  // A plan is not a pot. Optimising the total would recommend the priciest place a
  // single person can afford while everyone else stays home.
  it('leads with the price that excludes nobody, not the biggest total', () => {
    const summary = summarize(buildCurve([20, 25, 30, 90]), 'Dinner', 'plan');
    assert.match(summary, /^\$20 each works for all 4 of you\./);
    assert.doesNotMatch(summary, /total/);
  });

  it('names the next rung where the group starts shedding people', () => {
    assert.match(summarize(buildCurve([20, 25, 30, 90]), 'Dinner', 'plan'), /At \$30, 2 people drop out\./);
  });

  it('uses a singular verb for a single dropout', () => {
    const summary = summarize(buildCurve([30, 35, 40, 45]), 'Dinner', 'plan');
    assert.match(summary, /1 person drops out/);
  });

  it('admits when no price suits everyone', () => {
    const summary = summarize(buildCurve([0, 25, 30, 40]), 'Dinner', 'plan');
    assert.match(summary, /No price works for all 4/);
    assert.match(summary, /1 person can't this time\./);
  });
});

describe('rankVenues', () => {
  const amounts = [20, 30, 35, 60, 90];
  const step = buildCurve(amounts).step;

  const build = (spec) =>
    rankVenues(
      spec.map((s, i) => ({ ref: `v${i}`, name: s.name, priceTier: s.tier, distance: s.distance ?? i * 100 })),
      new Map(spec.map((s, i) => [`v${i}`, s.votes])),
      amounts,
      step
    );

  it('orders by votes and breaks ties on distance', () => {
    const { venues } = build([
      { name: 'Far', tier: 2, votes: 3, distance: 900 },
      { name: 'Near', tier: 2, votes: 3, distance: 100 },
      { name: 'Popular', tier: 2, votes: 5, distance: 500 },
    ]);
    assert.deepEqual(venues.map((v) => v.name), ['Popular', 'Near', 'Far']);
  });

  it('rounds a price onto the same ladder as the curve', () => {
    const { venues } = build([{ name: 'Bistro', tier: 2, votes: 1 }]);
    assert.equal(venues[0].at % step, 0);
  });

  it('rounds a price up, never down', () => {
    // Underestimating a cost is how you exclude someone by accident. Chosen so the
    // estimate falls between two rungs: tier 1 is $15 against a $20 step.
    const spread = [20, 50, 120, 200];
    const wideStep = buildCurve(spread).step;
    assert.equal(wideStep, 20, 'fixture must produce a step that straddles the estimate');

    const { venues } = rankVenues(
      [{ ref: 'a', name: 'Cheap Eats', priceTier: 1, distance: 10 }],
      new Map([['a', 1]]),
      spread,
      wideStep
    );
    assert.equal(venues[0].estimate, 15);
    assert.equal(venues[0].at, 20, 'must round $15 up to the $20 rung, not down to $0');
  });

  it('lets a clear favourite win even though it prices someone out', () => {
    const result = build([
      { name: 'Mid Bistro', tier: 2, votes: 5 },
      { name: 'Cheap Eats', tier: 1, votes: 3 },
    ]);
    assert.equal(result.tolerance, 1); // n=5
    assert.equal(result.winner.name, 'Mid Bistro');
    assert.equal(result.compromised, false);
    assert.equal(result.excludes, 1);
  });

  it('hands a near-tie to the option nobody is priced out of', () => {
    const result = build([
      { name: 'Mid Bistro', tier: 2, votes: 4 },
      { name: 'Cheap Eats', tier: 1, votes: 3 },
    ]);
    assert.equal(result.winner.name, 'Cheap Eats');
    assert.equal(result.compromised, true);
    assert.equal(result.runnerUp.name, 'Mid Bistro');
    assert.equal(result.excludes, 0);
  });

  it('widens the near-tie margin for a bigger group', () => {
    const eight = [20, 20, 30, 30, 40, 50, 60, 90];
    const result = rankVenues(
      [
        { ref: 'a', name: 'Fancy Place', priceTier: 3, distance: 100 },
        { ref: 'b', name: 'Cheap Eats', priceTier: 1, distance: 200 },
      ],
      new Map([['a', 7], ['b', 5]]),
      eight,
      buildCurve(eight).step
    );
    assert.equal(result.tolerance, 2);
    assert.equal(result.winner.name, 'Cheap Eats');
  });

  it('falls back to pure popularity when the source has no prices', () => {
    const result = build([
      { name: 'Recette', tier: null, votes: 5 },
      { name: 'Zona Rosa', tier: null, votes: 3 },
    ]);
    assert.equal(result.winner.name, 'Recette');
    assert.equal(result.compromised, false);
    assert.equal(result.excludes, null);
  });

  it('never crowns a venue nobody voted for', () => {
    const result = build([
      { name: 'Unwanted Bargain', tier: 1, votes: 0 },
      { name: 'Someone Wants It', tier: 4, votes: 2 },
    ]);
    assert.equal(result.winner.name, 'Someone Wants It');
  });

  it('ignores prices entirely when somebody else is paying', () => {
    // No money question means no affordability question, even though the venues
    // carry perfectly good price tiers.
    const result = rankVenues(
      [
        { ref: 'a', name: 'Omakase', priceTier: 4, distance: 100 },
        { ref: 'b', name: 'Cheap Eats', priceTier: 1, distance: 200 },
      ],
      new Map([['a', 4], ['b', 3]]),
      amounts,
      step,
      { prices: false }
    );

    assert.equal(result.winner.name, 'Omakase', 'most picked simply wins');
    assert.equal(result.compromised, false);
    assert.equal(result.excludes, null);
    for (const v of result.venues) assert.equal(v.afford, null);
  });

  it('has no winner when nobody voted at all', () => {
    const result = build([{ name: 'Nowhere', tier: 1, votes: 0 }]);
    assert.equal(result.winner, null);
  });
});
