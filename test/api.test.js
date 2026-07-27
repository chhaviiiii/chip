import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { after, before, describe, it } from 'node:test';

import { createGiftRoom, startServer } from './helpers.js';

// Plan rooms are created directly through db.js rather than the API, because the API
// path geocodes and queries Overpass -- the tests must not depend on the network.
async function openDb(dbPath) {
  process.env.CHIP_DB = dbPath;
  return import('../db.js');
}

let server;
before(async () => {
  server = await startServer();
});
after(async () => server?.stop());

describe('creating a room', () => {
  it('rejects a group too small to stay anonymous', async () => {
    const { status, body } = await server.post('/api/room', { title: 'x', size: 3, kind: 'gift' });
    assert.equal(status, 400);
    assert.match(body.error, /between 4 and 50/);
  });

  it('rejects an oversized group and a missing title', async () => {
    assert.equal((await server.post('/api/room', { title: 'x', size: 51, kind: 'gift' })).status, 400);
    assert.equal((await server.post('/api/room', { title: '  ', size: 8, kind: 'gift' })).status, 400);
  });

  it('will not build a plan room without somewhere to look', async () => {
    const { status, body } = await server.post('/api/room', {
      title: 'Dinner',
      size: 4,
      kind: 'plan',
      where: '',
    });
    assert.equal(status, 400);
    assert.match(body.error, /Where should we look/);
  });

  it('gives a gift room no location and no ballot', async () => {
    const room = await createGiftRoom(server);
    const { body } = await server.get(`/api/room/${room.id}`);
    assert.equal(body.place, null);
    assert.equal(body.category, null);
    assert.equal(body.venues, undefined);
  });

  it('404s an unknown room', async () => {
    assert.equal((await server.get('/api/room/nosuchroom')).status, 404);
  });
});

describe('the reveal lock', () => {
  it('leaks nothing about the distribution until the room is full', async () => {
    const room = await createGiftRoom(server, { size: 4 });
    for (const [token, amount] of [[room.token, 40], ['b', 25], ['c', 60]]) {
      await server.post(`/api/room/${room.id}/entry`, { token, amount });
    }

    // As a participant...
    const mine = (await server.get(`/api/room/${room.id}?t=${room.token}`)).body;
    assert.equal(mine.revealed, false);
    assert.equal(mine.curve, undefined);
    assert.equal(mine.summary, undefined);
    assert.equal(mine.count, 3);

    // ...and as somebody who just has the link.
    const stranger = (await server.get(`/api/room/${room.id}`)).body;
    assert.equal(stranger.curve, undefined);
    assert.equal(stranger.yourAmount, null);
    assert.equal(stranger.submitted, false);

    // The last answer opens it for everyone.
    const full = (await server.post(`/api/room/${room.id}/entry`, { token: 'd', amount: 45 })).body;
    assert.equal(full.revealed, true);
    assert.ok(full.curve.points.length > 0);
  });

  it('never returns the organizer token to anyone', async () => {
    const room = await createGiftRoom(server);
    for (const view of [`/api/room/${room.id}`, `/api/room/${room.id}?t=${room.token}`]) {
      const { body } = await server.get(view);
      const keys = Object.keys(body);
      assert.ok(!keys.includes('organizer_token'), keys.join(','));
      assert.ok(!keys.includes('token'), keys.join(','));
      assert.ok(!JSON.stringify(body).includes(room.token), 'token appeared in the payload');
    }
  });
});

describe('submitting an amount', () => {
  it('rejects amounts off the step or out of range', async () => {
    const room = await createGiftRoom(server);
    for (const amount of [33, -5, 205, 12.5]) {
      const { status } = await server.post(`/api/room/${room.id}/entry`, { token: 'a', amount });
      assert.equal(status, 400, `accepted ${amount}`);
    }
  });

  it('accepts zero as "I can\'t this time"', async () => {
    const room = await createGiftRoom(server);
    const { status, body } = await server.post(`/api/room/${room.id}/entry`, { token: 'a', amount: 0 });
    assert.equal(status, 200);
    assert.equal(body.yourAmount, 0);
    assert.equal(body.submitted, true);
  });

  it('lets you correct your answer until the room opens', async () => {
    // Nothing is visible before the reveal, so there is nothing to game. What this
    // does prevent is one mistyped number silently skewing the whole curve.
    const room = await createGiftRoom(server);
    await server.post(`/api/room/${room.id}/entry`, { token: 'a', amount: 200 });
    const { body } = await server.post(`/api/room/${room.id}/entry`, { token: 'a', amount: 40 });

    assert.equal(body.yourAmount, 40, 'the correction must stick');
    assert.equal(body.count, 1, 'and must not count as a second person');
  });

  it('refuses a change once the room has opened', async () => {
    const room = await createGiftRoom(server, { size: 4 });
    for (const [token, amount] of [['a', 20], ['b', 30], ['c', 40], ['d', 50]]) {
      await server.post(`/api/room/${room.id}/entry`, { token, amount });
    }

    const { status } = await server.post(`/api/room/${room.id}/entry`, { token: 'a', amount: 200 });
    assert.equal(status, 409, 'changing after the reveal would let you steer the result');
    assert.equal((await server.get(`/api/room/${room.id}?t=a`)).body.yourAmount, 20);
  });

  it('turns latecomers away once the room is full', async () => {
    const room = await createGiftRoom(server, { size: 4 });
    for (const [token, amount] of [['a', 20], ['b', 30], ['c', 40], ['d', 50]]) {
      await server.post(`/api/room/${room.id}/entry`, { token, amount });
    }
    const { status, body } = await server.post(`/api/room/${room.id}/entry`, { token: 'e', amount: 60 });
    assert.equal(status, 409);
    assert.match(body.error, /already closed/);
  });
});

describe('closing early', () => {
  const fill = async (roomId, tokens) => {
    for (const [token, amount] of tokens) {
      await server.post(`/api/room/${roomId}/entry`, { token, amount });
    }
  };

  it('refuses below the anonymity floor, however many are outstanding', async () => {
    const room = await createGiftRoom(server, { size: 8 });
    await fill(room.id, [[room.token, 40], ['b', 25], ['c', 60]]);

    assert.equal((await server.get(`/api/room/${room.id}?t=${room.token}`)).body.canClose, false);
    const { status, body } = await server.post(`/api/room/${room.id}/close`, { token: room.token });
    assert.equal(status, 400);
    assert.match(body.error, /at least 4/);
  });

  it('lets only the organizer close it', async () => {
    const room = await createGiftRoom(server, { size: 8 });
    await fill(room.id, [[room.token, 40], ['b', 25], ['c', 60], ['d', 45]]);

    assert.equal((await server.get(`/api/room/${room.id}?t=b`)).body.canClose, false);
    const denied = await server.post(`/api/room/${room.id}/close`, { token: 'b' });
    assert.equal(denied.status, 403);

    const guessed = await server.post(`/api/room/${room.id}/close`, { token: '' });
    assert.equal(guessed.status, 403);

    assert.equal((await server.get(`/api/room/${room.id}?t=${room.token}`)).body.canClose, true);
    const { status, body } = await server.post(`/api/room/${room.id}/close`, { token: room.token });
    assert.equal(status, 200);
    assert.equal(body.revealed, true);
    assert.equal(body.closedEarly, true);
    assert.equal(body.curve.n, 4, 'the curve covers only the people who answered');
  });

  it('turns away anyone who answers after the close', async () => {
    const room = await createGiftRoom(server, { size: 8 });
    await fill(room.id, [[room.token, 40], ['b', 25], ['c', 60], ['d', 45]]);
    await server.post(`/api/room/${room.id}/close`, { token: room.token });

    const { status } = await server.post(`/api/room/${room.id}/entry`, { token: 'late', amount: 30 });
    assert.equal(status, 409);
  });
});

describe('voting on a ballot', () => {
  it("counts only venues actually on this room's ballot", async () => {
    const db = await openDb(server.dbPath);
    const roomId = db.createRoom({
      title: 'Dinner',
      size: 4,
      kind: 'plan',
      place: { label: 'Somewhere', lat: 0, lon: 0 },
      category: 'dinner',
      organizerToken: 'org',
      venues: [
        { ref: 'v1', name: 'Real Place', lat: 0, lon: 0, kind: 'thai', priceTier: null, distance: 100 },
        { ref: 'v2', name: 'Other Place', lat: 0, lon: 0, kind: 'pizza', priceTier: null, distance: 200 },
      ],
    });

    const { body } = await server.post(`/api/room/${roomId}/entry`, {
      token: 'a',
      amount: 30,
      votes: ['v1', 'v1', 'not-on-ballot', 'osm:999999'],
    });

    assert.deepEqual(body.yourVotes, ['v1'], 'duplicates collapse and forgeries are dropped');
  });

  it('shows the ballot before the reveal but no tallies', async () => {
    const db = await openDb(server.dbPath);
    const roomId = db.createRoom({
      title: 'Dinner',
      size: 4,
      kind: 'plan',
      place: { label: 'Somewhere', lat: 0, lon: 0 },
      category: 'dinner',
      organizerToken: 'org',
      venues: [{ ref: 'v1', name: 'Real Place', lat: 0, lon: 0, kind: 'thai', priceTier: null, distance: 100 }],
    });

    await server.post(`/api/room/${roomId}/entry`, { token: 'a', amount: 30, votes: ['v1'] });
    const { body } = await server.get(`/api/room/${roomId}`);

    assert.equal(body.venues.length, 1, 'you cannot vote on a hidden list');
    assert.equal(body.result, undefined, 'but the tally stays sealed');
  });
});

describe('when somebody else is paying', () => {
  const makeRoom = async (budget) => {
    const db = await openDb(server.dbPath);
    return db.createRoom({
      title: 'Paid lunch',
      size: 4,
      kind: 'plan',
      place: { label: 'Somewhere', lat: 0, lon: 0 },
      category: 'dinner',
      organizerToken: 'org',
      budget,
      venues: [
        { ref: 'v1', name: 'Pizza', lat: 0, lon: 0, kind: 'Pizza', priceTier: 1, distance: 100 },
        { ref: 'v2', name: 'Sushi', lat: 0, lon: 0, kind: 'Sushi', priceTier: 4, distance: 200 },
      ],
    });
  };

  it('accepts an answer with no amount at all', async () => {
    const roomId = await makeRoom(false);
    const { status, body } = await server.post(`/api/room/${roomId}/entry`, {
      token: 'a',
      votes: ['v1'],
    });
    assert.equal(status, 200);
    assert.equal(body.submitted, true);
    assert.equal(body.budget, false);
    assert.deepEqual(body.yourVotes, ['v1']);
  });

  it('reveals the vote but no curve and no summary', async () => {
    const roomId = await makeRoom(false);
    for (const token of ['a', 'b', 'c', 'd']) {
      await server.post(`/api/room/${roomId}/entry`, { token, votes: ['v2'] });
    }

    const { body } = await server.get(`/api/room/${roomId}`);
    assert.equal(body.revealed, true);
    assert.equal(body.curve, undefined, 'there is no money question to chart');
    assert.equal(body.summary, undefined);
    assert.equal(body.result.winner.name, 'Sushi');
    assert.equal(body.result.n, 4, 'headcount still comes from the answers');
    for (const v of body.result.venues) assert.equal(v.afford, null);
  });

  it('still asks for money when nobody else is paying', async () => {
    const roomId = await makeRoom(true);
    const bad = await server.post(`/api/room/${roomId}/entry`, { token: 'a', votes: ['v1'] });
    assert.equal(bad.status, 400, 'a missing amount must not pass as zero');

    for (const [token, amount] of [['a', 20], ['b', 30], ['c', 40], ['d', 50]]) {
      await server.post(`/api/room/${roomId}/entry`, { token, amount, votes: ['v1'] });
    }
    const { body } = await server.get(`/api/room/${roomId}`);
    assert.ok(body.curve, 'the curve comes back when money is involved');
    assert.ok(body.summary);
  });

  it('will not let a gift skip the money question', async () => {
    const { body } = await server.post('/api/room', {
      title: 'Gift',
      size: 4,
      kind: 'gift',
      budget: false,
    });
    const state = await server.get(`/api/room/${body.id}`);
    assert.equal(state.body.budget, true, 'a gift with no money is nothing');
  });
});

describe('dietary and access needs', () => {
  const planRoom = async () => {
    const db = await openDb(server.dbPath);
    return db.createRoom({
      title: 'Dinner',
      size: 4,
      kind: 'plan',
      place: { label: 'Somewhere', lat: 0, lon: 0 },
      category: 'dinner',
      organizerToken: 'org',
      venues: [{ ref: 'v1', name: 'Pizza', lat: 0, lon: 0, kind: 'Pizza', priceTier: null, distance: 10 }],
    });
  };

  it('keeps needs hidden until the reveal, then shows counts only', async () => {
    const roomId = await planRoom();
    const answers = [
      ['a', ['vegetarian', 'nut_allergy']],
      ['b', ['vegetarian']],
      ['c', []],
      ['d', ['step_free']],
    ];
    for (const [token, needs] of answers.slice(0, 3)) {
      await server.post(`/api/room/${roomId}/entry`, { token, amount: 30, votes: ['v1'], needs });
    }
    assert.equal((await server.get(`/api/room/${roomId}`)).body.needs, undefined, 'sealed until full');

    await server.post(`/api/room/${roomId}/entry`, { token: 'd', amount: 30, votes: ['v1'], needs: ['step_free'] });
    const { body } = await server.get(`/api/room/${roomId}`);

    assert.deepEqual(
      body.needs.map((n) => [n.id, n.count]),
      [['vegetarian', 2], ['nut_allergy', 1], ['step_free', 1]]
    );
    // Nothing in the payload ties a need to a person.
    assert.ok(!JSON.stringify(body).includes('"token"'));
  });

  it('drops needs that are not on the list', async () => {
    const roomId = await planRoom();
    const { body } = await server.post(`/api/room/${roomId}/entry`, {
      token: 'a',
      amount: 30,
      needs: ['vegetarian', 'no_coriander', '<script>'],
    });
    assert.deepEqual(body.yourNeeds, ['vegetarian']);
  });

  it('replaces needs on a correction rather than merging them', async () => {
    const roomId = await planRoom();
    await server.post(`/api/room/${roomId}/entry`, { token: 'a', amount: 30, needs: ['vegan', 'halal'] });
    const { body } = await server.post(`/api/room/${roomId}/entry`, { token: 'a', amount: 30, needs: ['vegan'] });
    assert.deepEqual(body.yourNeeds, ['vegan'], 'unticking must actually remove it');
  });
});

describe('deadlines', () => {
  const roomClosingAt = async (closesAt, size = 8) => {
    const db = await openDb(server.dbPath);
    return db.createRoom({
      title: 'Deadline',
      size,
      kind: 'gift',
      organizerToken: 'org',
      closesAt,
    });
  };

  it('opens itself once the deadline passes, if enough people answered', async () => {
    // Answer while the room is still open, then wind the deadline back, because the
    // server rightly refuses answers once it has passed.
    const roomId = await roomClosingAt(Date.now() + 60_000);
    for (const [token, amount] of [['a', 20], ['b', 30], ['c', 40], ['d', 50]]) {
      await server.post(`/api/room/${roomId}/entry`, { token, amount });
    }

    const before = (await server.get(`/api/room/${roomId}`)).body;
    assert.equal(before.revealed, false, 'four of eight, deadline not yet reached');
    assert.equal(before.expired, false);

    const raw = new DatabaseSync(server.dbPath);
    raw.prepare('UPDATE rooms SET closes_at = ? WHERE id = ?').run(Date.now() - 1000, roomId);
    raw.close();

    const after = (await server.get(`/api/room/${roomId}`)).body;
    assert.equal(after.revealed, true, 'the deadline is the third door');
    assert.equal(after.expired, false);
    assert.equal(after.curve.n, 4, 'built from whoever answered');
    assert.ok(after.summary);
  });

  it('expires instead of revealing when too few answered', async () => {
    const roomId = await roomClosingAt(Date.now() - 1000);
    const { body } = await server.get(`/api/room/${roomId}`);
    assert.equal(body.expired, true);
    assert.equal(body.revealed, false, 'three answers can never be shown anonymously');
    assert.equal(body.curve, undefined);
  });

  it('refuses answers after the deadline', async () => {
    const roomId = await roomClosingAt(Date.now() - 1000);
    const { status } = await server.post(`/api/room/${roomId}/entry`, { token: 'a', amount: 30 });
    assert.equal(status, 409);
  });

  it('rejects a deadline that is not one of the offered lengths', async () => {
    const { body } = await server.post('/api/room', {
      title: 'x',
      size: 4,
      kind: 'gift',
      closesIn: 99999,
    });
    assert.equal((await server.get(`/api/room/${body.id}`)).body.closesAt, null);
  });
});

describe('gift ideas, round two', () => {
  const openGiftRoom = async () => {
    const { body: room } = await server.post('/api/room', {
      title: 'Leaving gift',
      size: 4,
      kind: 'gift',
      recipient: 'colleague',
    });
    for (const [token, amount] of [[room.token, 40], ['b', 30], ['c', 40], ['d', 30]]) {
      await server.post(`/api/room/${room.id}/entry`, { token, amount });
    }
    return room;
  };

  it('suggests ideas sized to the pot, once the money is settled', async () => {
    const room = await openGiftRoom();
    const { body } = await server.get(`/api/room/${room.id}?t=${room.token}`);

    assert.ok(body.pot > 0);
    assert.ok(body.ideas.length > 0);
    for (const idea of body.ideas) {
      assert.ok(idea.label && idea.search.startsWith('https://'), 'every idea needs a real link');
      assert.equal(idea.votes, 0);
    }
  });

  it('tallies round two live, unlike the money question', async () => {
    const room = await openGiftRoom();
    const idea = (await server.get(`/api/room/${room.id}?t=${room.token}`)).body.ideas[0].id;

    const { body } = await server.post(`/api/room/${room.id}/idea`, { token: room.token, idea, on: true });
    const mine = body.ideas.find((i) => i.id === idea);
    assert.equal(mine.votes, 1);
    assert.equal(mine.yours, true);

    const off = await server.post(`/api/room/${room.id}/idea`, { token: room.token, idea, on: false });
    assert.equal(off.body.ideas.find((i) => i.id === idea).votes, 0, 'a vote must be retractable');
  });

  it('only lets people who answered vote on ideas', async () => {
    const room = await openGiftRoom();
    const idea = (await server.get(`/api/room/${room.id}?t=${room.token}`)).body.ideas[0].id;
    const { status } = await server.post(`/api/room/${room.id}/idea`, { token: 'stranger', idea, on: true });
    assert.equal(status, 403);
  });

  it('refuses ideas before the money question is settled', async () => {
    const { body: room } = await server.post('/api/room', { title: 'Gift', size: 4, kind: 'gift' });
    await server.post(`/api/room/${room.id}/entry`, { token: room.token, amount: 40 });
    const { status } = await server.post(`/api/room/${room.id}/idea`, {
      token: room.token,
      idea: 'book',
      on: true,
    });
    assert.equal(status, 409);
  });

  it('rejects an idea that is not on the list', async () => {
    const room = await openGiftRoom();
    const { status } = await server.post(`/api/room/${room.id}/idea`, {
      token: room.token,
      idea: 'a-pony',
      on: true,
    });
    assert.equal(status, 400);
  });

  it('offers nothing to a place room', async () => {
    const db = await openDb(server.dbPath);
    const roomId = db.createRoom({
      title: 'Dinner',
      size: 4,
      kind: 'plan',
      place: { label: 'Somewhere', lat: 0, lon: 0 },
      category: 'dinner',
      organizerToken: 'org',
      venues: [{ ref: 'v1', name: 'Pizza', lat: 0, lon: 0, kind: 'Pizza', priceTier: null, distance: 10 }],
    });
    for (const token of ['a', 'b', 'c', 'd']) {
      await server.post(`/api/room/${roomId}/entry`, { token, amount: 30, votes: ['v1'] });
    }
    assert.equal((await server.get(`/api/room/${roomId}`)).body.ideas, undefined);
  });
});

describe('rate limiting', () => {
  it('caps room creation and says when to retry', async () => {
    const strict = await startServer({ CHIP_RATE_CREATE: '3' });
    try {
      for (let i = 0; i < 3; i++) {
        const { status } = await strict.post('/api/room', { title: 'x', size: 4, kind: 'gift' });
        assert.equal(status, 200, `request ${i + 1} should have been allowed`);
      }

      const res = await fetch(`${strict.base}/api/room`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'x', size: 4, kind: 'gift' }),
      });
      assert.equal(res.status, 429);
      assert.ok(Number(res.headers.get('retry-after')) >= 1, 'must send Retry-After');
      assert.match((await res.json()).error, /Slow down/);
    } finally {
      await strict.stop();
    }
  });

  it('counts a rejected room against the budget too', async () => {
    // Otherwise the cheapest way to spend our Nominatim quota is to send garbage.
    const strict = await startServer({ CHIP_RATE_CREATE: '2' });
    try {
      await strict.post('/api/room', { title: '', size: 4, kind: 'gift' }); // 400
      await strict.post('/api/room', { title: 'x', size: 2, kind: 'gift' }); // 400
      const { status } = await strict.post('/api/room', { title: 'x', size: 4, kind: 'gift' });
      assert.equal(status, 429);
    } finally {
      await strict.stop();
    }
  });

  it('leaves reads alone', async () => {
    const strict = await startServer({ CHIP_RATE_CREATE: '1' });
    try {
      const { body } = await strict.post('/api/room', { title: 'x', size: 4, kind: 'gift' });
      for (let i = 0; i < 20; i++) {
        assert.equal((await strict.get(`/api/room/${body.id}`)).status, 200);
      }
    } finally {
      await strict.stop();
    }
  });
});

describe('expiring old rooms', () => {
  it('removes a room and everything hanging off it', async () => {
    const db = await openDb(server.dbPath);
    const roomId = db.createRoom({
      title: 'Ancient dinner',
      size: 4,
      kind: 'plan',
      place: { label: 'Somewhere', lat: 0, lon: 0 },
      category: 'dinner',
      organizerToken: 'org',
      venues: [{ ref: 'v1', name: 'Old Place', lat: 0, lon: 0, kind: 'thai', priceTier: null, distance: 10 }],
    });
    await server.post(`/api/room/${roomId}/entry`, { token: 'a', amount: 30, votes: ['v1'] });

    assert.equal(db.deleteRoomsOlderThan(60 * 24 * 60 * 60 * 1000), 0, 'a fresh room must survive');
    assert.equal((await server.get(`/api/room/${roomId}`)).status, 200);

    // Nothing older than a moment ago -- sweeps everything.
    assert.ok(db.deleteRoomsOlderThan(0) >= 1);

    assert.equal((await server.get(`/api/room/${roomId}`)).status, 404);
    assert.equal(db.getVenues(roomId).length, 0, 'ballot must go too');
    assert.equal(db.getAmounts(roomId).length, 0, 'and the answers');
    assert.deepEqual(db.getYourVotes(roomId, 'a'), [], 'and the votes');
  });
});

describe('static files', () => {
  it('does not serve anything outside public/', async () => {
    for (const path of ['/../db.js', '/../../etc/passwd', '/%2e%2e/server.js']) {
      const res = await fetch(server.base + path);
      assert.ok(res.status === 404 || res.status === 403, `${path} returned ${res.status}`);
      assert.doesNotMatch(await res.text(), /DatabaseSync|createServer/);
    }
  });
});
