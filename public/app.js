'use strict';

/* Sniffspot Team Chess — client. All rules are enforced server-side;
   the client only renders state and sends intents. */

const socket = io();

const $ = (id) => document.getElementById(id);

const els = {
  lobby: $('lobby'), game: $('game'),
  nameInput: $('nameInput'), joinWhite: $('joinWhite'), joinBlack: $('joinBlack'),
  joinError: $('joinError'), joinCard: $('joinCard'),
  settingsInfo: $('settingsInfo'),
  lateJoinCard: $('lateJoinCard'), lateNameInput: $('lateNameInput'),
  lateJoinWhite: $('lateJoinWhite'), lateJoinBlack: $('lateJoinBlack'), lateJoinError: $('lateJoinError'),
  endNowBtn: $('endNowBtn'), promoCancel: $('promoCancel'),
  whiteList: $('whiteList'), blackList: $('blackList'),
  whiteCount: $('whiteCount'), blackCount: $('blackCount'),
  adminPanel: $('adminPanel'), gameMinutes: $('gameMinutes'), moveSeconds: $('moveSeconds'),
  startBtn: $('startBtn'), startError: $('startError'), waitingNote: $('waitingNote'),
  board: $('board'), gameTimer: $('gameTimer'), moveTimer: $('moveTimer'),
  turnAvatar: $('turnAvatar'), turnName: $('turnName'), turnTeam: $('turnTeam'),
  yourTurnBanner: $('yourTurnBanner'),
  scoreW: $('scoreW'), scoreB: $('scoreB'),
  capturedW: $('capturedW'), capturedB: $('capturedB'),
  queueW: $('queueW'), queueB: $('queueB'),
  promoModal: $('promoModal'), resultOverlay: $('resultOverlay'),
  resultEmoji: $('resultEmoji'), resultTitle: $('resultTitle'),
  resultReason: $('resultReason'), resultScores: $('resultScores'),
  rematchBtn: $('rematchBtn'), rematchNote: $('rematchNote'),
  toasts: $('toasts'), confetti: $('confetti')
};

const GLYPHS = { p: '♟', n: '♞', b: '♝', r: '♜', q: '♛', k: '♚' };
const TEXT_STYLE = '︎'; // force text (not emoji) presentation
const FILES = 'abcdefgh';

let state = null; // latest server state
let me = { id: null, joined: false, name: null, team: null };
let selected = null; // square string
let hints = []; // [{to, capture, promotion}]
let pendingPromotion = null; // {from, to}
let clockOffset = 0; // serverNow - clientNow
let boardFlipped = false; // black-team players see the board from their side

/* ================= board construction ================= */

const squares = {}; // 'e4' -> element
function buildBoard(flipped) {
  boardFlipped = flipped;
  els.board.innerHTML = '';
  for (const k of Object.keys(squares)) delete squares[k];
  const ranks = flipped ? [1, 2, 3, 4, 5, 6, 7, 8] : [8, 7, 6, 5, 4, 3, 2, 1];
  const files = flipped ? [7, 6, 5, 4, 3, 2, 1, 0] : [0, 1, 2, 3, 4, 5, 6, 7];
  for (const rank of ranks) {
    for (const f of files) {
      const sq = FILES[f] + rank;
      const el = document.createElement('div');
      el.className = 'sq ' + ((f + rank) % 2 === 1 ? 'light' : 'dark');
      el.dataset.square = sq;
      const edgeRank = flipped ? 8 : 1;
      const edgeFile = flipped ? 7 : 0;
      if (rank === edgeRank || f === edgeFile) {
        const c = document.createElement('span');
        c.className = 'coord';
        c.textContent = rank === edgeRank && f === edgeFile ? sq : rank === edgeRank ? FILES[f] : String(rank);
        el.appendChild(c);
      }
      el.addEventListener('click', () => onSquareClick(sq));
      squares[sq] = el;
      els.board.appendChild(el);
    }
  }
}
buildBoard(false);

function parseFen(fen) {
  const board = {};
  const rows = fen.split(' ')[0].split('/');
  rows.forEach((row, ri) => {
    let f = 0;
    for (const ch of row) {
      if (/\d/.test(ch)) { f += Number(ch); continue; }
      const sq = FILES[f] + (8 - ri);
      board[sq] = { type: ch.toLowerCase(), color: ch === ch.toUpperCase() ? 'w' : 'b' };
      f++;
    }
  });
  return board;
}

/* ================= socket events ================= */

socket.on('state', (s) => {
  const fenChanged = state && state.game && s.game && state.game.fen !== s.game.fen;
  state = s;
  clockOffset = s.serverNow - Date.now();
  if (me.id && !s.players.some((p) => p.id === me.id)) {
    // server no longer knows us (restart / grace expired) — back to join card
    me = { id: null, joined: false, name: me.name, team: me.team };
  }
  if (fenChanged) {
    clearSelection(); // hints computed for the old position are now stale
    if (pendingPromotion && !isMyTurn()) closePromotion();
  }
  render();
});

socket.on('toast', ({ msg, kind }) => showToast(msg, kind));

socket.on('connect', () => {
  // socket.id changes on reconnect — auto-rejoin with the same name so the
  // server can give us back our queue spot (60s grace window)
  if (me.joined && me.name) {
    const { name, team } = me;
    me = { id: null, joined: false, name, team };
    socket.emit('join', { name, team }, (res) => {
      if (res && res.ok) {
        me = { id: res.you.id, joined: true, name: res.you.name, team: res.you.team };
        showToast(res.reconnected ? 'Reconnected — welcome back! 🐾' : 'Rejoined the game 🐾');
        render();
      } else {
        showToast('Reconnected — please join again 🐾', 'warn');
        render();
      }
    });
  }
});

/* ================= join / lobby ================= */

function join(team, nameEl, errEl) {
  const name = nameEl.value.trim();
  errEl.classList.add('hidden');
  socket.emit('join', { name, team }, (res) => {
    if (!res || !res.ok) {
      errEl.textContent = (res && res.error) || 'Could not join.';
      errEl.classList.remove('hidden');
      return;
    }
    me = { id: res.you.id, joined: true, name: res.you.name, team: res.you.team };
    render();
  });
}

function smallerTeam() {
  if (!state) return 'w';
  const w = state.players.filter((p) => p.team === 'w').length;
  const b = state.players.filter((p) => p.team === 'b').length;
  return b < w ? 'b' : 'w';
}

els.joinWhite.addEventListener('click', () => join('w', els.nameInput, els.joinError));
els.joinBlack.addEventListener('click', () => join('b', els.nameInput, els.joinError));
els.nameInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') join(smallerTeam(), els.nameInput, els.joinError);
});
els.lateJoinWhite.addEventListener('click', () => join('w', els.lateNameInput, els.lateJoinError));
els.lateJoinBlack.addEventListener('click', () => join('b', els.lateNameInput, els.lateJoinError));
els.lateNameInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') join(smallerTeam(), els.lateNameInput, els.lateJoinError);
});

els.endNowBtn.addEventListener('click', () => {
  if (window.confirm('End the game now and decide the winner by points?')) {
    socket.emit('endNow', (res) => {
      if (res && !res.ok) showToast(res.error, 'warn');
    });
  }
});

els.startBtn.addEventListener('click', () => {
  els.startError.classList.add('hidden');
  socket.emit('start', (res) => {
    if (!res.ok) {
      els.startError.textContent = res.error;
      els.startError.classList.remove('hidden');
    }
  });
});

function pushSettings() {
  socket.emit('updateSettings', {
    gameMinutes: Number(els.gameMinutes.value),
    moveSeconds: Number(els.moveSeconds.value)
  }, () => {});
}
els.gameMinutes.addEventListener('change', pushSettings);
els.moveSeconds.addEventListener('change', pushSettings);

els.rematchBtn.addEventListener('click', () => socket.emit('rematch', () => {}));

/* ================= moves ================= */

function myPlayer() {
  return state && me.id ? state.players.find((p) => p.id === me.id) : null;
}

function isMyTurn() {
  return state && state.phase === 'playing' && state.game.currentPlayerId === me.id;
}

function onSquareClick(sq) {
  if (!state || state.phase !== 'playing' || pendingPromotion) return;

  const board = parseFen(state.game.fen);
  const piece = board[sq];

  // clicking a hinted target while it's my turn → move
  if (selected && isMyTurn()) {
    const hint = hints.find((h) => h.to === sq);
    if (hint) {
      const from = selected;
      if (hint.promotion) {
        pendingPromotion = { from, to: sq };
        els.promoModal.classList.remove('hidden');
      } else {
        sendMove(from, sq);
      }
      clearSelection();
      return;
    }
  }

  // clicking a piece → show hints (anyone can peek, helps beginners)
  if (piece && sq !== selected) {
    socket.emit('getMoves', { square: sq }, (res) => {
      if (!res || !res.ok) return;
      selected = sq;
      hints = res.moves;
      paintSelection();
    });
    return;
  }

  clearSelection();
}

function sendMove(from, to, promotion) {
  socket.emit('move', { from, to, promotion }, (res) => {
    if (res && !res.ok && res.error) showToast(res.error, 'warn');
  });
}

document.querySelectorAll('.promo-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    if (!pendingPromotion) return;
    sendMove(pendingPromotion.from, pendingPromotion.to, btn.dataset.piece);
    closePromotion();
  });
});

els.promoCancel.addEventListener('click', closePromotion);

function closePromotion() {
  pendingPromotion = null;
  els.promoModal.classList.add('hidden');
}

function clearSelection() {
  selected = null;
  hints = [];
  paintSelection();
}

function paintSelection() {
  for (const el of Object.values(squares)) {
    el.classList.remove('selected', 'hint-move', 'hint-capture');
  }
  if (selected && squares[selected]) squares[selected].classList.add('selected');
  for (const h of hints) {
    if (!squares[h.to]) continue;
    squares[h.to].classList.add(h.capture ? 'hint-capture' : 'hint-move');
  }
}

/* ================= rendering ================= */

function render() {
  if (!state) return;
  const inLobby = state.phase === 'lobby';

  els.lobby.classList.toggle('hidden', !inLobby);
  els.game.classList.toggle('hidden', inLobby);

  if (inLobby) renderLobby();
  else renderGame();

  renderResult();
}

function renderLobby() {
  els.joinCard.classList.toggle('hidden', me.joined);
  const isAdmin = me.joined && state.adminId === me.id;
  els.adminPanel.classList.toggle('hidden', !isAdmin);
  els.waitingNote.classList.toggle('hidden', !me.joined || isAdmin);

  if (isAdmin) {
    setSelect(els.gameMinutes, state.settings.gameMinutes);
    setSelect(els.moveSeconds, state.settings.moveSeconds);
  }

  // everyone else sees the chosen settings read-only
  els.settingsInfo.classList.toggle('hidden', isAdmin);
  els.settingsInfo.textContent =
    `⚙️ ${state.settings.gameMinutes} min game · ${state.settings.moveSeconds} sec per move`;

  const w = state.players.filter((p) => p.team === 'w');
  const b = state.players.filter((p) => p.team === 'b');
  els.whiteCount.textContent = `(${w.length})`;
  els.blackCount.textContent = `(${b.length})`;
  fillPlayerList(els.whiteList, w);
  fillPlayerList(els.blackList, b);

  // clear any leftover game selection state
  clearSelection();
  els.promoModal.classList.add('hidden');
  pendingPromotion = null;
}

function setSelect(sel, value) {
  if ([...sel.options].some((o) => Number(o.value) === value)) {
    sel.value = String(value);
  } else {
    const o = document.createElement('option');
    o.value = String(value);
    o.textContent = `${value}`;
    sel.appendChild(o);
    sel.value = String(value);
  }
}

function fillPlayerList(ul, players) {
  ul.innerHTML = '';
  for (const p of players) {
    const li = document.createElement('li');
    const star = p.id === state.adminId ? ' <span class="admin-star">⭐</span>' : '';
    li.innerHTML = `<span>${p.avatar}</span> <span>${escapeHtml(p.name)}</span>${star}` +
      (p.id === me.id ? '<span class="you-tag">YOU</span>' : '');
    ul.appendChild(li);
  }
}

function renderGame() {
  const g = state.game;
  const board = parseFen(g.fen);

  // late joiners / ejected players can jump in mid-game
  els.lateJoinCard.classList.toggle('hidden', me.joined || state.phase !== 'playing');
  // admin can end a stalled game early
  els.endNowBtn.classList.toggle('hidden', !(me.joined && state.adminId === me.id && state.phase === 'playing'));

  // black-team players see the board from their side
  const myP = myPlayer();
  const shouldFlip = !!(myP && myP.team === 'b');
  if (shouldFlip !== boardFlipped) buildBoard(shouldFlip);

  // pieces
  for (const [sq, el] of Object.entries(squares)) {
    el.classList.remove('last-move', 'check');
    const existing = el.querySelector('.piece');
    if (existing) existing.remove();
    const piece = board[sq];
    if (piece) {
      const span = document.createElement('span');
      span.className = 'piece ' + piece.color;
      span.textContent = GLYPHS[piece.type] + TEXT_STYLE;
      el.appendChild(span);
    }
  }
  if (g.lastMove) {
    squares[g.lastMove.from] && squares[g.lastMove.from].classList.add('last-move');
    squares[g.lastMove.to] && squares[g.lastMove.to].classList.add('last-move');
  }
  if (g.inCheck && squares[g.inCheck]) squares[g.inCheck].classList.add('check');

  // selection may be stale after a move
  paintSelection();

  // turn indicator
  const current = state.players.find((p) => p.id === g.currentPlayerId);
  if (current) {
    els.turnAvatar.textContent = current.avatar;
    els.turnName.textContent = current.name;
    els.turnTeam.textContent = `Team ${g.turnColor === 'w' ? 'White ♙' : 'Black ♟︎'} to move`;
  } else {
    els.turnAvatar.textContent = '⏸';
    els.turnName.textContent = 'Waiting for players…';
    els.turnTeam.textContent = `Team ${g.turnColor === 'w' ? 'White' : 'Black'} has no one online`;
  }
  els.yourTurnBanner.classList.toggle('hidden', !isMyTurn());

  // scores + captured
  els.scoreW.textContent = g.scores.w;
  els.scoreB.textContent = g.scores.b;
  els.capturedW.textContent = g.captured.w.map((t) => GLYPHS[t] + TEXT_STYLE).join(' ');
  els.capturedB.textContent = g.captured.b.map((t) => GLYPHS[t] + TEXT_STYLE).join(' ');

  renderQueue(els.queueW, 'w');
  renderQueue(els.queueB, 'b');
}

function renderQueue(ul, color) {
  const g = state.game;
  const q = g.queues[color];
  ul.innerHTML = '';
  const start = q.length ? g.nextPos[color] % q.length : 0;
  for (let i = 0; i < q.length; i++) {
    const id = q[(start + i) % q.length];
    const p = state.players.find((x) => x.id === id);
    if (!p) continue;
    const li = document.createElement('li');
    const isCurrent = i === 0 && g.currentPlayerId === id && g.turnColor === color;
    if (isCurrent) li.classList.add('current');
    li.innerHTML = `<span>${p.avatar}</span> <span>${escapeHtml(p.name)}</span>` +
      (p.id === me.id ? '<span class="you-tag">YOU</span>' : '');
    ul.appendChild(li);
  }
  if (!q.length) {
    const li = document.createElement('li');
    li.textContent = '— nobody online —';
    ul.appendChild(li);
  }
}

/* ================= result & confetti ================= */

let confettiRunning = false;

function renderResult() {
  const ended = state.phase === 'ended' && state.game.result;
  els.resultOverlay.classList.toggle('hidden', !ended);
  if (!ended) { confettiRunning = false; return; }

  const r = state.game.result;
  const names = { w: 'Team White', b: 'Team Black' };
  const reasons = {
    checkmate: 'Checkmate! 👑',
    timeout: "Time's up — winner by points!",
    stalemate: 'Stalemate — decided by points.',
    threefold: 'Threefold repetition — decided by points.',
    insufficient: 'Not enough pieces to mate — decided by points.',
    fifty: '50-move rule — decided by points.',
    adminEnd: 'Ended by the admin — decided by points.',
    draw: 'Draw — decided by points.'
  };

  if (r.winner === 'draw') {
    els.resultEmoji.textContent = '🤝🐶';
    els.resultTitle.textContent = "It's a draw!";
  } else {
    els.resultEmoji.textContent = '🏆🐕';
    els.resultTitle.textContent = `${names[r.winner]} wins!`;
  }
  els.resultReason.textContent = reasons[r.reason] || r.reason;
  els.resultScores.textContent = `♙ White ${r.scores.w} — ${r.scores.b} Black ♟︎`;

  const isAdmin = state.adminId === me.id;
  els.rematchBtn.classList.toggle('hidden', !isAdmin);
  els.rematchNote.classList.toggle('hidden', isAdmin);

  if (!confettiRunning && r.winner !== 'draw') {
    confettiRunning = true;
    runConfetti();
  }
}

function runConfetti() {
  const canvas = els.confetti;
  const ctx = canvas.getContext('2d');
  canvas.width = window.innerWidth;
  canvas.height = window.innerHeight;
  const colors = ['#3aa648', '#f5b82e', '#ffffff', '#87a96b', '#d9534f'];
  const parts = Array.from({ length: 140 }, () => ({
    x: Math.random() * canvas.width,
    y: -20 - Math.random() * canvas.height,
    r: 4 + Math.random() * 6,
    c: colors[(Math.random() * colors.length) | 0],
    vy: 2 + Math.random() * 3,
    vx: -1.5 + Math.random() * 3,
    rot: Math.random() * Math.PI
  }));
  const t0 = Date.now();
  (function frame() {
    if (!confettiRunning) { ctx.clearRect(0, 0, canvas.width, canvas.height); return; }
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    for (const p of parts) {
      p.y += p.vy; p.x += p.vx; p.rot += 0.05;
      if (p.y > canvas.height + 20) { p.y = -20; p.x = Math.random() * canvas.width; }
      ctx.save();
      ctx.translate(p.x, p.y);
      ctx.rotate(p.rot);
      ctx.fillStyle = p.c;
      ctx.fillRect(-p.r / 2, -p.r / 2, p.r, p.r * 0.6);
      ctx.restore();
    }
    if (Date.now() - t0 < 12000) requestAnimationFrame(frame);
    else ctx.clearRect(0, 0, canvas.width, canvas.height);
  })();
}

/* ================= timers ================= */

setInterval(() => {
  if (!state || state.phase !== 'playing') return;
  const now = Date.now() + clockOffset;
  els.gameTimer.textContent = fmt(state.game.gameEndsAt ? state.game.gameEndsAt - now : null);
  els.moveTimer.textContent = fmt(state.game.moveEndsAt ? state.game.moveEndsAt - now : null);
  const moveLeft = state.game.moveEndsAt ? state.game.moveEndsAt - now : Infinity;
  els.moveTimer.classList.toggle('low', moveLeft < 10000);
  const gameLeft = state.game.gameEndsAt ? state.game.gameEndsAt - now : Infinity;
  els.gameTimer.classList.toggle('low', gameLeft < 60000);
}, 200);

function fmt(ms) {
  if (ms === null || ms === undefined) return '--:--';
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${String((s / 60) | 0).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

/* ================= misc ================= */

function showToast(msg, kind) {
  const div = document.createElement('div');
  div.className = 'toast' + (kind === 'warn' ? ' warn' : '');
  div.textContent = msg;
  els.toasts.appendChild(div);
  setTimeout(() => {
    div.style.transition = 'opacity 0.4s';
    div.style.opacity = '0';
    setTimeout(() => div.remove(), 450);
  }, 3200);
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));
}
