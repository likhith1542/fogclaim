const WebSocket = require("ws");
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const PORT = Number(process.env.PORT) || 3000;
const MAP_SIZE = 100; // Increased to 100x100
const TICK = 80; // Slightly slower to account for larger map and network payload
const COUNTDOWN_MS = 3000;
const END_SCREEN_MS = 5000;
const FINISH_SCREEN_MS = 12_000;
const DISCONNECT_GRACE_MS = 10_000;
const MIN_INPUT_INTERVAL_MS = 30;

const clientDir = path.resolve(__dirname, "..", "client");

function contentType(filePath) {
    const ext = path.extname(filePath).toLowerCase();
    switch (ext) {
        case ".html":
            return "text/html; charset=utf-8";
        case ".js":
            return "text/javascript; charset=utf-8";
        case ".css":
            return "text/css; charset=utf-8";
        case ".png":
            return "image/png";
        case ".jpg":
        case ".jpeg":
            return "image/jpeg";
        case ".gif":
            return "image/gif";
        case ".svg":
            return "image/svg+xml";
        default:
            return "application/octet-stream";
    }
}

const server = http.createServer((req, res) => {
    try {
        const urlPath = (req.url || "/").split("?")[0];
        const safePath = path.normalize(urlPath).replace(/^(\.\.(\/|\\|$))+/, "");
        const requested = safePath === "/" ? "/index.html" : safePath;
        const filePath = path.join(clientDir, requested);

        // Prevent escaping clientDir via crafted paths
        if (!filePath.startsWith(clientDir + path.sep) && filePath !== clientDir) {
            res.writeHead(403);
            res.end("Forbidden");
            return;
        }

        fs.readFile(filePath, (err, buf) => {
            if (err) {
                res.writeHead(404);
                res.end("Not found");
                return;
            }
            res.writeHead(200, { "Content-Type": contentType(filePath) });
            res.end(buf);
        });
    } catch {
        res.writeHead(500);
        res.end("Server error");
    }
});

const wss = new WebSocket.Server({ server });
const rooms = {};

// 5 Fixed distinct spawn points for max 5 players
const SPAWN_POINTS = [
    { x: 10, y: 10 },
    { x: 90, y: 10 },
    { x: 10, y: 90 },
    { x: 90, y: 90 },
    { x: 50, y: 50 },
];

function createMap() {
    const map = [];
    for (let y = 0; y < MAP_SIZE; y++) {
        const row = [];
        for (let x = 0; x < MAP_SIZE; x++) {
            row.push({ owner: null, color: null, trailOwner: null });
        }
        map.push(row);
    }
    return map;
}

function createRoom(maxPlayers, roundsTotal) {
    return {
        phase: "waiting", // waiting | countdown | playing | ended | finished
        maxPlayers,
        roundsTotal,
        roundIndex: 1,
        wins: {}, // playerId -> round wins
        players: {},
        map: createMap(),
        countdownEndsAt: null,
        endedAt: null,
        winnerId: null,
        finishedAt: null,
        tokens: {}, // token -> playerId
        activeTiles: new Map(), // "x,y" -> { x,y,color,trail,owner }
        dirtyTiles: new Set(), // keys that changed since last send tick
    };
}

function nowMs() {
    return Date.now();
}

function roomPlayerList(room) {
    return Object.values(room.players).map((p) => ({
        id: p.id,
        name: p.name,
        color: p.color,
        dead: p.dead,
        connected: p.connected !== false,
    }));
}

function aliveCount(room) {
    let n = 0;
    for (const p of Object.values(room.players)) {
        if (!p.dead) n++;
    }
    return n;
}

function resetRound(room) {
    room.phase = "waiting"; // waiting | countdown | playing | ended | finished
    room.countdownEndsAt = null;
    room.endedAt = null;
    room.winnerId = null;
    room.map = createMap();
    room.activeTiles = new Map();
    room.dirtyTiles = new Set();
    // Keep players connected, but respawn them fresh
    const ids = Object.keys(room.players);
    ids.forEach((id, idx) => {
        const existing = room.players[id];
        const p = newPlayer(id, existing.name || "Player", idx % SPAWN_POINTS.length);
        p.connected = existing.connected !== false;
        room.wins[id] = room.wins[id] || 0;
        room.players[id] = p;

        for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
                const xx = p.x + dx;
                const yy = p.y + dy;
                if (!insideBounds(xx, yy)) continue;
                claimCell(room, xx, yy, p.id, p.color);
            }
        }
    });
}

function newToken() {
    return crypto.randomBytes(16).toString("hex");
}

function newPlayer(id, name, spawnIndex) {
    const spawn = SPAWN_POINTS[spawnIndex];
    return {
        id,
        name: name.substring(0, 10), // Limit name length
        x: spawn.x,
        y: spawn.y,
        color: `hsl(${Math.floor(Math.random() * 360)}, 70%, 50%)`,
        input: { up: false, down: false, left: false, right: false },
        trail: [],
        dead: false,
        connected: true,
        disconnectedAt: null,
    };
}

function killPlayer(room, playerId) {
    const p = room.players[playerId];
    if (!p) return;
    p.dead = true;
    p.trail = [];

    // Wipe their territory from the map
    for (let y = 0; y < MAP_SIZE; y++) {
        for (let x = 0; x < MAP_SIZE; x++) {
            if (room.map[y][x].owner === playerId) {
                room.map[y][x].owner = null;
                room.map[y][x].color = null;
                const key = `${x},${y}`;
                room.activeTiles?.delete(key);
                room.dirtyTiles?.add(key);
            }
            if (room.map[y][x].trailOwner === playerId) {
                room.map[y][x].trailOwner = null;
                const key = `${x},${y}`;
                // If cell isn't owned, remove it from active tiles
                if (!room.map[y][x].owner) room.activeTiles?.delete(key);
                room.dirtyTiles?.add(key);
            }
        }
    }
}

function insideBounds(x, y) {
    return x >= 0 && y >= 0 && x < MAP_SIZE && y < MAP_SIZE;
}

function isCellBlocked(room, x, y) {
    if (!insideBounds(x, y)) return true;
    const c = room.map[y][x];
    return Boolean(c.owner || c.trailOwner);
}

function isSpawnSafe(room, x, y) {
    // Need a 3x3 base fully in-bounds and empty.
    for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
            const xx = x + dx;
            const yy = y + dy;
            if (!insideBounds(xx, yy)) return false;
            if (isCellBlocked(room, xx, yy)) return false;
        }
    }
    // Also avoid spawning next to trails (immediate unfair deaths)
    for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
            const xx = x + dx;
            const yy = y + dy;
            if (!insideBounds(xx, yy)) continue;
            if (room.map[yy][xx].trailOwner) return false;
        }
    }
    return true;
}

function findSafeSpawn(room, preferred) {
    const start = preferred || { x: 50, y: 50 };
    if (insideBounds(start.x, start.y) && isSpawnSafe(room, start.x, start.y))
        return start;

    // BFS search outward for the nearest safe cell
    const visited = Array.from({ length: MAP_SIZE }, () =>
        new Uint8Array(MAP_SIZE),
    );
    const qx = new Int16Array(MAP_SIZE * MAP_SIZE);
    const qy = new Int16Array(MAP_SIZE * MAP_SIZE);
    let qh = 0;
    let qt = 0;
    function push(x, y) {
        visited[y][x] = 1;
        qx[qt] = x;
        qy[qt] = y;
        qt++;
    }
    if (insideBounds(start.x, start.y)) push(start.x, start.y);

    while (qh < qt) {
        const x = qx[qh];
        const y = qy[qh];
        qh++;
        if (isSpawnSafe(room, x, y)) return { x, y };
        const n = [
            [x + 1, y],
            [x - 1, y],
            [x, y + 1],
            [x, y - 1],
        ];
        for (const [xx, yy] of n) {
            if (!insideBounds(xx, yy)) continue;
            if (visited[yy][xx]) continue;
            push(xx, yy);
        }
    }

    // Fallback (should be rare)
    return { x: start.x, y: start.y };
}

function claimCell(room, x, y, playerId, color) {
    const cell = room.map[y][x];
    cell.owner = playerId;
    cell.color = color;
    cell.trailOwner = null;

    const key = `${x},${y}`;
    if (!room.activeTiles) room.activeTiles = new Map();
    if (!room.dirtyTiles) room.dirtyTiles = new Set();
    room.activeTiles.set(key, { x, y, color, trail: false, owner: playerId });
    room.dirtyTiles.add(key);
}

// Classic Paper.io-like capture:
// After a player returns to their own territory with a non-empty trail,
// their trail becomes territory AND any enclosed area becomes territory.
function captureEnclosedArea(room, playerId) {
    const p = room.players[playerId];
    if (!p || p.dead || p.trail.length === 0) return;

    // 1) Solidify the trail into territory
    for (const t of p.trail) {
        if (!insideBounds(t.x, t.y)) continue;
        claimCell(room, t.x, t.y, playerId, p.color);
    }

    // 2) Flood-fill from borders over cells NOT owned by playerId
    // Mark all reachable cells as outside. Unmarked non-owned cells are enclosed.
    const outside = Array.from({ length: MAP_SIZE }, () =>
        new Uint8Array(MAP_SIZE),
    );
    const qx = new Int16Array(MAP_SIZE * MAP_SIZE);
    const qy = new Int16Array(MAP_SIZE * MAP_SIZE);
    let qh = 0;
    let qt = 0;

    function push(x, y) {
        outside[y][x] = 1;
        qx[qt] = x;
        qy[qt] = y;
        qt++;
    }

    function tryPush(x, y) {
        if (!insideBounds(x, y)) return;
        if (outside[y][x]) return;
        if (room.map[y][x].owner === playerId) return; // walls are player's territory
        push(x, y);
    }

    // Seed with all border cells not owned by player
    for (let x = 0; x < MAP_SIZE; x++) {
        if (room.map[0][x].owner !== playerId && !outside[0][x]) push(x, 0);
        if (
            room.map[MAP_SIZE - 1][x].owner !== playerId &&
            !outside[MAP_SIZE - 1][x]
        )
            push(x, MAP_SIZE - 1);
    }
    for (let y = 0; y < MAP_SIZE; y++) {
        if (room.map[y][0].owner !== playerId && !outside[y][0]) push(0, y);
        if (
            room.map[y][MAP_SIZE - 1].owner !== playerId &&
            !outside[y][MAP_SIZE - 1]
        )
            push(MAP_SIZE - 1, y);
    }

    while (qh < qt) {
        const x = qx[qh];
        const y = qy[qh];
        qh++;
        tryPush(x + 1, y);
        tryPush(x - 1, y);
        tryPush(x, y + 1);
        tryPush(x, y - 1);
    }

    // 3) Any non-owned cell that is NOT outside is enclosed -> claim it
    for (let y = 0; y < MAP_SIZE; y++) {
        for (let x = 0; x < MAP_SIZE; x++) {
            if (outside[y][x]) continue;
            const cell = room.map[y][x];
            if (cell.owner === playerId) continue;
            claimCell(room, x, y, playerId, p.color);
        }
    }

    // Clear player's trail after capture
    p.trail = [];
}

wss.on("connection", (ws) => {
    const connId = Math.random().toString(36).slice(2);
    ws.connId = connId;
    ws.playerId = null;
    ws.roomId = null;
    ws.lastInputAt = 0;

    ws.on("message", (msg) => {
        try {
            const data = JSON.parse(
                typeof msg === "string" ? msg : msg.toString("utf8"),
            );

            if (data.type === "join") {
                const roomCode = String(data.room || "lobby")
                    .trim()
                    .toLowerCase()
                    .slice(0, 16);
                ws.roomId = roomCode;

                const mode = data.mode === "join" ? "join" : "create";
                if (!rooms[roomCode]) {
                    if (mode === "join") {
                        return ws.send(
                            JSON.stringify({ type: "error", msg: "Room not found" }),
                        );
                    }
                    const maxPlayers = Math.min(5, Math.max(2, data.maxPlayers || 5));
                    const roundsTotal = Math.min(10, Math.max(1, data.rounds || 3));
                    rooms[roomCode] = createRoom(maxPlayers, roundsTotal);
                    console.log(
                        `Created new room: ${roomCode} (${roundsTotal} rounds, max ${maxPlayers})`,
                    );
                } else if (mode === "create") {
                    // Explicit create should not silently join an existing room
                    return ws.send(
                        JSON.stringify({ type: "error", msg: "Room already exists" }),
                    );
                }

                const room = rooms[roomCode];

                // Reconnect path: token provided and known
                if (data.token && room.tokens[data.token]) {
                    const existingId = room.tokens[data.token];
                    const existing = room.players[existingId];
                    if (existing) {
                        ws.playerId = existingId;
                        existing.connected = true;
                        existing.disconnectedAt = null;
                        return ws.send(
                            JSON.stringify({
                                type: "joined",
                                room: roomCode,
                                id: existingId,
                                token: data.token,
                                reconnected: true,
                            }),
                        );
                    }
                }

                if (room.phase === "playing")
                    return ws.send(
                        JSON.stringify({
                            type: "error",
                            msg: "Game already started",
                        }),
                    );
                if (Object.keys(room.players).length >= room.maxPlayers)
                    return ws.send(
                        JSON.stringify({ type: "error", msg: "Room full" }),
                    );

                const spawnIndex = Object.keys(room.players).length;
                const playerId = Math.random().toString(36).slice(2);
                ws.playerId = playerId;
                const rawName = String(data.name || "Player").trim() || "Player";
                const p = newPlayer(playerId, rawName, spawnIndex);
                room.players[playerId] = p;
                const token = newToken();
                room.tokens[token] = playerId;

                const preferred = SPAWN_POINTS[spawnIndex] || { x: 50, y: 50 };
                const spawn = findSafeSpawn(room, preferred);
                p.x = spawn.x;
                p.y = spawn.y;

                // Claim a 3x3 starting base
                for (let dy = -1; dy <= 1; dy++) {
                    for (let dx = -1; dx <= 1; dx++) {
                        const xx = p.x + dx;
                        const yy = p.y + dy;
                        if (!insideBounds(xx, yy)) continue;
                        claimCell(room, xx, yy, p.id, p.color);
                    }
                }

                // Start countdown when room has at least 2 players
                const playerCount = Object.keys(room.players).length;
                if (room.phase === "waiting" && playerCount >= 2) {
                    room.phase = "countdown";
                    room.countdownEndsAt = nowMs() + COUNTDOWN_MS;
                }

                ws.send(
                    JSON.stringify({
                        type: "joined",
                        room: roomCode,
                        id: p.id,
                        token,
                        roundsTotal: room.roundsTotal,
                        roundIndex: room.roundIndex,
                    }),
                );
            } else if (data.type === "input" && ws.roomId) {
                const room = rooms[ws.roomId];
                if (
                    room &&
                    room.phase === "playing" &&
                    ws.playerId &&
                    room.players[ws.playerId] &&
                    !room.players[ws.playerId].dead
                ) {
                    const t = nowMs();
                    if (t - ws.lastInputAt < MIN_INPUT_INTERVAL_MS) return;
                    ws.lastInputAt = t;

                    const inp = data.input || {};
                    room.players[ws.playerId].input = {
                        up: Boolean(inp.up),
                        down: Boolean(inp.down),
                        left: Boolean(inp.left),
                        right: Boolean(inp.right),
                    };
                }
            }
        } catch (e) {}
    });

    ws.on("close", () => {
        if (ws.roomId && rooms[ws.roomId]) {
            const room = rooms[ws.roomId];
            if (ws.playerId && room.players[ws.playerId]) {
                room.players[ws.playerId].connected = false;
                room.players[ws.playerId].disconnectedAt = nowMs();
            }
        }
    });
});

function update() {
    for (const roomId in rooms) {
        const room = rooms[roomId];
        const playerIds = Object.keys(room.players);
        if (playerIds.length === 0) {
            delete rooms[roomId];
            continue;
        }

        // Disconnect grace cleanup
        for (const pid of playerIds) {
            const p = room.players[pid];
            if (!p) continue;
            if (p.connected === false && p.disconnectedAt) {
                if (nowMs() - p.disconnectedAt >= DISCONNECT_GRACE_MS) {
                    if (room.phase === "playing" && !p.dead) {
                        killPlayer(room, pid);
                    }
                    delete room.players[pid];
                    // Remove any tokens pointing to this pid
                    for (const t of Object.keys(room.tokens || {})) {
                        if (room.tokens[t] === pid) delete room.tokens[t];
                    }
                }
            }
        }

        // Advance phases
        if (room.phase === "countdown") {
            if (!room.countdownEndsAt || nowMs() >= room.countdownEndsAt) {
                room.phase = "playing";
                room.countdownEndsAt = null;
            }
        } else if (room.phase === "ended") {
            if (room.endedAt && nowMs() - room.endedAt >= END_SCREEN_MS) {
                if (room.roundIndex >= room.roundsTotal) {
                    room.phase = "finished";
                    room.finishedAt = nowMs();
                } else {
                    room.roundIndex++;
                    resetRound(room);
                    const playerCount = Object.keys(room.players).length;
                    if (playerCount >= 2) {
                        room.phase = "countdown";
                        room.countdownEndsAt = nowMs() + COUNTDOWN_MS;
                    }
                }
            }
        } else if (room.phase === "finished") {
            if (room.finishedAt && nowMs() - room.finishedAt >= FINISH_SCREEN_MS) {
                delete rooms[roomId];
                continue;
            }
        }

        if (room.phase !== "playing") continue;

        Object.values(room.players).forEach((p) => {
            if (!p.input || p.dead) return;

            let nx = p.x;
            let ny = p.y;

            // Only allow 1 direction at a time (no diagonals)
            if (p.input.up && p.y > 0) ny--;
            else if (p.input.down && p.y < MAP_SIZE - 1) ny++;
            else if (p.input.left && p.x > 0) nx--;
            else if (p.input.right && p.x < MAP_SIZE - 1) nx++;

            if (nx === p.x && ny === p.y) return; // Didn't move

            p.x = nx;
            p.y = ny;

            let cell = room.map[p.y][p.x];

            // 1. Did they hit someone's trail? (Lose Logic)
            if (cell.trailOwner) {
                const hitTrailOwner = cell.trailOwner;
                killPlayer(room, hitTrailOwner);
                if (hitTrailOwner === p.id) return; // Killed self
            }

            // 2. Are they outside their territory?
            if (cell.owner !== p.id) {
                cell.trailOwner = p.id;
                const key = `${p.x},${p.y}`;
                room.activeTiles?.set(key, {
                    x: p.x,
                    y: p.y,
                    color: p.color,
                    trail: true,
                    owner: p.id,
                });
                room.dirtyTiles?.add(key);
                p.trail.push({ x: p.x, y: p.y });
            }
            // 3. Did they return to their territory safely?
            else if (p.trail.length > 0) {
                captureEnclosedArea(room, p.id);
            }
        });

        // End condition: 1 alive player remaining (or 0)
        const alive = aliveCount(room);
        if (alive <= 1) {
            room.phase = "ended";
            room.endedAt = nowMs();
            room.winnerId =
                alive === 1
                    ? Object.values(room.players).find((p) => !p.dead)?.id || null
                    : null;
            if (room.winnerId) {
                room.wins[room.winnerId] = (room.wins[room.winnerId] || 0) + 1;
            }
        }
    }
}

function getActiveTiles(room) {
    if (!room.activeTiles) return [];
    return [...room.activeTiles.values()];
}

function send() {
    wss.clients.forEach((ws) => {
        if (ws.readyState !== WebSocket.OPEN || !ws.roomId) return;

        const room = rooms[ws.roomId];
        if (!room) return;

        // Lobby/phase updates
        if (room.phase === "waiting" || room.phase === "countdown") {
            ws.send(
                JSON.stringify({
                    type: "waiting",
                    current: Object.keys(room.players).length,
                    max: room.maxPlayers,
                    phase: room.phase,
                    players: roomPlayerList(room),
                    roundsTotal: room.roundsTotal,
                    roundIndex: room.roundIndex,
                    wins: room.wins,
                    countdown_ms:
                        room.phase === "countdown" && room.countdownEndsAt
                            ? Math.max(0, room.countdownEndsAt - nowMs())
                            : null,
                }),
            );
            return;
        }

        if (room.phase === "ended") {
            ws.send(
                JSON.stringify({
                    type: "ended",
                    winnerId: room.winnerId,
                    players: roomPlayerList(room),
                    roundsTotal: room.roundsTotal,
                    roundIndex: room.roundIndex,
                    wins: room.wins,
                    reset_ms: room.endedAt
                        ? Math.max(0, END_SCREEN_MS - (nowMs() - room.endedAt))
                        : null,
                }),
            );
            return;
        }

        if (room.phase === "finished") {
            ws.send(
                JSON.stringify({
                    type: "finished",
                    winnerId: Object.entries(room.wins)
                        .sort((a, b) => b[1] - a[1])[0]?.[0] || null,
                    players: roomPlayerList(room),
                    roundsTotal: room.roundsTotal,
                    wins: room.wins,
                    delete_ms: room.finishedAt
                        ? Math.max(0, FINISH_SCREEN_MS - (nowMs() - room.finishedAt))
                        : null,
                }),
            );
            return;
        }

        const activeTiles = getActiveTiles(room);
        const playerData = Object.values(room.players).map((p) => ({
            id: p.id,
            name: p.name,
            x: p.x,
            y: p.y,
            color: p.color,
            dead: p.dead,
        }));

        ws.send(
            JSON.stringify({
                type: "state",
                tiles: activeTiles,
                players: playerData,
                map_size: MAP_SIZE,
                roundsTotal: room.roundsTotal,
                roundIndex: room.roundIndex,
                wins: room.wins,
            }),
        );
    });
}

setInterval(() => {
    update();
    send();
}, TICK);

server.listen(PORT, () => {
    console.log(
        `✅ Server running on http://localhost:${PORT} (WS on same port) - Map: ${MAP_SIZE}x${MAP_SIZE}`,
    );
});
