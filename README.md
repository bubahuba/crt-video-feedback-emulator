# CRT video feedback emulator

Browser-based analog **video feedback** loop (camera → monitor) using WebGL2: zoom, tilt, pan, optional B/W view overlay.

## Develop

```bash
npm install
npm run dev
```

## Deploy (Cloudflare Workers + static assets)

```bash
npm run deploy
```

Serves the built app from the Worker at **https://feedback.rgb.sk** (requires `wrangler` login and the `rgb.sk` zone on your Cloudflare account).

## Controls

| Input | Action |
|--------|--------|
| Wheel | Zoom (focal length) |
| Drag | Tilt |
| Tap / arrows | Pan |
| `C` | B/W display overlay |
| `0` / `R` | Level camera |
| `I` | Toggle stats overlay |