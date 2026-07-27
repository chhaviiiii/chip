// Venue lookup, kept behind a deliberately small interface: geocode()/reverse() turn
// a query or a coordinate into a point, and nearby() turns a point into a ballot.
// Swapping data sources means reimplementing nearby() and nothing else.
//
// Two providers live here. OpenStreetMap is the default and needs no credentials, but
// it carries NO price data -- every venue comes back priceTier: null and the rest of
// the app renders that as unknown rather than inventing a number. Set FOURSQUARE_API_KEY
// and the Foursquare provider takes over, which does return a 1-4 price tier.

const UA = 'chip/0.1 (group budget consensus tool)';
const NOMINATIM = 'https://nominatim.openstreetmap.org';

// The public Overpass instances are free and frequently overloaded -- 504s are common
// enough that a single endpoint fails a noticeable share of room creations. Try them
// in turn; they serve the same data.
const OVERPASS_MIRRORS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
];
const FOURSQUARE = 'https://places-api.foursquare.com/places/search';
const FOURSQUARE_VERSION = '2025-06-17';

export const BALLOT_SIZE = 12;

export const CATEGORIES = {
  dinner: {
    label: 'Dinner',
    selectors: ['["amenity"="restaurant"]'],
    fsq: '4d4b7105d754a06374d81259', // Dining and Drinking > Restaurant
  },
  drinks: {
    label: 'Drinks',
    selectors: ['["amenity"~"^(bar|pub)$"]'],
    fsq: '4bf58dd8d48988d116941735', // Bar
  },
  coffee: {
    label: 'Coffee',
    selectors: ['["amenity"="cafe"]'],
    fsq: '4bf58dd8d48988d1e0931735', // Coffee Shop
  },
  activity: {
    label: 'Something to do',
    selectors: [
      '["amenity"~"^(cinema|theatre|nightclub)$"]',
      '["leisure"~"^(bowling_alley|escape_game|trampoline_park|amusement_arcade)$"]',
    ],
    fsq: '4d4b7104d754a06370d81259', // Arts and Entertainment
  },
};

// Foursquare's "Dining and Drinking" tree is the only usable id for dinner, but it
// sweeps in bars. Narrower ids were tested and are worse: the documented Restaurant id
// returns nothing at all, and the Arcade id returns beaches. Filtering the result is
// more dependable than guessing further at the taxonomy.
const EXCLUDED_KINDS = {
  dinner: /^(bar|pub|nightclub|brewery|beer garden|lounge|.*\bbar)$/i,
  activity: /^(bar|pub|nightclub|.*\bbar)$/i,
};

export const usingPrices = () => Boolean(process.env.FOURSQUARE_API_KEY);

class PlacesError extends Error {
  constructor(message, { status = null, body = '' } = {}) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

function haversine(aLat, aLon, bLat, bLon) {
  const R = 6371e3;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(bLat - aLat);
  const dLon = toRad(bLon - aLon);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(aLat)) * Math.cos(toRad(bLat)) * Math.sin(dLon / 2) ** 2;
  return Math.round(2 * R * Math.asin(Math.sqrt(h)));
}

// Nominatim's usage policy is an absolute maximum of one request per second across
// the whole application -- not per user. Overpass asks for similar restraint. These
// queues serialise our outbound calls so a burst of room creations can't get the
// server banned, which would take the map data down for everyone.
export function createQueue(minGapMs) {
  let chain = Promise.resolve();
  let last = 0;

  return function enqueue(work) {
    const run = async () => {
      const wait = last + minGapMs - Date.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      last = Date.now();
      return work();
    };
    // Both handlers are `run` so one failed lookup doesn't wedge the queue.
    chain = chain.then(run, run);
    return chain;
  };
}

// One queue per host, since the courtesy limits are per host. Foursquare is a paid API
// we authenticate to, so it has no shared-quota problem and no gap.
const GAP_BY_ORIGIN = {
  'https://nominatim.openstreetmap.org': 1100,
  'https://places-api.foursquare.com': 0,
};
const DEFAULT_GAP = 1000;
const queues = new Map();

function queueFor(url) {
  const { origin } = new URL(url);
  if (!queues.has(origin)) {
    queues.set(origin, createQueue(GAP_BY_ORIGIN[origin] ?? DEFAULT_GAP));
  }
  return queues.get(origin);
}

async function fetchWithTimeout(url, options = {}, ms = 25_000) {
  return queueFor(url)(async () => {
    const signal = AbortSignal.timeout(ms);
    const res = await fetch(url, {
      ...options,
      signal,
      headers: { 'user-agent': UA, ...options.headers },
    });
    if (!res.ok) {
      // Keep the body: Foursquare distinguishes "you asked for a paid field" from
      // other 429s only in the message text.
      const body = await res.text().catch(() => '');
      throw new PlacesError(`Upstream returned ${res.status}`, { status: res.status, body });
    }
    return res;
  });
}

// display_name is the full "Williamsburg, Brooklyn, Kings County, New York, 11249,
// United States" chain. The first two parts are all anyone needs to recognise it.
const shortLabel = (displayName) => displayName.split(',').slice(0, 2).join(',').trim();

export async function geocode(query) {
  const url = `${NOMINATIM}/search?q=${encodeURIComponent(query)}&format=json&limit=1&addressdetails=1`;
  let results;
  try {
    results = await (await fetchWithTimeout(url)).json();
  } catch {
    throw new PlacesError("Couldn't look that place up just now. Try again in a moment.");
  }

  if (!results.length) throw new PlacesError(`Couldn't find "${query}". Try a neighbourhood or a postcode.`);

  const hit = results[0];
  return { lat: Number(hit.lat), lon: Number(hit.lon), label: shortLabel(hit.display_name) };
}

// Turn coordinates from the browser's geolocation into something a human recognises,
// so the room says "Shoreditch, Hackney" rather than a pair of decimals.
export async function reverse(lat, lon) {
  const url = `${NOMINATIM}/reverse?lat=${lat}&lon=${lon}&format=json&zoom=14`;
  try {
    const hit = await (await fetchWithTimeout(url)).json();
    if (hit?.display_name) return { lat, lon, label: shortLabel(hit.display_name) };
  } catch {
    /* fall through -- a missing label shouldn't block a room we already have a point for */
  }
  return { lat, lon, label: 'your location' };
}

function buildQuery(category, lat, lon, radius) {
  const parts = CATEGORIES[category].selectors
    .map((sel) => `node(around:${radius},${lat},${lon})${sel}["name"];`)
    .join('');
  return `[out:json][timeout:25];(${parts});out body ${BALLOT_SIZE * 4};`;
}

async function overpass(category, lat, lon, radius) {
  const body = new URLSearchParams({ data: buildQuery(category, lat, lon, radius) });
  let lastError;

  for (const mirror of OVERPASS_MIRRORS) {
    try {
      // Shorter than the default: a mirror that hasn't answered in 12s is almost
      // always a 504 in progress, and we'd rather spend the time on the next one.
      const res = await fetchWithTimeout(
        mirror,
        {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body,
        },
        12_000
      );
      const { elements = [] } = await res.json();
      return elements;
    } catch (err) {
      lastError = err;
    }
  }

  throw lastError ?? new PlacesError('No Overpass mirror answered.');
}

// Start tight so the ballot is genuinely walkable, then widen if the area is sparse
// rather than handing back three options.
const RADII = [1200, 3000, 6000];

const FREE_FIELDS = 'fsq_place_id,name,latitude,longitude,categories,distance';

// `price` is a Premium field: asking for it on an account without credits fails the
// whole request. We try for it once, and if the account can't have it we stop asking
// and carry on without prices rather than failing to build a ballot at all. If credits
// are added later, a restart picks them up.
let priceFieldAllowed = true;

const isCreditError = (err) => err.status === 429 && /credit/i.test(err.body);

async function foursquareSearch(lat, lon, category, radius, withPrice) {
  const params = new URLSearchParams({
    ll: `${lat},${lon}`,
    radius: String(radius),
    fsq_category_ids: CATEGORIES[category].fsq,
    limit: String(BALLOT_SIZE * 2),
    fields: withPrice ? `${FREE_FIELDS},price` : FREE_FIELDS,
  });

  const res = await fetchWithTimeout(`${FOURSQUARE}?${params}`, {
    headers: {
      authorization: `Bearer ${process.env.FOURSQUARE_API_KEY}`,
      'X-Places-Api-Version': FOURSQUARE_VERSION,
      accept: 'application/json',
    },
  });
  return (await res.json()).results ?? [];
}

async function foursquareNearby(lat, lon, category) {
  let results = [];

  for (const radius of RADII) {
    if (priceFieldAllowed) {
      try {
        results = await foursquareSearch(lat, lon, category, radius, true);
      } catch (err) {
        if (!isCreditError(err)) throw err;
        console.warn('foursquare: no credits for the price field, continuing without prices');
        priceFieldAllowed = false;
      }
    }

    if (!priceFieldAllowed) {
      results = await foursquareSearch(lat, lon, category, radius, false);
    }

    if (results.length >= BALLOT_SIZE) break;
  }

  return results.map((place) => ({
    ref: `fsq:${place.fsq_place_id}`,
    name: place.name,
    lat: place.latitude,
    lon: place.longitude,
    kind: place.categories?.[0]?.short_name ?? place.categories?.[0]?.name ?? null,
    // 1 (cheap) to 4 (very expensive). Null on a free account -- see priceFieldAllowed.
    priceTier: place.price ?? null,
    distance: place.distance ?? haversine(lat, lon, place.latitude, place.longitude),
  }));
}

async function osmNearby(lat, lon, category) {
  let elements = [];
  for (const radius of RADII) {
    elements = await overpass(category, lat, lon, radius);
    if (elements.length >= BALLOT_SIZE) break;
  }

  return elements
    .filter((el) => el.tags?.name?.trim())
    .map((el) => ({
      ref: `osm:${el.id}`,
      name: el.tags.name.trim(),
      lat: el.lat,
      lon: el.lon,
      kind:
        el.tags.cuisine?.split(';')[0]?.replace(/_/g, ' ') ??
        el.tags.amenity ??
        el.tags.leisure ??
        null,
      priceTier: null, // OSM has no price data. See the note at the top of this file.
      distance: haversine(lat, lon, el.lat, el.lon),
    }));
}

export async function nearby(lat, lon, category) {
  let found = [];
  try {
    found = usingPrices()
      ? await foursquareNearby(lat, lon, category)
      : await osmNearby(lat, lon, category);
  } catch {
    throw new PlacesError("Couldn't reach the map data just now. Try again in a moment.");
  }

  // Both sources hold the same venue more than once. Name is a coarse key, but it's
  // the one a voter would use to spot a duplicate on the ballot.
  const exclude = EXCLUDED_KINDS[category];
  const seen = new Set();
  const venues = found.filter((venue) => {
    if (exclude && venue.kind && exclude.test(venue.kind)) return false;
    const key = venue.name.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  if (!venues.length) throw new PlacesError("Couldn't find anywhere nearby for that. Try a different spot.");

  venues.sort((a, b) => a.distance - b.distance);
  return venues.slice(0, BALLOT_SIZE);
}

export { PlacesError };
