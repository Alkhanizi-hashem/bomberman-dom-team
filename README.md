# Bomberman DOM

Bomberman-style arena built with the mini-framework. No canvas, just DOM + requestAnimationFrame.

## Run locally

From the project root:

```bash
# Optional chat server
node server/server.js

# Static file server for the client
python3 -m http.server 8080
```

Open `http://localhost:8080` in a browser.

The chat connects to `ws://localhost:8081` by default.

## Sprites

Save the provided pixel art images into `bomberman-dom/assets` with these names:

- `bomb.png` (small bomb used in game)
- `bomb-power.png` (bomb powerup)
- `explosion.png` (explosion sprite)
- `flame.png` (flame powerup)
- `speed.png` (speed powerup)
- `heart.png` (extra life powerup)
- `player.png` (blue player)
- `player2.png` (green player)
- `player3.png` (red player)
- `player4.png` (yellow player)
- `floor.png` (hard block)
- `block.png` (soft block)

## Controls

- Player 1: Arrows + Space
- Player 2: WASD + E
- Player 3: IJKL + O
- Player 4: TGFH + R

## Notes

- 60 FPS game loop via `requestAnimationFrame` and the framework loop helper.
- Fixed map with static walls and random destructible blocks.
- Powerups: bombs, flames, speed, hearts.
