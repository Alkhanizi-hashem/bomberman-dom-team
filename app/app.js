import { createApp, createLoop, createSocket, createStore, createRouter, h } from '../src/mini.js';

const GRID_COLS = 17;
const GRID_ROWS = 15;
const MIN_PLAYERS = 2;
const MAX_PLAYERS = 4;
const BASE_SPEED = 4;
const MAX_SPEED = 6;
const BASE_FLAME_RANGE = 1;
const STARTING_LIVES = 3;
const BOMB_TIMER_MS = 2300;
const FLAME_DURATION_MS = 600;
const BLOCK_CHANCE_BASE = 0.32;
const BLOCK_CHANCE_STEP = 0.06;
const BLOCK_CHANCE_MAX = 0.48;
const BOMB_POWERUP_GAIN = 1;
const FLAME_POWERUP_GAIN = 1;
const SPEED_POWERUP_GAIN = 0.5;
const HEART_POWERUP_GAIN = 1;
const JOIN_WAIT_MS = 20000;
const COUNTDOWN_MS = 10000;

const PLAYER_COLORS = ['red', 'blue', 'green', 'yellow'];
const KNOWN_ROUTES = new Set([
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
const PLAYER_SPAWNS = [
  { x: 1, y: 1 },
  { x: GRID_COLS - 2, y: GRID_ROWS - 2 },
  { x: 1, y: GRID_ROWS - 2 },
  { x: GRID_COLS - 2, y: 1 },
];

function normalizeRoutePath(pathname) {
  let path = pathname || '/';
  if (path === '/index.html') return '/';
  if (!path.startsWith('/')) {
    path = `/${path}`;
  }
  if (path.length > 1 && path.endsWith('/')) {
    path = path.slice(0, -1);
  }
  return path;
}

const DIRS = {
  up: { x: 0, y: -1 },
  down: { x: 0, y: 1 },
  left: { x: -1, y: 0 },
  right: { x: 1, y: 0 },
};

const EXPLOSION_DIRS = [
  DIRS.up,
  DIRS.down,
  DIRS.left,
  DIRS.right,
  { x: 1, y: 1 },
  { x: 1, y: -1 },
  { x: -1, y: 1 },
  { x: -1, y: -1 },
];

const KEY_BINDINGS = {
  ArrowUp: { player: 0, action: 'up', prevent: true },
  ArrowDown: { player: 0, action: 'down', prevent: true },
  ArrowLeft: { player: 0, action: 'left', prevent: true },
  ArrowRight: { player: 0, action: 'right', prevent: true },
  ' ': { player: 0, action: 'bomb', prevent: true },
  w: { player: 1, action: 'up', prevent: true },
  s: { player: 1, action: 'down', prevent: true },
  a: { player: 1, action: 'left', prevent: true },
  d: { player: 1, action: 'right', prevent: true },
  e: { player: 1, action: 'bomb', prevent: true },
  i: { player: 2, action: 'up', prevent: true },
  k: { player: 2, action: 'down', prevent: true },
  j: { player: 2, action: 'left', prevent: true },
  l: { player: 2, action: 'right', prevent: true },
  o: { player: 2, action: 'bomb', prevent: true },
  t: { player: 3, action: 'up', prevent: true },
  g: { player: 3, action: 'down', prevent: true },
  f: { player: 3, action: 'left', prevent: true },
  h: { player: 3, action: 'right', prevent: true },
  r: { player: 3, action: 'bomb', prevent: true },
};

const inputState = Array.from({ length: MAX_PLAYERS }, () => ({
  held: { up: false, down: false, left: false, right: false },
  dir: null,
  bombQueued: false,
  bombHeld: false,
}));

let rng = Math.random;
let bombCounter = 0;
let flameCounter = 0;
let powerupCounter = 0;
let chatSocket = null;
let gameSocket = null;
let localPlayerId = null;

const initialGame = {
  seed: null,
  grid: [],
  players: [],
  bombs: [],
  flames: [],
  powerups: [],
  winner: null,
  over: false,
};

const store = createStore({
  route: normalizeRoutePath(window.location.pathname),
  phase: 'menu',
  gameMode: null,
  nickname: '',
  nicknameDraft: '',
  localPlayers: 2,
  lobby: {
    joined: 0,
    target: 2,
    max: MAX_PLAYERS,
    names: [],
    joinDeadline: null,
    countdownEndsAt: null,
  },
  game: initialGame,
  chat: {
    connected: false,
    status: 'offline',
    messages: [],
  },
  chatDraft: '',
  fps: 0,
  now: 0,
});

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

function randomChoice(list) {
  return list[Math.floor(rng() * list.length)];
}

function blockChanceForPlayers(count) {
  const clamped = Math.max(MIN_PLAYERS, Math.min(MAX_PLAYERS, count));
  const chance = BLOCK_CHANCE_BASE + (clamped - MIN_PLAYERS) * BLOCK_CHANCE_STEP;
  return Math.min(BLOCK_CHANCE_MAX, chance);
}

function resetInputState() {
  inputState.forEach((input) => {
    input.held.up = false;
    input.held.down = false;
    input.held.left = false;
    input.held.right = false;
    input.dir = null;
    input.bombQueued = false;
    input.bombHeld = false;
  });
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

function createPlayers(count, names) {
  return Array.from({ length: count }, (_, index) => {
    const spawn = PLAYER_SPAWNS[index];
    const name = names[index] || `Player ${index + 1}`;
    return {
      id: `p${index + 1}`,
      name,
      color: PLAYER_COLORS[index],
      gridX: spawn.x,
      gridY: spawn.y,
      x: spawn.x,
      y: spawn.y,
      startX: spawn.x,
      startY: spawn.y,
      targetX: spawn.x,
      targetY: spawn.y,
      moving: false,
      moveProgress: 0,
      moveDuration: 0,
      speed: BASE_SPEED,
      bombsMax: 1,
      bombsActive: 0,
      flameRange: BASE_FLAME_RANGE,
      lives: STARTING_LIVES,
      alive: true,
      invulnerableUntil: 0,
      controlIndex: index,
    };
  });
}

function isInside(x, y) {
  return x >= 0 && y >= 0 && x < GRID_COLS && y < GRID_ROWS;
}

function isSolidCell(cell) {
  return cell === 'wall' || cell === 'block';
}

function isHardCell(cell) {
  return cell === 'wall';
}

function findBomb(game, x, y) {
  return game.bombs.find((bomb) => bomb.x === x && bomb.y === y) || null;
}

function isCellBlocked(game, x, y, playerId) {
  if (!isInside(x, y)) return true;
  const cell = game.grid[y][x];
  if (cell === 'wall' || cell === 'block') return true;
  const bomb = findBomb(game, x, y);
  if (!bomb) return false;
  if (bomb.passIds && bomb.passIds.includes(playerId)) return false;
  return true;
}

function updateBombPass(game) {
  game.bombs.forEach((bomb) => {
    if (!bomb.passIds || bomb.passIds.length === 0) return;
    const stillOn = bomb.passIds.some((id) => {
      const player = game.players.find((p) => p.id === id);
      return player && player.gridX === bomb.x && player.gridY === bomb.y;
    });
    if (!stillOn) {
      bomb.passIds = [];
    }
  });
}

function placeBomb(game, player, now) {
  if (player.bombsActive >= player.bombsMax) return;
  if (player.moving) return;
  const existing = findBomb(game, player.gridX, player.gridY);
  if (existing) return;
  
  const state = store.getState();
  const isOnline = state.gameMode === 'online';
  
  // Send to server if online and this is the local player
  if (isOnline && player.id === localPlayerId && gameSocket) {
    gameSocket.send(JSON.stringify({
      type: 'placeBomb',
      x: player.gridX,
      y: player.gridY,
    }));
    return; // Server will handle the bomb creation and broadcast
  }
  
  // Local game: create bomb immediately
  const bomb = {
    id: `b${bombCounter++}`,
    x: player.gridX,
    y: player.gridY,
    ownerId: player.id,
    range: player.flameRange,
    placedAt: now,
    explodeAt: now + BOMB_TIMER_MS,
    passIds: [player.id],
  };
  game.bombs.push(bomb);
  player.bombsActive += 1;
}

function updatePlayerMovement(game, player, dt, now) {
  const input = inputState[player.controlIndex];
  if (input && input.bombQueued) {
    placeBomb(game, player, now);
    input.bombQueued = false;
  }
  if (player.moving) {
    player.moveProgress += dt / player.moveDuration;
    if (player.moveProgress >= 1) {
      player.gridX = player.targetX;
      player.gridY = player.targetY;
      player.x = player.targetX;
      player.y = player.targetY;
      player.moving = false;
      player.moveProgress = 0;
      
      const state = store.getState();
      const isOnline = state.gameMode === 'online';
      
      // Send final position to server if online and this is the local player
      if (isOnline && player.id === localPlayerId && gameSocket) {
        gameSocket.send(JSON.stringify({
          type: 'playerMove',
          x: player.x,
          y: player.y,
          gridX: player.gridX,
          gridY: player.gridY,
        }));
      }
    } else {
      const progress = player.moveProgress;
      player.x = player.startX + (player.targetX - player.startX) * progress;
      player.y = player.startY + (player.targetY - player.startY) * progress;
    }
    return;
  }
  if (!input || !input.dir) return;
  const dir = DIRS[input.dir];
  const nextX = player.gridX + dir.x;
  const nextY = player.gridY + dir.y;
  if (isCellBlocked(game, nextX, nextY, player.id)) return;
  beginPlayerMove(player, player.gridX, player.gridY, nextX, nextY);
}

function beginPlayerMove(player, startX, startY, targetX, targetY) {
  player.moving = true;
  player.startX = startX;
  player.startY = startY;
  player.targetX = targetX;
  player.targetY = targetY;
  player.moveProgress = 0;
  player.moveDuration = 1 / player.speed;
  player.x = startX;
  player.y = startY;
}

function spawnPowerup(game, x, y) {
  if (rng() > 0.35) return;
  const type = randomChoice(['bombs', 'flames', 'speed', 'heart']);
  game.powerups.push({
    id: `u${powerupCounter++}`,
    x,
    y,
    type,
  });
}

function applyPowerup(player, powerup) {
  if (powerup.type === 'bombs') {
    player.bombsMax += BOMB_POWERUP_GAIN;
    return;
  }
  if (powerup.type === 'flames') {
    player.flameRange += FLAME_POWERUP_GAIN;
    return;
  }
  if (powerup.type === 'speed') {
    player.speed = Math.min(MAX_SPEED, player.speed + SPEED_POWERUP_GAIN);
    return;
  }
  if (powerup.type === 'heart') {
    player.lives += HEART_POWERUP_GAIN;
  }
}

function hitPlayer(player, now) {
  if (!player.alive) return;
  if (now < player.invulnerableUntil) return;
  player.lives -= 1;
  player.invulnerableUntil = now + 900;
  if (player.lives <= 0) {
    player.alive = false;
  }
}

function computeExplosion(game, originX, originY, range) {
  const tiles = [{ x: originX, y: originY }];
  EXPLOSION_DIRS.forEach((dir) => {
    for (let i = 1; i <= range; i += 1) {
      const x = originX + dir.x * i;
      const y = originY + dir.y * i;
      if (!isInside(x, y)) break;
      const isDiagonal = dir.x !== 0 && dir.y !== 0;
      if (isDiagonal) {
        const sideA = game.grid[y][x - dir.x];
        const sideB = game.grid[y - dir.y][x];
        if (isHardCell(sideA) || isHardCell(sideB)) break;
      }
      const cell = game.grid[y][x];
      if (cell === 'wall') break;
      tiles.push({ x, y });
      if (cell === 'block') break;
    }
  });
  return tiles;
}

function explodeBomb(game, bomb, now) {
  const tiles = computeExplosion(game, bomb.x, bomb.y, bomb.range);
  tiles.forEach((tile) => {
    game.flames.push({
      id: `f${flameCounter++}`,
      x: tile.x,
      y: tile.y,
      expiresAt: now + FLAME_DURATION_MS,
    });
  });

  tiles.forEach((tile) => {
    const cell = game.grid[tile.y][tile.x];
    if (cell === 'block') {
      game.grid[tile.y][tile.x] = 'floor';
      spawnPowerup(game, tile.x, tile.y);
    }
    const chainBomb = findBomb(game, tile.x, tile.y);
    if (chainBomb && chainBomb.id !== bomb.id) {
      chainBomb.explodeAt = Math.min(chainBomb.explodeAt, now);
    }
  });

  game.players.forEach((player) => {
    if (!player.alive) return;
    const hit = tiles.some((tile) => tile.x === player.gridX && tile.y === player.gridY);
    if (hit) hitPlayer(player, now);
  });

  const owner = game.players.find((player) => player.id === bomb.ownerId);
  if (owner) {
    owner.bombsActive = Math.max(0, owner.bombsActive - 1);
  }
}

function updateBombs(game, now) {
  let loop = true;
  while (loop) {
    loop = false;
    const remaining = [];
    for (const bomb of game.bombs) {
      if (bomb.explodeAt <= now) {
        explodeBomb(game, bomb, now);
        loop = true;
      } else {
        remaining.push(bomb);
      }
    }
    game.bombs = remaining;
  }
}

function updateFlames(game, now) {
  game.flames = game.flames.filter((flame) => flame.expiresAt > now);
}

function updatePowerups(game) {
  game.players.forEach((player) => {
    if (!player.alive) return;
    const index = game.powerups.findIndex(
      (powerup) => powerup.x === player.gridX && powerup.y === player.gridY
    );
    if (index === -1) return;
    const powerup = game.powerups[index];
    applyPowerup(player, powerup);
    game.powerups.splice(index, 1);
  });
}

function updateFlameDamage(game, now) {
  game.players.forEach((player) => {
    if (!player.alive) return;
    if (now < player.invulnerableUntil) return;
    const hit = game.flames.some(
      (flame) => flame.x === player.gridX && flame.y === player.gridY
    );
    if (hit) hitPlayer(player, now);
  });
}

function checkWinner(game) {
  const alive = game.players.filter((player) => player.alive);
  if (alive.length <= 1) {
    game.over = true;
    game.winner = alive[0] || null;
    store.setState({ phase: 'gameover', game });

    // Online: ask the server to reset so a new match can start.
    const state = store.getState();
    if (state.gameMode === 'online' && gameSocket) {
      try {
        gameSocket.send(
          JSON.stringify({
            type: 'gameOver',
            winnerId: game.winner ? game.winner.id : null,
          })
        );
      } catch {
        // ignore
      }
    }

    // If the match ended, do not allow refresh to reconnect into it.
    // Clearing these also makes refresh land back on the main menu.
    sessionStorage.removeItem('bomberman_playerId');
    sessionStorage.removeItem('bomberman_nickname');
    localPlayerId = null;
    if (gameSocket) {
      gameSocket.close();
      gameSocket = null;
    }

    if (window.router) {
      const isOnline = store.getState().gameMode === 'online';
      window.router.navigate(isOnline ? '/online/game-over' : '/local/game-over');
    }
  }
}

function updateGame(state, dt, now) {
  const game = state.game;
  if (game.over) return;
  game.players.forEach((player) => {
    if (!player.alive) return;
    updatePlayerMovement(game, player, dt, now);
  });
  updateBombPass(game);
  updateBombs(game, now);
  updateFlames(game, now);
  if (state.gameMode !== 'online') {
    updatePowerups(game);
  }
  updateFlameDamage(game, now);
  checkWinner(game);
}

function startCountdown() {
  const state = store.getState();
  const lobby = state.lobby;
  if (lobby.countdownEndsAt) return;
  lobby.countdownEndsAt = state.now + COUNTDOWN_MS;
  store.setState({ phase: 'countdown', lobby });
}

function updateLobby(state, now) {
  const lobby = state.lobby;
  if (!lobby.joinDeadline) return;
  if (state.phase === 'waiting') {
    if (lobby.joined === MAX_PLAYERS) {
      startCountdown();
    } else if (lobby.joined >= MIN_PLAYERS && now >= lobby.joinDeadline) {
      startCountdown();
    }
  }
  if (state.phase === 'countdown' && lobby.countdownEndsAt && now >= lobby.countdownEndsAt) {
    startMatch();
  }
}

function startMatch() {
  const state = store.getState();
  const lobby = state.lobby;
  const count = Math.max(MIN_PLAYERS, lobby.joined || state.localPlayers);
  const seed = Math.floor(Math.random() * 0xffffffff);
  rng = createRng(seed);

  const game = state.game;
  game.seed = seed;
  game.grid = generateGrid(count);
  game.players = createPlayers(count, lobby.names);
  game.bombs = [];
  game.flames = [];
  game.powerups = [];
  game.winner = null;
  game.over = false;
  bombCounter = 0;
  flameCounter = 0;
  powerupCounter = 0;
  resetInputState();
  store.setState({ phase: 'playing', game });
  
  if (window.router) {
    window.router.navigate('/local/play');
  }
}

function resetLobby() {
  const lobby = {
    joined: 0,
    target: store.getState().localPlayers,
    max: MAX_PLAYERS,
    names: [],
    joinDeadline: null,
    countdownEndsAt: null,
  };
  store.setState({ phase: 'lobby', lobby });
}

function goToMenu() {
  if (gameSocket) {
    gameSocket.close();
    gameSocket = null;
  }
  // Clear session storage when intentionally leaving
  sessionStorage.removeItem('bomberman_playerId');
  sessionStorage.removeItem('bomberman_nickname');
  localPlayerId = null;
  
  const lobby = {
    joined: 0,
    target: 2,
    max: MAX_PLAYERS,
    names: [],
    joinDeadline: null,
    countdownEndsAt: null,
  };
  store.setState({ 
    phase: 'menu', 
    gameMode: null,
    lobby,
    nickname: '',
    nicknameDraft: '',
  });
  
  if (window.router) {
    window.router.navigate('/');
  }
}

function selectGameMode(mode) {
  store.setState({ gameMode: mode, phase: 'lobby' });
  if (window.router) {
    window.router.navigate(mode === 'online' ? '/online/lobby' : '/local/lobby');
  }
}

function joinLobby() {
  const state = store.getState();
  
  if (state.gameMode === 'online') {
    // Online multiplayer
    const nickname = state.nicknameDraft.trim() || 'Player 1';
    // Persist nickname early so refresh can reconnect.
    sessionStorage.setItem('bomberman_nickname', nickname);
    store.setState({ phase: 'waiting', nickname });
    connectToServer(nickname);
  } else {
    // Local multiplayer
    const nickname = state.nicknameDraft.trim() || 'Player 1';
    const lobby = {
      ...state.lobby,
      joined: 1,
      target: state.localPlayers,
      names: [nickname],
      joinDeadline: state.now + JOIN_WAIT_MS,
      countdownEndsAt: null,
    };
    store.setState({ phase: 'waiting', nickname, lobby });
  }
  
  if (window.router) {
    window.router.navigate(state.gameMode === 'online' ? '/online/waiting' : '/local/waiting');
  }
}

function connectToServer(nickname) {
  if (gameSocket) return;
  const host = window.location.hostname || 'localhost';
  const protocol = window.location.protocol === 'https:' ? 'wss' : 'ws';
  const url = `${protocol}://${host}:8081`;
  
  // Check if we have a stored player ID (for reconnection)
  const storedPlayerId = sessionStorage.getItem('bomberman_playerId');
  const storedNickname = sessionStorage.getItem('bomberman_nickname');
  
  gameSocket = createSocket(url, {
    open: () => {
      console.log('Connected to game server');
      
      // Try to reconnect if we have a stored ID
      if (storedPlayerId && storedNickname) {
        console.log('Attempting to reconnect...');
        gameSocket.send(JSON.stringify({ 
          type: 'playerReconnect', 
          playerId: storedPlayerId,
          name: storedNickname 
        }));
      } else {
        // New connection
        gameSocket.send(JSON.stringify({ type: 'playerJoin', name: nickname }));
      }
    },
    message: (event) => {
      try {
        const data = JSON.parse(event.data);
        handleServerMessage(data);
      } catch (err) {
        console.error('Message parse error:', err);
      }
    },
    close: () => {
      console.log('Disconnected from server');
      gameSocket = null;
    },
    error: (err) => {
      console.error('WebSocket error:', err);
    },
  });
}

function handleServerMessage(data) {
  const state = store.getState();
  
  switch (data.type) {
    case 'lobbyJoined':
      localPlayerId = data.playerId;
      sessionStorage.setItem('bomberman_playerId', localPlayerId);
      // Never store an empty nickname; reconnect requires it.
      {
        const existingNickname = sessionStorage.getItem('bomberman_nickname');
        const safeNickname =
          state.nickname ||
          state.nicknameDraft?.trim() ||
          existingNickname ||
          'Player 1';
        sessionStorage.setItem('bomberman_nickname', safeNickname);
        if (!state.nickname) {
          store.setState({ nickname: safeNickname });
        }
      }
      updateLobbyFromServer(data.lobby);
      break;
    
    case 'gameReconnected':
      localPlayerId = data.playerId;
      appendMessage({ type: 'system', text: 'Reconnected to game!' });
      startMultiplayerGame(data, true);
      break;
    
    case 'playerJoined':
      updateLobbyFromServer(data.lobby);
      appendMessage({ type: 'system', text: `${data.player.nickname} joined` });
      break;
    
    case 'playerReconnected':
      appendMessage({ type: 'system', text: `${data.nickname} reconnected` });
      break;
    
    case 'playerLeft':
      updateLobbyFromServer(data.lobby);
      break;

    case 'lobbyState':
      if (data.lobby) {
        updateLobbyFromServer(data.lobby);
      }
      break;
    
    case 'lobbyTimer':
      const lobby = state.lobby;
      lobby.joinDeadline = data.joinDeadline;
      store.setState({ lobby });
      break;
    
    case 'countdown':
      if (data.countdownStart == null) {
        store.setState({
          phase: 'waiting',
          lobby: { ...state.lobby, countdownEndsAt: null },
        });
      } else {
        store.setState({
          phase: 'countdown',
          lobby: { ...state.lobby, countdownEndsAt: data.countdownStart },
        });
      }
      break;
    
    case 'gameStart':
      startMultiplayerGame(data);
      break;
    
    case 'playerMoved':
      updatePlayerPosition(data);
      break;
    
    case 'bombPlaced':
      addBombFromServer(data.bomb);
      break;
    
    case 'bombExploded':
      handleBombExplosion(data);
      break;

    case 'powerupPicked': {
      const game = store.getState().game;
      const player = game.players.find((p) => p.id === data.playerId);
      if (player) {
        if (typeof data.bombsMax === 'number') player.bombsMax = data.bombsMax;
        if (typeof data.flameRange === 'number') player.flameRange = data.flameRange;
        if (typeof data.speed === 'number') player.speed = data.speed;
        if (typeof data.lives === 'number') player.lives = data.lives;
      }

      if (data.powerupId) {
        game.powerups = game.powerups.filter((powerup) => powerup.id !== data.powerupId);
      } else if (player) {
        game.powerups = game.powerups.filter(
          (powerup) => !(powerup.x === player.gridX && powerup.y === player.gridY)
        );
      }

      store.setState({ game });
      break;
    }
    
    case 'chat':
      appendMessage({ type: 'chat', name: data.name, text: data.text });
      break;
    
    case 'playerDisconnected':
      appendMessage({ type: 'system', text: `${data.nickname} disconnected` });
      break;
    
    case 'playerTimedOut':
      appendMessage({ type: 'system', text: 'A player timed out' });
      break;
    
    case 'error':
      console.error('Server error:', data.message);
      if (data.message === 'No active session found') {
        // Clear stored session and show menu
        sessionStorage.removeItem('bomberman_playerId');
        sessionStorage.removeItem('bomberman_nickname');
        goToMenu();
      }
      break;
  }
}

function updateLobbyFromServer(lobbyData) {
  const state = store.getState();
  store.setState({
    lobby: {
      ...state.lobby,
      joined: lobbyData.players.length,
      names: lobbyData.players.map(p => p.nickname),
      joinDeadline: lobbyData.joinDeadline ?? state.lobby.joinDeadline,
      countdownEndsAt: lobbyData.countdownStart ?? state.lobby.countdownEndsAt,
    }
  });
}

function startMultiplayerGame(data, isReconnect = false) {
  const seed = data.seed;
  rng = createRng(seed);
  
  const game = store.getState().game;
  game.seed = seed;
  
  // Use grid from server
  game.grid = data.grid || generateGrid(data.players.length);
  
  game.players = data.players.map((serverPlayer, index) => {
    return {
      id: serverPlayer.id,
      name: serverPlayer.nickname,
      color: PLAYER_COLORS[index],
      gridX: serverPlayer.gridX,
      gridY: serverPlayer.gridY,
      x: serverPlayer.x,
      y: serverPlayer.y,
      startX: serverPlayer.x,
      startY: serverPlayer.y,
      targetX: serverPlayer.x,
      targetY: serverPlayer.y,
      moving: false,
      moveProgress: 0,
      moveDuration: 0,
      speed: serverPlayer.speed,
      bombsMax: serverPlayer.bombsMax,
      bombsActive: 0,
      flameRange: serverPlayer.flameRange,
      lives: serverPlayer.lives,
      alive: serverPlayer.alive,
      invulnerableUntil: 0,
      controlIndex: serverPlayer.id === localPlayerId ? 0 : -1,
    };
  });
  
  // Restore powerups and bombs if reconnecting
  if (isReconnect) {
    game.powerups = data.powerups || [];
    game.bombs = (data.bombs || []).map(bombData => ({
      id: bombData.id,
      x: bombData.x,
      y: bombData.y,
      ownerId: bombData.ownerId,
      range: bombData.range,
      placedAt: bombData.placedAt,
      explodeAt: bombData.placedAt + BOMB_TIMER_MS,
      passIds: [bombData.ownerId],
    }));
  } else {
    game.bombs = [];
    game.powerups = [];
  }
  
  game.flames = [];
  game.winner = null;
  game.over = false;
  
  bombCounter = 0;
  flameCounter = 0;
  powerupCounter = 0;
  resetInputState();
  
  store.setState({ phase: 'playing', game });
  
  if (window.router) {
    window.router.navigate('/online/play');
  }
}

function updatePlayerPosition(data) {
  const game = store.getState().game;
  const player = game.players.find(p => p.id === data.playerId);
  if (player && player.id !== localPlayerId) {
    const targetX = data.gridX ?? data.x;
    const targetY = data.gridY ?? data.y;
    const isSameTile = player.gridX === targetX && player.gridY === targetY;

    if (isSameTile) {
      player.x = data.x;
      player.y = data.y;
      player.gridX = targetX;
      player.gridY = targetY;
      player.startX = data.x;
      player.startY = data.y;
      player.targetX = targetX;
      player.targetY = targetY;
      player.moving = false;
      player.moveProgress = 0;
      player.moveDuration = 0;
      store.setState({ game });
      return;
    }

    beginPlayerMove(player, player.x, player.y, targetX, targetY);
    store.setState({ game });
  }
}

function addBombFromServer(bombData) {
  const game = store.getState().game;
  const bomb = {
    id: bombData.id,
    x: bombData.x,
    y: bombData.y,
    ownerId: bombData.ownerId,
    range: bombData.range,
    placedAt: bombData.placedAt,
    explodeAt: bombData.placedAt + BOMB_TIMER_MS,
    passIds: [bombData.ownerId],
  };
  game.bombs.push(bomb);
  store.setState({ game });
}

function handleBombExplosion(data) {
  const game = store.getState().game;
  game.bombs = game.bombs.filter(b => b.id !== data.bombId);

  const destroyedSet = new Set(
    (data.destroyedBlocks || []).map((block) => `${block.x},${block.y}`)
  );
  
  // Apply block destruction from server
  if (data.destroyedBlocks) {
    data.destroyedBlocks.forEach(block => {
      if (isInside(block.x, block.y)) {
        game.grid[block.y][block.x] = 'floor';
      }
    });
  }
  
  // Add power-ups from server
  if (data.newPowerups) {
    data.newPowerups.forEach(powerup => {
      game.powerups.push(powerup);
    });
  }
  
  // Create flames for visual effect
  const now = store.getState().now;
  const centerFlame = {
    id: `f${flameCounter++}`,
    x: data.x,
    y: data.y,
    createdAt: now,
    expiresAt: now + FLAME_DURATION_MS,
  };
  game.flames.push(centerFlame);
  
  // Add directional flames
  [DIRS.up, DIRS.down, DIRS.left, DIRS.right].forEach(dir => {
    for (let i = 1; i <= data.range; i++) {
      const fx = data.x + dir.x * i;
      const fy = data.y + dir.y * i;
      if (!isInside(fx, fy)) break;
      const cell = game.grid[fy][fx];
      if (cell === 'wall') break;
      
      const flame = {
        id: `f${flameCounter++}`,
        x: fx,
        y: fy,
        createdAt: now,
        expiresAt: now + FLAME_DURATION_MS,
      };
      game.flames.push(flame);
      
      // In online mode the server tells us which blocks were destroyed.
      // We already turned them into floor above, so we must still treat them
      // as blockers for flame propagation to match local behavior.
      if (cell === 'block' || destroyedSet.has(`${fx},${fy}`)) {
        break;
      }
    }
  });
  
  store.setState({ game });
}

function addLocalPlayer() {
  const state = store.getState();
  const lobby = state.lobby;
  if (lobby.joined >= lobby.max) return;
  lobby.joined += 1;
  lobby.names.push(`Player ${lobby.joined}`);
  store.setState({ lobby });
}

function fillSlots() {
  const state = store.getState();
  const lobby = state.lobby;
  while (lobby.joined < lobby.target) {
    lobby.joined += 1;
    lobby.names.push(`Player ${lobby.joined}`);
  }
  store.setState({ lobby });
}

function updateNickname(value) {
  store.setState({ nicknameDraft: value });
}

function updateLocalPlayers(value) {
  const count = Math.max(MIN_PLAYERS, Math.min(MAX_PLAYERS, Number(value) || MIN_PLAYERS));
  store.setState({ localPlayers: count, lobby: { ...store.getState().lobby, target: count } });
}

function appendMessage(message) {
  const chat = store.getState().chat;
  chat.messages.push(message);
  if (chat.messages.length > 120) {
    chat.messages.shift();
  }
  store.setState({ chat });
}

function sendChat() {
  const state = store.getState();
  const text = state.chatDraft.trim();
  if (!text) return;
  if (gameSocket) {
    gameSocket.send(JSON.stringify({ type: 'chat', text }));
  }
  store.setState({ chatDraft: '' });
}

function connectChat() {
  // Chat is now handled by the game socket, so this is a no-op
  // The chat messages come through the gameSocket connection
  const chat = store.getState().chat;
  chat.connected = true;
  chat.status = 'connected';
  store.setState({ chat });
}
  store.setState({ chatDraft: '' });


function handleKey(event, isDown) {
  const target = event.target;
  if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) {
    return;
  }
  const state = store.getState();
  if (state.phase !== 'playing') return;
  const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
  const binding = KEY_BINDINGS[key];
  if (!binding) return;
  if (binding.prevent) event.preventDefault();
  const input = inputState[binding.player];
  if (!input) return;
  if (binding.action === 'bomb') {
    if (isDown && !input.bombHeld) {
      input.bombQueued = true;
      input.bombHeld = true;
    }
    if (!isDown) {
      input.bombHeld = false;
    }
    return;
  }
  input.held[binding.action] = isDown;
  if (isDown) {
    input.dir = binding.action;
  } else if (input.dir === binding.action) {
    const fallback = ['up', 'down', 'left', 'right'].find((dir) => input.held[dir]);
    input.dir = fallback || null;
  }
}

const windowHandlers = {
  keydown: (event) => handleKey(event, true),
  keyup: (event) => handleKey(event, false),
};

function viewMenu(state) {
  return h('div', { class: 'screen menu-screen' }, [
    h('div', { class: 'menu-header' }, [
      h('h2', {}, 'Choose Game Mode'),
      h('p', {}, 'Select how you want to play Bomberman'),
    ]),
    h('div', { class: 'menu-options' }, [
      h('div', { class: 'game-mode-card' }, [
        h('div', { class: 'card-icon' }, '🎮'),
        h('h3', {}, 'Local Multiplayer'),
        h('p', {}, 'Play with friends on the same computer. Up to 4 players can share the keyboard.'),
        h('ul', {}, [
          h('li', {}, '2-4 players on one device'),
          h('li', {}, 'Shared keyboard controls'),
          h('li', {}, 'Instant start'),
        ]),
        h('button', { on: { click: () => selectGameMode('local') } }, 'Play Local'),
      ]),
      h('div', { class: 'game-mode-card' }, [
        h('div', { class: 'card-icon' }, '🌐'),
        h('h3', {}, 'Online Multiplayer'),
        h('p', {}, 'Battle with players online. Join a lobby and wait for others to connect.'),
        h('ul', {}, [
          h('li', {}, '2-4 players online'),
          h('li', {}, 'Real-time synchronization'),
          h('li', {}, 'Chat with opponents'),
        ]),
        h('button', { on: { click: () => selectGameMode('online') } }, 'Play Online'),
      ]),
    ]),
  ]);
}

function viewLobby(state) {
  const isOnline = state.gameMode === 'online';
  
  return h('div', { class: 'screen' }, [
    h('h2', {}, isOnline ? 'Join Online Lobby' : 'Enter the arena'),
    h('p', {}, isOnline 
      ? 'Enter your nickname to join the online battle.'
      : 'Choose a nickname and number of local players to start.'
    ),
    h('div', { class: 'controls' }, [
      h('input', {
        type: 'text',
        placeholder: 'Nickname',
        value: state.nicknameDraft,
        on: { input: (event) => updateNickname(event.target.value) },
      }),
      !isOnline && h('input', {
        type: 'number',
        min: MIN_PLAYERS,
        max: MAX_PLAYERS,
        value: state.localPlayers,
        on: { input: (event) => updateLocalPlayers(event.target.value) },
      }),
      h('button', { on: { click: joinLobby } }, isOnline ? 'Join Online' : 'Join game'),
      h('button', { class: 'ghost', on: { click: goToMenu } }, 'Back to Menu'),
    ]),
  ]);
}

function renderLobbySlots(lobby) {
  const slots = Array.from({ length: MAX_PLAYERS }, (_, index) => {
    const filled = index < lobby.joined;
    return h(
      'div',
      { class: 'slot', key: `slot-${index}` },
      filled
        ? [
            h('strong', {}, lobby.names[index] || `Player ${index + 1}`),
            h('span', {}, 'Ready'),
          ]
        : [h('strong', {}, 'Open slot'), h('span', {}, 'Waiting')]
    );
  });
  return h('div', { class: 'lobby-grid' }, slots);
}

function viewWaiting(state) {
  const lobby = state.lobby;
  const isOnline = state.gameMode === 'online';
  
  // For online multiplayer, use Date.now() since server sends absolute timestamps
  // For local multiplayer, use state.now which is relative
  const currentTime = isOnline ? Date.now() : state.now;
  
  const joinLeft = lobby.joinDeadline
    ? Math.max(0, Math.ceil((lobby.joinDeadline - currentTime) / 1000))
    : 0;
  const countdownLeft = lobby.countdownEndsAt
    ? Math.max(0, Math.ceil((lobby.countdownEndsAt - currentTime) / 1000))
    : null;
  const status = countdownLeft
    ? `Match starts in ${countdownLeft}s`
    : lobby.joined >= MIN_PLAYERS
      ? `Waiting for more players (${joinLeft}s)`
      : 'Need at least 2 players to start';

  return h('div', { class: 'screen' }, [
    h('h2', {}, isOnline ? 'Online Lobby' : 'Waiting room'),
    h('div', { class: 'badge' }, `Players ${lobby.joined}/${lobby.max}`),
    h('p', {}, status),
    renderLobbySlots(lobby),
    !isOnline && h('div', { class: 'controls' }, [
      h(
        'button',
        {
          class: 'secondary',
          on: { click: addLocalPlayer },
          disabled: lobby.joined >= lobby.max,
        },
        'Add player'
      ),
      h(
        'button',
        {
          class: 'ghost',
          on: { click: fillSlots },
          disabled: lobby.joined >= lobby.target,
        },
        'Fill slots'
      ),
    ]),
  ]);
}

function renderGrid(game) {
  const cells = [];
  for (let y = 0; y < GRID_ROWS; y += 1) {
    for (let x = 0; x < GRID_COLS; x += 1) {
      const type = (game.grid[y] && game.grid[y][x]) || 'floor';
      cells.push(
        h('div', {
          class: `cell ${type}`,
          key: `cell-${x}-${y}`,
        })
      );
    }
  }
  return h('div', { class: 'grid' }, cells);
}

function renderEntities(game, now) {
  const entities = [];
  game.powerups.forEach((powerup) => {
    entities.push(
      h('div', {
        class: 'entity powerup',
        'data-type': powerup.type,
        key: powerup.id,
        style: {
          transform: `translate3d(calc(var(--tile) * ${powerup.x}), calc(var(--tile) * ${powerup.y}), 0)`,
        },
      })
    );
  });
  game.bombs.forEach((bomb) => {
    entities.push(
      h('div', {
        class: 'entity bomb',
        key: bomb.id,
        style: {
          transform: `translate3d(calc(var(--tile) * ${bomb.x}), calc(var(--tile) * ${bomb.y}), 0)`,
        },
      })
    );
  });
  game.flames.forEach((flame) => {
    entities.push(
      h('div', {
        class: 'entity flame',
        key: flame.id,
        style: {
          transform: `translate3d(calc(var(--tile) * ${flame.x}), calc(var(--tile) * ${flame.y}), 0)`,
        },
      })
    );
  });
  game.players.forEach((player) => {
    if (!player.alive) return;
    const hit = now < player.invulnerableUntil;
    entities.push(
      h('div', {
        class: `entity player player--${player.color}${hit ? ' is-hit' : ''}`,
        key: player.id,
        style: {
          transform: `translate3d(calc(var(--tile) * ${player.x}), calc(var(--tile) * ${player.y}), 0)`,
        },
      })
    );
  });
  return h('div', { class: 'entities' }, entities);
}

function renderHud(state) {
  const game = state.game;
  return h('div', { class: 'hud' }, [
    h('div', { class: 'stats' }, [
      h('div', { class: 'pill' }, `FPS ${state.fps}`),
      h('div', { class: 'pill' }, `Bombs ${game.bombs.length}`),
      h('div', { class: 'pill' }, `Powerups ${game.powerups.length}`),
    ]),
    h('div', { class: 'stats' }, [
      ...game.players.map((player) => {
        const total = Math.max(STARTING_LIVES, player.lives);
        const hearts = Array.from({ length: total }, (_, index) =>
          h('span', {
            class: `heart${index < player.lives ? '' : ' empty'}`,
            key: `heart-${player.id}-${index}`,
          })
        );
        return h('div', { class: 'pill', key: `hud-${player.id}` }, [
          h('span', { class: 'player-name' }, player.name),
          h('div', { class: 'hearts' }, hearts),
          h('div', { class: 'boosts' }, [
            h('span', { class: 'boost' }, `B${player.bombsMax}`),
            h('span', { class: 'boost' }, `F${player.flameRange}`),
          ]),
        ]);
      }),
    ]),
  ]);
}

function renderChat(state) {
  return h('div', { class: 'chat' }, [
    h('div', { class: 'chat-header' }, [
      h('strong', {}, 'Team chat'),
      h(
        'span',
        { class: 'badge' },
        state.chat.connected ? 'Connected' : 'Offline'
      ),
    ]),
    h(
      'div',
      { class: 'chat-log' },
      state.chat.messages.map((message) =>
        h(
          'div',
          { class: 'message', key: message.id },
          [h('strong', {}, message.name), h('span', {}, message.text)]
        )
      )
    ),
    h('div', { class: 'chat-input' }, [
      h('input', {
        type: 'text',
        placeholder: 'Type a message',
        value: state.chatDraft,
        on: {
          input: (event) => store.setState({ chatDraft: event.target.value }),
          keydown: (event) => {
            if (event.key === 'Enter') sendChat();
          },
        },
      }),
      h('button', { on: { click: sendChat } }, 'Send'),
    ]),
  ]);
}

function renderKeymap() {
  return h('div', { class: 'keymap' }, [
    h('div', {}, [
      h('strong', {}, 'Player 1'),
      h('span', {}, 'Move: Arrows | Bomb: Space'),
    ]),
    h('div', {}, [
      h('strong', {}, 'Player 2'),
      h('span', {}, 'Move: WASD | Bomb: E'),
    ]),
    h('div', {}, [
      h('strong', {}, 'Player 3'),
      h('span', {}, 'Move: IJKL | Bomb: O'),
    ]),
    h('div', {}, [
      h('strong', {}, 'Player 4'),
      h('span', {}, 'Move: TGFH | Bomb: R'),
    ]),
  ]);
}

function renderGameLayout(state) {
  const game = state.game;
  return h('div', { class: 'game-shell' }, [
    h('div', {}, [
      h(
        'div',
        {
          class: 'board',
          style: `--cols: ${GRID_COLS}; --rows: ${GRID_ROWS};`,
        },
        [renderGrid(game), renderEntities(game, state.now)]
      ),
      renderKeymap(),
    ]),
    renderChat(state),
  ]);
}

function viewGame(state) {
  return h('div', { class: 'screen' }, [renderHud(state), renderGameLayout(state)]);
}

function viewGameOver(state) {
  const winner = state.game.winner;
  const isOnline = state.gameMode === 'online';
  
  return h('div', { class: 'screen' }, [
    h('h2', {}, 'Round over'),
    h(
      'div',
      { class: 'banner' },
      winner ? `${winner.name} wins the arena!` : 'No winners this time.'
    ),
    h('div', { class: 'controls' }, [
      !isOnline && h('button', { on: { click: startMatch } }, 'Rematch'),
      h('button', { class: 'ghost', on: { click: goToMenu } }, 'Back to Menu'),
    ]),
    renderHud(state),
    renderGameLayout(state),
  ]);
}

function viewNotFound(state) {
  return h('div', { class: 'screen error-screen' }, [
    h('div', { class: 'error-code' }, '404'),
    h('h2', {}, 'Arena not found'),
    h(
      'p',
      {},
      `The route ${state.route || '/'} does not exist in Bomberman DOM.`
    ),
    h('div', { class: 'banner error-banner' }, [
      h('strong', {}, 'What to do next'),
      h('span', {}, 'Head back to the menu and launch a local or online match.'),
    ]),
    h('div', { class: 'controls' }, [
      h(
        'a',
        {
          href: '/',
          class: 'button-link',
        },
        'Back to Menu'
      ),
      h(
        'a',
        {
          href: '/online/lobby',
          class: 'button-link secondary',
        },
        'Open Lobby'
      ),
    ]),
  ]);
}

function viewReconnecting(state) {
  const hasSession =
    Boolean(sessionStorage.getItem('bomberman_playerId')) &&
    Boolean(sessionStorage.getItem('bomberman_nickname'));
  return h('div', { class: 'screen' }, [
    h('h2', {}, hasSession ? 'Reconnecting…' : 'Match not ready'),
    h(
      'p',
      {},
      hasSession
        ? 'Restoring the match state. This should only take a moment.'
        : 'There is no active match to restore. Head back to the menu to start one.'
    ),
    h('div', { class: 'controls' }, [
      h(
        'a',
        {
          href: '/',
          class: 'button-link',
        },
        'Back to Menu'
      ),
    ]),
  ]);
}

function view(state) {
  const route = state.route;
  const phase = state.phase;
  const hasKnownRoute = KNOWN_ROUTES.has(route);
  let screen = null;

  if (!hasKnownRoute) {
    screen = viewNotFound(state);
  } else if (route === '/') {
    screen = viewMenu(state);
  } else if (route === '/local/lobby' || route === '/online/lobby') {
    screen = viewLobby(state);
  } else if (route === '/local/waiting' || route === '/online/waiting') {
    screen = viewWaiting(state);
  } else if (route === '/local/play' || route === '/online/play') {
    if (state.phase === 'gameover' || state.game.over) {
      screen = viewGameOver(state);
    } else {
    const gridReady =
      Array.isArray(state.game.grid) &&
      state.game.grid.length === GRID_ROWS &&
      Array.isArray(state.game.grid[0]) &&
      state.game.grid[0].length === GRID_COLS;
    const playersReady = Array.isArray(state.game.players) && state.game.players.length > 0;
    screen = gridReady && playersReady ? viewGame(state) : viewReconnecting(state);
    }
  } else if (route === '/local/game-over' || route === '/online/game-over') {
    screen = viewGameOver(state);
  } else if (phase === 'menu') {
    screen = viewMenu(state);
  } else if (phase === 'lobby') {
    screen = viewLobby(state);
  } else if (phase === 'waiting' || phase === 'countdown') {
    screen = viewWaiting(state);
  } else if (phase === 'playing') {
    screen = viewGame(state);
  } else if (phase === 'gameover') {
    screen = viewGameOver(state);
  } else {
    screen = viewMenu(state);
  }
  
  return h(
    'div',
    {
      class: 'app',
      onWindow: windowHandlers,
    },
    [
      h('div', { class: 'brand' }, [
        h('h1', {}, 'Bomberman DOM'),
        h('span', {}, 'Mini-framework powered arena'),
      ]),
      screen,
    ]
  );
}

const loop = createLoop({
  onTick: (dt, now) => {
    store.setState({ now });
    const state = store.getState();
    if (state.phase === 'waiting' || state.phase === 'countdown') {
      updateLobby(state, now);
    }
    if (state.phase === 'playing') {
      updateGame(state, dt, now);
    }
  },
  onFps: (fps) => store.setState({ fps }),
});

const app = createApp({
  root: document.getElementById('app'),
  view,
  store,
});

const router = createRouter(
  {
    '/': 'menu',
    '/local/lobby': 'lobby',
    '/local/waiting': 'waiting',
    '/local/play': 'playing',
    '/local/game-over': 'gameover',
    '/online/lobby': 'lobby',
    '/online/waiting': 'waiting',
    '/online/play': 'playing',
    '/online/game-over': 'gameover',
  },
  (match) => {
    const path = match.path;
    const nextGameMode = path.startsWith('/online/')
      ? 'online'
      : path.startsWith('/local/')
        ? 'local'
        : null;

    const nextPhase = match.value || (path === '/' ? 'menu' : null);

    store.batch(() => {
      store.setState({ route: path });
      if (nextGameMode !== null) {
        store.setState({ gameMode: nextGameMode });
      } else if (path === '/') {
        store.setState({ gameMode: null });
      }
      if (nextPhase) {
        store.setState({ phase: nextPhase });
      }
    });
  }
);

// Make router globally accessible
window.router = router;

app.start();
loop.start();
router.start();

// Check for existing session and attempt reconnection
const storedPlayerId = sessionStorage.getItem('bomberman_playerId');
const storedNickname = sessionStorage.getItem('bomberman_nickname');

if (storedPlayerId && storedNickname) {
  console.log('Found existing session, attempting to reconnect...');
  store.batch(() => {
    store.setState({
      route: '/online/waiting',
      phase: 'waiting',
      gameMode: 'online',
      nickname: storedNickname,
      lobby: {
        joined: 1,
        target: 2,
        max: MAX_PLAYERS,
        names: [storedNickname],
        joinDeadline: null,
        countdownEndsAt: null,
      },
    });
  });
  if (window.router) {
    window.router.navigate('/online/waiting');
  }
  connectToServer(storedNickname);
} else {
  const currentRoute = store.getState().route;
  const disallowRefreshRoutes = new Set([
    '/online/waiting',
    '/online/play',
    '/online/game-over',
    '/local/waiting',
    '/local/play',
    '/local/game-over',
  ]);
  if (disallowRefreshRoutes.has(currentRoute) && window.router) {
    window.router.navigate('/');
  }
}
