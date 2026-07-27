import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildCurve, rankVenues, summarize } from './curve.js';
import {
  closeRoom,
  createRoom,
  deleteRoomsOlderThan,
  getAmounts,
  getEntry,
  getIdeaVotes,
  getNeedCounts,
  getRoom,
  getVenues,
  getVoteCounts,
  getYourNeeds,
  getYourVotes,
  newToken,
  submit,
  toggleIdeaVote,
} from './db.js';
import { IDEA_IDS, NEEDS, NEED_IDS, RECIPIENTS, RECIPIENT_IDS, giftIdeas } from './options.js';
import { CATEGORIES, PlacesError, geocode, nearby, reverse } from './places.js';
import { clientKey, createLimiter } from './ratelimit.js';

// Creating a room is the expensive one -- it makes outbound calls that get us banned
// by IP if abused. Answering is cheap, but the allowance still has to be generous:
// a whole office behind one NAT is the normal case, not an attack.
const limits = {
  // ~10 rooms up front, then one a minute.
  create: createLimiter({
    capacity: Number(process.env.CHIP_RATE_CREATE ?? 10),
    refillMs: 60_000,
  }),
  write: createLimiter({
    capacity: Number(process.env.CHIP_RATE_WRITE ?? 40),
    refillMs: 10_000,
  }),
};

const PORT = process.env.PORT ?? 3000;
const PUBLIC = fileURLToPath(new URL('./public/', import.meta.url));

// Four is the anonymity floor. Below it, the curve is close enough to a roster that
// the promise on the tin stops being true.
export const MIN_SIZE = 4;
export const MAX_SIZE = 50;
export const MAX_AMOUNT = 200;
export const AMOUNT_STEP = 5;
export const KINDS = ['gift', 'plan'];
export const CLOSES_IN_HOURS = [24, 72, 168];

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

function send(res, status, body, headers = {}) {
  res.writeHead(status, { 'cache-control': 'no-store', ...headers });
  res.end(body);
}

function json(res, status, data) {
  send(res, status, JSON.stringify(data), { 'content-type': 'application/json; charset=utf-8' });
}

async function sendFile(res, name) {
  try {
    // normalize() collapses any ../ before we join, so a crafted path can't escape public/.
    const path = join(PUBLIC, normalize('/' + name));
    if (!path.startsWith(PUBLIC)) return send(res, 403, 'forbidden');
    const body = await readFile(path);
    send(res, 200, body, { 'content-type': MIME[extname(path)] ?? 'application/octet-stream' });
  } catch {
    send(res, 404, 'not found');
  }
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 8_192) throw new Error('body too large');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
}

// The single source of truth for what a participant is allowed to know right now.
function roomState(room, token) {
  const amounts = getAmounts(room.id);
  const mine = token ? getEntry(room.id, token) : null;
  const isOrganizer = Boolean(token) && token === room.organizer_token;

  // Three doors open a room: everyone answered, the organiser gave up waiting, or the
  // deadline arrived. Without the last two, one non-responder deadlocks the group.
  const deadlinePassed = room.closes_at != null && Date.now() >= room.closes_at;
  const revealed =
    amounts.length >= room.size ||
    room.closed_at != null ||
    (deadlinePassed && amounts.length >= MIN_SIZE);

  // A deadline that arrives before four people answered cannot open the room without
  // breaking the anonymity floor, so the room just expires.
  const expired = deadlinePassed && !revealed;

  const state = {
    id: room.id,
    title: room.title,
    size: room.size,
    kind: room.kind,
    budget: room.budget === 1,
    place: room.place_label,
    category: room.category,
    count: amounts.length,
    submitted: Boolean(mine),
    yourAmount: mine?.amount ?? null,
    revealed,
    expired,
    closesAt: room.closes_at,
    closedEarly: room.closed_at != null && amounts.length < room.size,
    isOrganizer,
    // Closing early below the anonymity floor would expose the stragglers' silence
    // and make the curve readable as individuals, so the door only opens at MIN_SIZE.
    canClose: isOrganizer && !revealed && !expired && amounts.length >= MIN_SIZE,
  };

  // The ballot itself is public from the start -- you can't vote on a hidden list.
  // What stays hidden is how anyone voted, and every amount.
  if (room.kind === 'plan') {
    state.venues = getVenues(room.id);
    state.yourVotes = token ? getYourVotes(room.id, token) : [];
    state.yourNeeds = token ? getYourNeeds(room.id, token) : [];
  }

  // Nothing about the distribution crosses the wire until the room is full. The
  // locked reveal is the whole anti-anchoring mechanism; leaking a partial curve
  // through the API would quietly defeat it.
  if (revealed) {
    // When somebody else is paying there is no money question, so there is no curve
    // and nothing to say about affordability. Only the vote matters.
    if (room.budget === 1) {
      state.curve = buildCurve(amounts);
      state.summary = summarize(state.curve, room.title, room.kind);
    }
    if (room.kind === 'plan') {
      state.result = rankVenues(state.venues, getVoteCounts(room.id), amounts, state.curve?.step ?? 0, {
        prices: room.budget === 1,
      });

      // Counts only. Which need belongs to which person never leaves the database.
      state.needs = getNeedCounts(room.id)
        .map(({ need, count }) => ({ ...NEEDS.find((n) => n.id === need), count }))
        .filter((n) => n.label)
        .sort((a, b) => b.count - a.count);
    }

    // Round two: what to actually buy, sized to the pot they just agreed on.
    if (room.kind === 'gift' && state.curve?.sweetSpot) {
      const { counts, yours } = getIdeaVotes(room.id, token);
      const tally = new Map(counts.map((c) => [c.idea, c.count]));
      state.ideas = giftIdeas(state.curve.sweetSpot.total, room.recipient ?? 'any').map((idea) => ({
        ...idea,
        votes: tally.get(idea.id) ?? 0,
        yours: yours.includes(idea.id),
      }));
      state.pot = state.curve.sweetSpot.total;
    }
  }
  return state;
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host ?? 'localhost'}`);
  const path = url.pathname;

  try {
    if (req.method === 'POST') {
      const limiter = path === '/api/room' ? limits.create : limits.write;
      const { ok, retryAfter } = limiter(clientKey(req));
      if (!ok) {
        return send(
          res,
          429,
          JSON.stringify({ error: 'Slow down a moment, then try again.' }),
          { 'content-type': 'application/json; charset=utf-8', 'retry-after': String(retryAfter) }
        );
      }
    }

    if (req.method === 'POST' && path === '/api/room') {
      const { title, size, kind, where, lat, lon, category, budget, closesIn, recipient } =
        await readJson(req);
      const cleanTitle = String(title ?? '').trim().slice(0, 80);
      const cleanSize = Number(size);
      const cleanKind = KINDS.includes(kind) ? kind : 'gift';
      const cleanCategory = CATEGORIES[category] ? category : 'dinner';

      if (!cleanTitle) return json(res, 400, { error: 'Give it a name.' });
      if (!Number.isInteger(cleanSize) || cleanSize < MIN_SIZE || cleanSize > MAX_SIZE) {
        return json(res, 400, {
          error: `Group size has to be between ${MIN_SIZE} and ${MAX_SIZE}.`,
        });
      }

      let place = null;
      let venues = [];
      if (cleanKind === 'plan') {
        // Coordinates come from the browser's geolocation; the text box is the
        // fallback for when someone declines the prompt or is planning elsewhere.
        const hasPoint = Number.isFinite(Number(lat)) && Number.isFinite(Number(lon));
        const query = String(where ?? '').trim().slice(0, 120);
        if (!hasPoint && !query) return json(res, 400, { error: 'Where should we look?' });

        // Both lookups happen before the room exists, so a flaky upstream leaves
        // behind a retryable error rather than a room with an empty ballot.
        place = hasPoint ? await reverse(Number(lat), Number(lon)) : await geocode(query);
        venues = await nearby(place.lat, place.lon, cleanCategory);
      }

      const organizerToken = newToken();
      const id = createRoom({
        title: cleanTitle,
        size: cleanSize,
        kind: cleanKind,
        place,
        category: cleanKind === 'plan' ? cleanCategory : null,
        venues,
        organizerToken,
        // Only a plan can skip the money question. A gift with no money is nothing.
        budget: cleanKind === 'gift' ? true : budget !== false,
        closesAt: CLOSES_IN_HOURS.includes(Number(closesIn))
          ? Date.now() + Number(closesIn) * 3_600_000
          : null,
        recipient: cleanKind === 'gift' && RECIPIENT_IDS.has(recipient) ? recipient : null,
      });
      return json(res, 200, { id, token: organizerToken });
    }

    const entryMatch = path.match(/^\/api\/room\/([a-z0-9]+)\/entry$/);
    if (req.method === 'POST' && entryMatch) {
      const room = getRoom(entryMatch[1]);
      if (!room) return json(res, 404, { error: 'No such room.' });

      const { token, amount, votes, needs } = await readJson(req);
      if (!token || typeof token !== 'string') return json(res, 400, { error: 'Missing token.' });

      // With no money question there is no amount to send, so it is stored as zero
      // and never used. Anything a client does send is ignored.
      const n = room.budget === 1 ? Number(amount) : 0;
      if (room.budget === 1 && (!Number.isInteger(n) || n < 0 || n > MAX_AMOUNT || n % AMOUNT_STEP !== 0)) {
        return json(res, 400, { error: 'That amount is out of range.' });
      }
      // Answers stay editable until the room opens, but not a moment after: once the
      // numbers are visible, changing yours would let you steer the result.
      const current = roomState(room, token);
      if (current.revealed || current.expired) {
        return json(res, 409, { error: 'This one already closed.' });
      }

      // Only refs that are actually on this room's ballot count, so a hand-rolled
      // request can't vote for somewhere nobody was offered.
      let cleanVotes = [];
      let cleanNeeds = [];
      if (room.kind === 'plan') {
        if (Array.isArray(votes)) {
          const onBallot = new Set(getVenues(room.id).map((v) => v.ref));
          cleanVotes = [...new Set(votes)].filter((ref) => onBallot.has(ref));
        }
        if (Array.isArray(needs)) {
          cleanNeeds = [...new Set(needs)].filter((need) => NEED_IDS.has(need));
        }
      }

      submit(room.id, token, n, cleanVotes, cleanNeeds);
      return json(res, 200, roomState(room, token));
    }

    const ideaMatch = path.match(/^\/api\/room\/([a-z0-9]+)\/idea$/);
    if (req.method === 'POST' && ideaMatch) {
      const room = getRoom(ideaMatch[1]);
      if (!room) return json(res, 404, { error: 'No such room.' });

      const { token, idea, on } = await readJson(req);
      if (!token || typeof token !== 'string') return json(res, 400, { error: 'Missing token.' });
      if (!IDEA_IDS.has(idea)) return json(res, 400, { error: 'No such idea.' });

      // Round two only exists once the money question is settled, and only for people
      // who actually answered it.
      const current = roomState(room, token);
      if (room.kind !== 'gift' || !current.revealed) {
        return json(res, 409, { error: 'Not open yet.' });
      }
      if (!current.submitted) return json(res, 403, { error: 'Only people who answered can vote.' });

      toggleIdeaVote(room.id, token, idea, on !== false);
      return json(res, 200, roomState(room, token));
    }

    const closeMatch = path.match(/^\/api\/room\/([a-z0-9]+)\/close$/);
    if (req.method === 'POST' && closeMatch) {
      const room = getRoom(closeMatch[1]);
      if (!room) return json(res, 404, { error: 'No such room.' });

      const { token } = await readJson(req);
      if (!token || token !== room.organizer_token) {
        return json(res, 403, { error: 'Only whoever set this up can close it.' });
      }
      if (getAmounts(room.id).length < MIN_SIZE) {
        return json(res, 400, { error: `You need at least ${MIN_SIZE} answers first.` });
      }

      closeRoom(room.id);
      return json(res, 200, roomState(getRoom(room.id), token));
    }

    const roomMatch = path.match(/^\/api\/room\/([a-z0-9]+)$/);
    if (req.method === 'GET' && roomMatch) {
      const room = getRoom(roomMatch[1]);
      if (!room) return json(res, 404, { error: 'No such room.' });
      return json(res, 200, roomState(room, url.searchParams.get('t')));
    }

    if (req.method === 'GET' && path === '/api/options') {
      // One vocabulary, served to the browser rather than duplicated in the markup.
      return json(res, 200, { needs: NEEDS, recipients: RECIPIENTS, closesIn: CLOSES_IN_HOURS });
    }

    if (req.method === 'GET') {
      if (path === '/') return sendFile(res, 'index.html');
      if (/^\/r\/[a-z0-9]+$/.test(path)) return sendFile(res, 'room.html');
      return sendFile(res, path);
    }

    send(res, 405, 'method not allowed');
  } catch (err) {
    json(res, 400, { error: err.message ?? 'Something went wrong.' });
  }
});

const ROOM_TTL_MS = Number(process.env.CHIP_ROOM_TTL_DAYS ?? 60) * 24 * 60 * 60 * 1000;

function sweepOldRooms() {
  try {
    const removed = deleteRoomsOlderThan(ROOM_TTL_MS);
    if (removed > 0) console.log(`swept ${removed} expired room(s)`);
  } catch (err) {
    console.error('sweep failed:', err.message);
  }
}

sweepOldRooms();
// unref so the sweep timer never holds the process open on its own.
setInterval(sweepOldRooms, 6 * 60 * 60 * 1000).unref();

server.listen(PORT, () => console.log(`chip → http://localhost:${PORT}`));
