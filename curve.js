// The heart of the product: turn a set of private thresholds into a public curve.
//
// Every submitted amount is a threshold ("the most I'd be comfortable with"), so at
// any price point we know exactly how many people are still in. We never expose the
// submitted amounts themselves -- the curve is evaluated on a ladder of round numbers
// so a reader can't read individual answers off the breakpoints.

const NICE_STEPS = [1, 2, 5, 10, 20, 25, 50, 100, 200, 500];
const TARGET_ROWS = 10;

function niceStep(max) {
  const raw = max / TARGET_ROWS;
  return NICE_STEPS.find((n) => n >= raw) ?? NICE_STEPS.at(-1);
}

export function buildCurve(amounts) {
  const n = amounts.length;
  const max = Math.max(...amounts);
  const optOuts = amounts.filter((a) => a === 0).length;

  // Everyone opted out. Nothing to plot, and the honest answer is "don't do this".
  if (max === 0) {
    return { n, optOuts, step: 0, points: [], sweetSpot: null, allIn: null };
  }

  const step = niceStep(max);
  const points = [];
  for (let price = step; price <= max; price += step) {
    const count = amounts.filter((a) => a >= price).length;
    points.push({ price, count, total: price * count });
  }

  // Best total pot. Ties break toward the cheaper price -- same money, fewer people
  // pushed to their limit.
  let sweetSpot = points[0];
  for (const p of points) if (p.total > sweetSpot.total) sweetSpot = p;

  // Highest ladder price where nobody is excluded. Null if the lowest answer sits
  // below the first rung (including anyone who opted out entirely).
  const allIn = [...points].reverse().find((p) => p.count === n) ?? null;

  return { n, optOuts, step, points, sweetSpot, allIn };
}

// A price tier is a 1-4 bucket, not a number of dollars. These are rough midpoints
// for the "can everyone actually do this" check, and the UI shows them as "about $30"
// rather than a fake-precise figure. OSM supplies no tier at all, so today every
// venue scores as unknown -- this lights up when a paid provider is plugged in.
const TIER_ESTIMATE = { 1: 15, 2: 30, 3: 60, 4: 100 };

// The half that makes this more than a poll: score every venue on the ballot against
// the private budgets. "Who can actually afford this" is the question nobody in a
// group chat is willing to ask out loud.
export function rankVenues(venues, voteCounts, amounts, step, { prices = true } = {}) {
  const n = amounts.length;

  const ranked = venues.map((venue) => {
    const votes = voteCounts.get(venue.ref) ?? 0;
    // No money question means no affordability question, whatever the venue costs.
    const estimate = !prices || venue.priceTier == null ? null : TIER_ESTIMATE[venue.priceTier];

    if (estimate == null) return { ...venue, votes, estimate: null, at: null, afford: null };

    // Score at the same rounded rungs the curve uses, so an oddly-priced venue can't
    // be used to probe for someone's exact number.
    const at = step > 0 ? Math.ceil(estimate / step) * step : estimate;
    return { ...venue, votes, estimate, at, afford: amounts.filter((a) => a >= at).length };
  });

  // Most wanted first. Distance breaks ties because, all else equal, closer wins.
  ranked.sort((a, b) => b.votes - a.votes || a.distance - b.distance);

  // The honest headline: the most-wanted place that nobody is priced out of. Falls
  // back to the most-wanted overall when we have no price data to filter on.
  // A venue nobody ticked can't win, however cheap it is.
  const wanted = ranked.filter((v) => v.votes > 0);
  const favourite = wanted[0] ?? null;

  // What the group most wants usually wins. The exception is a near-tie where the
  // runner-up prices nobody out: swapping costs a vote or two and excludes no one.
  // Beyond that margin, overriding a clear favourite to protect one person reads as
  // the tool overruling the group, so we surface the exclusion instead of hiding it.
  const affordable = wanted.filter((v) => v.afford == null || v.afford === n);
  const tolerance = Math.max(1, Math.min(2, Math.floor(n / 4)));
  const compromise = affordable[0] ?? null;

  const takeCompromise =
    favourite &&
    compromise &&
    compromise.ref !== favourite.ref &&
    favourite.votes - compromise.votes <= tolerance;

  const winner = takeCompromise ? compromise : favourite;

  return {
    n,
    venues: ranked,
    winner,
    // Non-null only when we know the prices and the winner leaves someone behind.
    excludes: winner && winner.afford != null ? n - winner.afford : null,
    // True when the top-voted place lost to a cheaper near-tie, so the UI can say why.
    compromised: Boolean(takeCompromise),
    runnerUp: takeCompromise ? favourite : null,
    tolerance,
  };
}

const money = (v) => `$${v}`;

// One line of plain English, because most organizers will only read one line.
//
// Gifts and plans need different lines. For a gift the group pools money, so the
// interesting number is the one that maximises the total. For a dinner everyone pays
// their own way -- the total is meaningless, and optimising it would recommend the
// priciest place one person can afford while everyone else stays home.
export function summarize(curve, title, kind = 'gift') {
  return kind === 'plan' ? summarizePlan(curve, title) : summarizeGift(curve, title);
}

function summarizePlan(curve, title) {
  const { n, points, allIn, optOuts } = curve;
  if (!points.length) return `Nobody can spend anything on ${title} right now.`;

  const parts = [];
  if (allIn) {
    parts.push(`${money(allIn.price)} each works for all ${n} of you.`);
    // Points run cheapest first, so the next rung is where the group starts losing
    // people. That is the number an organiser actually needs.
    const next = points.find((p) => p.price > allIn.price);
    if (next) {
      const lost = n - next.count;
      parts.push(`At ${money(next.price)}, ${lost} ${lost === 1 ? 'person drops' : 'people drop'} out.`);
    }
  } else {
    const most = points[0];
    parts.push(`No price works for all ${n}. At ${money(most.price)} each, ${most.count} can come.`);
  }

  if (optOuts > 0) {
    parts.push(optOuts === 1 ? `1 person can't this time.` : `${optOuts} people can't this time.`);
  }
  return parts.join(' ');
}

function summarizeGift(curve, title) {
  const { n, sweetSpot, allIn, optOuts } = curve;
  if (!sweetSpot) return `Nobody can chip in for ${title} right now.`;

  const parts = [];

  if (allIn && allIn.price === sweetSpot.price) {
    parts.push(`${money(sweetSpot.price)} each. All ${n} of you are in, ${money(sweetSpot.total)} total.`);
  } else {
    parts.push(`${money(sweetSpot.price)} each. ${sweetSpot.count} of ${n} in, ${money(sweetSpot.total)} total.`);
    // Only worth saying when it is near the sweet spot. If one low answer drags the
    // all-in price to the bottom rung, the sentence is true but tells you nothing.
    if (allIn && allIn.price * 2 >= sweetSpot.price) {
      parts.push(`Everyone's fine up to ${money(allIn.price)}.`);
    }
  }

  if (optOuts > 0) {
    parts.push(optOuts === 1 ? `1 person can't chip in.` : `${optOuts} people can't chip in.`);
  }

  return parts.join(' ');
}
