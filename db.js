import { DatabaseSync } from 'node:sqlite';
import { randomBytes } from 'node:crypto';

const db = new DatabaseSync(process.env.CHIP_DB ?? 'chip.db');

db.exec(`
  PRAGMA journal_mode = WAL;

  CREATE TABLE IF NOT EXISTS rooms (
    id          TEXT PRIMARY KEY,
    title       TEXT NOT NULL,
    size        INTEGER NOT NULL,
    kind        TEXT NOT NULL DEFAULT 'gift',
    created_at  INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS entries (
    room_id     TEXT NOT NULL REFERENCES rooms(id),
    token       TEXT NOT NULL,
    amount      INTEGER NOT NULL,
    created_at  INTEGER NOT NULL,
    PRIMARY KEY (room_id, token)
  );

  -- The ballot, frozen at room creation. It must not shift between the first voter
  -- and the last, so we store what the map returned rather than re-querying.
  CREATE TABLE IF NOT EXISTS venues (
    room_id     TEXT NOT NULL REFERENCES rooms(id),
    ref         TEXT NOT NULL,
    name        TEXT NOT NULL,
    lat         REAL NOT NULL,
    lon         REAL NOT NULL,
    kind        TEXT,
    price_tier  INTEGER,
    distance    INTEGER NOT NULL,
    PRIMARY KEY (room_id, ref)
  );

  CREATE TABLE IF NOT EXISTS votes (
    room_id     TEXT NOT NULL REFERENCES rooms(id),
    token       TEXT NOT NULL,
    ref         TEXT NOT NULL,
    PRIMARY KEY (room_id, token, ref)
  );

  -- Dietary and access needs. Stored exactly like votes: per person, revealed only
  -- as counts, never joined back to anything that identifies who.
  CREATE TABLE IF NOT EXISTS needs (
    room_id     TEXT NOT NULL REFERENCES rooms(id),
    token       TEXT NOT NULL,
    need        TEXT NOT NULL,
    PRIMARY KEY (room_id, token, need)
  );

  -- Round two on a gift room. Unlike everything else these tally live, because the
  -- sensitive question is already settled by the time anyone sees this.
  CREATE TABLE IF NOT EXISTS idea_votes (
    room_id     TEXT NOT NULL REFERENCES rooms(id),
    token       TEXT NOT NULL,
    idea        TEXT NOT NULL,
    PRIMARY KEY (room_id, token, idea)
  );
`);

// Guarded migrations -- this database predates the plan and map features.
for (const column of [
  `kind TEXT NOT NULL DEFAULT 'gift'`,
  `place_label TEXT`,
  `lat REAL`,
  `lon REAL`,
  `category TEXT`,
  `organizer_token TEXT`,
  `closed_at INTEGER`,
  // 0 when somebody else is paying, so the money question is skipped entirely.
  `budget INTEGER NOT NULL DEFAULT 1`,
  // When the organiser set a deadline, and who a gift is for.
  `closes_at INTEGER`,
  `recipient TEXT`,
]) {
  try {
    db.exec(`ALTER TABLE rooms ADD COLUMN ${column}`);
  } catch {
    /* already there */
  }
}

// Ambiguous glyphs removed -- these ids get read aloud and retyped.
const ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';

function slug(len = 7) {
  const bytes = randomBytes(len);
  let out = '';
  for (const b of bytes) out += ALPHABET[b % ALPHABET.length];
  return out;
}

export function newToken() {
  return randomBytes(16).toString('hex');
}

export function createRoom({
  title,
  size,
  kind,
  place = null,
  category = null,
  venues = [],
  organizerToken,
  budget = true,
  closesAt = null,
  recipient = null,
}) {
  const id = slug();
  db.prepare(
    `INSERT INTO rooms (id, title, size, kind, place_label, lat, lon, category,
                        organizer_token, budget, closes_at, recipient, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    title,
    size,
    kind,
    place?.label ?? null,
    place?.lat ?? null,
    place?.lon ?? null,
    category,
    organizerToken,
    budget ? 1 : 0,
    closesAt,
    recipient,
    Date.now()
  );

  const stmt = db.prepare(
    `INSERT INTO venues (room_id, ref, name, lat, lon, kind, price_tier, distance)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  );
  for (const v of venues) {
    stmt.run(id, v.ref, v.name, v.lat, v.lon, v.kind, v.priceTier, v.distance);
  }
  return id;
}

export function getRoom(id) {
  return db.prepare('SELECT * FROM rooms WHERE id = ?').get(id) ?? null;
}

export function getAmounts(roomId) {
  return db
    .prepare('SELECT amount FROM entries WHERE room_id = ? ORDER BY amount')
    .all(roomId)
    .map((r) => r.amount);
}

export function getEntry(roomId, token) {
  return db.prepare('SELECT * FROM entries WHERE room_id = ? AND token = ?').get(roomId, token) ?? null;
}

// Rooms are single-use and nobody comes back to one after a few days. Without this
// the database grows forever and old answers linger long after they mattered.
export function deleteRoomsOlderThan(maxAgeMs) {
  const cutoff = Date.now() - maxAgeMs;
  const stale = 'SELECT id FROM rooms WHERE created_at < ?';

  let removed = 0;
  db.exec('BEGIN');
  try {
    for (const table of ['entries', 'votes', 'venues', 'needs', 'idea_votes']) {
      db.prepare(`DELETE FROM ${table} WHERE room_id IN (${stale})`).run(cutoff);
    }
    removed = db.prepare('DELETE FROM rooms WHERE created_at < ?').run(cutoff).changes;
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return removed;
}

export function closeRoom(roomId) {
  db.prepare('UPDATE rooms SET closed_at = ? WHERE id = ? AND closed_at IS NULL').run(
    Date.now(),
    roomId
  );
}

export function getVenues(roomId) {
  return db
    .prepare(
      `SELECT ref, name, lat, lon, kind, price_tier AS priceTier, distance
       FROM venues WHERE room_id = ? ORDER BY distance`
    )
    .all(roomId);
}

export function getVoteCounts(roomId) {
  const rows = db
    .prepare('SELECT ref, COUNT(*) AS votes FROM votes WHERE room_id = ? GROUP BY ref')
    .all(roomId);
  return new Map(rows.map((r) => [r.ref, r.votes]));
}

export function getYourVotes(roomId, token) {
  return db
    .prepare('SELECT ref FROM votes WHERE room_id = ? AND token = ?')
    .all(roomId, token)
    .map((r) => r.ref);
}

// An answer can be revised right up until the room opens. Nothing is visible before
// then, so there is nothing to second-guess against, and the alternative is that one
// mistyped number is locked in and quietly skews the result. The caller is responsible
// for refusing this once the room has been revealed.
export function submit(roomId, token, amount, votes = [], needs = []) {
  db.exec('BEGIN');
  try {
    const existing = getEntry(roomId, token);
    if (existing) {
      db.prepare('UPDATE entries SET amount = ? WHERE room_id = ? AND token = ?').run(
        amount,
        roomId,
        token
      );
    } else {
      db.prepare(
        'INSERT INTO entries (room_id, token, amount, created_at) VALUES (?, ?, ?, ?)'
      ).run(roomId, token, amount, Date.now());
    }

    // Replace wholesale rather than merge, so unticking something actually removes it.
    for (const [table, column, values] of [
      ['votes', 'ref', votes],
      ['needs', 'need', needs],
    ]) {
      db.prepare(`DELETE FROM ${table} WHERE room_id = ? AND token = ?`).run(roomId, token);
      const stmt = db.prepare(
        `INSERT OR IGNORE INTO ${table} (room_id, token, ${column}) VALUES (?, ?, ?)`
      );
      for (const value of values) stmt.run(roomId, token, value);
    }

    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return true;
}

export function getNeedCounts(roomId) {
  return db
    .prepare('SELECT need, COUNT(*) AS count FROM needs WHERE room_id = ? GROUP BY need')
    .all(roomId);
}

export function getYourNeeds(roomId, token) {
  return db
    .prepare('SELECT need FROM needs WHERE room_id = ? AND token = ?')
    .all(roomId, token)
    .map((r) => r.need);
}

export function toggleIdeaVote(roomId, token, idea, on) {
  if (on) {
    db.prepare('INSERT OR IGNORE INTO idea_votes (room_id, token, idea) VALUES (?, ?, ?)').run(
      roomId,
      token,
      idea
    );
  } else {
    db.prepare('DELETE FROM idea_votes WHERE room_id = ? AND token = ? AND idea = ?').run(
      roomId,
      token,
      idea
    );
  }
}

export function getIdeaVotes(roomId, token) {
  const counts = db
    .prepare('SELECT idea, COUNT(*) AS count FROM idea_votes WHERE room_id = ? GROUP BY idea')
    .all(roomId);
  const yours = db
    .prepare('SELECT idea FROM idea_votes WHERE room_id = ? AND token = ?')
    .all(roomId, token ?? '')
    .map((r) => r.idea);
  return { counts, yours };
}
