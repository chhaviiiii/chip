# Chip

Find the number everyone's actually comfortable with, before you ask.

A link you drop in a group chat. Everyone privately drags a slider for the most they'd
put in; nothing is revealed to anyone until the group is full. Then everyone sees the
same curve of participation-vs-amount, and where the sweet spot lands.

Two modes:

- **Gift**: the money question only.
- **Pick a place**: a ballot of real venues near a location you give, which everyone
  ticks privately. Approval voting, not ranking.

A place room can also be marked **someone else is paying**, which drops the money
question entirely: no slider going in, no curve coming out, just the vote. That is the
`budget` column on `rooms`, and a gift is never allowed to set it.

Place rooms also collect **dietary and access needs** from a closed list in
`options.js`. Free text was rejected: it is identifying ("no coriander, as always") and
cannot be counted. Needs are revealed as counts only.

Gift rooms get a **second round** after the reveal: categories sized to the pot, which
everyone picks from. This round tallies **live**, unlike everything else, because the
sensitive question is already settled by the time anyone sees it.

Ideas are categories, not products. Real listings need prices and stock that go stale
within weeks, and Amazon's product API needs three qualifying sales before it will even
issue credentials. Each idea links to a plain search, not an affiliate link: a tool that
tells people what to spend should not earn more when the number goes up.

## Running it

```sh
npm start          # http://localhost:3000
npm test           # no network required
```

No dependencies and no build step. Node 22.5+ (uses the built-in `node:sqlite`).

| Variable | Default | |
|---|---|---|
| `PORT` | `3000` | |
| `CHIP_DB` | `chip.db` | SQLite file |
| `CHIP_ROOM_TTL_DAYS` | `60` | Rooms older than this are swept every 6h |
| `CHIP_RATE_CREATE` | `10` | Room creations per IP, then one a minute |
| `CHIP_RATE_WRITE` | `40` | Answers/closes per IP, refilling one per 10s |
| `TRUST_PROXY` | unset | Set to `1` **only** behind a proxy you control — it makes the limiter believe `X-Forwarded-For` |
| `FOURSQUARE_API_KEY` | unset | Switches the venue provider and turns on prices |

The API tests spawn a real server on a random port against a throwaway database. They
never touch the network, so plan rooms are built directly through `db.js` rather than
through the geocoding path.

## Deploying

Chip is a long-running process with a SQLite file. It needs a host that gives it both,
so Railway, Fly, Render or a plain VPS. It will **not** work on serverless (Vercel,
Lambda): there is no persistent process to listen, the filesystem is ephemeral so the
database vanishes between invocations, and the rate limiter and request queues live in
process memory.

Three settings matter on any proxied host:

| | Why |
|---|---|
| **A mounted volume**, with `CHIP_DB` pointing inside it | Otherwise `chip.db` sits on the container filesystem and **every deploy wipes every room**. |
| `TRUST_PROXY=1` | Without it every visitor arrives from the proxy's address, so they all share one rate-limit bucket and throttle each other. Only set this behind a proxy you control. |
| `FOURSQUARE_API_KEY` | Without it venue lookups fall back to Overpass: slower, and 504s are common. |

HTTPS is required for "Use my location" to work at all. Managed hosts give you that.

### Railway

Add a volume mounted at `/data`, then set:

```
CHIP_DB=/data/chip.db
TRUST_PROXY=1
FOURSQUARE_API_KEY=...
```

Leave `PORT` alone; Railway sets it and the server reads it.

## Venue data

`places.js` holds two providers behind one interface. Geocoding is always Nominatim.

| | No key | `FOURSQUARE_API_KEY` set |
|---|---|---|
| Venues | OpenStreetMap / Overpass | Foursquare Places |
| Typical lookup | 3–17s, 504s common | **~0.8s** |
| Quality | whatever has been mapped | ranked by relevance |
| Categories | `restaurant`, `bar` | `Cocktail`, `Wine Bar`, `Italian` |
| Price | none | **only with paid credits** |

Put the key in a `.env` file (gitignored; `npm start` loads it automatically).

### Price is a Premium field

This is the trap. A free Foursquare account can call the API perfectly well, but adding
`price` to `fields` makes the whole request Premium and it fails with **HTTP 429 "no API
credits remaining"** — not a quota error, an entitlement one.

`foursquareNearby` therefore asks for `price` once, and on a credits error sets
`priceFieldAllowed = false`, logs a warning, and carries on without it. Ballots still
build; the "who can afford this" column stays dark. Add credits and restart to light it
up — no code change needed.

Price tiers are buckets, not dollars. `curve.js` maps them to rough midpoints
(`TIER_ESTIMATE`) purely for the affordability check, and the UI says "about $30" rather
than pretending to a precision the data doesn't have. **These midpoints are guesses and
have never been checked against real tiers.**

### Category ids

`dinner` uses the Dining and Drinking tree, which sweeps in bars, so results are filtered
by `EXCLUDED_KINDS`. Narrower ids were tried and are worse: the documented Restaurant id
(`4bf58dd8d48988d1c4941735`) returns *nothing*, and the Arcade id returns *beaches*.
Filtering the results beats guessing further at the taxonomy.

## Design rules worth not breaking

- **Nothing is revealed until the room is full** (or the organizer closes it). This is
  the whole anti-anchoring mechanism — a partial curve leaking through the API defeats
  the product.
- **Four people minimum**, and early close is blocked below four. Under that, the curve
  is close enough to a roster that the anonymity promise stops being true.
- **The curve is evaluated on a ladder of round numbers**, never on the submitted values,
  so nobody's exact answer can be read off a breakpoint. Venue prices are rounded onto
  the same ladder for the same reason — otherwise an oddly-priced venue could be used to
  probe for an individual's number.
- **Gifts and plans optimise for different things.** A gift pools money, so the headline
  number is the one maximising the total pot. A plan doesn't — everyone pays their own
  way, so the headline is the highest price nobody is excluded at. Optimising a dinner
  for "total" recommends the priciest place one person can afford while everyone else
  stays home.
- **The most-wanted venue usually wins.** A cheaper option only overrides it in a
  near-tie (within `tolerance`, one or two votes depending on group size) where nobody
  is priced out. Overriding a clear favourite to protect one person reads as the tool
  overruling the group, so past that margin the exclusion is surfaced instead.
- **Answers stay editable until the room opens, and are frozen the instant it does.**
  Before the reveal nothing is visible, so there is nothing to game, and locking a
  mistyped number in silently skews the curve. After the reveal, a change would let
  someone steer a result they can already see.
- **Three doors open a room**: everyone answered, the organiser closed it, or the
  deadline passed. A deadline that arrives with fewer than four answers expires the
  room rather than revealing it, because the anonymity floor outranks the deadline.
- **Chip doesn't touch the money.** It ends at "here's the number".
- **Outbound map calls are serialised, not just rate limited.** Nominatim's policy is
  one request per second for the whole application, so `places.js` queues them per
  host. Per-IP limits alone wouldn't stop a hundred users from getting us banned.
- **Overpass is tried across three mirrors.** The main public instance 504s often
  enough to fail roughly a third of room creations on its own; measured 1/3 failures
  before mirrors, 0/6 after.

## Known holes

- **Nothing stops ballot stuffing.** A participant is just a random token in
  `localStorage`; a new private window is a new person. Per-IP limits are set high
  because a whole office behind one NAT is the normal case, so they only stop scripts.
  Fixing it properly means per-participant invite links, which costs the frictionless
  share that makes this spread. Currently an accepted tradeoff.
- **No price data in practice.** Foursquare gates `price` behind paid credits, so the
  affordability cross-reference — arguably the most distinctive thing here — is built,
  tested, and currently dark. Adding credits turns it on.
- **`TIER_ESTIMATE` is guesswork** and probably low for expensive cities.
- OSM tiles and Overpass are not licensed for production traffic.
- Geolocation needs HTTPS anywhere but localhost.
