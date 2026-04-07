const WebSocket = require("ws");
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const PORT = Number(process.env.PORT) || 3000;
const MAP_SIZE = 100;
const TICK = 80;
const COUNTDOWN_MS = 3000;
const END_SCREEN_MS = 5000;
const FINISH_SCREEN_MS = 12_000;
const DISCONNECT_GRACE_MS = 10_000;
const MIN_INPUT_INTERVAL_MS = 30;
const MAX_TRAIL_LENGTH = MAP_SIZE * MAP_SIZE; // safety cap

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
        const safePath = path
            .normalize(urlPath)
            .replace(/^(\.\.(\/|\\|$))+/, "");
        const requested = safePath === "/" ? "/index.html" : safePath;
        const filePath = path.join(clientDir, requested);

        if (
            !filePath.startsWith(clientDir + path.sep) &&
            filePath !== clientDir
        ) {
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

const SPAWN_POINTS = [
    { x: 10, y: 10 },
    { x: 90, y: 10 },
    { x: 10, y: 90 },
    { x: 90, y: 90 },
    { x: 50, y: 50 },
];

// Stable per-player spawn slot assigned on first join, preserved across rounds
function assignSpawnSlot(room, playerId) {
    if (room.spawnSlots[playerId] !== undefined)
        return room.spawnSlots[playerId];
    const used = new Set(Object.values(room.spawnSlots));
    for (let i = 0; i < SPAWN_POINTS.length; i++) {
        if (!used.has(i)) {
            room.spawnSlots[playerId] = i;
            return i;
        }
    }
    return 0; // fallback
}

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
        phase: "waiting",
        maxPlayers,
        roundsTotal,
        roundIndex: 1,
        wins: {},
        players: {},
        map: createMap(),
        countdownEndsAt: null,
        endedAt: null,
        winnerId: null,
        finishedAt: null,
        tokens: {},
        activeTiles: new Map(),
        dirtyTiles: new Set(),
        spawnSlots: {}, // playerId -> spawn index (stable across rounds)
        peakAlive: 0, // tracks max concurrent alive players this round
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
    room.phase = "waiting";
    room.countdownEndsAt = null;
    room.endedAt = null;
    room.winnerId = null;
    room.peakAlive = 0;
    room.map = createMap();
    room.activeTiles = new Map();
    room.dirtyTiles = new Set();

    for (const [id, existing] of Object.entries(room.players)) {
        // Use stable spawn slot
        const slotIdx = assignSpawnSlot(room, id);
        const p = newPlayer(id, existing.name, slotIdx);
        p.connected = existing.connected !== false;
        p.color = existing.color; // keep color consistent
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
    }
}

function newToken() {
    return crypto.randomBytes(16).toString("hex");
}

function newPlayer(id, name, spawnIndex) {
    const spawn = SPAWN_POINTS[spawnIndex % SPAWN_POINTS.length];
    return {
        id,
        name: String(name || "Player").substring(0, 10),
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
    if (!p || p.dead) return; // guard: don't double-kill

    p.dead = true;

    // Clear trail markers from map without wiping owned territory.
    // Territory stays on the map so others can capture it — more faithful to Paper.io.
    for (const t of p.trail) {
        if (!insideBounds(t.x, t.y)) continue;
        const cell = room.map[t.y][t.x];
        if (cell.trailOwner === playerId) {
            cell.trailOwner = null;
            const key = `${t.x},${t.y}`;
            // If no owner either, remove from activeTiles
            if (!cell.owner) room.activeTiles?.delete(key);
            else {
                // Update the tile entry to reflect trail=false
                room.activeTiles?.set(key, {
                    x: t.x,
                    y: t.y,
                    color: cell.color,
                    trail: false,
                    owner: cell.owner,
                });
            }
            room.dirtyTiles?.add(key);
        }
    }
    p.trail = [];
}

function insideBounds(x, y) {
    return x >= 0 && y >= 0 && x < MAP_SIZE && y < MAP_SIZE;
}

function isSpawnSafe(room, x, y) {
    for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
            const xx = x + dx;
            const yy = y + dy;
            if (!insideBounds(xx, yy)) return false;
            const c = room.map[yy][xx];
            if (c.owner || c.trailOwner) return false;
        }
    }
    // Avoid spawning near trails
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

    const visited = Array.from(
        { length: MAP_SIZE },
        () => new Uint8Array(MAP_SIZE),
    );
    const qx = new Int16Array(MAP_SIZE * MAP_SIZE);
    const qy = new Int16Array(MAP_SIZE * MAP_SIZE);
    let qh = 0,
        qt = 0;

    function push(x, y) {
        visited[y][x] = 1;
        qx[qt] = x;
        qy[qt++] = y;
    }
    if (insideBounds(start.x, start.y)) push(start.x, start.y);

    while (qh < qt) {
        const x = qx[qh],
            y = qy[qh++];
        if (isSpawnSafe(room, x, y)) return { x, y };
        for (const [xx, yy] of [
            [x + 1, y],
            [x - 1, y],
            [x, y + 1],
            [x, y - 1],
        ]) {
            if (insideBounds(xx, yy) && !visited[yy][xx]) push(xx, yy);
        }
    }
    return { x: start.x, y: start.y }; // last resort
}

function claimCell(room, x, y, playerId, color) {
    const cell = room.map[y][x];
    cell.owner = playerId;
    cell.color = color;
    cell.trailOwner = null;

    const key = `${x},${y}`;
    room.activeTiles.set(key, { x, y, color, trail: false, owner: playerId });
    room.dirtyTiles.add(key);
}

function captureEnclosedArea(room, playerId) {
    const p = room.players[playerId];
    if (!p || p.dead || p.trail.length === 0) return;

    // Solidify trail into owned territory
    for (const t of p.trail) {
        if (insideBounds(t.x, t.y))
            claimCell(room, t.x, t.y, playerId, p.color);
    }
    p.trail = [];

    // Flood-fill from borders — cells reachable without crossing player's territory are "outside"
    const outside = Array.from(
        { length: MAP_SIZE },
        () => new Uint8Array(MAP_SIZE),
    );
    const qx = new Int16Array(MAP_SIZE * MAP_SIZE);
    const qy = new Int16Array(MAP_SIZE * MAP_SIZE);
    let qh = 0,
        qt = 0;

    function push(x, y) {
        outside[y][x] = 1;
        qx[qt] = x;
        qy[qt++] = y;
    }
    function tryPush(x, y) {
        if (!insideBounds(x, y) || outside[y][x]) return;
        if (room.map[y][x].owner === playerId) return;
        push(x, y);
    }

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
        const x = qx[qh],
            y = qy[qh++];
        tryPush(x + 1, y);
        tryPush(x - 1, y);
        tryPush(x, y + 1);
        tryPush(x, y - 1);
    }

    // Claim all enclosed non-owned cells
    for (let y = 0; y < MAP_SIZE; y++) {
        for (let x = 0; x < MAP_SIZE; x++) {
            if (!outside[y][x] && room.map[y][x].owner !== playerId) {
                claimCell(room, x, y, playerId, p.color);
            }
        }
    }
}

wss.on("connection", (ws) => {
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
                    if (mode === "join")
                        return ws.send(
                            JSON.stringify({
                                type: "error",
                                msg: "Room not found",
                            }),
                        );
                    const maxPlayers = Math.min(
                        5,
                        Math.max(2, data.maxPlayers || 5),
                    );
                    const roundsTotal = Math.min(
                        10,
                        Math.max(1, data.rounds || 3),
                    );
                    rooms[roomCode] = createRoom(maxPlayers, roundsTotal);
                    console.log(
                        `Created room: ${roomCode} (${roundsTotal} rounds, max ${maxPlayers})`,
                    );
                } else if (mode === "create") {
                    return ws.send(
                        JSON.stringify({
                            type: "error",
                            msg: "Room already exists",
                        }),
                    );
                }

                const room = rooms[roomCode];

                // Reconnect path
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

                const playerId = Math.random().toString(36).slice(2);
                ws.playerId = playerId;
                const rawName =
                    String(data.name || "Player").trim() || "Player";

                // Assign stable spawn slot before creating player
                const slotIdx = assignSpawnSlot(room, playerId);
                const p = newPlayer(playerId, rawName, slotIdx);
                room.players[playerId] = p;

                const token = newToken();
                room.tokens[token] = playerId;

                const preferred = SPAWN_POINTS[slotIdx];
                const spawn = findSafeSpawn(room, preferred);
                p.x = spawn.x;
                p.y = spawn.y;

                for (let dy = -1; dy <= 1; dy++) {
                    for (let dx = -1; dx <= 1; dx++) {
                        const xx = p.x + dx;
                        const yy = p.y + dy;
                        if (!insideBounds(xx, yy)) continue;
                        claimCell(room, xx, yy, p.id, p.color);
                    }
                }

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
                if (!room || room.phase !== "playing" || !ws.playerId) return;
                const p = room.players[ws.playerId];
                if (!p || p.dead) return;

                const t = nowMs();
                if (t - ws.lastInputAt < MIN_INPUT_INTERVAL_MS) return;
                ws.lastInputAt = t;

                const inp = data.input || {};
                p.input = {
                    up: Boolean(inp.up),
                    down: Boolean(inp.down),
                    left: Boolean(inp.left),
                    right: Boolean(inp.right),
                };
            }
        } catch (e) {
            console.error("Message error:", e.message);
        }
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

        // Disconnect grace: promote disconnected players to dead/removed
        for (const pid of playerIds) {
            const p = room.players[pid];
            if (!p || p.connected !== false || !p.disconnectedAt) continue;
            if (nowMs() - p.disconnectedAt < DISCONNECT_GRACE_MS) continue;

            if (room.phase === "playing" && !p.dead) killPlayer(room, pid);
            delete room.players[pid];
            for (const t of Object.keys(room.tokens)) {
                if (room.tokens[t] === pid) delete room.tokens[t];
            }
        }

        // Phase transitions
        if (room.phase === "countdown") {
            if (nowMs() >= (room.countdownEndsAt || 0)) {
                room.phase = "playing";
                room.countdownEndsAt = null;
            }
        } else if (room.phase === "ended") {
            if (room.endedAt && nowMs() - room.endedAt >= END_SCREEN_MS) {
                // Only advance if the round was legitimate (had real competition)
                if (room.peakAlive < 2) {
                    // Spurious end — reset back to waiting without counting this round
                    resetRound(room);
                } else if (room.roundIndex >= room.roundsTotal) {
                    room.phase = "finished";
                    room.finishedAt = nowMs();
                } else {
                    room.roundIndex++;
                    resetRound(room);
                    if (Object.keys(room.players).length >= 2) {
                        room.phase = "countdown";
                        room.countdownEndsAt = nowMs() + COUNTDOWN_MS;
                    }
                }
            }
        } else if (room.phase === "finished") {
            if (
                room.finishedAt &&
                nowMs() - room.finishedAt >= FINISH_SCREEN_MS
            ) {
                delete rooms[roomId];
                continue;
            }
        }

        // ── Phase 1: Move players that have input — only those that actually move ──
        const movedPlayers = []; // { p, fromX, fromY }
        for (const p of Object.values(room.players)) {
            if (p.dead || !p.input) continue;

            const fromX = p.x,
                fromY = p.y;
            let nx = p.x,
                ny = p.y;
            if (p.input.up && p.y > 0) ny--;
            else if (p.input.down && p.y < MAP_SIZE - 1) ny++;
            else if (p.input.left && p.x > 0) nx--;
            else if (p.input.right && p.x < MAP_SIZE - 1) nx++;

            if (nx === fromX && ny === fromY) continue; // truly stationary — skip entirely

            p.x = nx;
            p.y = ny;
            movedPlayers.push({ p, fromX, fromY });
        }

        // ── Phase 2: Collision (order-independent, only for players that moved) ──

        // 2a. Trail hit: player stepped onto an existing trail cell
        for (const { p } of movedPlayers) {
            if (p.dead) continue;
            const cell = room.map[p.y][p.x];
            if (!cell.trailOwner) continue;
            if (cell.trailOwner === p.id) {
                killPlayer(room, p.id); // own trail → self-kill
            } else {
                killPlayer(room, cell.trailOwner); // enemy trail → kill enemy, player lives
            }
        }

        // 2b. Head-on: two players landed on the exact same cell → both die
        const posMap = new Map(); // "x,y" -> player
        for (const { p } of movedPlayers) {
            if (p.dead) continue;
            const key = `${p.x},${p.y}`;
            if (posMap.has(key)) {
                killPlayer(room, p.id);
                killPlayer(room, posMap.get(key).id);
            } else {
                posMap.set(key, p);
            }
        }

        // 2c. Swap: A went A→B and B went B→A in the same tick → both die
        for (let i = 0; i < movedPlayers.length; i++) {
            const { p: a, fromX: ax, fromY: ay } = movedPlayers[i];
            if (a.dead) continue;
            for (let j = i + 1; j < movedPlayers.length; j++) {
                const { p: b, fromX: bx, fromY: by } = movedPlayers[j];
                if (b.dead) continue;
                if (a.x === bx && a.y === by && b.x === ax && b.y === ay) {
                    killPlayer(room, a.id);
                    killPlayer(room, b.id);
                }
            }
        }

        // ── Phase 3: Trail laying & territory capture (survivors only) ───
        for (const { p } of movedPlayers) {
            if (p.dead) continue;
            const cell = room.map[p.y][p.x];

            if (cell.owner !== p.id) {
                // Outside own territory: lay a trail cell here
                if (
                    cell.trailOwner !== p.id &&
                    p.trail.length < MAX_TRAIL_LENGTH
                ) {
                    cell.trailOwner = p.id;
                    const key = `${p.x},${p.y}`;
                    room.activeTiles.set(key, {
                        x: p.x,
                        y: p.y,
                        color: p.color,
                        trail: true,
                        owner: p.id,
                    });
                    room.dirtyTiles.add(key);
                    p.trail.push({ x: p.x, y: p.y });
                }
            } else if (p.trail.length > 0) {
                // Stepped back onto own territory with an open trail → capture
                captureEnclosedArea(room, p.id);
            }
        }

        // ── End condition ─────────────────────────────────────────────────
        const totalPlayers = Object.keys(room.players).length;
        const alive = aliveCount(room);

        // Track peak concurrent players alive — end is only valid once competition happened
        if (alive > room.peakAlive) room.peakAlive = alive;

        if (
            alive <= 1 &&
            totalPlayers > 0 &&
            room.peakAlive >= 2 &&
            room.endedAt === null
        ) {
            room.phase = "ended";
            room.endedAt = nowMs();
            const survivor = Object.values(room.players).find((p) => !p.dead);
            room.winnerId = survivor?.id || null;
            if (room.winnerId) {
                room.wins[room.winnerId] = (room.wins[room.winnerId] || 0) + 1;
            }
        }
    }
}

// ── send() uses dirtyTiles for delta updates during play ─────────────────────
let lastSentTiles = {}; // roomId -> Map of key->tile snapshot

function send() {
    wss.clients.forEach((ws) => {
        if (ws.readyState !== WebSocket.OPEN || !ws.roomId) return;
        const room = rooms[ws.roomId];
        if (!room) return;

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
            // Determine final winner by most wins
            const winEntries = Object.entries(room.wins).sort(
                (a, b) => b[1] - a[1],
            );
            const topWins = winEntries[0]?.[1] || 0;
            const topWinners = winEntries
                .filter(([, w]) => w === topWins)
                .map(([id]) => id);
            ws.send(
                JSON.stringify({
                    type: "finished",
                    winnerId: topWinners[0] || null, // primary winner (first by id if tie)
                    winnerIds: topWinners, // all co-champions in a tie
                    players: roomPlayerList(room),
                    roundsTotal: room.roundsTotal,
                    wins: room.wins,
                    delete_ms: room.finishedAt
                        ? Math.max(
                              0,
                              FINISH_SCREEN_MS - (nowMs() - room.finishedAt),
                          )
                        : null,
                }),
            );
            return;
        }

        if (room.phase === "playing") {
            // Send full tile state — client receives it every tick
            // For a 100x100 map this is manageable (~few KB), but we only
            // send tiles that are actually active (owned or trailed), not all 10k.
            const activeTiles = [...room.activeTiles.values()];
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

            // Clear dirty set after a full send cycle
            room.dirtyTiles.clear();
        }
    });
}

setInterval(() => {
    update();
    send();
}, TICK);

server.listen(PORT, () => {
    console.log(
        `✅ Server on http://localhost:${PORT} — Map: ${MAP_SIZE}x${MAP_SIZE}, Tick: ${TICK}ms`,
    );
});
