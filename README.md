# Bomberman DOM

## Overview

Bomberman DOM is a two-to-four-player arena game rendered with regular DOM elements. It supports shared-keyboard local matches and real-time online matches through a Node.js HTTP and WebSocket server. The browser application is built on the custom framework included in `src/` rather than Canvas, WebGL, or a third-party UI library.

This repository is a portfolio mirror of the completed Reboot01 team project and preserves the original contributor history.

## Implemented Features

- Local multiplayer for two to four players on one keyboard
- Online lobbies for two to four browser clients
- Server-synchronized player movement, bomb placement, explosions, destroyed blocks, and powerups
- Lobby join window, match countdown, reconnect support, and disconnect timeout handling
- In-game chat for online matches over the game WebSocket connection
- Seeded 17-by-15 arenas with fixed walls, safe spawn areas, and randomized destructible blocks
- Bomb chain reactions, temporary flames, player lives, and winner detection
- Bomb-capacity, flame-range, movement-speed, and extra-life powerups
- History-based routes for menus, lobbies, waiting rooms, matches, and game-over screens
- State-driven DOM rendering and a `requestAnimationFrame` game loop with FPS reporting
- Bundled sprite assets and responsive game UI

## Stack

- JavaScript ES modules in the browser
- Node.js CommonJS server using only built-in modules
- Custom virtual DOM, store, router, animation-loop, and WebSocket helpers in `src/mini/`
- HTML and CSS
- HTTP and WebSocket protocols

There is no `package.json` and no dependency installation step.

## Architecture and Project Structure

```text
.
|-- app/
|   |-- actions.js       # Navigation, lobby actions, and session restoration
|   |-- app.js           # Browser entry point, router, renderer, and game loop
|   |-- chat.js          # Chat state and message actions
|   |-- constants.js     # Client game rules, routes, and key bindings
|   |-- gameplay.js      # Local simulation and shared movement/explosion logic
|   |-- input.js         # Keyboard state
|   |-- online.js        # WebSocket protocol and online state synchronization
|   |-- runtime.js       # Mutable socket, input, RNG, and ID state
|   |-- store.js         # Application state
|   `-- views.js         # Menus, lobby, board, HUD, chat, and result views
|-- assets/              # Player, arena, bomb, explosion, and powerup sprites
|-- server/
|   |-- constants.js     # Server rules, port, routes, and timings
|   |-- game.js          # Server-side lobby and online match handlers
|   |-- http.js          # Static files, SPA routes, redirects, and 404 page
|   |-- server.js        # Server entry point
|   |-- state.js         # In-memory clients, lobby, and game state
|   `-- ws.js            # WebSocket handshake and frame processing
|-- src/mini/            # Custom browser framework implementation
|-- index.html           # Browser entry point
`-- styles.css           # Layout, arena, entities, and interface styles
```

Local matches are simulated entirely in the browser. Online matches keep lobby and arena state in server memory; clients send player actions and apply broadcast updates. Online state is not persisted across server restarts.

## Prerequisites

- Node.js capable of running CommonJS modules and the standard `http`, `fs`, `path`, and `crypto` modules
- A modern browser with ES module and WebSocket support

## Setup and Run

No packages need to be installed. From the repository root, run:

```bash
node server/server.js
```

Open `http://localhost:8081`.

For an online match, open the URL in two to four browser windows or on multiple devices that can reach the server. Each participant selects Online Multiplayer and enters a nickname. Local Multiplayer runs multiple players in one browser using the shared keyboard controls below.

## Configuration

The server reads one optional environment variable:

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `8081` | HTTP and WebSocket listening port |

The online browser client explicitly connects to WebSocket port `8081`. Keep the server on `8081` for online play unless the client connection code is updated as well.

The online lobby starts a 20-second join window after the second player arrives, followed by a 10-second countdown. A full four-player lobby advances directly to the countdown. A disconnected player has 30 seconds to reconnect before the match ends.

No database or persistent server-side configuration is used. Browser session identifiers are kept in `sessionStorage` to support reconnecting to an active match.

## Usage

### Local Mode

1. Select **Local Multiplayer**.
2. Enter a nickname and choose two to four players.
3. Join the waiting room and add or fill the remaining local slots.
4. Use the assigned controls when the match begins.

### Online Mode

1. Start the Node.js server and share its reachable URL with the other players.
2. Each player selects **Online Multiplayer**, enters a nickname, and joins the lobby.
3. Wait for at least two players and the lobby timers to complete.
4. Use Player 1 controls in each browser. Chat is available alongside the match.

### Controls

| Player | Move | Place bomb |
| --- | --- | --- |
| Player 1 | Arrow keys | Space |
| Player 2 | `W`, `A`, `S`, `D` | `E` |
| Player 3 | `I`, `J`, `K`, `L` | `O` |
| Player 4 | `T`, `F`, `G`, `H` | `R` |

Only Player 1 controls are used by an online client. Players can move after the match starts, place bombs on their current tile, collect revealed powerups, and win by being the last surviving player.
