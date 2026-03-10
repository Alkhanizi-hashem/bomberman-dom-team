const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const clients = new Map();
const disconnectedPlayers = new Map();
const PORT = 8081;
const RECONNECT_TIMEOUT = 30000; // 30 seconds to reconnect

// Game state
const gameState = {
  phase: 'lobby',
  lobby: {
    players: [],
    joinDeadline: null,
    countdownStart: null,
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

const GRID_COLS = 17;
const GRID_ROWS = 15;
const MIN_PLAYERS = 2;
const MAX_PLAYERS = 4;
const JOIN_WAIT_MS = 20000;
const COUNTDOWN_MS = 10000;
const BLOCK_CHANCE_BASE = 0.32;
const BLOCK_CHANCE_STEP = 0.06;
const BLOCK_CHANCE_MAX = 0.48;
const BOMB_TIMER_MS = 2300;
const FLAME_DURATION_MS = 600;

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
    default:
      break;
  }
}

function handlePlayerReconnect(socket, payload) {
  const playerId = payload.playerId;
  
  // Check if player was disconnected recently
  const disconnectedData = disconnectedPlayers.get(playerId);
  if (!disconnectedData) {
    sendToSocket(socket, { type: 'error', message: 'No active session found' });
    return;
  }
  
  // Clear disconnect timeout
  if (disconnectedData.timeout) {
    clearTimeout(disconnectedData.timeout);
  }
  
  // Restore player connection
  const playerData = disconnectedData.playerData;
  playerData.socket = socket;
  clients.set(socket, playerData);
  disconnectedPlayers.delete(playerId);
  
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
    },
  }, socket);

  // Start timers if needed
  if (gameState.lobby.players.length >= MIN_PLAYERS && !gameState.lobby.joinDeadline) {
    gameState.lobby.joinDeadline = Date.now() + JOIN_WAIT_MS;
    broadcast({
      type: 'lobbyTimer',
      joinDeadline: gameState.lobby.joinDeadline,
    });

    setTimeout(() => {
      if (gameState.phase === 'lobby' && gameState.lobby.players.length >= MIN_PLAYERS) {
        startCountdown();
      }
    }, JOIN_WAIT_MS);
  }

  if (gameState.lobby.players.length === MAX_PLAYERS && !gameState.lobby.countdownStart) {
    clearTimeout(gameState.lobbyTimer);
    startCountdown();
  }
}

function startCountdown() {
  gameState.lobby.countdownStart = Date.now() + COUNTDOWN_MS;
  
  broadcast({
    type: 'countdown',
    countdownStart: gameState.lobby.countdownStart,
  });

  setTimeout(() => {
    if (gameState.phase === 'lobby') {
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
        },
      });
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

const server = http.createServer((req, res) => {
  let filePath = path.join(__dirname, '..', req.url === '/' ? 'index.html' : req.url);
  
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
        res.writeHead(404, { 'Content-Type': 'text/html' });
        res.end('<h1>404 - File Not Found</h1>', 'utf-8');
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
