'use strict';

const path = require('path');
const http = require('http');
const os = require('os');
const express = require('express');
const { Server } = require('socket.io');
const { GameRoom } = require('./lib/game');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  // 100 players max — defaults are fine, keep payloads small
  maxHttpBufferSize: 1e5
});

app.use(express.static(path.join(__dirname, 'public')));

const room = new GameRoom({
  broadcast: (event, data) => io.emit(event, data)
});

io.on('connection', (socket) => {
  // send current state so spectators see the lobby/game immediately
  socket.emit('state', room.getState());

  socket.on('join', handler((d, ack) => ack(room.join(socket.id, d))));
  socket.on('switchTeam', handler((d, ack) => ack(room.switchTeam(socket.id, d))));
  socket.on('updateSettings', handler((d, ack) => ack(room.updateSettings(socket.id, d))));
  socket.on('start', handler((d, ack) => ack(room.start(socket.id))));
  socket.on('endNow', handler((d, ack) => ack(room.endNow(socket.id))));
  socket.on('getMoves', handler((d, ack) => ack(room.getMoves(d.square))));
  socket.on('move', handler((d, ack) => ack(room.move(socket.id, d))));
  socket.on('rematch', handler((d, ack) => ack(room.rematch(socket.id))));
  socket.on('disconnect', () => {
    try { room.leave(socket.id); } catch (e) { console.error(e); }
  });
});

/**
 * Hardens every handler against malformed payloads:
 * - data is always a plain object (null/strings/arrays are replaced with {})
 * - the ack is always the LAST function argument (clients may omit data)
 * - any thrown error is contained and reported instead of crashing the server
 */
function handler(fn) {
  return (...args) => {
    const ackFn = [...args].reverse().find((a) => typeof a === 'function');
    const ack = (res) => { if (ackFn) ackFn(res); };
    const raw = args[0];
    const data = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    try {
      fn(data, ack);
    } catch (e) {
      console.error('Handler error:', e);
      ack({ ok: false, error: 'Server error.' });
    }
  };
}

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log('');
  console.log('  🐾 Sniffspot Team Chess is running!');
  console.log('');
  console.log(`  Local:   http://localhost:${PORT}`);
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs || []) {
      if (a.family === 'IPv4' && !a.internal) {
        console.log(`  Network: http://${a.address}:${PORT}   <-- share this link on the same Wi-Fi`);
      }
    }
  }
  console.log('');
});
