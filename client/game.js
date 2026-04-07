const canvas = document.getElementById("game");
const ctx = canvas.getContext("2d");
const statusDiv = document.getElementById("status");
const lobbyDiv = document.getElementById("lobby");
const waitScreen = document.getElementById("waitScreen");
const netBanner = document.getElementById("netBanner");
const netTitle = document.getElementById("netTitle");
const netSub = document.getElementById("netSub");
const retryBtn = document.getElementById("retryBtn");
const hud = document.getElementById("hud");
const minimap = document.getElementById("minimap");
const minimapCtx = minimap ? minimap.getContext("2d") : null;
const scoreboard = document.getElementById("scoreboard");
const waitTitle = document.getElementById("waitTitle");
const waitMeta = document.getElementById("waitMeta");
const playerList = document.getElementById("playerList");
const countdownDiv = document.getElementById("countdown");
const roundOverlay = document.getElementById("roundOverlay");
const roundResultTitle = document.getElementById("roundResultTitle");
const roundResultSub = document.getElementById("roundResultSub");
const roundResultList = document.getElementById("roundResultList");

const joinBtn = document.getElementById("joinBtn");
const playerNameInput = document.getElementById("playerName");
const roomCodeInput = document.getElementById("roomCode");
const maxPlayersInput = document.getElementById("maxPlayers");
const roundsInput = document.getElementById("rounds");
const createModeBtn = document.getElementById("createModeBtn");
const joinModeBtn = document.getElementById("joinModeBtn");
const createOptions = document.getElementById("createOptions");

let state = null;
let myId = null;
let currentStatus = "menu"; // menu, waiting, playing, dead
let TILE_X = 10;
let TILE_Y = 10;
let offsetX = 0;
let offsetY = 0;
let MAP_SIZE = 100;
let lastWaitPayload = null;
let overlayTimer = null;

function resize() {
    canvas.width = window.innerWidth;
    canvas.height = window.innerHeight;
    // Fill the full canvas (non-uniform scaling)
    TILE_X = canvas.width / MAP_SIZE;
    TILE_Y = canvas.height / MAP_SIZE;
    offsetX = 0;
    offsetY = 0;
}
window.addEventListener("resize", resize);
resize();

const wsProto = window.location.protocol === "https:" ? "wss" : "ws";
const GAME_SERVER_PORT = 3000;
const host = window.location.hostname || "localhost";
const port = window.location.port ? Number(window.location.port) : null;

// If you're using VS Code Live Server (usually :5500), the WS server is still on :3000.
const wsAuthority =
    window.location.protocol === "file:"
        ? `${host}:${GAME_SERVER_PORT}`
        : port && port !== GAME_SERVER_PORT
          ? `${host}:${GAME_SERVER_PORT}`
          : window.location.host || `${host}:${GAME_SERVER_PORT}`;

const wsUrl = `${wsProto}://${wsAuthority}`;
statusDiv.innerText = `Connecting to ${wsUrl}...`;

let socket = null;
let reconnectAttempt = 0;
let manualClose = false;

let lastJoinPayload = null;
let sessionToken = localStorage.getItem("fogclaim_token") || null;
let lobbyMode = "create"; // create | join

function setLobbyMode(mode) {
    lobbyMode = mode;
    if (createModeBtn && joinModeBtn) {
        createModeBtn.classList.toggle("active", mode === "create");
        joinModeBtn.classList.toggle("active", mode === "join");
    }
    if (createOptions) {
        createOptions.style.display = mode === "create" ? "block" : "none";
    }
    if (joinBtn) {
        joinBtn.innerText = mode === "create" ? "Create Room" : "Join Room";
    }
}

createModeBtn?.addEventListener("click", () => setLobbyMode("create"));
joinModeBtn?.addEventListener("click", () => setLobbyMode("join"));
setLobbyMode("create");

function showBanner(title, sub, showRetry) {
    if (!netBanner) return;
    netTitle.innerText = title;
    netSub.innerText = sub || "";
    retryBtn.style.display = showRetry ? "block" : "none";
    netBanner.style.display = "block";
}

function hideBanner() {
    if (!netBanner) return;
    netBanner.style.display = "none";
}

function showRoundOverlay(title, sub, rows, duration = 2800) {
    if (!roundOverlay) return;
    if (overlayTimer) clearTimeout(overlayTimer);
    roundResultTitle.innerText = title;
    roundResultSub.innerText = sub || "";
    roundResultList.innerHTML = rows || "";
    roundOverlay.style.display = "flex";
    overlayTimer = setTimeout(() => {
        roundOverlay.style.display = "none";
    }, duration);
}

function connect() {
    if (
        socket &&
        (socket.readyState === WebSocket.OPEN ||
            socket.readyState === WebSocket.CONNECTING)
    )
        return;

    manualClose = false;
    showBanner("Connecting…", wsUrl, false);
    socket = new WebSocket(wsUrl);

    socket.onopen = () => {
        reconnectAttempt = 0;
        hideBanner();
        statusDiv.innerText = "Server Online";

        // Rejoin room automatically after reconnect
        if (lastJoinPayload) {
            socket.send(JSON.stringify(lastJoinPayload));
        }
    };

    socket.onerror = () => {
        showBanner("Connection failed", wsUrl, true);
        statusDiv.innerText = `Can't reach server at ${wsUrl}`;
    };

    socket.onclose = () => {
        if (manualClose) return;
        showBanner("Disconnected", "Reconnecting…", false);
        statusDiv.innerText = "Server Offline";
        currentStatus = "menu";
        lobbyDiv.style.display = "block";
        waitScreen.style.display = "none";

        const backoff = Math.min(8000, 500 * Math.pow(2, reconnectAttempt++));
        setTimeout(() => {
            connect();
        }, backoff);
    };

    socket.onmessage = (msg) => {
        const data = JSON.parse(msg.data);

        if (data.type === "error") {
            alert(data.msg);
            lobbyDiv.style.display = "block";
        } else if (data.type === "joined") {
            myId = data.id;
            if (data.token) {
                sessionToken = data.token;
                localStorage.setItem("fogclaim_token", sessionToken);
            }
            lobbyDiv.style.display = "none";
            statusDiv.innerText = `Room: ${data.room}`;
            currentStatus = "waiting";
        } else if (data.type === "waiting") {
            lastWaitPayload = data;
            waitScreen.style.display = "flex";
            if (waitTitle) {
                if (data.phase === "countdown")
                    waitTitle.innerText = "Starting…";
                else waitTitle.innerText = "Waiting for players…";
            }
            if (waitMeta)
                waitMeta.innerText = `Room: ${roomCodeInput.value.trim().toLowerCase() || "lobby"}  •  Players: ${data.current} / ${data.max}  •  Round ${data.roundIndex || 1}/${data.roundsTotal || "?"}`;
            if (playerList && Array.isArray(data.players)) {
                playerList.innerHTML = data.players
                    .map((p) => {
                        const tag = p.connected
                            ? p.dead
                                ? "dead"
                                : "online"
                            : "offline";
                        const me = p.id === myId ? " (you)" : "";
                        const rw =
                            data.wins && typeof data.wins[p.id] === "number"
                                ? data.wins[p.id]
                                : 0;
                        return `<div class="playerRow">
  <div class="playerDot" style="background:${p.color || "#777"}"></div>
  <div class="playerName">${(p.name || "Player") + me}</div>
  <div class="playerTag">${rw > 0 ? rw + (rw === 1 ? " win" : " wins") : ""} ${tag}</div>
</div>`;
                    })
                    .join("");
            }
            if (countdownDiv) {
                if (
                    data.phase === "countdown" &&
                    typeof data.countdown_ms === "number"
                ) {
                    startCountdown(data.countdown_ms, "Starts in ");
                } else {
                    clearInterval(countdownInterval);
                    countdownDiv.innerText = "";
                }
            }
            if (hud) hud.style.display = "none";
            showRulesPanel(false);
        } else if (data.type === "ended") {
            currentStatus = "waiting";
            waitScreen.style.display = "flex";
            if (waitTitle) waitTitle.innerText = "Round Over";
            if (waitMeta)
                waitMeta.innerText = `Round ${data.roundIndex || 1}/${data.roundsTotal || "?"} complete • Next round soon…`;

            // Derive winnerId: use server value, or fall back to last alive player
            let winnerId = data.winnerId;
            if (!winnerId && Array.isArray(data.players)) {
                const alive = data.players.filter((p) => !p.dead);
                if (alive.length === 1) winnerId = alive[0].id;
            }

            if (playerList && Array.isArray(data.players)) {
                const roundWins = data.wins || {};
                playerList.innerHTML = data.players
                    .map((p) => {
                        const tag =
                            p.id === winnerId
                                ? "🏆 winner"
                                : p.dead
                                  ? "dead"
                                  : "alive";
                        const me = p.id === myId ? " (you)" : "";
                        const rw =
                            typeof roundWins[p.id] === "number"
                                ? roundWins[p.id]
                                : 0;
                        const rwLabel =
                            rw === 1 ? "1 round win" : `${rw} round wins`;
                        return `<div class="playerRow">
  <div class="playerDot" style="background:${p.color || "#777"}"></div>
  <div class="playerName">${(p.name || "Player") + me}</div>
  <div class="playerTag" style="color:rgba(255,255,255,0.5)">${rwLabel}</div>
  <div class="playerTag" style="margin-left:4px">${tag}</div>
</div>`;
                    })
                    .join("");
            }
            if (countdownDiv && typeof data.reset_ms === "number") {
                startCountdown(data.reset_ms, "Reset in ");
            }
            if (hud) hud.style.display = "none";
            showRulesPanel(false);
            if (Array.isArray(data.players)) {
                const roundWins = data.wins || {};
                const sorted = [...data.players].sort(
                    (a, b) => (roundWins[b.id] || 0) - (roundWins[a.id] || 0),
                );
                const rows = sorted
                    .map((p) => {
                        const isWinner = p.id === winnerId;
                        const tag = isWinner
                            ? `<span class="resultTagWin">WIN</span>`
                            : `<span class="resultTagLose">LOSE</span>`;
                        const rw =
                            typeof roundWins[p.id] === "number"
                                ? roundWins[p.id]
                                : 0;
                        return `<div class="resultRow" style="${isWinner ? "border-color:rgba(46,204,113,0.35);background:rgba(46,204,113,0.07)" : ""}">
  <div class="playerDot" style="background:${p.color || "#777"}"></div>
  <div class="playerName">${p.name}</div>
  <div style="margin-left:auto;font-size:11px;color:rgba(255,255,255,0.5);margin-right:10px">${rw} round win${rw !== 1 ? "s" : ""}</div>
  ${tag}
</div>`;
                    })
                    .join("");
                const winnerName =
                    data.players.find((p) => p.id === winnerId)?.name ||
                    "Nobody";
                showRoundOverlay(
                    `Round ${data.roundIndex || 1} — ${winnerName} wins!`,
                    `Next round starting soon`,
                    rows,
                );
            }
        } else if (data.type === "finished") {
            currentStatus = "menu";
            waitScreen.style.display = "flex";
            lobbyDiv.style.display = "none";
            if (hud) hud.style.display = "none";
            showRulesPanel(false);

            const wins = data.wins || {};
            const maxWins = Math.max(0, ...Object.values(wins));
            const hasRealWinner = maxWins >= 1;

            if (waitTitle)
                waitTitle.innerText = hasRealWinner
                    ? "Match Complete 🏆"
                    : "Match Over";
            if (waitMeta)
                waitMeta.innerText = `Best of ${data.roundsTotal || "?"} • Room closes soon`;

            if (playerList && Array.isArray(data.players)) {
                const sorted = [...data.players].sort(
                    (a, b) => (wins[b.id] || 0) - (wins[a.id] || 0),
                );
                playerList.innerHTML = sorted
                    .map((p) => {
                        const w =
                            typeof wins[p.id] === "number" ? wins[p.id] : 0;
                        const isChamp = hasRealWinner && w === maxWins;
                        const tag = isChamp
                            ? "champion 🏆"
                            : w > 0
                              ? `${w} win${w !== 1 ? "s" : ""}`
                              : "—";
                        const me = p.id === myId ? " (you)" : "";
                        return `<div class="playerRow">
  <div class="playerDot" style="background:${p.color || "#777"}"></div>
  <div class="playerName">${(p.name || "Player") + me}</div>
  <div class="playerTag">${tag}</div>
</div>`;
                    })
                    .join("");
            }

            if (countdownDiv && typeof data.delete_ms === "number") {
                startCountdown(data.delete_ms, "Room deletes in ");
            }

            if (hasRealWinner && Array.isArray(data.players)) {
                const sorted = [...data.players].sort(
                    (a, b) => (wins[b.id] || 0) - (wins[a.id] || 0),
                );
                const champions = sorted.filter(
                    (p) => (wins[p.id] || 0) === maxWins,
                );
                const champNames = champions.map((p) => p.name).join(" & ");
                const rows = sorted
                    .map((p) => {
                        const w =
                            typeof wins[p.id] === "number" ? wins[p.id] : 0;
                        const isChamp = w === maxWins;
                        const tag = isChamp
                            ? `<span class="resultTagWin">CHAMPION</span>`
                            : `<span class="resultTagLose">GG</span>`;
                        return `<div class="resultRow">
  <div class="playerDot" style="background:${p.color || "#777"}"></div>
  <div class="playerName">${p.name} · ${w} win${w !== 1 ? "s" : ""}</div>
  ${tag}
</div>`;
                    })
                    .join("");
                const overlayDuration = 6000;
                showRoundOverlay(
                    `🏆 Match winner: ${champNames}`,
                    `Room will delete shortly`,
                    rows,
                    overlayDuration,
                );
                setTimeout(() => {
                    waitScreen.style.display = "none";
                    lobbyDiv.style.display = "block";
                }, overlayDuration + 500);
            } else {
                // No real winner — just return to lobby after a short delay
                setTimeout(() => {
                    waitScreen.style.display = "none";
                    lobbyDiv.style.display = "block";
                }, 3000);
            }
        } else if (data.type === "state") {
            waitScreen.style.display = "none";
            currentStatus = "playing";
            state = data;
            MAP_SIZE = data.map_size;
            resize();
            if (hud) hud.style.display = "flex";
            if (statusDiv) statusDiv.style.display = "none";
            showRulesPanel(true);
            clearInterval(countdownInterval);
        }
    };
}

retryBtn?.addEventListener("click", () => {
    manualClose = false;
    try {
        socket?.close();
    } catch {}
    socket = null;
    reconnectAttempt = 0;
    connect();
});

connect();

joinBtn.addEventListener("click", () => {
    const name = playerNameInput.value.trim() || "Guest";
    const code = roomCodeInput.value.trim().toLowerCase() || "lobby";
    const max = Math.max(2, Math.min(5, parseInt(maxPlayersInput.value) || 5));
    const rounds = Math.max(
        1,
        Math.min(10, parseInt(roundsInput?.value || "3") || 3),
    );

    lastJoinPayload = {
        type: "join",
        name: name,
        room: code,
        maxPlayers: max,
        rounds,
        mode: lobbyMode,
        token: sessionToken || undefined,
    };

    if (socket && socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify(lastJoinPayload));
    } else {
        showBanner("Not connected", "Trying to reconnect…", false);
        connect();
    }
});

const keys = {
    w: false,
    a: false,
    s: false,
    d: false,
    arrowup: false,
    arrowdown: false,
    arrowleft: false,
    arrowright: false,
};
document.addEventListener("keydown", (e) => {
    const k = e.key.toLowerCase();
    if (keys.hasOwnProperty(k)) {
        keys[k] = true;
        if (k.startsWith("arrow")) e.preventDefault();
    }
});
document.addEventListener("keyup", (e) => {
    const k = e.key.toLowerCase();
    if (keys.hasOwnProperty(k)) {
        keys[k] = false;
        if (k.startsWith("arrow")) e.preventDefault();
    }
});

// Basic touch controls: swipe to set a direction
let touchStart = null;
canvas.addEventListener(
    "touchstart",
    (e) => {
        if (!e.touches || e.touches.length === 0) return;
        const t = e.touches[0];
        touchStart = { x: t.clientX, y: t.clientY };
    },
    { passive: true },
);
canvas.addEventListener(
    "touchmove",
    (e) => {
        if (!touchStart || !e.touches || e.touches.length === 0) return;
        const t = e.touches[0];
        const dx = t.clientX - touchStart.x;
        const dy = t.clientY - touchStart.y;
        const adx = Math.abs(dx);
        const ady = Math.abs(dy);
        const threshold = 18;
        if (adx < threshold && ady < threshold) return;
        if (adx > ady) {
            keys.a = dx < 0;
            keys.d = dx > 0;
            keys.w = false;
            keys.s = false;
        } else {
            keys.w = dy < 0;
            keys.s = dy > 0;
            keys.a = false;
            keys.d = false;
        }
        e.preventDefault();
    },
    { passive: false },
);
canvas.addEventListener(
    "touchend",
    () => {
        touchStart = null;
        // Stop movement when finger is lifted
        keys.w = keys.s = keys.a = keys.d = false;
    },
    { passive: true },
);

setInterval(() => {
    if (currentStatus === "playing" && socket.readyState === WebSocket.OPEN) {
        socket.send(
            JSON.stringify({
                type: "input",
                input: {
                    up: keys.w || keys.arrowup,
                    down: keys.s || keys.arrowdown,
                    left: keys.a || keys.arrowleft,
                    right: keys.d || keys.arrowright,
                },
            }),
        );
    }
}, 50);

function territoryCounts() {
    if (!state) return new Map();
    const counts = new Map();
    for (const t of state.tiles) {
        if (t.trail) continue;
        counts.set(t.owner, (counts.get(t.owner) || 0) + 1);
    }
    return counts;
}

function renderScoreboard() {
    if (!scoreboard || !state) return;
    const counts = territoryCounts();
    const wins = state.wins || {};
    const roundInfo =
        state.roundIndex && state.roundsTotal
            ? `<div style="font-size:10px;color:rgba(255,255,255,0.45);margin-bottom:4px;padding-bottom:4px;border-bottom:1px solid rgba(255,255,255,0.07)">Round ${state.roundIndex}/${state.roundsTotal}</div>`
            : "";
    const rows = [...state.players]
        .slice()
        .sort((a, b) => (counts.get(b.id) || 0) - (counts.get(a.id) || 0))
        .map((p) => {
            const me = p.id === myId ? " (you)" : "";
            const w = typeof wins[p.id] === "number" ? wins[p.id] : 0;
            const stat = p.dead
                ? `☠ ${w > 0 ? w + "W" : ""}`
                : `${counts.get(p.id) || 0} tiles${w > 0 ? " · " + w + "W" : ""}`;
            return `<div class="scoreRow" style="${p.dead ? "opacity:0.45" : ""}">
  <div class="playerDot" style="background:${p.color};width:8px;height:8px;border-radius:50%;flex:0 0 auto"></div>
  <div class="scoreName">${p.name}${me}</div>
  <div class="scoreStat">${stat}</div>
</div>`;
        })
        .join("");
    scoreboard.innerHTML = roundInfo + rows;
}

function renderMinimap() {
    if (!minimapCtx || !state) return;
    const w = minimap.width;
    const h = minimap.height;
    minimapCtx.clearRect(0, 0, w, h);
    minimapCtx.fillStyle = "rgba(0,0,0,0.25)";
    minimapCtx.fillRect(0, 0, w, h);

    const sx = w / MAP_SIZE;
    const sy = h / MAP_SIZE;

    // territories + trails (active tiles only)
    for (const t of state.tiles) {
        minimapCtx.globalAlpha = t.trail ? 0.55 : 0.9;
        minimapCtx.fillStyle = t.color || "#999";
        minimapCtx.fillRect(
            t.x * sx,
            t.y * sy,
            Math.max(1, sx),
            Math.max(1, sy),
        );
    }
    minimapCtx.globalAlpha = 1.0;

    // players
    for (const p of state.players) {
        if (p.dead) continue;
        minimapCtx.fillStyle = p.id === myId ? "#fff" : p.color;
        minimapCtx.fillRect(
            p.x * sx,
            p.y * sy,
            Math.max(2, sx),
            Math.max(2, sy),
        );
    }

    // border
    minimapCtx.strokeStyle = "rgba(255,255,255,0.18)";
    minimapCtx.strokeRect(0.5, 0.5, w - 1, h - 1);
}

// "YOU DIED" DOM overlay — much better than drawing on canvas every frame
const diedOverlay = document.createElement("div");
diedOverlay.id = "diedOverlay";
diedOverlay.style.cssText = `
  display:none; position:absolute; inset:0; z-index:13;
  display:none; pointer-events:none;
  display:none; align-items:flex-start; justify-content:center;
  padding-top:48px;
`;
diedOverlay.innerHTML = `<div style="
  background:rgba(200,30,30,0.18); border:1px solid rgba(255,60,60,0.35);
  border-radius:10px; padding:10px 24px; font-size:18px; font-weight:900;
  color:rgba(255,80,80,0.95); letter-spacing:1px; backdrop-filter:blur(4px);
">💀 YOU DIED — SPECTATING</div>`;
document.body.appendChild(diedOverlay);

function setDiedOverlay(show) {
    diedOverlay.style.display = show ? "flex" : "none";
}

function draw() {
    // Background
    ctx.fillStyle = "#0f0f0f";
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    if (currentStatus !== "playing" || !state) {
        requestAnimationFrame(draw);
        return;
    }

    // Subtle grid for orientation
    ctx.strokeStyle = "rgba(255,255,255,0.03)";
    ctx.lineWidth = 0.5;
    for (let gx = 0; gx <= MAP_SIZE; gx++) {
        const px = Math.round(gx * TILE_X + offsetX) + 0.5;
        ctx.beginPath();
        ctx.moveTo(px, 0);
        ctx.lineTo(px, canvas.height);
        ctx.stroke();
    }
    for (let gy = 0; gy <= MAP_SIZE; gy++) {
        const py = Math.round(gy * TILE_Y + offsetY) + 0.5;
        ctx.beginPath();
        ctx.moveTo(0, py);
        ctx.lineTo(canvas.width, py);
        ctx.stroke();
    }

    // Build player lookup map once per frame (avoid O(n) find per tile)
    const playerMap = new Map();
    for (const p of state.players) playerMap.set(p.id, p);

    // 1. Draw Tiles & Trails
    for (const t of state.tiles) {
        if (t.trail) {
            const p = playerMap.get(t.owner);
            ctx.globalAlpha = 0.65;
            ctx.fillStyle = p ? p.color : "#fff";
            ctx.fillRect(
                t.x * TILE_X + offsetX + 1,
                t.y * TILE_Y + offsetY + 1,
                Math.max(1, TILE_X - 2),
                Math.max(1, TILE_Y - 2),
            );
            ctx.globalAlpha = 1.0;
        } else {
            ctx.fillStyle = t.color;
            ctx.fillRect(
                t.x * TILE_X + offsetX,
                t.y * TILE_Y + offsetY,
                TILE_X,
                TILE_Y,
            );
        }
    }

    // 2. Draw Players & Names
    let me = null;
    const tileSize = Math.min(TILE_X, TILE_Y);
    const nameFontSize = Math.max(9, Math.min(13, tileSize * 0.9));

    ctx.textAlign = "center";
    ctx.textBaseline = "bottom";
    ctx.font = `bold ${nameFontSize}px 'Segoe UI', sans-serif`;

    for (const p of state.players) {
        if (p.id === myId) me = p;
        if (p.dead) continue;

        const cx = p.x * TILE_X + offsetX + TILE_X / 2;
        const cy = p.y * TILE_Y + offsetY + TILE_Y / 2;
        const r = Math.max(3, tileSize * 0.42);

        // White ring for self
        if (p.id === myId) {
            ctx.beginPath();
            ctx.arc(cx, cy, r + 2, 0, Math.PI * 2);
            ctx.fillStyle = "rgba(255,255,255,0.25)";
            ctx.fill();
        }

        // Player dot
        ctx.beginPath();
        ctx.arc(cx, cy, r, 0, Math.PI * 2);
        ctx.fillStyle = p.id === myId ? "#fff" : p.color;
        ctx.fill();

        // Name label above the player, only if tiles are big enough to be legible
        if (tileSize >= 7) {
            const labelY = p.y * TILE_Y + offsetY - 2;
            // Shadow for readability
            ctx.fillStyle = "rgba(0,0,0,0.7)";
            ctx.fillText(p.name, cx + 1, labelY + 1);
            ctx.fillStyle = p.id === myId ? "#fff" : "rgba(255,255,255,0.88)";
            ctx.fillText(p.name, cx, labelY);
        }
    }

    ctx.textBaseline = "alphabetic";

    // 3. "Died" overlay via DOM, not canvas
    setDiedOverlay(!!(me && me.dead));

    renderScoreboard();
    renderMinimap();

    requestAnimationFrame(draw);
}

// ── Live countdown ticker ──────────────────────────────────────
let countdownTarget = null; // absolute ms timestamp when countdown ends
let countdownInterval = null;

function startCountdown(ms, suffix) {
    clearInterval(countdownInterval);
    countdownTarget = Date.now() + ms;
    function tick() {
        const remaining = Math.max(0, countdownTarget - Date.now());
        const secs = Math.ceil(remaining / 1000);
        if (countdownDiv)
            countdownDiv.innerText = secs > 0 ? `${suffix}${secs}…` : "";
        if (remaining <= 0) clearInterval(countdownInterval);
    }
    tick();
    countdownInterval = setInterval(tick, 250);
}

// ── Rules panel toggle ─────────────────────────────────────────
const rulesToggle = document.getElementById("rulesToggle");
const rulesPanelBody = document.getElementById("rulesPanelBody");
const rulesArrow = document.getElementById("rulesArrow");
rulesToggle?.addEventListener("click", () => {
    const open = rulesPanelBody.classList.toggle("open");
    if (rulesArrow) rulesArrow.textContent = open ? "▼" : "▶";
});

draw();
