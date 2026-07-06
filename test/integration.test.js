'use strict';

/**
 * Integration tests: a real HTTP + Socket.IO server wired to a GameRoom
 * exactly like server.js (same event names, same safeAck), listening on an
 * ephemeral port, exercised with real socket.io-client connections.
 *
 * Real timers are used here; every wait has a generous timeout and the
 * default game/move timers (10 min / 30 s) are far longer than any test.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const path = require('path');
const express = require('express');
const { Server } = require('socket.io');
const { io: ioc } = require('socket.io-client');
const { Chess } = require('chess.js');
const { GameRoom } = require('../lib/game');

const WAIT_MS = 8000;

// ---------- harness (mirrors server.js wiring) ----------

function safeAck(ack, result) {
  if (typeof ack === 'function') ack(result);
}

function startServer() {
  return new Promise((resolve, reject) => {
    const app = express();
    app.use(express.static(path.join(__dirname, '..', 'public')));
    const server = http.createServer(app);
    const io = new Server(server, { maxHttpBufferSize: 1e5 });

    const room = new GameRoom({
      broadcast: (event, data) => io.emit(event, data)
    });

    io.on('connection', (socket) => {
      socket.emit('state', room.getState());
      socket.on('join', (data, ack) => safeAck(ack, room.join(socket.id, data)));
      socket.on('switchTeam', (data, ack) => safeAck(ack, room.switchTeam(socket.id, data)));
      socket.on('updateSettings', (data, ack) => safeAck(ack, room.updateSettings(socket.id, data)));
      socket.on('start', (ack) => safeAck(ack, room.start(socket.id)));
      socket.on('getMoves', (data, ack) => safeAck(ack, room.getMoves(data && data.square)));
      socket.on('move', (data, ack) => safeAck(ack, room.move(socket.id, data)));
      socket.on('rematch', (ack) => safeAck(ack, room.rematch(socket.id)));
      socket.on('disconnect', () => room.leave(socket.id));
    });

    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, io, room, port: server.address().port });
    });
  });
}

function stopServer(ctx) {
  return new Promise((resolve) => ctx.io.close(() => resolve()));
}

// ---------- client helpers ----------

function connectClient(port) {
  return new Promise((resolve, reject) => {
    const socket = ioc(`http://127.0.0.1:${port}`, {
      transports: ['websocket'],
      forceNew: true,
      reconnection: false
    });
    const timer = setTimeout(() => reject(new Error('connect timeout')), WAIT_MS);
    socket.on('connect', () => { clearTimeout(timer); resolve(socket); });
    socket.on('connect_error', (err) => { clearTimeout(timer); reject(err); });
  });
}

function emitAck(socket, event, data) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`ack timeout for "${event}"`)), WAIT_MS);
    const cb = (res) => { clearTimeout(timer); resolve(res); };
    if (data === undefined) socket.emit(event, cb);
    else socket.emit(event, data, cb);
  });
}

/** Resolve with the first 'state' broadcast matching pred (checks future ones only). */
function waitForState(socket, pred, label) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off('state', onState);
      reject(new Error(`timed out waiting for state: ${label}`));
    }, WAIT_MS);
    function onState(state) {
      let hit = false;
      try { hit = pred(state); } catch (e) { hit = false; }
      if (hit) {
        clearTimeout(timer);
        socket.off('state', onState);
        resolve(state);
      }
    }
    socket.on('state', onState);
  });
}

// ---------- tests ----------

test('two clients: join, start, 4 acked moves, broadcasts, out-of-turn rejected', async () => {
  const ctx = await startServer();
  const sockets = [];
  try {
    const c1 = await connectClient(ctx.port);
    const c2 = await connectClient(ctx.port);
    sockets.push(c1, c2);

    // every client counts the state broadcasts it receives
    const stateLog = { c1: [], c2: [] };
    c1.on('state', (s) => stateLog.c1.push(s));
    c2.on('state', (s) => stateLog.c2.push(s));

    // join with acks
    const j1 = await emitAck(c1, 'join', { name: 'Alice', team: 'w' });
    assert.equal(j1.ok, true);
    assert.equal(j1.you.team, 'w');
    assert.equal(j1.you.isAdmin, true, 'first joiner is admin');

    const j2 = await emitAck(c2, 'join', { name: 'Bob', team: 'b' });
    assert.equal(j2.ok, true);
    assert.equal(j2.you.team, 'b');
    assert.equal(j2.you.isAdmin, false);

    // join broadcast reached the other client
    await waitForState(
      c1,
      (s) => s.players.some((p) => p.name === 'Bob'),
      'Bob visible to Alice'
    ).catch(() => {
      // may already have arrived before the listener — verify via log
      assert.ok(
        stateLog.c1.some((s) => s.players.some((p) => p.name === 'Bob')),
        'Alice should have received a state broadcast including Bob'
      );
    });

    // non-admin cannot start
    const badStart = await emitAck(c2, 'start');
    assert.equal(badStart.ok, false);

    // admin starts; both clients get the playing state
    const playing1 = waitForState(c1, (s) => s.phase === 'playing', 'c1 playing');
    const playing2 = waitForState(c2, (s) => s.phase === 'playing', 'c2 playing');
    const started = await emitAck(c1, 'start');
    assert.equal(started.ok, true);
    const [s1, s2] = await Promise.all([playing1, playing2]);
    assert.equal(s1.game.currentPlayerId, c1.id, 'white (Alice) moves first');
    assert.deepEqual(s2.game.queues, { w: [c1.id], b: [c2.id] });

    // out-of-turn move (black tries to move on white's turn) is rejected
    const oot = await emitAck(c2, 'move', { from: 'e7', to: 'e5' });
    assert.equal(oot.ok, false);
    assert.match(oot.error, /not your turn/i);

    // getMoves round-trip
    const gm = await emitAck(c1, 'getMoves', { square: 'e2' });
    assert.equal(gm.ok, true);
    assert.deepEqual(gm.moves.map((m) => m.to).sort(), ['e3', 'e4']);

    // exchange 4 moves with acks, awaiting the matching broadcast each time
    const script = [
      [c1, 'e2', 'e4'],
      [c2, 'e7', 'e5'],
      [c1, 'g1', 'f3'],
      [c2, 'b8', 'c6']
    ];
    const ref = new Chess();
    for (const [sock, from, to] of script) {
      ref.move({ from, to });
      const expectedFen = ref.fen();
      const other = sock === c1 ? c2 : c1;
      const broadcastSeen = waitForState(
        other,
        (s) => s.game.fen === expectedFen,
        `broadcast for ${from}${to}`
      );
      const res = await emitAck(sock, 'move', { from, to });
      assert.equal(res.ok, true, `move ${from}${to}: ${res.error || ''}`);
      const st = await broadcastSeen;
      assert.deepEqual(st.game.lastMove, { from, to });
    }

    // final position checks from the latest broadcast on each client
    const finalFen = ref.fen();
    for (const log of [stateLog.c1, stateLog.c2]) {
      const last = log[log.length - 1];
      assert.equal(last.game.fen, finalFen);
      assert.equal(last.game.turnColor, 'w');
      assert.equal(last.phase, 'playing');
    }
    assert.ok(stateLog.c1.length >= 5, 'Alice received state broadcasts');
    assert.ok(stateLog.c2.length >= 5, 'Bob received state broadcasts');

    // an illegal move is also cleanly rejected over the wire
    const illegal = await emitAck(c1, 'move', { from: 'a1', to: 'h8' });
    assert.equal(illegal.ok, false);
  } finally {
    for (const s of sockets) s.disconnect();
    await stopServer(ctx);
  }
});

test('disconnecting a client removes it from the queue and the game continues', async () => {
  const ctx = await startServer();
  const sockets = [];
  try {
    const c1 = await connectClient(ctx.port); // white, admin
    const c2 = await connectClient(ctx.port); // black
    const c3 = await connectClient(ctx.port); // white, second in queue
    sockets.push(c1, c2, c3);

    assert.equal((await emitAck(c1, 'join', { name: 'Alice', team: 'w' })).ok, true);
    assert.equal((await emitAck(c2, 'join', { name: 'Bob', team: 'b' })).ok, true);
    assert.equal((await emitAck(c3, 'join', { name: 'Carol', team: 'w' })).ok, true);

    const playing = waitForState(c1, (s) => s.phase === 'playing', 'playing');
    assert.equal((await emitAck(c1, 'start')).ok, true);
    const s0 = await playing;
    assert.deepEqual(s0.game.queues.w, [c1.id, c3.id]);
    assert.deepEqual(s0.game.queues.b, [c2.id]);

    // rotate so Carol (c3) becomes the current white player
    assert.equal((await emitAck(c1, 'move', { from: 'e2', to: 'e4' })).ok, true);
    assert.equal((await emitAck(c2, 'move', { from: 'e7', to: 'e5' })).ok, true);
    await waitForState(
      c1,
      (s) => s.game.currentPlayerId === c3.id,
      'Carol on the move'
    ).catch(() => {
      assert.equal(ctx.room.currentPlayerId(), c3.id, 'Carol should be current');
    });

    const carolId = c3.id;
    // 1) disconnect only marks Carol as away — her spot survives a 60s grace
    const away = waitForState(
      c1,
      (s) => s.players.some((p) => p.id === carolId && p.connected === false),
      'Carol marked disconnected'
    );
    c3.disconnect(); // current player drops mid-game
    const stAway = await away;
    assert.ok(stAway.game.queues.w.includes(carolId), 'Carol keeps her queue spot during grace');

    // 2) fast-forward the grace window deterministically via the room object
    const removed = waitForState(
      c1,
      (s) => !s.game.queues.w.includes(carolId),
      'Carol removed from queue'
    );
    ctx.room.cancelGrace(carolId);
    ctx.room.onGraceExpired(carolId);
    const st = await removed;

    assert.deepEqual(st.game.queues.w, [c1.id], 'queue shrank to Alice only');
    assert.equal(st.game.currentPlayerId, c1.id, 'turn passed back to Alice');
    assert.equal(st.game.turnColor, 'w', 'still white to move');
    assert.equal(st.phase, 'playing');

    // and Alice can actually move — game state stayed consistent
    const res = await emitAck(c1, 'move', { from: 'g1', to: 'f3' });
    assert.equal(res.ok, true, `Alice should be able to move: ${res.error || ''}`);
  } finally {
    for (const s of sockets) s.disconnect();
    await stopServer(ctx);
  }
});
