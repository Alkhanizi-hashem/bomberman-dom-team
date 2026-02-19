import { createApp, createLoop, createSocket, createStore, h } from '../src/mini.js';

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
const PLAYER_SPAWNS = [
  { x: 1, y: 1 },
  { x: GRID_COLS - 2, y: GRID_ROWS - 2 },
  { x: 1, y: GRID_ROWS - 2 },
  { x: GRID_COLS - 2, y: 1 },
];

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
  phase: 'lobby',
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
  player.moving = true;
  player.startX = player.gridX;
  player.startY = player.gridY;
  player.targetX = nextX;
  player.targetY = nextY;
  player.moveProgress = 0;
  player.moveDuration = 1 / player.speed;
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
  updatePowerups(game);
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

function joinLobby() {
  const state = store.getState();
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
  connectChat();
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

function connectChat() {
  if (chatSocket) return;
  const host = window.location.hostname || 'localhost';
  const protocol = window.location.protocol === 'https:' ? 'wss' : 'ws';
  const url = `${protocol}://${host}:8081`;
  chatSocket = createSocket(url, {
    open: () => {
      const chat = store.getState().chat;
      chat.connected = true;
      chat.status = 'connected';
      store.setState({ chat });
      const name = store.getState().nickname || 'Player 1';
      chatSocket.send(JSON.stringify({ type: 'join', name }));
    },
    close: () => {
      const chat = store.getState().chat;
      chat.connected = false;
      chat.status = 'offline';
      store.setState({ chat });
      chatSocket = null;
    },
    error: () => {
      const chat = store.getState().chat;
      chat.connected = false;
      chat.status = 'offline';
      store.setState({ chat });
      chatSocket = null;
    },
    message: (event) => {
      try {
        const payload = JSON.parse(event.data);
        if (payload.type === 'chat') {
          appendMessage({
            id: `m${Date.now()}${Math.random()}`,
            name: payload.name,
            text: payload.text,
          });
          return;
        }
        if (payload.type === 'system') {
          appendMessage({
            id: `s${Date.now()}${Math.random()}`,
            name: 'system',
            text: payload.text,
          });
          return;
        }
      } catch (err) {
        appendMessage({
          id: `m${Date.now()}${Math.random()}`,
          name: 'server',
          text: event.data,
        });
      }
    },
  });
}

function sendChat() {
  const state = store.getState();
  const text = state.chatDraft.trim();
  if (!text) return;
  const name = state.nickname || 'Player 1';
  appendMessage({ id: `l${Date.now()}${Math.random()}`, name, text });
  if (chatSocket) {
    chatSocket.send(JSON.stringify({ type: 'chat', name, text }));
  }
  store.setState({ chatDraft: '' });
}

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

function viewLobby(state) {
  return h('div', { class: 'screen' }, [
    h('h2', {}, 'Enter the arena'),
    h('p', {}, 'Choose a nickname and number of local players to start.'),
    h('div', { class: 'controls' }, [
      h('input', {
        type: 'text',
        placeholder: 'Nickname',
        value: state.nicknameDraft,
        on: { input: (event) => updateNickname(event.target.value) },
      }),
      h('input', {
        type: 'number',
        min: MIN_PLAYERS,
        max: MAX_PLAYERS,
        value: state.localPlayers,
        on: { input: (event) => updateLocalPlayers(event.target.value) },
      }),
      h('button', { on: { click: joinLobby } }, 'Join game'),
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
  const joinLeft = lobby.joinDeadline
    ? Math.max(0, Math.ceil((lobby.joinDeadline - state.now) / 1000))
    : 0;
  const countdownLeft = lobby.countdownEndsAt
    ? Math.max(0, Math.ceil((lobby.countdownEndsAt - state.now) / 1000))
    : null;
  const status = countdownLeft
    ? `Match starts in ${countdownLeft}s`
    : lobby.joined >= MIN_PLAYERS
      ? `Waiting for more players (${joinLeft}s)`
      : 'Need at least 2 players to start';

  return h('div', { class: 'screen' }, [
    h('h2', {}, 'Waiting room'),
    h('div', { class: 'badge' }, `Players ${lobby.joined}/${lobby.max}`),
    h('p', {}, status),
    renderLobbySlots(lobby),
    h('div', { class: 'controls' }, [
      h(
        'button',
        {
          class: 'secondary',
          on: { click: addLocalPlayer },
          disabled: lobby.joined >= lobby.max,
        },
        'Add local player'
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
      const type = game.grid[y][x];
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
  return h('div', { class: 'screen' }, [
    h('h2', {}, 'Round over'),
    h(
      'div',
      { class: 'banner' },
      winner ? `${winner.name} wins the arena!` : 'No winners this time.'
    ),
    h('div', { class: 'controls' }, [
      h('button', { on: { click: startMatch } }, 'Rematch'),
      h('button', { class: 'ghost', on: { click: resetLobby } }, 'Back to lobby'),
    ]),
    renderHud(state),
    renderGameLayout(state),
  ]);
}

function view(state) {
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
      state.phase === 'lobby' && viewLobby(state),
      (state.phase === 'waiting' || state.phase === 'countdown') && viewWaiting(state),
      state.phase === 'playing' && viewGame(state),
      state.phase === 'gameover' && viewGameOver(state),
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

app.start();
loop.start();
