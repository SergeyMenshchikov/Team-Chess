'use strict';

/**
 * Unit tests for GameRoom (lib/game.js).
 *
 * All timers are FAKE: we inject now/setTimer/clearTimer backed by a tiny
 * deterministic clock (makeClock) that only moves when advance(ms) is called,
 * firing due timers in chronological (then insertion) order.
 *
 * These tests never touch real time, sockets, or lib/game.js internals except
 * for one documented white-box shortcut (injecting a FEN for promotion tests,
 * since GameRoom has no public way to load a position).
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { Chess } = require('chess.js');
const { GameRoom, MAX_PLAYERS } = require('../lib/game');

const START_FEN = new Chess().fen();

// ---------- fake clock ----------

function makeClock(start = 1_000_000) {
  let now = start;
  let seq = 0;
  const timers = new Map(); // id -> { fn, at, id }
  return {
    now: () => now,
    setTimer(fn, ms) {
      const id = ++seq;
      timers.set(id, { fn, at: now + ms, id });
      return id;
    },
    clearTimer(id) {
      timers.delete(id);
    },
    /** Advance the clock by ms, firing every due timer in order. */
    advance(ms) {
      const target = now + ms;
      for (;;) {
        let next = null;
        for (const t of timers.values()) {
          if (t.at <= target && (!next || t.at < next.at || (t.at === next.at && t.id < next.id))) {
            next = t;
          }
        }
        if (!next) break;
        timers.delete(next.id);
        now = next.at;
        next.fn();
      }
      now = target;
    },
    pending: () => timers.size
  };
}

// ---------- helpers ----------

function makeRoom() {
  const clock = makeClock();
  const events = [];
  const room = new GameRoom({
    broadcast: (event, data) => events.push({ event, data }),
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer
  });
  return { room, clock, events };
}

function join(room, id, name, team) {
  const res = room.join(id, { name, team });
  assert.equal(res.ok, true, `join ${id} should succeed: ${res.error || ''}`);
  return res;
}

/**
 * Deterministically finish a player's 60s reconnect grace window:
 * cancel the pending fake timer and run the expiry logic directly.
 */
function expireGrace(room, id) {
  room.cancelGrace(id);
  room.onGraceExpired(id);
}

function mustMove(room, id, from, to) {
  const res = room.move(id, { from, to });
  assert.equal(res.ok, true, `move ${id} ${from}${to} should succeed: ${res.error || ''}`);
  return res;
}

/** 1 white (w1, admin) vs 1 black (b1), game started. */
function setup1v1() {
  const ctx = makeRoom();
  join(ctx.room, 'w1', 'Walt', 'w');
  join(ctx.room, 'b1', 'Bea', 'b');
  assert.equal(ctx.room.start('w1').ok, true);
  return ctx;
}

/** 2v2 joined in order w1, b1, w2, b2 -> queues w:[w1,w2] b:[b1,b2], started. */
function setup2v2() {
  const ctx = makeRoom();
  join(ctx.room, 'w1', 'Walt', 'w');
  join(ctx.room, 'b1', 'Bea', 'b');
  join(ctx.room, 'w2', 'Wilma', 'w');
  join(ctx.room, 'b2', 'Bob', 'b');
  assert.equal(ctx.room.start('w1').ok, true);
  return ctx;
}

/**
 * 3 white (w1,w2,w3) vs 1 black (b1), started, then w1 and b1 each move once
 * so that it is white's turn again with nextPos.w === 1 (current player w2).
 */
function setup3v1Rotated() {
  const ctx = makeRoom();
  join(ctx.room, 'w1', 'W1', 'w');
  join(ctx.room, 'w2', 'W2', 'w');
  join(ctx.room, 'w3', 'W3', 'w');
  join(ctx.room, 'b1', 'B1', 'b');
  assert.equal(ctx.room.start('w1').ok, true);
  mustMove(ctx.room, 'w1', 'e2', 'e4');
  mustMove(ctx.room, 'b1', 'e7', 'e5');
  assert.equal(ctx.room.currentPlayerId(), 'w2');
  assert.equal(ctx.room.nextPos.w, 1);
  return ctx;
}

function playFoolsMate(room) {
  // 1.f3 e5 2.g4 Qh4# — black delivers checkmate.
  mustMove(room, room.currentPlayerId(), 'f2', 'f3');
  mustMove(room, room.currentPlayerId(), 'e7', 'e5');
  mustMove(room, room.currentPlayerId(), 'g2', 'g4');
  mustMove(room, room.currentPlayerId(), 'd8', 'h4');
}

// ---------- join ----------

describe('join', () => {
  it('requires a non-empty name', () => {
    const { room } = makeRoom();
    assert.equal(room.join('a', {}).ok, false);
    assert.equal(room.join('a', { name: '' }).ok, false);
    assert.equal(room.join('a', { name: '   ' }).ok, false);
    assert.equal(room.players.size, 0);
  });

  it('trims and truncates the name to 24 chars', () => {
    const { room } = makeRoom();
    join(room, 'a', '  Bob  ', 'w');
    assert.equal(room.players.get('a').name, 'Bob');
    join(room, 'b', 'x'.repeat(40), 'w');
    assert.equal(room.players.get('b').name, 'x'.repeat(24));
  });

  it('de-duplicates display names: Bob -> Bob 2 -> Bob 3', () => {
    const { room } = makeRoom();
    join(room, 'a', 'Bob', 'w');
    join(room, 'b', 'Bob', 'w');
    join(room, 'c', 'Bob', 'w');
    assert.equal(room.players.get('a').name, 'Bob');
    assert.equal(room.players.get('b').name, 'Bob 2');
    assert.equal(room.players.get('c').name, 'Bob 3');
  });

  it('assigns the requested team, defaulting anything not "b" to "w"', () => {
    const { room } = makeRoom();
    join(room, 'a', 'A', 'b');
    join(room, 'b', 'B', 'w');
    join(room, 'c', 'C', 'purple');
    const d = room.join('d', { name: 'D' }); // no team at all
    assert.equal(d.ok, true);
    assert.equal(room.players.get('a').team, 'b');
    assert.equal(room.players.get('b').team, 'w');
    assert.equal(room.players.get('c').team, 'w');
    assert.equal(room.players.get('d').team, 'w');
  });

  it('makes the first player admin, later joiners are not', () => {
    const { room } = makeRoom();
    const r1 = join(room, 'a', 'A', 'w');
    const r2 = join(room, 'b', 'B', 'b');
    assert.equal(room.adminId, 'a');
    assert.equal(r1.you.isAdmin, true);
    assert.equal(r2.you.isAdmin, false);
  });

  it('rejects a second join with the same id', () => {
    const { room } = makeRoom();
    join(room, 'a', 'A', 'w');
    const res = room.join('a', { name: 'Again' });
    assert.equal(res.ok, false);
    assert.match(res.error, /already/i);
  });

  it('caps the room at 100 connected players', () => {
    const { room } = makeRoom();
    for (let i = 0; i < MAX_PLAYERS; i++) {
      join(room, `p${i}`, `P${i}`, i % 2 ? 'b' : 'w');
    }
    assert.equal(room.connectedCount(), MAX_PLAYERS);
    const res = room.join('overflow', { name: 'One Too Many' });
    assert.equal(res.ok, false);
    assert.match(res.error, /full/i);
    assert.equal(room.adminId, 'p0');
  });

  // KNOWN SOURCE BUG (reported): a null payload crashes GameRoom.join with a
  // TypeError instead of returning { ok: false }. The `data = {}` default only
  // applies to `undefined`, and server.js forwards client payloads verbatim,
  // so `socket.emit('join', null)` throws inside the socket.io handler and
  // brings the whole server down. This assertion documents the current buggy
  // behavior so the suite stays green; fix is `data = data || {}`.
  it('join(id, null) currently throws TypeError [KNOWN BUG]', () => {
    const { room } = makeRoom();
    assert.throws(() => room.join('a', null), TypeError);
  });
});

// ---------- switchTeam ----------

describe('switchTeam', () => {
  it('switches team while in the lobby', () => {
    const { room } = makeRoom();
    join(room, 'a', 'A', 'w');
    assert.equal(room.switchTeam('a', { team: 'b' }).ok, true);
    assert.equal(room.players.get('a').team, 'b');
    assert.equal(room.switchTeam('a', { team: 'w' }).ok, true);
    assert.equal(room.players.get('a').team, 'w');
  });

  it('rejects players who have not joined', () => {
    const { room } = makeRoom();
    const res = room.switchTeam('ghost', { team: 'b' });
    assert.equal(res.ok, false);
  });

  it('is rejected once the game is playing', () => {
    const { room } = setup1v1();
    const res = room.switchTeam('w1', { team: 'b' });
    assert.equal(res.ok, false);
    assert.equal(room.players.get('w1').team, 'w');
  });

  it('is rejected after the game has ended', () => {
    const { room } = setup1v1();
    playFoolsMate(room);
    assert.equal(room.phase, 'ended');
    assert.equal(room.switchTeam('w1', { team: 'b' }).ok, false);
  });
});

// ---------- updateSettings ----------

describe('updateSettings', () => {
  it('only the admin may change settings', () => {
    const { room } = makeRoom();
    join(room, 'a', 'A', 'w');
    join(room, 'b', 'B', 'b');
    const res = room.updateSettings('b', { gameMinutes: 5 });
    assert.equal(res.ok, false);
    assert.equal(room.settings.gameMinutes, 10);
  });

  it('clamps gameMinutes to 1..120 and moveSeconds to 5..300', () => {
    const { room } = makeRoom();
    join(room, 'a', 'A', 'w');
    assert.equal(room.updateSettings('a', { gameMinutes: 0, moveSeconds: 1 }).ok, true);
    assert.deepEqual(room.settings, { gameMinutes: 1, moveSeconds: 5 });
    assert.equal(room.updateSettings('a', { gameMinutes: 9999, moveSeconds: 9999 }).ok, true);
    assert.deepEqual(room.settings, { gameMinutes: 120, moveSeconds: 300 });
    assert.equal(room.updateSettings('a', { gameMinutes: 7.4, moveSeconds: 42.6 }).ok, true);
    assert.deepEqual(room.settings, { gameMinutes: 7, moveSeconds: 43 });
  });

  it('ignores non-numeric values without touching existing settings', () => {
    const { room } = makeRoom();
    join(room, 'a', 'A', 'w');
    assert.equal(room.updateSettings('a', { gameMinutes: 'lots', moveSeconds: {} }).ok, true);
    assert.deepEqual(room.settings, { gameMinutes: 10, moveSeconds: 30 });
  });

  it('can only be changed in the lobby', () => {
    const { room } = setup1v1();
    const res = room.updateSettings('w1', { gameMinutes: 5 });
    assert.equal(res.ok, false);
    assert.equal(room.settings.gameMinutes, 10);
  });
});

// ---------- start ----------

describe('start', () => {
  it('only the admin can start', () => {
    const { room } = makeRoom();
    join(room, 'a', 'A', 'w');
    join(room, 'b', 'B', 'b');
    assert.equal(room.start('b').ok, false);
    assert.equal(room.phase, 'lobby');
  });

  it('requires at least one player on each team', () => {
    const { room } = makeRoom();
    join(room, 'a', 'A', 'w');
    join(room, 'b', 'B', 'w');
    const res = room.start('a');
    assert.equal(res.ok, false);
    assert.equal(room.phase, 'lobby');
  });

  it('cannot start twice', () => {
    const { room } = setup1v1();
    assert.equal(room.start('w1').ok, false);
  });

  it('builds per-team queues in join order and arms both timers', () => {
    const { room, clock } = makeRoom();
    join(room, 'w1', 'A', 'w');
    join(room, 'b1', 'B', 'b');
    join(room, 'w2', 'C', 'w');
    join(room, 'b2', 'D', 'b');
    assert.equal(room.start('w1').ok, true);
    assert.equal(room.phase, 'playing');
    assert.deepEqual(room.queues.w, ['w1', 'w2']);
    assert.deepEqual(room.queues.b, ['b1', 'b2']);
    assert.deepEqual(room.nextPos, { w: 0, b: 0 });
    assert.equal(room.gameEndsAt, clock.now() + 10 * 60 * 1000);
    assert.equal(room.moveEndsAt, clock.now() + 30 * 1000);
    assert.equal(clock.pending(), 2); // game timer + move timer
  });
});

// ---------- turn rotation ----------

describe('turn rotation', () => {
  it('cycles W1,B1,W2,B2,W1 with a 2v2 knight shuffle', () => {
    const { room } = setup2v2();

    assert.equal(room.currentPlayerId(), 'w1');
    mustMove(room, 'w1', 'b1', 'c3');

    assert.equal(room.currentPlayerId(), 'b1');
    mustMove(room, 'b1', 'b8', 'c6');

    assert.equal(room.currentPlayerId(), 'w2');
    mustMove(room, 'w2', 'c3', 'b1');

    assert.equal(room.currentPlayerId(), 'b2');
    mustMove(room, 'b2', 'c6', 'b8');

    assert.equal(room.currentPlayerId(), 'w1'); // wrapped around
    mustMove(room, 'w1', 'b1', 'c3');
    assert.equal(room.currentPlayerId(), 'b1');
    assert.equal(room.phase, 'playing');
  });
});

// ---------- move rejection ----------

describe('move rejection', () => {
  it('rejects moves when the game is not running', () => {
    const { room } = makeRoom();
    join(room, 'a', 'A', 'w');
    const res = room.move('a', { from: 'e2', to: 'e4' });
    assert.equal(res.ok, false);
  });

  it('rejects a teammate who is not the current player', () => {
    const { room } = setup2v2();
    const res = room.move('w2', { from: 'e2', to: 'e4' }); // w1 is up
    assert.equal(res.ok, false);
    assert.match(res.error, /not your turn/i);
    assert.equal(room.chess.fen(), START_FEN);
  });

  it('rejects the opposing team out of turn', () => {
    const { room } = setup2v2();
    const res = room.move('b1', { from: 'e7', to: 'e5' });
    assert.equal(res.ok, false);
    assert.match(res.error, /not your turn/i);
  });

  it('rejects an illegal chess move without changing state', () => {
    const { room } = setup1v1();
    const res = room.move('w1', { from: 'e2', to: 'e5' });
    assert.equal(res.ok, false);
    assert.match(res.error, /illegal/i);
    assert.equal(room.chess.fen(), START_FEN);
    assert.equal(room.currentPlayerId(), 'w1'); // still their turn
  });

  it('rejects garbage squares, missing fields, and injection strings', () => {
    const { room } = setup1v1();
    const bads = [
      { from: 'z9', to: 'e4' },
      { from: 'e2', to: 'i9' },
      { from: 'e2' },
      { to: 'e4' },
      {},
      { from: null, to: null },
      { from: 'e2; DROP TABLE moves;--', to: 'e4' },
      { from: '<script>alert(1)</script>', to: 'e4' },
      { from: 'e2', to: 'e4\ne5' },
      { from: ['e2'], to: { sq: 'e4' } }
    ];
    for (const bad of bads) {
      const res = room.move('w1', bad);
      assert.equal(res.ok, false, `should reject ${JSON.stringify(bad)}`);
    }
    assert.equal(room.chess.fen(), START_FEN);
  });

  it('move(id, undefined) is safely rejected', () => {
    const { room } = setup1v1();
    assert.equal(room.move('w1', undefined).ok, false);
  });

  // KNOWN SOURCE BUG (reported): move(id, null) from the current player throws
  // TypeError ("Cannot destructure property 'from' of ...") instead of
  // returning { ok: false }. Via server.js this means `socket.emit('move', null)`
  // from the player to move crashes the server process. Documented here so the
  // suite stays green; fix is `data = data || {}` (same for join/switchTeam/
  // updateSettings).
  it('move(id, null) currently throws TypeError [KNOWN BUG]', () => {
    const { room } = setup1v1();
    assert.throws(() => room.move('w1', null), TypeError);
    // sanity: game state untouched by the throw
    assert.equal(room.chess.fen(), START_FEN);
  });
});

// ---------- move timeout ----------

describe('move timeout', () => {
  it('passes the turn to the NEXT player of the SAME team, state stays consistent', () => {
    const { room, clock } = setup2v2();
    assert.equal(room.currentPlayerId(), 'w1');
    const fenBefore = room.chess.fen();

    clock.advance(30 * 1000); // fire the move timer

    assert.equal(room.phase, 'playing');
    assert.equal(room.currentColor(), 'w'); // still white to move
    assert.equal(room.currentPlayerId(), 'w2'); // next white player
    assert.equal(room.nextPos.w, 1);
    assert.equal(room.chess.fen(), fenBefore); // board untouched
    assert.equal(room.moveEndsAt, clock.now() + 30 * 1000); // fresh timer
    const state = room.getState();
    assert.equal(state.game.currentPlayerId, 'w2');
    assert.equal(state.game.turnColor, 'w');
  });

  it('wraps around the team queue on repeated timeouts', () => {
    const { room, clock } = setup2v2();
    clock.advance(30 * 1000);
    assert.equal(room.currentPlayerId(), 'w2');
    clock.advance(30 * 1000);
    assert.equal(room.currentPlayerId(), 'w1'); // wrapped
    assert.equal(room.currentColor(), 'w');
  });

  it('a single-player team just gets a fresh timer', () => {
    const { room, clock } = setup1v1();
    const firstDeadline = room.moveEndsAt;
    clock.advance(30 * 1000);
    assert.equal(room.currentPlayerId(), 'w1'); // same (only) player
    assert.equal(room.phase, 'playing');
    assert.equal(room.moveEndsAt, firstDeadline + 30 * 1000);
    assert.ok(clock.pending() >= 1); // a live move timer remains
  });
});

// ---------- game timeout ----------

describe('game timeout', () => {
  it('ends the game on material points — team with more material wins', () => {
    const { room, clock } = makeRoom();
    join(room, 'w1', 'Walt', 'w');
    join(room, 'b1', 'Bea', 'b');
    // short game, long move timer so only the game timer fires below
    assert.equal(room.updateSettings('w1', { gameMinutes: 1, moveSeconds: 300 }).ok, true);
    assert.equal(room.start('w1').ok, true);

    // white wins a pawn: 1.e4 d5 2.exd5
    mustMove(room, 'w1', 'e2', 'e4');
    mustMove(room, 'b1', 'd7', 'd5');
    mustMove(room, 'w1', 'e4', 'd5');
    assert.deepEqual(room.captured.w, ['p']);

    clock.advance(60 * 1000); // game timer fires

    assert.equal(room.phase, 'ended');
    assert.equal(room.result.reason, 'timeout');
    assert.equal(room.result.winner, 'w');
    assert.deepEqual(room.result.scores, { w: 39, b: 38 });
    assert.equal(clock.pending(), 0); // all timers cleared
    assert.equal(room.gameEndsAt, null);
  });

  it('equal material at timeout is a draw', () => {
    const { room, clock } = makeRoom();
    join(room, 'w1', 'Walt', 'w');
    join(room, 'b1', 'Bea', 'b');
    assert.equal(room.updateSettings('w1', { gameMinutes: 1, moveSeconds: 300 }).ok, true);
    assert.equal(room.start('w1').ok, true);

    clock.advance(60 * 1000);

    assert.equal(room.phase, 'ended');
    assert.equal(room.result.reason, 'timeout');
    assert.equal(room.result.winner, 'draw');
    assert.deepEqual(room.result.scores, { w: 39, b: 39 });
  });

  it('moves are rejected after the game has ended', () => {
    const { room, clock } = makeRoom();
    join(room, 'w1', 'Walt', 'w');
    join(room, 'b1', 'Bea', 'b');
    room.updateSettings('w1', { gameMinutes: 1, moveSeconds: 300 });
    room.start('w1');
    clock.advance(60 * 1000);
    assert.equal(room.move('w1', { from: 'e2', to: 'e4' }).ok, false);
  });
});

// ---------- checkmate ----------

describe('checkmate', () => {
  it("fool's mate ends the game with winner = mover's team", () => {
    const { room, clock } = setup1v1();
    playFoolsMate(room); // black mates
    assert.equal(room.phase, 'ended');
    assert.equal(room.result.reason, 'checkmate');
    assert.equal(room.result.winner, 'b'); // black moved last
    assert.equal(clock.pending(), 0); // timers cleared
    // checkmate wins even though material is equal
    assert.deepEqual(room.result.scores, { w: 39, b: 39 });
  });
});

// ---------- captures & scores ----------

describe('captures and scores', () => {
  it('tracks captured pieces per team and recomputes scores', () => {
    const { room } = setup1v1();
    mustMove(room, 'w1', 'e2', 'e4');
    mustMove(room, 'b1', 'd7', 'd5');
    mustMove(room, 'w1', 'e4', 'd5'); // white takes a pawn
    assert.deepEqual(room.captured, { w: ['p'], b: [] });
    assert.deepEqual(room.scores(), { w: 39, b: 38 });

    mustMove(room, 'b1', 'd8', 'd5'); // black queen takes the pawn back
    assert.deepEqual(room.captured, { w: ['p'], b: ['p'] });
    assert.deepEqual(room.scores(), { w: 38, b: 38 });

    const state = room.getState();
    assert.deepEqual(state.game.scores, { w: 38, b: 38 });
    assert.deepEqual(state.game.captured, { w: ['p'], b: ['p'] });
  });
});

// ---------- promotion ----------

describe('promotion', () => {
  // GameRoom has no public API to load a position, so we inject a FEN into
  // room.chess directly (white pawn on a7, kings on h1/h8, white to move).
  // This is a deliberate white-box shortcut, not a source modification.
  const PROMO_FEN = '7k/P7/8/8/8/8/8/7K w - - 0 1';

  function promoRoom() {
    const ctx = setup1v1();
    ctx.room.chess = new Chess(PROMO_FEN);
    return ctx;
  }

  it("promotion: 'q' promotes the pawn to a queen", () => {
    const { room } = promoRoom();
    const res = room.move('w1', { from: 'a7', to: 'a8', promotion: 'q' });
    assert.equal(res.ok, true);
    const piece = room.chess.get('a8');
    assert.equal(piece.type, 'q');
    assert.equal(piece.color, 'w');
    assert.deepEqual(room.scores(), { w: 9, b: 0 }); // pawn(1) became queen(9)
    assert.equal(room.phase, 'playing'); // Kh8 has escape squares, not mate
  });

  it("invalid promotion values ('k', garbage) fall back to queen", () => {
    for (const bad of ['k', 'K', 'x', '<script>', 7, null, { p: 'q' }]) {
      const { room } = promoRoom();
      const res = room.move('w1', { from: 'a7', to: 'a8', promotion: bad });
      assert.equal(res.ok, true, `promotion=${JSON.stringify(bad)} should still move`);
      assert.equal(room.chess.get('a8').type, 'q', `promotion=${JSON.stringify(bad)} -> queen`);
    }
  });

  it("underpromotion to 'n'/'r'/'b' is honored", () => {
    const { room } = promoRoom();
    const res = room.move('w1', { from: 'a7', to: 'a8', promotion: 'n' });
    assert.equal(res.ok, true);
    assert.equal(room.chess.get('a8').type, 'n');
  });
});

// ---------- disconnect / leave ----------

describe('disconnect (leave) during play', () => {
  it('removing a player BEFORE the current position keeps the current player', () => {
    const { room } = setup3v1Rotated(); // queue [w1,w2,w3], current w2 (pos 1)
    room.leave('w1'); // idx 0 < nextPos 1
    // during the 60s reconnect grace the player keeps their queue spot
    assert.deepEqual(room.queues.w, ['w1', 'w2', 'w3']);
    assert.equal(room.players.get('w1').connected, false);
    expireGrace(room, 'w1'); // grace over -> removed for real
    assert.deepEqual(room.queues.w, ['w2', 'w3']);
    assert.equal(room.nextPos.w, 0);
    assert.equal(room.currentPlayerId(), 'w2'); // unchanged
    assert.equal(room.players.has('w1'), false); // fully removed after grace
  });

  it('removing the player AT the current position passes the turn to the next teammate', () => {
    const { room, clock } = setup3v1Rotated(); // current w2 (pos 1)
    clock.advance(1000); // let some time pass so a timer reset is observable
    room.leave('w2');
    assert.equal(room.currentPlayerId(), 'w2'); // still current during grace
    expireGrace(room, 'w2');
    assert.deepEqual(room.queues.w, ['w1', 'w3']);
    assert.equal(room.nextPos.w, 1);
    assert.equal(room.currentPlayerId(), 'w3'); // turn passed within the team
    assert.equal(room.currentColor(), 'w'); // turn color unchanged
    assert.equal(room.moveEndsAt, clock.now() + 30 * 1000); // fresh move timer
  });

  it('removing a player AFTER the current position changes nothing for the mover', () => {
    const { room } = setup3v1Rotated(); // current w2 (pos 1)
    room.leave('w3'); // idx 2 > nextPos 1
    expireGrace(room, 'w3');
    assert.deepEqual(room.queues.w, ['w1', 'w2']);
    assert.equal(room.nextPos.w, 1);
    assert.equal(room.currentPlayerId(), 'w2');
  });

  it('removing the current player at the END of the queue wraps nextPos to 0', () => {
    const { room } = setup3v1Rotated();
    mustMove(room, 'w2', 'd2', 'd4');
    mustMove(room, 'b1', 'b8', 'c6');
    assert.equal(room.currentPlayerId(), 'w3'); // pos 2, last in queue
    room.leave('w3');
    expireGrace(room, 'w3');
    assert.deepEqual(room.queues.w, ['w1', 'w2']);
    assert.equal(room.nextPos.w, 0);
    assert.equal(room.currentPlayerId(), 'w1'); // wrapped
  });

  it('promotes the next connected player to admin when the admin leaves', () => {
    const { room } = setup3v1Rotated();
    assert.equal(room.adminId, 'w1');
    room.leave('w1');
    assert.equal(room.adminId, 'w2'); // next connected in join order
  });

  it('a leaving current player on a 1-player team stalls the clock until someone joins', () => {
    const { room, clock } = setup1v1();
    assert.equal(room.currentPlayerId(), 'w1');
    room.leave('w1');
    expireGrace(room, 'w1');
    assert.deepEqual(room.queues.w, []);
    assert.equal(room.currentPlayerId(), null); // white has nobody
    assert.equal(room.moveEndsAt, null); // move timer cleared, game waits
    assert.equal(room.adminId, 'b1'); // admin moved on
    assert.equal(room.phase, 'playing');

    // joining the stalled team resumes the move timer
    const res = room.join('w9', { name: 'Late Larry', team: 'w' });
    assert.equal(res.ok, true);
    assert.equal(room.currentPlayerId(), 'w9');
    assert.equal(room.moveEndsAt, clock.now() + 30 * 1000);
  });

  it('leaving in the lobby removes the player entirely', () => {
    const { room } = makeRoom();
    join(room, 'a', 'A', 'w');
    join(room, 'b', 'B', 'b');
    room.leave('b');
    assert.equal(room.players.has('b'), false);
    assert.equal(room.players.size, 1);
  });

  it('when everyone leaves the room fully resets', () => {
    const { room, clock } = setup1v1();
    room.leave('w1');
    room.leave('b1');
    assert.equal(room.phase, 'lobby');
    assert.equal(room.players.size, 0);
    assert.equal(room.adminId, null);
    assert.equal(clock.pending(), 0); // no timer leaks
  });
});

// ---------- late join during play ----------

describe('late join during play', () => {
  it('late joiner goes to the BACK of their team queue', () => {
    const { room } = setup1v1();
    mustMove(room, 'w1', 'e2', 'e4'); // black to move now
    const res = room.join('w2', { name: 'Late', team: 'w' });
    assert.equal(res.ok, true);
    assert.deepEqual(room.queues.w, ['w1', 'w2']);
    assert.equal(room.currentPlayerId(), 'b1'); // did not steal the turn
    mustMove(room, 'b1', 'e7', 'e5');
    assert.equal(room.currentPlayerId(), 'w1'); // w1 still ahead of late joiner
    mustMove(room, 'w1', 'g1', 'f3');
    mustMove(room, 'b1', 'b8', 'c6');
    assert.equal(room.currentPlayerId(), 'w2'); // now the late joiner is up
  });

  it('joining the other (non-stalled) team does not resurrect the move timer', () => {
    const { room } = setup1v1();
    room.leave('w1'); // white (to move) is now empty -> stalled
    expireGrace(room, 'w1');
    assert.equal(room.moveEndsAt, null);
    const res = room.join('b2', { name: 'More Black', team: 'b' });
    assert.equal(res.ok, true);
    assert.equal(room.currentPlayerId(), null); // still stalled on white
    assert.equal(room.moveEndsAt, null);
  });
});

// ---------- rematch ----------

describe('rematch', () => {
  it('is admin-only', () => {
    const { room } = setup1v1();
    playFoolsMate(room);
    assert.equal(room.phase, 'ended');
    assert.equal(room.rematch('b1').ok, false);
    assert.equal(room.phase, 'ended');
  });

  it('is rejected while the game is running or in the lobby', () => {
    const { room } = makeRoom();
    join(room, 'w1', 'Walt', 'w');
    join(room, 'b1', 'Bea', 'b');
    assert.equal(room.rematch('w1').ok, false); // lobby
    room.start('w1');
    assert.equal(room.rematch('w1').ok, false); // playing
  });

  it('swaps teams, resets the board, and drops disconnected players', () => {
    const { room, clock } = makeRoom();
    join(room, 'w1', 'W1', 'w');
    join(room, 'w2', 'W2', 'w');
    join(room, 'b1', 'B1', 'b');
    assert.equal(room.start('w1').ok, true);

    // fool's mate with white moves alternating w1/w2; w2 leaves mid-game
    mustMove(room, 'w1', 'f2', 'f3');
    mustMove(room, 'b1', 'e7', 'e5');
    mustMove(room, 'w2', 'g2', 'g4');
    room.leave('w2'); // stays in players map as disconnected
    mustMove(room, 'b1', 'd8', 'h4');
    assert.equal(room.phase, 'ended');
    assert.equal(room.players.get('w2').connected, false);

    assert.equal(room.rematch('w1').ok, true);
    assert.equal(room.phase, 'lobby');
    assert.equal(room.players.has('w2'), false); // disconnected dropped
    assert.equal(room.players.get('w1').team, 'b'); // swapped
    assert.equal(room.players.get('b1').team, 'w'); // swapped
    assert.equal(room.chess.fen(), START_FEN); // fresh board
    assert.equal(room.result, null);
    assert.deepEqual(room.queues, { w: [], b: [] });
    assert.equal(room.adminId, 'w1'); // admin retained
    assert.equal(clock.pending(), 0);

    // and the rematch can actually be started with the swapped teams
    assert.equal(room.start('w1').ok, true);
    assert.deepEqual(room.queues.w, ['b1']);
    assert.deepEqual(room.queues.b, ['w1']);
  });
});

// ---------- getMoves ----------

describe('getMoves', () => {
  it('is rejected outside of play', () => {
    const { room } = makeRoom();
    join(room, 'a', 'A', 'w');
    const res = room.getMoves('e2');
    assert.equal(res.ok, false);
    assert.deepEqual(res.moves, []);
  });

  it('rejects malformed squares', () => {
    const { room } = setup1v1();
    for (const bad of ['e9', 'i1', 'ee', '', null, undefined, 42, 'e2 OR 1=1', ['e2']]) {
      const res = room.getMoves(bad);
      assert.equal(res.ok, false, `should reject ${JSON.stringify(bad)}`);
      assert.deepEqual(res.moves, []);
    }
  });

  it('returns the legal moves for a pawn from the start position', () => {
    const { room } = setup1v1();
    const res = room.getMoves('e2');
    assert.equal(res.ok, true);
    assert.deepEqual(
      res.moves.map((m) => m.to).sort(),
      ['e3', 'e4']
    );
    assert.ok(res.moves.every((m) => m.capture === false && m.promotion === false));
  });

  it('returns [] for an empty square', () => {
    const { room } = setup1v1();
    const res = room.getMoves('e5');
    assert.equal(res.ok, true);
    assert.deepEqual(res.moves, []);
  });

  it('marks captures', () => {
    const { room } = setup1v1();
    mustMove(room, 'w1', 'e2', 'e4');
    mustMove(room, 'b1', 'd7', 'd5');
    const res = room.getMoves('e4');
    assert.equal(res.ok, true);
    const toD5 = res.moves.find((m) => m.to === 'd5');
    assert.ok(toD5, 'exd5 should be listed');
    assert.equal(toD5.capture, true);
    const toE5 = res.moves.find((m) => m.to === 'e5');
    assert.equal(toE5.capture, false);
  });

  it('marks promotions', () => {
    const { room } = setup1v1();
    room.chess = new Chess('7k/P7/8/8/8/8/8/7K w - - 0 1'); // white-box FEN inject
    const res = room.getMoves('a7');
    assert.equal(res.ok, true);
    assert.ok(res.moves.length >= 1);
    assert.ok(res.moves.every((m) => m.to === 'a8' && m.promotion === true));
  });
});
