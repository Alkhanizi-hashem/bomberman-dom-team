const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const clients = new Map();
const disconnectedPlayers = new Map();
const PORT = Number(process.env.PORT) || 8081;
const RECONNECT_TIMEOUT = 30000; // 30 seconds to reconnect

// Game state
const gameState = {
  phase: 'lobby',
  lobby: {
    players: [],
    joinDeadline: null,
    countdownStart: null,
    joinTimeout: null,
    countdownTimeout: null,
  },
  game: {
    seed: null,
    grid: [],
    players: [],
    bombs: [],
    flames: [],
    powerups: [],
    startedAt: null,
  },
};

function resetGameState() {
  gameState.phase = 'lobby';
  gameState.lobby.players = [];
  gameState.lobby.joinDeadline = null;
  gameState.lobby.countdownStart = null;

  if (gameState.lobby.joinTimeout) {
    clearTimeout(gameState.lobby.joinTimeout);
    gameState.lobby.joinTimeout = null;
  }
  if (gameState.lobby.countdownTimeout) {
    clearTimeout(gameState.lobby.countdownTimeout);
    gameState.lobby.countdownTimeout = null;
  }

  gameState.game.seed = null;
  gameState.game.grid = [];
  gameState.game.players = [];
  gameState.game.bombs = [];
  gameState.game.flames = [];
  gameState.game.powerups = [];
  gameState.game.startedAt = null;

  disconnectedPlayers.clear();
}

function broadcastLobbyState(extra = {}) {
  broadcast({
    type: 'lobbyState',
    lobby: {
      players: gameState.lobby.players.map((p) => ({ id: p.id, nickname: p.nickname })),
      joinDeadline: gameState.lobby.joinDeadline,
      countdownStart: gameState.lobby.countdownStart,
    },
    ...extra,
  });
}

function cancelLobbyTimers(reason = '') {
  if (gameState.lobby.joinTimeout) {
    clearTimeout(gameState.lobby.joinTimeout);
    gameState.lobby.joinTimeout = null;
  }
  if (gameState.lobby.countdownTimeout) {
    clearTimeout(gameState.lobby.countdownTimeout);
    gameState.lobby.countdownTimeout = null;
  }
  gameState.lobby.joinDeadline = null;
  gameState.lobby.countdownStart = null;

  // Keep existing clients in sync.
  broadcast({ type: 'lobbyTimer', joinDeadline: null });
  broadcast({ type: 'countdown', countdownStart: null, reason });
  broadcastLobbyState();
}

const GRID_COLS = 17;
const GRID_ROWS = 15;
const MIN_PLAYERS = 2;
const MAX_PLAYERS = 4;
const SPA_ROUTES = new Set([
  '/',
  '/local/lobby',
  '/local/waiting',
  '/local/play',
  '/local/game-over',
  '/online/lobby',
  '/online/waiting',
  '/online/play',
  '/online/game-over',
]);
const JOIN_WAIT_MS = 20000;
const COUNTDOWN_MS = 10000;
const BLOCK_CHANCE_BASE = 0.32;
const BLOCK_CHANCE_STEP = 0.06;
const BLOCK_CHANCE_MAX = 0.48;
const BOMB_TIMER_MS = 2300;
const FLAME_DURATION_MS = 600;

const MAX_SPEED = 6;
const BOMB_POWERUP_GAIN = 1;
const FLAME_POWERUP_GAIN = 1;
const SPEED_POWERUP_GAIN = 0.5;
const HEART_POWERUP_GAIN = 1;

const PLAYER_SPAWNS = [
  { x: 1, y: 1 },
  { x: GRID_COLS - 2, y: GRID_ROWS - 2 },
  { x: 1, y: GRID_ROWS - 2 },
  { x: GRID_COLS - 2, y: 1 },
];

// RNG functions
function createRng(seed) {
  let t = seed >>> 0;
  return () => {
    t += 0x6d2b79f5;
    let r = t;
    r = Math.imul(r ^ (r >>> 15), r | 1);
    r ^= r + Math.imul(r ^ (r >>> 7), r | 61);
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}

let rng = Math.random;

function randomChoice(list) {
  return list[Math.floor(rng() * list.length)];
}

function blockChanceForPlayers(count) {
  const clamped = Math.max(MIN_PLAYERS, Math.min(MAX_PLAYERS, count));
  const chance = BLOCK_CHANCE_BASE + (clamped - MIN_PLAYERS) * BLOCK_CHANCE_STEP;
  return Math.min(BLOCK_CHANCE_MAX, chance);
}

function generateGrid(playerCount) {
  const blockChance = blockChanceForPlayers(playerCount);
  const grid = Array.from({ length: GRID_ROWS }, () =>
    Array.from({ length: GRID_COLS }, () => 'floor')
  );
  const safe = new Set();

  PLAYER_SPAWNS.forEach((spawn) => {
    const dx = spawn.x < GRID_COLS / 2 ? 1 : -1;
    const dy = spawn.y < GRID_ROWS / 2 ? 1 : -1;
    safe.add(`${spawn.x},${spawn.y}`);
    safe.add(`${spawn.x + dx},${spawn.y}`);
    safe.add(`${spawn.x},${spawn.y + dy}`);
  });

  for (let y = 0; y < GRID_ROWS; y += 1) {
    for (let x = 0; x < GRID_COLS; x += 1) {
      const border = x === 0 || y === 0 || x === GRID_COLS - 1 || y === GRID_ROWS - 1;
      const pillar = x % 2 === 0 && y % 2 === 0;
      if (border || pillar) {
        grid[y][x] = 'wall';
        continue;
      }
      const key = `${x},${y}`;
      if (safe.has(key)) {
        grid[y][x] = 'floor';
        continue;
      }
      grid[y][x] = rng() < blockChance ? 'block' : 'floor';
    }
  }
  return grid;
}

function createAcceptKey(key) {
  return crypto
    .createHash('sha1')
    .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`, 'binary')
    .digest('base64');
}

function encodeFrame(data) {
  const payload = Buffer.from(data);
  const length = payload.length;
  let header = null;

  if (length < 126) {
    header = Buffer.from([0x81, length]);
  } else if (length < 65536) {
    header = Buffer.from([0x81, 126, (length >> 8) & 255, length & 255]);
  } else {
    const headerBytes = [
      0x81,
      127,
      0,
      0,
      0,
      0,
      (length >> 24) & 255,
      (length >> 16) & 255,
      (length >> 8) & 255,
      length & 255,
    ];
    header = Buffer.from(headerBytes);
  }
  return Buffer.concat([header, payload]);
}

function decodeFrames(buffer) {
  const messages = [];
  let offset = 0;

  while (offset + 2 <= buffer.length) {
    const byte1 = buffer[offset++];
    const opcode = byte1 & 0x0f;
    const byte2 = buffer[offset++];
    const masked = byte2 & 0x80;
    let length = byte2 & 0x7f;

    if (length === 126) {
      if (offset + 2 > buffer.length) break;
      length = buffer.readUInt16BE(offset);
      offset += 2;
    } else if (length === 127) {
      if (offset + 8 > buffer.length) break;
      const high = buffer.readUInt32BE(offset);
      const low = buffer.readUInt32BE(offset + 4);
      length = high * 2 ** 32 + low;
      offset += 8;
    }

    let mask = null;
    if (masked) {
      if (offset + 4 > buffer.length) break;
      mask = buffer.slice(offset, offset + 4);
      offset += 4;
    }

    if (offset + length > buffer.length) break;
    let payload = buffer.slice(offset, offset + length);
    offset += length;

    if (masked && mask) {
      const unmasked = Buffer.alloc(payload.length);
      for (let i = 0; i < payload.length; i += 1) {
        unmasked[i] = payload[i] ^ mask[i % 4];
      }
      payload = unmasked;
    }

    if (opcode === 0x1) {
      messages.push(payload.toString('utf8'));
    } else if (opcode === 0x8) {
      break;
    }
  }

  return messages;
}

function broadcast(message, excludeSocket = null) {
  const frame = encodeFrame(typeof message === 'string' ? message : JSON.stringify(message));
  clients.forEach((clientData, socket) => {
    if (socket !== excludeSocket) {
      try {
        socket.write(frame);
      } catch (err) {
        console.error('Broadcast error:', err);
      }
    }
  });
}

function sendToSocket(socket, message) {
  const frame = encodeFrame(typeof message === 'string' ? message : JSON.stringify(message));
  try {
    socket.write(frame);
  } catch (err) {
    console.error('Send error:', err);
  }
}

function handleMessage(socket, raw) {
  let payload = null;
  try {
    payload = JSON.parse(raw);
  } catch (err) {
    payload = { type: 'chat', name: socket.nickname || 'guest', text: raw };
  }

  const clientData = clients.get(socket);

  switch (payload.type) {
    case 'playerJoin':
      handlePlayerJoin(socket, payload);
      break;
    case 'playerReconnect':
      handlePlayerReconnect(socket, payload);
      break;
    case 'chat':
      broadcast({
        type: 'chat',
        name: clientData?.nickname || 'guest',
        text: payload.text || '',
      });
      break;
    case 'playerMove':
      handlePlayerMove(socket, payload);
      break;
    case 'placeBomb':
      handlePlaceBomb(socket, payload);
      break;
    case 'gameOver':
      handleGameOver(socket, payload);
      break;
    default:
      break;
  }
}

function handleGameOver(socket, payload) {
  if (gameState.phase !== 'playing') return;

  const clientData = clients.get(socket);
  if (!clientData) return;

  // Trust-minimal reset: we just need the server to return to lobby so new games can start.
  // Clients already show game-over locally.
  console.log(`Game over requested by ${clientData.nickname}`);

  broadcast({
    type: 'gameEnded',
    winnerId: payload?.winnerId || null,
  });

  resetGameState();
}

function handlePlayerReconnect(socket, payload) {
  const playerId = payload.playerId;

  let playerData = null;
  const disconnectedData = disconnectedPlayers.get(playerId);

  if (disconnectedData) {
    if (disconnectedData.timeout) {
      clearTimeout(disconnectedData.timeout);
    }
    playerData = disconnectedData.playerData;
    disconnectedPlayers.delete(playerId);
  } else {
    // A fast page refresh can open the new socket before the old socket emits
    // its close event. In that case, treat reconnect as a socket replacement.
    for (const [existingSocket, existingClient] of clients.entries()) {
      if (existingClient.id !== playerId) continue;
      playerData = existingClient;
      clients.delete(existingSocket);
      if (gameState.phase === 'lobby') {
        const lobbyPlayer = gameState.lobby.players.find((player) => player.id === playerId);
        if (lobbyPlayer) {
          lobbyPlayer.socket = socket;
        }
      }
      try {
        if (existingSocket !== socket) {
          existingSocket.destroy();
        }
      } catch (err) {
        console.error('Socket replacement error:', err);
      }
      break;
    }
  }

  if (!playerData) {
    sendToSocket(socket, { type: 'error', message: 'No active session found' });
    return;
  }

  playerData.socket = socket;
  clients.set(socket, playerData);

  console.log(`Player ${playerData.nickname} reconnected`);

  // Send current game state
  if (gameState.phase === 'lobby' || gameState.phase === 'waiting') {
    sendToSocket(socket, {
      type: 'lobbyJoined',
      playerId: playerData.id,
      lobby: {
        players: gameState.lobby.players.map(p => ({ id: p.id, nickname: p.nickname })),
        joinDeadline: gameState.lobby.joinDeadline,
        countdownStart: gameState.lobby.countdownStart,
      },
    });
  } else if (gameState.phase === 'playing') {
    sendToSocket(socket, {
      type: 'gameReconnected',
      playerId: playerData.id,
      seed: gameState.game.seed,
      grid: gameState.game.grid,
      players: gameState.game.players.map(p => ({
        id: p.id,
        nickname: p.nickname,
        x: p.x,
        y: p.y,
        gridX: p.gridX,
        gridY: p.gridY,
        lives: p.lives,
        alive: p.alive,
        speed: p.speed,
        bombsMax: p.bombsMax,
        flameRange: p.flameRange,
      })),
      powerups: gameState.game.powerups,
      bombs: gameState.game.bombs.map(b => ({
        id: b.id,
        x: b.x,
        y: b.y,
        ownerId: b.ownerId,
        range: b.range,
        placedAt: b.placedAt,
      })),
    });
  }
  
  // Notify others
  broadcast({
    type: 'playerReconnected',
    playerId: playerData.id,
    nickname: playerData.nickname,
  }, socket);
}

function handlePlayerJoin(socket, payload) {
  if (gameState.phase !== 'lobby') {
    sendToSocket(socket, { type: 'error', message: 'Game already started' });
    return;
  }

  if (gameState.lobby.players.length >= MAX_PLAYERS) {
    sendToSocket(socket, { type: 'error', message: 'Lobby is full' });
    return;
  }

  const playerId = crypto.randomBytes(8).toString('hex');
  const nickname = payload.name || `Player${gameState.lobby.players.length + 1}`;
  
  const playerData = {
    id: playerId,
    nickname,
    socket,
    joinedAt: Date.now(),
  };

  clients.set(socket, playerData);
  gameState.lobby.players.push(playerData);

  // Send current lobby state to the new player
  sendToSocket(socket, {
    type: 'lobbyJoined',
    playerId,
    lobby: {
      players: gameState.lobby.players.map(p => ({ id: p.id, nickname: p.nickname })),
      joinDeadline: gameState.lobby.joinDeadline,
      countdownStart: gameState.lobby.countdownStart,
    },
  });

  // Broadcast to others
  broadcast({
    type: 'playerJoined',
    player: { id: playerId, nickname },
    lobby: {
      players: gameState.lobby.players.map(p => ({ id: p.id, nickname: p.nickname })),
      joinDeadline: gameState.lobby.joinDeadline,
      countdownStart: gameState.lobby.countdownStart,
    },
  }, socket);

  // Start timers if needed
  if (gameState.lobby.players.length >= MIN_PLAYERS && !gameState.lobby.joinDeadline) {
    gameState.lobby.joinDeadline = Date.now() + JOIN_WAIT_MS;
    broadcast({
      type: 'lobbyTimer',
      joinDeadline: gameState.lobby.joinDeadline,
    });

    if (gameState.lobby.joinTimeout) {
      clearTimeout(gameState.lobby.joinTimeout);
    }
    gameState.lobby.joinTimeout = setTimeout(() => {
      if (gameState.phase === 'lobby' && gameState.lobby.players.length >= MIN_PLAYERS) {
        startCountdown();
      }
    }, JOIN_WAIT_MS);
  }

  if (gameState.lobby.players.length === MAX_PLAYERS && !gameState.lobby.countdownStart) {
    if (gameState.lobby.joinTimeout) {
      clearTimeout(gameState.lobby.joinTimeout);
      gameState.lobby.joinTimeout = null;
    }
    startCountdown();
  }
}

function startCountdown() {
  if (gameState.lobby.players.length < MIN_PLAYERS) {
    cancelLobbyTimers('not-enough-players');
    return;
  }

  gameState.lobby.countdownStart = Date.now() + COUNTDOWN_MS;
  
  broadcast({
    type: 'countdown',
    countdownStart: gameState.lobby.countdownStart,
  });

  if (gameState.lobby.countdownTimeout) {
    clearTimeout(gameState.lobby.countdownTimeout);
  }
  gameState.lobby.countdownTimeout = setTimeout(() => {
    if (gameState.phase === 'lobby' && gameState.lobby.players.length >= MIN_PLAYERS) {
      startGame();
    }
  }, COUNTDOWN_MS);
}

function generateSeed() {
  return Math.floor(Math.random() * 0xFFFFFFFF);
}

function startGame() {
  gameState.phase = 'playing';
  gameState.game.seed = generateSeed();
  gameState.game.startedAt = Date.now();
  
  // Initialize RNG and generate grid
  rng = createRng(gameState.game.seed);
  gameState.game.grid = generateGrid(gameState.lobby.players.length);
  gameState.game.powerups = [];
  gameState.game.bombs = [];
  gameState.game.flames = [];
  
  // Initialize player positions
  gameState.game.players = gameState.lobby.players.map((lobbyPlayer, index) => ({
    id: lobbyPlayer.id,
    nickname: lobbyPlayer.nickname,
    x: PLAYER_SPAWNS[index].x,
    y: PLAYER_SPAWNS[index].y,
    gridX: PLAYER_SPAWNS[index].x,
    gridY: PLAYER_SPAWNS[index].y,
    lives: 3,
    alive: true,
    speed: 4,
    bombsMax: 1,
    bombsActive: 0,
    flameRange: 1,
  }));

  broadcast({
    type: 'gameStart',
    seed: gameState.game.seed,
    grid: gameState.game.grid,
    players: gameState.game.players.map(p => ({
      id: p.id,
      nickname: p.nickname,
      x: p.x,
      y: p.y,
      gridX: p.gridX,
      gridY: p.gridY,
      lives: p.lives,
      alive: p.alive,
      speed: p.speed,
      bombsMax: p.bombsMax,
      flameRange: p.flameRange,
    })),
  });
}

function handlePlayerMove(socket, payload) {
  if (gameState.phase !== 'playing') return;

  const clientData = clients.get(socket);
  if (!clientData) return;

  const player = gameState.game.players.find(p => p.id === clientData.id);
  if (!player || !player.alive) return;

  // Update player position
  player.x = payload.x;
  player.y = payload.y;
  player.gridX = payload.gridX;
  player.gridY = payload.gridY;

  // Authoritative powerup pickup
  const powerupIndex = gameState.game.powerups.findIndex(
    (powerup) => powerup.x === player.gridX && powerup.y === player.gridY
  );

  if (powerupIndex !== -1) {
    const picked = gameState.game.powerups[powerupIndex];
    gameState.game.powerups.splice(powerupIndex, 1);

    if (picked.type === 'bombs') {
      player.bombsMax += BOMB_POWERUP_GAIN;
    } else if (picked.type === 'flames') {
      player.flameRange += FLAME_POWERUP_GAIN;
    } else if (picked.type === 'speed') {
      player.speed = Math.min(MAX_SPEED, player.speed + SPEED_POWERUP_GAIN);
    } else if (picked.type === 'heart') {
      player.lives += HEART_POWERUP_GAIN;
    }

    broadcast({
      type: 'powerupPicked',
      playerId: player.id,
      powerupId: picked.id,
      powerupType: picked.type,
      bombsMax: player.bombsMax,
      flameRange: player.flameRange,
      speed: player.speed,
      lives: player.lives,
    });
  }

  // Broadcast to all clients
  broadcast({
    type: 'playerMoved',
    playerId: player.id,
    x: player.x,
    y: player.y,
    gridX: player.gridX,
    gridY: player.gridY,
  });
}

function handlePlaceBomb(socket, payload) {
  if (gameState.phase !== 'playing') return;

  const clientData = clients.get(socket);
  if (!clientData) return;

  const player = gameState.game.players.find(p => p.id === clientData.id);
  if (!player || !player.alive) return;

  if (player.bombsActive >= player.bombsMax) return;

  const bombId = crypto.randomBytes(8).toString('hex');
  const bomb = {
    id: bombId,
    x: payload.x,
    y: payload.y,
    ownerId: player.id,
    range: player.flameRange,
    placedAt: Date.now(),
  };

  gameState.game.bombs.push(bomb);
  player.bombsActive += 1;

  broadcast({
    type: 'bombPlaced',
    bomb: {
      id: bomb.id,
      x: bomb.x,
      y: bomb.y,
      ownerId: bomb.ownerId,
      range: bomb.range,
      placedAt: bomb.placedAt,
    },
  });

  // Schedule bomb explosion
  setTimeout(() => {
    explodeBomb(bombId);
  }, 2300);
}

function isInside(x, y) {
  return x >= 0 && y >= 0 && x < GRID_COLS && y < GRID_ROWS;
}

function spawnPowerup(x, y) {
  if (rng() > 0.35) return null;
  const type = randomChoice(['bombs', 'flames', 'speed', 'heart']);
  return {
    id: crypto.randomBytes(4).toString('hex'),
    x,
    y,
    type,
  };
}

function explodeBomb(bombId) {
  const bombIndex = gameState.game.bombs.findIndex(b => b.id === bombId);
  if (bombIndex === -1) return;

  const bomb = gameState.game.bombs[bombIndex];
  gameState.game.bombs.splice(bombIndex, 1);

  // Decrease active bomb count
  const player = gameState.game.players.find(p => p.id === bomb.ownerId);
  if (player) {
    player.bombsActive = Math.max(0, player.bombsActive - 1);
  }

  // Calculate explosion tiles
  const directions = [
    { x: 0, y: -1 },
    { x: 0, y: 1 },
    { x: -1, y: 0 },
    { x: 1, y: 0 },
  ];

  const destroyedBlocks = [];
  const newPowerups = [];

  // Check each direction from bomb
  directions.forEach(dir => {
    for (let i = 1; i <= bomb.range; i++) {
      const x = bomb.x + dir.x * i;
      const y = bomb.y + dir.y * i;
      
      if (!isInside(x, y)) break;
      
      const cell = gameState.game.grid[y][x];
      if (cell === 'wall') break;
      
      if (cell === 'block') {
        // Destroy block
        gameState.game.grid[y][x] = 'floor';
        destroyedBlocks.push({ x, y });
        
        // Try to spawn powerup
        const powerup = spawnPowerup(x, y);
        if (powerup) {
          gameState.game.powerups.push(powerup);
          newPowerups.push(powerup);
        }
        break;
      }
    }
  });

  broadcast({
    type: 'bombExploded',
    bombId: bomb.id,
    x: bomb.x,
    y: bomb.y,
    range: bomb.range,
    destroyedBlocks,
    newPowerups,
  });
}

function handleDisconnect(socket) {
  const clientData = clients.get(socket);
  if (clientData) {
    clients.delete(socket);
    
    console.log(`Player ${clientData.nickname} disconnected`);

    if (gameState.phase === 'lobby') {
      gameState.lobby.players = gameState.lobby.players.filter(p => p.socket !== socket);
      broadcast({
        type: 'playerLeft',
        playerId: clientData.id,
        lobby: {
          players: gameState.lobby.players.map(p => ({ id: p.id, nickname: p.nickname })),
          joinDeadline: gameState.lobby.joinDeadline,
          countdownStart: gameState.lobby.countdownStart,
        },
      });

      if (gameState.lobby.players.length < MIN_PLAYERS) {
        cancelLobbyTimers('not-enough-players');
      }
    } else if (gameState.phase === 'playing' || gameState.phase === 'countdown') {
      // Store disconnected player data temporarily
      disconnectedPlayers.set(clientData.id, {
        playerData: clientData,
        disconnectedAt: Date.now(),
        timeout: setTimeout(() => {
          // Remove player permanently after timeout
          disconnectedPlayers.delete(clientData.id);
          console.log(`Player ${clientData.nickname} timed out`);
          broadcast({
            type: 'playerTimedOut',
            playerId: clientData.id,
          });
        }, RECONNECT_TIMEOUT),
      });
      
      broadcast({
        type: 'playerDisconnected',
        playerId: clientData.id,
        nickname: clientData.nickname,
      });
    }
  }
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderNotFoundPage(requestPath) {
  const safePath = escapeHtml(requestPath || '/');
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>404 | Bomberman DOM</title>
    <link rel="preconnect" href="https://fonts.googleapis.com" />
    <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
    <link
      href="https://fonts.googleapis.com/css2?family=Bungee&family=Space+Grotesk:wght@400;500;600;700&display=swap"
      rel="stylesheet"
    />
    <style>
      :root {
        --font-title: "Bungee", "Trebuchet MS", sans-serif;
        --font-body: "Space Grotesk", "Segoe UI", sans-serif;
        --bg-0: #f4efe6;
        --bg-1: #f8dcc0;
        --bg-2: #b6d8c8;
        --ink: #2b2521;
        --muted: #6a5f55;
        --accent: #e2552c;
        --accent-2: #2c8b7a;
        --panel: rgba(255, 255, 255, 0.88);
        --shadow: 0 24px 40px rgba(35, 28, 20, 0.18);
      }

      * { box-sizing: border-box; }

      body {
        margin: 0;
        min-height: 100vh;
        font-family: var(--font-body);
        color: var(--ink);
        background: radial-gradient(1200px 800px at 20% -10%, #fdf7ec 0%, transparent 60%),
          radial-gradient(900px 700px at 100% 0%, #c7f0e1 0%, transparent 55%),
          linear-gradient(140deg, var(--bg-0), var(--bg-1) 40%, var(--bg-2) 100%);
        display: grid;
        place-items: center;
        padding: 24px;
      }

      body::before {
        content: "";
        position: fixed;
        inset: 0;
        background-image: linear-gradient(120deg, rgba(255, 255, 255, 0.25) 0%, transparent 55%),
          repeating-linear-gradient(45deg, rgba(255, 255, 255, 0.2) 0, rgba(255, 255, 255, 0.2) 2px, transparent 2px, transparent 8px);
        opacity: 0.35;
        pointer-events: none;
        z-index: -1;
      }

      .screen {
        width: min(760px, 100%);
        background: var(--panel);
        border-radius: 24px;
        padding: 40px 32px;
        box-shadow: var(--shadow);
        backdrop-filter: blur(8px);
        text-align: center;
      }

      .brand {
        display: flex;
        justify-content: space-between;
        align-items: center;
        gap: 12px;
        margin-bottom: 28px;
        text-align: left;
      }

      .brand h1 {
        margin: 0;
        font-family: var(--font-title);
        font-size: clamp(1.4rem, 3vw, 2.2rem);
      }

      .brand span {
        color: var(--muted);
        font-size: 0.95rem;
      }

      .error-code {
        font-family: var(--font-title);
        font-size: clamp(4.4rem, 14vw, 8.5rem);
        line-height: 0.9;
        color: var(--accent);
        text-shadow: 0 10px 22px rgba(226, 85, 44, 0.22);
      }

      h2 {
        margin: 18px 0 10px;
        font-family: var(--font-title);
        font-size: clamp(1.8rem, 4vw, 2.8rem);
      }

      p {
        margin: 0 auto;
        max-width: 44ch;
        color: var(--muted);
        line-height: 1.6;
      }

      .banner {
        margin: 24px auto 0;
        max-width: 520px;
        padding: 16px;
        border-radius: 16px;
        background: rgba(255, 255, 255, 0.8);
        border: 1px solid rgba(0, 0, 0, 0.08);
      }

      .banner strong {
        display: block;
        margin-bottom: 6px;
        font-family: var(--font-title);
        font-size: 1rem;
        color: var(--accent);
      }

      .controls {
        display: flex;
        justify-content: center;
        flex-wrap: wrap;
        gap: 12px;
        margin-top: 24px;
      }

      .button {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        text-decoration: none;
        border-radius: 999px;
        padding: 10px 18px;
        font-size: 0.95rem;
        font-weight: 600;
        color: #fff;
        background: var(--accent);
        box-shadow: 0 12px 18px rgba(226, 85, 44, 0.25);
      }

      .button.secondary {
        background: var(--accent-2);
        box-shadow: 0 12px 18px rgba(44, 139, 122, 0.25);
      }

      code {
        display: inline-block;
        margin-top: 12px;
        padding: 6px 10px;
        border-radius: 999px;
        background: rgba(44, 139, 122, 0.12);
        color: var(--accent-2);
        font-weight: 600;
      }

      @media (max-width: 640px) {
        .screen { padding: 28px 20px; }
        .brand { display: block; text-align: center; }
      }
    </style>
  </head>
  <body>
    <main class="screen">
      <div class="brand">
        <h1>Bomberman DOM</h1>
        <span>Mini-framework powered arena</span>
      </div>
      <div class="error-code">404</div>
      <h2>Arena not found</h2>
      <p>The route you requested is outside the current map. Return to the main menu or jump straight into the lobby.</p>
      <code>${safePath}</code>
      <div class="banner">
        <strong>What to do next</strong>
        <span>Use the main menu to start a local match or connect to an online lobby.</span>
      </div>
      <div class="controls">
        <a class="button" href="/">Back to Menu</a>
        <a class="button secondary" href="/online/lobby">Open Lobby</a>
      </div>
    </main>
  </body>
</html>`;
}

const server = http.createServer((req, res) => {
  const requestUrl = new URL(req.url, 'http://localhost');
  let requestPath = requestUrl.pathname;

  if (requestPath === '/index.html') {
    res.writeHead(302, { Location: '/' });
    res.end();
    return;
  }

  if (requestPath.length > 1 && requestPath.endsWith('/')) {
    requestPath = requestPath.slice(0, -1);
    res.writeHead(302, { Location: `${requestPath}${requestUrl.search}` });
    res.end();
    return;
  }

  const legacyRedirects = {
    '/lobby': '/online/lobby',
    '/waiting': '/online/waiting',
    '/play': '/online/play',
    '/game-over': '/online/game-over',
  };

  if (legacyRedirects[requestPath]) {
    res.writeHead(302, { Location: `${legacyRedirects[requestPath]}${requestUrl.search}` });
    res.end();
    return;
  }

  let filePath = path.join(__dirname, '..', requestPath === '/' ? 'index.html' : requestPath);
  
  const extname = String(path.extname(filePath)).toLowerCase();
  const mimeTypes = {
    '.html': 'text/html',
    '.js': 'text/javascript',
    '.css': 'text/css',
    '.json': 'application/json',
    '.png': 'image/png',
    '.jpg': 'image/jpg',
    '.gif': 'image/gif',
    '.svg': 'image/svg+xml',
  };

  const contentType = mimeTypes[extname] || 'application/octet-stream';

  fs.readFile(filePath, (error, content) => {
    if (error) {
      if (error.code === 'ENOENT') {
        if (SPA_ROUTES.has(requestPath)) {
          fs.readFile(path.join(__dirname, '..', 'index.html'), (indexError, indexContent) => {
            if (indexError) {
              res.writeHead(500);
              res.end(`Server Error: ${indexError.code}`);
              return;
            }
            res.writeHead(200, { 'Content-Type': 'text/html' });
            res.end(indexContent, 'utf-8');
          });
          return;
        }
        res.writeHead(404, { 'Content-Type': 'text/html' });
        res.end(renderNotFoundPage(requestPath), 'utf-8');
      } else {
        res.writeHead(500);
        res.end(`Server Error: ${error.code}`);
      }
    } else {
      res.writeHead(200, { 'Content-Type': contentType });
      res.end(content, 'utf-8');
    }
  });
});

server.on('upgrade', (req, socket) => {
  const key = req.headers['sec-websocket-key'];
  if (!key) {
    socket.destroy();
    return;
  }

  const acceptKey = createAcceptKey(key);
  const headers = [
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${acceptKey}`,
  ];
  socket.write(`${headers.join('\r\n')}\r\n\r\n`);

  socket.on('data', (buffer) => {
    decodeFrames(buffer).forEach((message) => handleMessage(socket, message));
  });

  socket.on('close', () => {
    handleDisconnect(socket);
  });
  socket.on('end', () => {
    handleDisconnect(socket);
  });
  socket.on('error', () => {
    handleDisconnect(socket);
  });
});

server.listen(PORT, () => {
  console.log(`HTTP server running on http://localhost:${PORT}`);
  console.log(`WebSocket server running on ws://localhost:${PORT}`);
  console.log(`Multiplayer Bomberman ready!`);
});
