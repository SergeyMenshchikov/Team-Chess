'use strict';

const { Chess } = require('chess.js');

const PIECE_VALUES = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };
const MAX_PLAYERS = 100;
const MAX_TOTAL_ENTRIES = 200; // connected + disconnected-in-grace, hard cap
const MAX_NAME_LENGTH = 24;
const RECONNECT_GRACE_MS = 60 * 1000;

const AVATARS = [
  '🐶', '🐕', '🐩', '🦮', '🐕‍🦺', '🐺', '🦊', '🐾',
  '🦴', '🐹', '🐰', '🦝', '🐻', '🐨', '🐼', '🦁'
];

const DEFAULT_SETTINGS = { gameMinutes: 10, moveSeconds: 30 };

/**
 * GameRoom — all game state and rules live on the server.
 * Timers are injectable for tests.
 */
class GameRoom {
  constructor({ broadcast, now, setTimer, clearTimer } = {}) {
    this.broadcast = broadcast || (() => {});
    this.now = now || (() => Date.now());
    this.setTimer = setTimer || ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = clearTimer || ((t) => clearTimeout(t));
    this.fullReset();
  }

  fullReset() {
    this.players = new Map(); // id -> { id, name, team, avatar, connected, joinedAt }
    this.adminId = null;
    this.settings = { ...DEFAULT_SETTINGS };
    this.phase = 'lobby'; // 'lobby' | 'playing' | 'ended'
    this._joinCounter = 0;
    if (this._graceTimers) {
      for (const t of this._graceTimers.values()) this.clearTimer(t);
    }
    this._graceTimers = new Map(); // playerId -> timer (disconnect grace)
    this.resetGameState();
  }

  cancelGrace(id) {
    const t = this._graceTimers.get(id);
    if (t) {
      this.clearTimer(t);
      this._graceTimers.delete(id);
    }
  }

  resetGameState() {
    this.chess = new Chess();
    this.queues = { w: [], b: [] }; // arrays of player ids, in turn order
    this.nextPos = { w: 0, b: 0 }; // index into queues of who moves next for that color
    this.captured = { w: [], b: [] }; // captured.w = piece types white team has captured
    this.lastMove = null; // { from, to }
    this.result = null; // { reason, winner: 'w'|'b'|'draw', scores }
    this.gameEndsAt = null;
    this.moveEndsAt = null;
    this._gameTimer = null;
    this._moveTimer = null;
  }

  // ---------- helpers ----------

  clearTimers() {
    if (this._gameTimer) { this.clearTimer(this._gameTimer); this._gameTimer = null; }
    this.clearMoveTimer();
  }

  clearMoveTimer() {
    if (this._moveTimer) { this.clearTimer(this._moveTimer); this._moveTimer = null; }
    this.moveEndsAt = null;
  }

  currentColor() {
    return this.chess.turn(); // 'w' | 'b'
  }

  currentPlayerId() {
    if (this.phase !== 'playing') return null;
    const q = this.queues[this.currentColor()];
    if (!q.length) return null;
    return q[this.nextPos[this.currentColor()] % q.length];
  }

  connectedCount() {
    let n = 0;
    for (const p of this.players.values()) if (p.connected) n++;
    return n;
  }

  teamCount(team) {
    let n = 0;
    for (const p of this.players.values()) if (p.connected && p.team === team) n++;
    return n;
  }

  scores() {
    const s = { w: 0, b: 0 };
    for (const row of this.chess.board()) {
      for (const sq of row) {
        if (sq) s[sq.color] += PIECE_VALUES[sq.type] || 0;
      }
    }
    return s;
  }

  findKingSquare(color) {
    const files = 'abcdefgh';
    for (let r = 0; r < 8; r++) {
      const row = this.chess.board()[r];
      for (let f = 0; f < 8; f++) {
        const sq = row[f];
        if (sq && sq.type === 'k' && sq.color === color) {
          return files[f] + (8 - r);
        }
      }
    }
    return null;
  }

  toast(msg, kind = 'info') {
    this.broadcast('toast', { msg, kind });
  }

  emitState() {
    this.broadcast('state', this.getState());
  }

  getState() {
    const players = [...this.players.values()].map((p) => ({
      id: p.id, name: p.name, team: p.team, avatar: p.avatar, connected: p.connected
    }));
    const inCheck = this.phase !== 'lobby' && this.chess.inCheck()
      ? this.findKingSquare(this.currentColor())
      : null;
    return {
      phase: this.phase,
      adminId: this.adminId,
      settings: this.settings,
      players,
      serverNow: this.now(),
      game: {
        fen: this.chess.fen(),
        turnColor: this.currentColor(),
        currentPlayerId: this.currentPlayerId(),
        queues: this.queues,
        nextPos: this.nextPos,
        captured: this.captured,
        scores: this.scores(),
        lastMove: this.lastMove,
        inCheck,
        gameEndsAt: this.gameEndsAt,
        moveEndsAt: this.moveEndsAt,
        result: this.result
      }
    };
  }

  // ---------- lobby actions ----------

  join(id, data = {}) {
    if (this.players.has(id)) return { ok: false, error: 'Already joined.' };
    if (this.connectedCount() >= MAX_PLAYERS) return { ok: false, error: 'Room is full (100 players max).' };
    if (this.players.size >= MAX_TOTAL_ENTRIES) return { ok: false, error: 'Room is full.' };

    let name = String(data.name || '').trim().slice(0, MAX_NAME_LENGTH);
    if (!name) return { ok: false, error: 'Please enter your name.' };
    const team = data.team === 'b' ? 'b' : 'w';

    // reconnect: a disconnected player with this exact name is still in grace —
    // rebind them to the new socket id, keeping team and queue position
    for (const [oldId, p] of this.players) {
      if (!p.connected && p.name === name) {
        this.cancelGrace(oldId);
        this.players.delete(oldId);
        p.id = id;
        p.connected = true;
        this.players.set(id, p);
        for (const color of ['w', 'b']) {
          const i = this.queues[color].indexOf(oldId);
          if (i !== -1) this.queues[color][i] = id;
        }
        if (!this.adminId) this.adminId = id;
        this.toast(`👋 ${p.name} is back!`);
        this.emitState();
        return { ok: true, you: { id, name: p.name, team: p.team, isAdmin: this.adminId === id }, reconnected: true };
      }
    }

    // de-duplicate display names
    const names = new Set([...this.players.values()].map((p) => p.name));
    if (names.has(name)) {
      let i = 2;
      while (names.has(`${name} ${i}`)) i++;
      name = `${name} ${i}`;
    }

    const player = {
      id,
      name,
      team,
      avatar: AVATARS[this._joinCounter % AVATARS.length],
      connected: true,
      joinedAt: this._joinCounter++
    };
    this.players.set(id, player);
    if (!this.adminId) this.adminId = id;

    if (this.phase === 'playing') {
      // late joiner goes to the back of their team's queue
      const wasStalled = this.currentPlayerId() === null;
      this.queues[team].push(id);
      if (wasStalled && this.currentPlayerId() !== null) {
        this.resetMoveTimer(); // game was waiting for a player on this team
      }
    }

    this.toast(`${player.avatar} ${name} joined Team ${team === 'w' ? 'White' : 'Black'}`);
    this.emitState();
    return { ok: true, you: { id, name, team, isAdmin: this.adminId === id } };
  }

  switchTeam(id, data = {}) {
    const p = this.players.get(id);
    if (!p) return { ok: false, error: 'Not joined.' };
    if (this.phase !== 'lobby') return { ok: false, error: 'You can only switch teams in the lobby.' };
    const team = data.team === 'b' ? 'b' : 'w';
    if (p.team !== team) {
      p.team = team;
      this.emitState();
    }
    return { ok: true };
  }

  updateSettings(id, data = {}) {
    if (id !== this.adminId) return { ok: false, error: 'Only the admin can change settings.' };
    if (this.phase !== 'lobby') return { ok: false, error: 'Settings can only be changed in the lobby.' };
    const gm = Number(data.gameMinutes);
    const ms = Number(data.moveSeconds);
    if (Number.isFinite(gm)) this.settings.gameMinutes = Math.min(120, Math.max(1, Math.round(gm)));
    if (Number.isFinite(ms)) this.settings.moveSeconds = Math.min(300, Math.max(5, Math.round(ms)));
    this.emitState();
    return { ok: true, settings: this.settings };
  }

  start(id) {
    if (id !== this.adminId) return { ok: false, error: 'Only the admin can start the game.' };
    if (this.phase !== 'lobby') return { ok: false, error: 'Game already started.' };
    if (this.teamCount('w') < 1 || this.teamCount('b') < 1) {
      return { ok: false, error: 'Each team needs at least one player.' };
    }

    this.resetGameState();
    const byJoin = [...this.players.values()]
      .filter((p) => p.connected)
      .sort((a, b) => a.joinedAt - b.joinedAt);
    for (const p of byJoin) this.queues[p.team].push(p.id);

    this.phase = 'playing';
    const totalMs = this.settings.gameMinutes * 60 * 1000;
    this.gameEndsAt = this.now() + totalMs;
    this._gameTimer = this.setTimer(() => this.onGameTimeout(), totalMs);
    this.resetMoveTimer();

    this.toast('🐾 Game on! Team White moves first.');
    this.emitState();
    return { ok: true };
  }

  // ---------- game actions ----------

  getMoves(square) {
    if (this.phase !== 'playing') return { ok: false, error: 'Game is not running.', moves: [] };
    if (typeof square !== 'string' || !/^[a-h][1-8]$/.test(square)) {
      return { ok: false, error: 'Bad square.', moves: [] };
    }
    let moves = [];
    try {
      moves = this.chess.moves({ square, verbose: true });
    } catch (e) {
      moves = [];
    }
    return {
      ok: true,
      square,
      moves: moves.map((m) => ({
        to: m.to,
        capture: !!(m.captured || (m.flags && m.flags.includes('e'))),
        promotion: !!m.promotion
      }))
    };
  }

  move(id, data = {}) {
    if (this.phase !== 'playing') return { ok: false, error: 'Game is not running.' };
    if (id !== this.currentPlayerId()) return { ok: false, error: 'It is not your turn.' };

    const { from, to } = data;
    if (!/^[a-h][1-8]$/.test(String(from)) || !/^[a-h][1-8]$/.test(String(to))) {
      return { ok: false, error: 'Bad move.' };
    }
    const moverColor = this.currentColor();
    const promotion = ['q', 'r', 'b', 'n'].includes(data.promotion) ? data.promotion : 'q';

    let made;
    try {
      made = this.chess.move({ from, to, promotion });
    } catch (e) {
      return { ok: false, error: 'Illegal move.' };
    }
    if (!made) return { ok: false, error: 'Illegal move.' };

    this.lastMove = { from: made.from, to: made.to };
    if (made.captured) this.captured[moverColor].push(made.captured);

    // advance this team's rotation
    const q = this.queues[moverColor];
    if (q.length) this.nextPos[moverColor] = (this.nextPos[moverColor] + 1) % q.length;

    if (made.promotion) {
      const p = this.players.get(id);
      this.toast(`👑 ${p ? p.name : 'Someone'} promoted a pawn to a ${pieceName(made.promotion)}!`);
    }

    // end conditions
    if (this.chess.isCheckmate()) {
      this.endGame('checkmate', moverColor);
      return { ok: true };
    }
    if (this.chess.isStalemate()) {
      this.endGame('stalemate');
      return { ok: true };
    }
    if (this.chess.isThreefoldRepetition()) {
      this.endGame('threefold');
      return { ok: true };
    }
    if (this.chess.isInsufficientMaterial()) {
      this.endGame('insufficient');
      return { ok: true };
    }
    if (typeof this.chess.isDrawByFiftyMoves === 'function' && this.chess.isDrawByFiftyMoves()) {
      this.endGame('fifty');
      return { ok: true };
    }
    if (this.chess.isDraw()) {
      this.endGame('draw');
      return { ok: true };
    }

    this.resetMoveTimer();
    this.emitState();
    return { ok: true };
  }

  endNow(id) {
    if (id !== this.adminId) return { ok: false, error: 'Only the admin can end the game.' };
    if (this.phase !== 'playing') return { ok: false, error: 'Game is not running.' };
    this.toast('🏁 The admin ended the game — counting points!');
    this.endGame('adminEnd');
    return { ok: true };
  }

  rematch(id) {
    if (id !== this.adminId) return { ok: false, error: 'Only the admin can start a rematch.' };
    if (this.phase !== 'ended') return { ok: false, error: 'The game is still running.' };

    // drop disconnected players, swap team colors
    for (const [pid, p] of [...this.players.entries()]) {
      if (!p.connected) {
        this.cancelGrace(pid);
        this.players.delete(pid);
      } else {
        p.team = p.team === 'w' ? 'b' : 'w';
      }
    }
    this.phase = 'lobby';
    this.resetGameState();
    this.toast('🔄 Rematch! Teams have swapped colors.');
    this.emitState();
    return { ok: true };
  }

  leave(id) {
    const p = this.players.get(id);
    if (!p) return;
    p.connected = false;

    if (this.phase === 'lobby' || this.phase === 'ended') {
      this.players.delete(id);
    } else {
      // playing: keep the player's queue spot for a grace period so a Wi-Fi
      // blip / phone screen lock doesn't eject them. The move timer still
      // skips them if their turn comes up while they're away.
      this.cancelGrace(id);
      this._graceTimers.set(id, this.setTimer(() => this.onGraceExpired(id), RECONNECT_GRACE_MS));
    }

    if (this.adminId === id) {
      const next = [...this.players.values()].find((x) => x.connected);
      this.adminId = next ? next.id : null;
      if (next) this.toast(`⭐ ${next.name} is now the game admin`);
    }

    if (this.connectedCount() === 0) {
      this.clearTimers();
      this.fullReset();
      this.emitState(); // tell never-joined spectators the room was reset
      return;
    }
    this.emitState();
  }

  onGraceExpired(id) {
    this._graceTimers.delete(id);
    const p = this.players.get(id);
    if (!p || p.connected) return;
    const wasCurrent = this.currentPlayerId() === id;
    this.removeFromQueue(p.team, id);
    this.players.delete(id);
    if (this.phase === 'playing') {
      if (wasCurrent) this.resetMoveTimer();
      if (this.currentPlayerId() === null) this.clearMoveTimer(); // team empty: wait
      this.toast(`💤 ${p.name} left the game`);
    }
    this.emitState();
  }

  removeFromQueue(team, id) {
    const q = this.queues[team];
    const idx = q.indexOf(id);
    if (idx === -1) return;
    q.splice(idx, 1);
    if (q.length === 0) {
      this.nextPos[team] = 0;
      return;
    }
    if (idx < this.nextPos[team]) this.nextPos[team]--;
    if (this.nextPos[team] >= q.length) this.nextPos[team] = 0;
  }

  // ---------- timers ----------

  resetMoveTimer() {
    this.clearMoveTimer();
    if (this.phase !== 'playing') return;
    if (!this.currentPlayerId()) return;
    const ms = this.settings.moveSeconds * 1000;
    this.moveEndsAt = this.now() + ms;
    this._moveTimer = this.setTimer(() => this.onMoveTimeout(), ms);
  }

  onMoveTimeout() {
    if (this.phase !== 'playing') return;
    const color = this.currentColor();
    const skippedId = this.currentPlayerId();
    const skipped = skippedId ? this.players.get(skippedId) : null;
    const q = this.queues[color];
    if (q.length) this.nextPos[color] = (this.nextPos[color] + 1) % q.length;
    if (skipped) this.toast(`⏰ ${skipped.name} ran out of time — next player up!`, 'warn');
    this.resetMoveTimer();
    this.emitState();
  }

  onGameTimeout() {
    if (this.phase !== 'playing') return;
    this.endGame('timeout');
  }

  // ---------- game end ----------

  endGame(reason, winnerOverride) {
    const scores = this.scores();
    let winner;
    if (winnerOverride) {
      winner = winnerOverride;
    } else if (scores.w > scores.b) {
      winner = 'w';
    } else if (scores.b > scores.w) {
      winner = 'b';
    } else {
      winner = 'draw';
    }
    this.phase = 'ended';
    this.result = { reason, winner, scores };
    this.clearTimers();
    this.gameEndsAt = null;
    this.emitState();
  }
}

function pieceName(t) {
  return { q: 'Queen', r: 'Rook', b: 'Bishop', n: 'Knight', p: 'Pawn', k: 'King' }[t] || t;
}

module.exports = { GameRoom, PIECE_VALUES, MAX_PLAYERS };
