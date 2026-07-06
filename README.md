# 🐾 Sniffspot Team Chess

A 15-minute team-building party game: two teams share one chess board, and every
player on a team takes turns making their team's next move. You plan a strategy —
your teammates cheerfully ruin it. Full chess rules, beginner-friendly move hints,
Sniffspot styling.

## How it works

- Everyone opens the same link, enters a name, and picks **Team White** or **Team Black**
  (2–100 players; ~20 is the sweet spot).
- The **admin** (first person to join — marked ⭐) sets the game length and per-move
  time limit, then presses **Start Game**.
- Players move in strict rotation: White P1 → Black P1 → White P2 → Black P2 → …
- Tap any piece to see its legal moves (green dots = moves, red rings = captures).
- If your move time runs out, the turn passes to the next player on your team.
- Game ends by **checkmate**, or when the **game timer** runs out — then the team with
  more material points wins (queen 9, rook 5, bishop/knight 3, pawn 1).
- Latecomers can join mid-game (back of the queue). If someone's Wi-Fi blips, their
  queue spot is held for 60 seconds — rejoining with the same name restores it.
- The admin can end a game early ("End game now") and start a **Rematch** (teams swap colors).

## Run it locally (office Wi-Fi)

Requires [Node.js](https://nodejs.org) 18+ (LTS is fine).

```bash
cd team-chess
npm install
npm start
```

The console prints two links:

```
Local:   http://localhost:3000
Network: http://192.168.x.x:3000   <-- share this link on the same Wi-Fi
```

Share the **Network** link with everyone in the office. Done.

> Windows may ask to allow Node.js through the firewall the first time — click Allow
> (private networks). If phones can't connect, check that they're on the same Wi-Fi
> network as the laptop.

## Deploy to free hosting (remote team)

### Render.com (recommended)

1. Push this folder to a GitHub repo (or use "Deploy from Git" with the whole project).
2. On [render.com](https://render.com): **New → Web Service**, connect the repo.
3. Settings:
   - **Root Directory**: `team-chess` (if the repo contains more than this folder)
   - **Build Command**: `npm install`
   - **Start Command**: `npm start`
   - **Instance Type**: Free
4. Deploy and share the `https://your-app.onrender.com` URL.

Notes for the free tier: the app sleeps after ~15 min of inactivity — open the link
a couple of minutes before the meeting to wake it up. All state lives in memory,
so a restart resets the room (fine for a party game).

Any other Node host (Railway, Fly.io, Glitch…) works the same way: `npm install`,
`npm start`, one instance.

## Development

```bash
npm test              # 60 unit + integration tests (node --test)
npm run simulate      # 20 bots play a full game against the real server
SIM_FAST=1 npm run simulate   # same, but the admin ends the game after 30s
```

- `server.js` — Express + Socket.IO wiring, input hardening
- `lib/game.js` — all game logic (queues, timers, chess rules via chess.js, scoring)
- `public/` — single-page client (no build step)
- `test/` — unit tests (fake timers) + socket integration tests
- `sim/simulate.js` — 20-bot load/consistency simulation with invariant checks

The server is fully authoritative: clients only send intents, every move is
validated server-side, and malformed/hostile payloads are contained.
