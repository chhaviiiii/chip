// A token bucket per client, held in memory.
//
// This is deliberately not a general-purpose limiter. It exists for one reason: room
// creation makes unauthenticated outbound calls to Nominatim and Overpass, both of
// which ban by IP. Without a cap here, one script pointed at POST /api/room gets the
// whole server cut off from the map data.

const SWEEP_EVERY = 5 * 60_000;

export function createLimiter({ capacity, refillMs, now = Date.now }) {
  const buckets = new Map();
  let lastSweep = now();

  function sweep(t) {
    // A bucket that has had time to refill completely is indistinguishable from a
    // fresh one, so it can be dropped rather than held forever.
    const idleFor = capacity * refillMs;
    for (const [key, bucket] of buckets) {
      if (t - bucket.updated > idleFor) buckets.delete(key);
    }
    lastSweep = t;
  }

  return function take(key) {
    const t = now();
    if (t - lastSweep > SWEEP_EVERY) sweep(t);

    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = { tokens: capacity, updated: t };
      buckets.set(key, bucket);
    }

    const earned = Math.floor((t - bucket.updated) / refillMs);
    if (earned > 0) {
      bucket.tokens = Math.min(capacity, bucket.tokens + earned);
      bucket.updated += earned * refillMs;
    }

    if (bucket.tokens <= 0) {
      const retryAfter = Math.ceil((bucket.updated + refillMs - t) / 1000);
      return { ok: false, retryAfter: Math.max(1, retryAfter) };
    }

    bucket.tokens -= 1;
    return { ok: true };
  };
}

// Behind a proxy the socket address is the proxy's. X-Forwarded-For is trivially
// spoofed, so it is only consulted when the deployment explicitly opts in.
let warnedAboutProxy = false;

export function clientKey(req) {
  const forwarded = req.headers['x-forwarded-for'];

  if (process.env.TRUST_PROXY === '1') {
    if (forwarded) return forwarded.split(',')[0].trim();
  } else if (forwarded && !warnedAboutProxy) {
    // Every visitor arrives from the proxy's address, so they all share one bucket
    // and rate-limit each other. Silent, and looks exactly like the app being broken
    // under load, so say it loudly once.
    warnedAboutProxy = true;
    console.warn(
      'X-Forwarded-For is present but TRUST_PROXY is not set. Every visitor is ' +
        'sharing a single rate-limit bucket. Set TRUST_PROXY=1 if a proxy you ' +
        'control sits in front of this.'
    );
  }

  return req.socket.remoteAddress ?? 'unknown';
}
