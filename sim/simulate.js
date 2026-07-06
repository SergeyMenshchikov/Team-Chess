'use strict';

/**
 * Load / consistency simulation for Sniffspot Team Chess.
 *
 * - Spawns the real server (node server.js) on PORT 3123 as a child process.
 * - Connects 20 socket.io bot clients (10 per team) + 1 pure observer socket.
 * - Admin (first joiner) sets gameMinutes:1, moveSeconds:5, then starts.
 * - Every bot plays random legal moves (10-100ms think time).
 * - One bot ("sleepy") deliberately skips its first turn to exercise the move timer.
 * - Mid-game: 2 bots disconnect (one per team), 1 late bot joins (back of queue).
 * - Out-of-turn move probes are fired roughly every 10 moves and must be rejected.
 *
 * Continuously asserted invariants (violation => exit code 1 with message):
 *   1. currentPlayerId === queues[turnColor][nextPos[turnColor] % len] in every state
 *   2. mover color alternates on every successful move; the mover is exactly the
 *      player the previous state said was current (queue order), and nextPos
 *      advances by exactly 1 when the queue is unchanged
 *   3. broadcast scores always equal material computed from the FEN
 *   4. out-of-turn moves rejected; no unexpected disconnects; server stays alive
 *   5. game reaches phase 'ended' with a valid result (and within the game timer)
 */

const { spawn } = require('child_process');
const path = require('path');
const { io } = require('socket.io-client');

const PORT = Number(process.env.SIM_PORT || 3123);
const URL = 'http://127.0.0.1:' + PORT;
const ROOT = process.env.SIM_ROOT || path.join(__dirname, '..');
const PER_TEAM = 10;
const GAME_MINUTES = 1;
const MOVE_SECONDS = 5;
const HARD_DEADLINE_MS = 115000; // absolute sim cap
const GAME_OVERRUN_MS = 80000;   // game must end within 80s of start (timer is 60s)
const STUCK_MS = 15000;          // no broadcast for 15s while playing => stuck

const PIECE_VALUES = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };

const DOG_NAMES = [
  'Biscuit', 'Waffles', 'Ziggy', 'Mochi', 'Pepper', 'Nova', 'Copper', 'Maple',
  'Banjo', 'Clover', 'Pickles', 'Tundra', 'Sprocket', 'Noodle', 'Juniper',
  'Bandit', 'Truffle', 'Pumpkin', 'Scout', 'Willow', 'Gizmo', 'Hazel',
  'Rocket', 'Olive', 'Bruno'
];

// ---------------- utils ----------------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rand = (n) => Math.floor(Math.random() * n);
const randDelay = () => 10 + rand(91); // 10-100ms

function shuffled(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = rand(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function materialFromFen(fen) {
  const board = String(fen).split(' ')[0];
  const s = { w: 0, b: 0 };
  for (const ch of board) {
    const lower = ch.toLowerCase();
    if (PIECE_VALUES[lower] === undefined) continue;
    s[ch === lower ? 'b' : 'w'] += PIECE_VALUES[lower];
  }
  return s;
}

function pieceCountFromFen(fen) {
  const board = String(fen).split(' ')[0];
  let n = 0;
  for (const ch of board) if (/[pnbrqk]/i.test(ch)) n++;
  return n;
}

function squaresOfColor(fen, color) {
  const rows = String(fen).split(' ')[0].split('/');
  const out = [];
  for (let r = 0; r < 8; r++) {
    let file = 0;
    for (const ch of rows[r]) {
      if (/[1-8]/.test(ch)) { file += Number(ch); continue; }
      const isWhite = ch === ch.toUpperCase();
      if ((color === 'w') === isWhite) out.push('abcdefgh'[file] + (8 - r));
      file++;
    }
  }
  return out;
}

// ---------------- global state ----------------

const stats = {
  statesSeen: 0,
  transitions: 0,      // successful moves observed via FEN changes
  acceptedMoves: 0,    // successful move acks recorded by bots
  captures: 0,
  timeouts: 0,         // move-timer skips observed via toasts
  outOfTurnAttempts: 0,
  outOfTurnRejected: 0,
  raceRejections: 0,   // benign "not your turn" acks caused by timing races
  illegalRetries: 0,   // benign stale-board retries
  maxLagMs: 0,
  startedAt: 0,
  playStartedAt: 0
};

const bots = { all: [], byId: new Map(), admin: null };

let serverProc = null;
let shuttingDown = false;
let gameStarted = false;
let gameEnded = false;
const allSockets = [];
const intervals = [];

function cleanup() {
  shuttingDown = true;
  for (const t of intervals) clearInterval(t);
  for (const s of allSockets) { try { s.disconnect(); } catch (e) { /* ignore */ } }
  if (serverProc && !serverProc.killed) { try { serverProc.kill('SIGKILL'); } catch (e) { /* ignore */ } }
}

function fail(msg, extra) {
  console.error('\n=== SIM VIOLATION ===');
  console.error(msg);
  if (extra !== undefined) {
    try { console.error(JSON.stringify(extra, null, 2).slice(0, 4000)); }
    catch (e) { console.error(extra); }
  }
  cleanup();
  process.exit(1);
}

process.on('uncaughtException', (e) => fail('Uncaught exception in sim: ' + ((e && e.stack) || e)));
process.on('unhandledRejection', (e) => fail('Unhandled rejection in sim: ' + ((e && e.stack) || e)));
process.on('exit', () => {
  if (serverProc && !serverProc.killed) { try { serverProc.kill('SIGKILL'); } catch (e) { /* ignore */ } }
});

// ---------------- server ----------------

function startServer() {
  return new Promise((resolve, reject) => {
    serverProc = spawn(process.execPath, ['server.js'], {
      cwd: ROOT,
      env: { ...process.env, PORT: String(PORT) },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let ready = false;
    serverProc.stdout.on('data', (buf) => {
      const text = buf.toString();
      for (const line of text.split('\n')) if (line.trim()) console.log('[server] ' + line.trim());
      if (!ready && /running|localhost/i.test(text)) { ready = true; resolve(); }
    });
    serverProc.stderr.on('data', (b) => console.error('[server:err] ' + b.toString().trim()));
    serverProc.on('exit', (code, sig) => {
      if (!shuttingDown) fail(`Server process exited unexpectedly (code=${code} signal=${sig})`);
    });
    serverProc.on('error', (e) => reject(e));
    setTimeout(() => { if (!ready) reject(new Error('Server did not start within 10s')); }, 10000);
  });
}

// ---------------- mover bookkeeping ----------------
// FEN strings are unique per ply within one game (fullmove/turn fields), so we
// key accepted-move records by the FEN the move was made from and match them
// against FEN transitions seen by the observer.

const moveRecords = new Map();       // fenBefore -> { id, color }
const pendingMoverChecks = new Map(); // fenBefore -> { expectedId, expectedColor, deadline }

function verifyMover(fenBefore, expected, actual) {
  if (actual.id !== expected.expectedId) {
    const b = bots.byId.get(actual.id);
    fail('QUEUE ORDER VIOLATION: a player moved out of rotation', {
      fenBefore,
      expectedId: expected.expectedId,
      actualId: actual.id,
      actualName: b ? b.name : '?'
    });
  }
  if (actual.color !== expected.expectedColor) {
    fail('TURN COLOR VIOLATION: mover color does not match turn color', { fenBefore, expected, actual });
  }
}

function recordAcceptedMove(fenBefore, id, color) {
  stats.acceptedMoves++;
  if (moveRecords.has(fenBefore)) {
    fail('Two accepted moves recorded from the same position (double-accept?)', { fenBefore });
  }
  moveRecords.set(fenBefore, { id, color });
  const pending = pendingMoverChecks.get(fenBefore);
  if (pending) {
    pendingMoverChecks.delete(fenBefore);
    verifyMover(fenBefore, pending, { id, color });
  }
}

// ---------------- bot ----------------

class Bot {
  constructor(name, team) {
    this.name = name;
    this.team = team;
    this.color = team;
    this.id = null;
    this.lastState = null;
    this.inFlight = false;
    this.deliberateDisconnect = false;
    this.isSleepy = false;
    this.sleepyPending = false;
    this._sleepyWasCurrent = false;
    this.socket = null;
  }

  connect() {
    return new Promise((resolve, reject) => {
      const s = io(URL, { transports: ['websocket'], reconnection: false, timeout: 5000 });
      this.socket = s;
      allSockets.push(s);
      const t = setTimeout(() => reject(new Error('connect timeout for ' + this.name)), 8000);
      s.on('connect', () => { clearTimeout(t); resolve(); });
      s.on('connect_error', (e) => { if (!shuttingDown) fail(`Bot ${this.name}: connect_error: ${e.message}`); });
      s.on('disconnect', (reason) => {
        if (!shuttingDown && !this.deliberateDisconnect) {
          fail(`Bot ${this.name} unexpectedly disconnected: ${reason}`);
        }
      });
      s.on('state', (st) => this.onState(st));
    });
  }

  emitAck(event, data) {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (!shuttingDown && !this.deliberateDisconnect) {
          fail(`Bot ${this.name}: no ack for '${event}' within 8s (server unresponsive?)`);
        }
      }, 8000);
      const cb = (res) => { clearTimeout(timer); resolve(res || {}); };
      if (data === undefined) this.socket.emit(event, cb);
      else this.socket.emit(event, data, cb);
    });
  }

  async join() {
    const res = await this.emitAck('join', { name: this.name, team: this.team });
    if (!res.ok) fail(`Bot ${this.name}: join rejected: ${res.error}`);
    this.id = res.you.id;
    bots.byId.set(this.id, this);
    return res;
  }

  onState(st) {
    this.lastState = st;
    if (shuttingDown || this.deliberateDisconnect) return;
    if (st.phase !== 'playing') return;
    if (st.game.currentPlayerId !== this.id) {
      // sleepy bot: once we've been skipped past, wake up for future turns
      if (this.sleepyPending && this._sleepyWasCurrent) this.sleepyPending = false;
      return;
    }
    if (this.sleepyPending) {
      // deliberately do nothing so the 5s move timer skips us exactly once
      if (!this._sleepyWasCurrent) console.log(`[sim] ${this.name} is sleeping through its turn (expect a timeout skip)`);
      this._sleepyWasCurrent = true;
      return;
    }
    if (this.inFlight) return;
    this.inFlight = true;
    this.playTurn()
      .catch((e) => fail(`Bot ${this.name}: playTurn crashed: ${(e && e.stack) || e}`))
      .finally(() => { this.inFlight = false; });
  }

  async playTurn() {
    await sleep(randDelay()); // 10-100ms think time
    for (let attempt = 0; attempt < 25; attempt++) {
      if (shuttingDown || this.deliberateDisconnect) return;
      const snap = this.lastState;
      if (!snap || snap.phase !== 'playing' || snap.game.currentPlayerId !== this.id) return;
      const fenBefore = snap.game.fen;
      const squares = shuffled(squaresOfColor(fenBefore, this.color));
      let movedOrDone = false;
      for (const sq of squares) {
        const gm = await this.emitAck('getMoves', { square: sq });
        if (!gm.ok || !Array.isArray(gm.moves) || gm.moves.length === 0) continue;
        const m = gm.moves[rand(gm.moves.length)];
        const payload = { from: sq, to: m.to };
        if (m.promotion) payload.promotion = ['q', 'r', 'b', 'n'][rand(4)];
        const res = await this.emitAck('move', payload);
        if (res.ok) {
          recordAcceptedMove(fenBefore, this.id, this.color);
          return;
        }
        if (res.error === 'It is not your turn.') { stats.raceRejections++; return; }
        // stale board info (rare race) — refetch state and retry
        stats.illegalRetries++;
        movedOrDone = true;
        break;
      }
      if (!movedOrDone) {
        // no legal move found: either game just ended or state is stale — retry
      }
      await sleep(30);
    }
    console.warn(`[sim] Bot ${this.name} gave up after 25 attempts; move timer will skip us`);
  }
}

// ---------------- observer (pure spectator socket) ----------------

const observer = {
  socket: null,
  prev: null,
  lastActivityAt: Date.now(),
  lastMoverColor: null
};

function connectObserver() {
  return new Promise((resolve) => {
    const s = io(URL, { transports: ['websocket'], reconnection: false });
    observer.socket = s;
    allSockets.push(s);
    s.on('connect', resolve);
    s.on('connect_error', (e) => { if (!shuttingDown) fail('Observer connect_error: ' + e.message); });
    s.on('disconnect', (r) => { if (!shuttingDown) fail('Observer socket disconnected: ' + r); });
    s.on('state', handleObserverState);
    s.on('toast', (t) => {
      if (t && typeof t.msg === 'string' && /ran out of time/i.test(t.msg)) {
        stats.timeouts++;
        observer.lastActivityAt = Date.now();
      }
    });
  });
}

function checkStateConsistency(S) {
  if (S.phase === 'playing') {
    const c = S.game.turnColor;
    const q = S.game.queues[c] || [];
    const expect = q.length ? q[S.game.nextPos[c] % q.length] : null;
    if (S.game.currentPlayerId !== expect) {
      fail('STATE INCONSISTENCY: currentPlayerId does not match queues/nextPos', {
        turnColor: c,
        currentPlayerId: S.game.currentPlayerId,
        expected: expect,
        queue: q,
        nextPos: S.game.nextPos
      });
    }
  }
  if (S.phase !== 'lobby' && S.game && S.game.fen) {
    const mat = materialFromFen(S.game.fen);
    if (mat.w !== S.game.scores.w || mat.b !== S.game.scores.b) {
      fail('SCORE DRIFT: broadcast scores do not match FEN material', {
        fen: S.game.fen, broadcast: S.game.scores, computed: mat
      });
    }
  }
}

function handleObserverState(S) {
  stats.statesSeen++;
  observer.lastActivityAt = Date.now();
  checkStateConsistency(S);
  const prev = observer.prev;
  observer.prev = S;
  if (!prev) return;
  if (prev.phase === 'playing' && S.phase !== 'lobby' && prev.game.fen !== S.game.fen) {
    onMoveTransition(prev, S);
  }
  if (S.phase === 'ended' && !gameEnded) {
    gameEnded = true;
    onGameEnded(S);
  }
}

function onMoveTransition(prev, S) {
  stats.transitions++;
  if (stats.transitions % 50 === 0) {
    console.log(`[sim] progress: ${stats.transitions} moves, ${stats.captures} captures, ` +
      `${((Date.now() - stats.playStartedAt) / 1000).toFixed(1)}s in game, scores w${S.game.scores.w}:b${S.game.scores.b}`);
  }
  const mc = prev.game.turnColor; // the color that just moved

  // 2a. color alternation across successful moves
  if (observer.lastMoverColor === mc) {
    fail('ALTERNATION VIOLATION: the same color moved twice in a row', {
      moveNo: stats.transitions, color: mc, fenBefore: prev.game.fen, fenAfter: S.game.fen
    });
  }
  observer.lastMoverColor = mc;
  if (S.phase === 'playing' && S.game.turnColor === mc) {
    fail('turnColor did not flip after a successful move', { fen: S.game.fen });
  }

  // captures observed on the board
  const delta = pieceCountFromFen(prev.game.fen) - pieceCountFromFen(S.game.fen);
  if (delta > 0) stats.captures += delta;

  // 2b. the mover must be exactly who the previous state said was current
  const expectedId = prev.game.currentPlayerId;
  const rec = moveRecords.get(prev.game.fen);
  if (rec) verifyMover(prev.game.fen, { expectedId, expectedColor: mc }, rec);
  else pendingMoverChecks.set(prev.game.fen, { expectedId, expectedColor: mc, deadline: Date.now() + 4000 });

  // 2c. queue rotation: if the mover-color queue is unchanged, nextPos advances by 1
  const pq = prev.game.queues[mc];
  const cq = S.game.queues[mc];
  if (pq.length && pq.length === cq.length && pq.every((v, i) => v === cq[i])) {
    const want = (prev.game.nextPos[mc] + 1) % pq.length;
    if (S.game.nextPos[mc] !== want) {
      fail('ROTATION VIOLATION: nextPos did not advance by exactly 1 after a move', {
        color: mc, prevNextPos: prev.game.nextPos[mc], got: S.game.nextPos[mc], want, queueLen: pq.length
      });
    }
  }

  // scheduled chaos
  if (stats.transitions === 20) {
    doDisconnects().catch((e) => fail('disconnect scenario failed: ' + ((e && e.stack) || e)));
  }
  if (stats.transitions === 30) {
    doLateJoin().catch((e) => fail('late-join scenario failed: ' + ((e && e.stack) || e)));
  }
  if (stats.transitions % 10 === 7) fireOutOfTurnProbe(S);
}

// ---------------- chaos scenarios ----------------

function waitForState(pred, timeoutMs, desc) {
  return new Promise((resolve) => {
    if (observer.prev && pred(observer.prev)) return resolve();
    const check = (S) => {
      if (pred(S)) {
        observer.socket.off('state', check);
        clearTimeout(t);
        resolve();
      }
    };
    const t = setTimeout(() => {
      observer.socket.off('state', check);
      fail('Timed out waiting for: ' + desc);
    }, timeoutMs);
    observer.socket.on('state', check);
  });
}

async function doDisconnects() {
  const S = observer.prev;
  const cur = S && S.game ? S.game.currentPlayerId : null;
  const pickFrom = (team) => {
    const c = bots.all.filter((b) =>
      b.team === team && b !== bots.admin && !b.isSleepy && !b.deliberateDisconnect &&
      b.id && b.id !== cur && !b.inFlight);
    return c[rand(c.length)];
  };
  const victims = [pickFrom('w'), pickFrom('b')].filter(Boolean);
  for (const v of victims) {
    v.deliberateDisconnect = true;
    console.log(`[sim] chaos: disconnecting ${v.name} (team ${v.team}) mid-game`);
    v.socket.disconnect();
  }
  // with the 60s reconnect grace, victims stay IN the queue but are marked
  // disconnected; the move timer skips them when their turn comes up
  await waitForState((S) => {
    if (S.phase !== 'playing') return true; // game ended first — fine
    return victims.every((v) => {
      const p = S.players.find((x) => x.id === v.id);
      return p && p.connected === false && S.game.queues[v.team].includes(v.id);
    });
  }, 5000, 'disconnected players to be marked away (grace) while keeping their queue spot');
  console.log('[sim] chaos: both victims marked disconnected, queue spots held for grace OK');
}

async function doLateJoin() {
  const team = Math.random() < 0.5 ? 'w' : 'b';
  const bot = new Bot('Latecomer Rex', team);
  bots.all.push(bot);
  await bot.connect();
  await bot.join();
  console.log(`[sim] chaos: late joiner ${bot.name} joined team ${team} mid-game`);
  await waitForState((S) => {
    if (S.phase !== 'playing') return true;
    const q = S.game.queues[team];
    return q.length > 0 && q[q.length - 1] === bot.id;
  }, 5000, 'late joiner to appear at the back of the team queue');
  console.log('[sim] chaos: late joiner is at the back of the queue OK');
}

function fireOutOfTurnProbe(S) {
  if (S.phase !== 'playing') return;
  const color = S.game.turnColor;
  // Same-color-but-not-current player: needs >=2 more moves before it could
  // legitimately become current, so the immediate probe cannot race into a turn.
  const candidates = (S.game.queues[color] || [])
    .filter((id) => id !== S.game.currentPlayerId)
    .map((id) => bots.byId.get(id))
    .filter((b) => b && !b.deliberateDisconnect);
  if (!candidates.length) return;
  const bot = candidates[rand(candidates.length)];
  stats.outOfTurnAttempts++;
  bot.emitAck('move', { from: 'e2', to: 'e4' }).then((res) => {
    if (res.ok) {
      fail('OUT-OF-TURN MOVE WAS ACCEPTED by the server', {
        bot: bot.name, botId: bot.id, currentPlayerId: S.game.currentPlayerId
      });
    }
    stats.outOfTurnRejected++;
    if (res.error !== 'It is not your turn.') {
      console.warn(`[sim] out-of-turn probe rejected with unexpected error text: "${res.error}" (still rejected)`);
    }
  });
}

// ---------------- game end ----------------

function onGameEnded(S) {
  const r = S.game.result;
  if (!r) fail("Phase is 'ended' but game.result is null");
  if (!['w', 'b', 'draw'].includes(r.winner)) fail('Invalid result.winner', r);
  if (typeof r.reason !== 'string' || !r.reason) fail('Invalid result.reason', r);
  const mat = materialFromFen(S.game.fen);
  if (!r.scores || r.scores.w !== mat.w || r.scores.b !== mat.b) {
    fail('Result scores do not match final FEN material', { result: r, computed: mat });
  }
  finish(S).catch((e) => fail('finish failed: ' + ((e && e.stack) || e)));
}

async function finish(S) {
  await sleep(800); // allow the last move acks to land and match up
  for (const [fen, p] of pendingMoverChecks) {
    const eb = bots.byId.get(p.expectedId);
    if (eb && eb.deliberateDisconnect) continue; // ack lost to a deliberate disconnect
    fail('A move was observed on the board with no matching accepted move ack (untracked move?)', {
      fenBefore: fen, expectedId: p.expectedId
    });
  }
  const r = S.game.result;
  const wall = ((Date.now() - stats.startedAt) / 1000).toFixed(1);
  const playWall = stats.playStartedAt ? ((Date.now() - stats.playStartedAt) / 1000).toFixed(1) : '?';
  console.log('\n=== SIMULATION SUMMARY ===');
  console.log(`states received (observer): ${stats.statesSeen}`);
  console.log(`total successful moves:     ${stats.transitions} (move acks recorded: ${stats.acceptedMoves})`);
  console.log(`captures:                   ${stats.captures}`);
  console.log(`move timeouts (skips):      ${stats.timeouts}`);
  console.log(`out-of-turn probes:         ${stats.outOfTurnAttempts} sent, ${stats.outOfTurnRejected} rejected`);
  console.log(`benign turn races:          ${stats.raceRejections} not-your-turn, ${stats.illegalRetries} stale retries`);
  console.log(`result:                     ${r.reason} — winner: ${r.winner} (w ${r.scores.w} : b ${r.scores.b})`);
  console.log(`wall time:                  ${wall}s total, ${playWall}s in game`);
  console.log(`max event-loop lag:         ${stats.maxLagMs}ms`);
  console.log('ALL CHECKS PASSED');
  cleanup();
  process.exit(0);
}

// ---------------- main ----------------

async function main() {
  stats.startedAt = Date.now();
  console.log(`[sim] spawning server on port ${PORT}...`);
  await startServer();
  await connectObserver();

  const names = shuffled(DOG_NAMES);
  for (let i = 0; i < PER_TEAM * 2; i++) {
    const team = i < PER_TEAM ? 'w' : 'b';
    bots.all.push(new Bot(names[i], team));
  }
  bots.admin = bots.all[0];
  const sleepy = bots.all[3]; // white team, not admin
  sleepy.isSleepy = true;
  sleepy.sleepyPending = true;

  // admin joins first so it becomes admin
  await bots.admin.connect();
  const adminJoin = await bots.admin.join();
  if (!adminJoin.you.isAdmin) fail('First joiner was not made admin');

  await Promise.all(bots.all.slice(1).map(async (b, i) => {
    await sleep(i * 10);
    await b.connect();
    await b.join();
  }));
  console.log(`[sim] ${bots.all.length} bots joined (${PER_TEAM} per team), admin = ${bots.admin.name}`);

  const set = await bots.admin.emitAck('updateSettings', { gameMinutes: GAME_MINUTES, moveSeconds: MOVE_SECONDS });
  if (!set.ok) fail('updateSettings rejected: ' + set.error);
  if (set.settings.gameMinutes !== GAME_MINUTES || set.settings.moveSeconds !== MOVE_SECONDS) {
    fail('Settings did not apply as requested', set.settings);
  }
  console.log(`[sim] settings applied: ${GAME_MINUTES} min game, ${MOVE_SECONDS}s per move`);

  // watchdogs & lag meter
  intervals.push(setInterval(() => {
    if (!gameStarted || gameEnded || shuttingDown) return;
    if (Date.now() - observer.lastActivityAt > STUCK_MS) {
      const S = observer.prev;
      fail(`GAME STUCK: no broadcast for ${STUCK_MS / 1000}s while playing (everyone waiting?)`, S && {
        phase: S.phase,
        turnColor: S.game.turnColor,
        currentPlayerId: S.game.currentPlayerId,
        nextPos: S.game.nextPos,
        queues: S.game.queues,
        fen: S.game.fen,
        moveEndsAt: S.game.moveEndsAt,
        gameEndsAt: S.game.gameEndsAt
      });
    }
    if (stats.playStartedAt && Date.now() - stats.playStartedAt > GAME_OVERRUN_MS) {
      fail(`Game did not end within ${GAME_OVERRUN_MS / 1000}s despite a ${GAME_MINUTES}-minute game timer`);
    }
    for (const [fen, p] of pendingMoverChecks) {
      const eb = bots.byId.get(p.expectedId);
      if (eb && eb.deliberateDisconnect) { pendingMoverChecks.delete(fen); continue; }
      if (Date.now() > p.deadline) {
        fail('Board changed but no bot reported an accepted move for that position within 4s', {
          fenBefore: fen, expectedId: p.expectedId
        });
      }
    }
  }, 1000));

  let lagMark = Date.now();
  intervals.push(setInterval(() => {
    const now = Date.now();
    const lag = now - lagMark - 50;
    if (lag > stats.maxLagMs) stats.maxLagMs = lag;
    lagMark = now;
  }, 50));

  intervals.push(setTimeout(() => fail(`Hard deadline (${HARD_DEADLINE_MS / 1000}s) hit — simulation never completed`), HARD_DEADLINE_MS));

  const started = await bots.admin.emitAck('start');
  if (!started.ok) fail('start rejected: ' + started.error);
  gameStarted = true;
  stats.playStartedAt = Date.now();
  console.log(`[sim] game started — ${bots.all.length} bots are playing random legal moves`);

  // SIM_FAST=1: instead of waiting out the 60s game timer, the admin ends the
  // game via 'endNow' after 30s of play (also exercises the admin end path).
  if (process.env.SIM_FAST) {
    intervals.push(setTimeout(async () => {
      if (gameEnded || shuttingDown) return;
      console.log('[sim] SIM_FAST: admin ends the game now (count points)');
      const r = await bots.admin.emitAck('endNow');
      if (!r.ok && !gameEnded) fail('endNow rejected: ' + r.error);
    }, 30000));
  }
}

main().catch((e) => fail('main() crashed: ' + ((e && e.stack) || e)));
