# FogClaim.io 🟩

> **Day 20 of #30Appsin30Days** — A real-time multiplayer territory capture game built with vanilla JS, Node.js, and WebSockets. No frameworks. No game engines. Just raw canvas and a 100×100 grid.

---

## What is it?

FogClaim.io is a browser-based multiplayer game inspired by Paper.io. Players race to claim as much territory as possible by drawing trails across the map and closing loops to capture enclosed areas — while hunting each other's trails to force eliminations.

Up to 5 players. Multiple rounds. One champion.

---

## How to Play

| Action | Control |
|---|---|
| Move | `WASD` or Arrow Keys |
| Mobile | Swipe in any direction |

**Claim territory** — move off your base to leave a trail. Return to your own land to close the loop and capture everything inside.

**Kill enemies** — run into another player's trail to eliminate them. Their trail disappears; you survive.

**Die** — if anyone hits *your* trail, or you cross your own trail, you're out.

**Win the round** — be the last player alive.

---

## Features

- 🌐 **Real-time multiplayer** via WebSocket — up to 5 players per room
- 🗺️ **100×100 tile map** with flood-fill territory capture
- 🏆 **Multi-round matches** — configurable 1–10 rounds, 2–5 max players
- 📱 **Mobile support** — swipe controls on touch devices
- 🔄 **Reconnection** — session tokens let players rejoin after a disconnect
- 🗺️ **Live minimap** + in-game scoreboard
- 💀 **Spectator mode** — watch after you die
- ⚡ **80ms server tick** — smooth enough for competitive play

---

## Tech Stack

| Layer | Tech |
|---|---|
| Frontend | Vanilla JS + HTML5 Canvas |
| Backend | Node.js + `ws` (WebSocket) |
| Transport | WebSocket (ws:// / wss://) |
| Rendering | Canvas 2D API, `requestAnimationFrame` |
| Styling | Plain CSS |

Zero dependencies on the client. One dependency (`ws`) on the server.

---

## Project Structure

```
fogclaim/
├── client/
│   ├── index.html      # Game shell + lobby UI
│   ├── style.css       # All styles
│   └── game.js         # Client logic, canvas renderer, WebSocket handler
└── server/
    ├── server.js        # Game server — WebSocket, game loop, collision
    └── package.json
```

---

## Getting Started

### Prerequisites

- Node.js 18+

### Install & Run

```bash
# Clone the repo
git clone https://github.com/yourusername/fogclaim-io.git
cd fogclaim-io/server

# Install dependencies
npm install

# Start the server
npm start
```

Open `http://localhost:3000` in your browser. Open a second tab and join the same room to start playing.

### Environment Variables

| Variable | Default | Description |
|---|---|---|
| `PORT` | `3000` | Server port |

---

## Game Architecture

### Server Loop

The server runs a fixed `80ms` tick via `setInterval`. Each tick:

1. **Phase transitions** — countdown → playing → ended → next round or finished
2. **Move** — each player with pressed input advances one tile
3. **Collision** — trail hits, head-on collisions, and swap detection (all order-independent)
4. **Trail laying** — survivors mark cells outside their territory
5. **Capture** — players who return home trigger a flood-fill to claim enclosed area
6. **Broadcast** — full active tile state + player positions sent to all clients

### Collision Model (3-phase, order-independent)

A key design challenge: if Player A is processed before Player B in the same tick, A might walk through B's trail before it exists in the map. The fix is a 3-phase approach per tick:

- **Phase 1** — move all players who have input; collect only those that actually moved
- **Phase 2** — check all collisions (trail hits, head-on, swap/pass-through) using the map state from the *previous* tick
- **Phase 3** — lay trail and trigger captures for survivors only

### Territory Capture (Flood Fill)

When a player closes their loop, the server:
1. Converts all trail cells into owned territory
2. Flood-fills outward from every map border cell that isn't owned by the player
3. Any cell not reached by the flood fill is enclosed → claimed

### Win Condition

A round ends when `alive ≤ 1` **and** `peakAlive ≥ 2` — the round must have had at least two players alive simultaneously before it can produce a winner. This prevents solo players from farming wins while waiting for opponents.

---

## Known Limitations

- No HTTPS/WSS out of the box — add a reverse proxy (nginx/Caddy) for production
- Room codes are not password-protected
- No persistence — rooms delete after the match ends

---

## Built in a Day

This is Day 20 of my **#30Appsin30Days** challenge — building and shipping one complete app every day for 30 days.

Follow the journey: [@yourhandle](https://x.com/yourhandle)

---

## License

MIT