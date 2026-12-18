# CRT video feedback emulator

Browser-based analog **video feedback** loop (camera → monitor) using WebGL2: zoom, tilt, pan, optional B/W view overlay.

**Shader:** [CRT_Video_Feedback.fs](public/CRT_Video_Feedback.fs) (ISF) 

## Develop

```bash
npm install
npm run dev
```

## Deploy (Cloudflare Workers)

```bash
npm run deploy
```

## Controls

| Input | Action |
|--------|--------|
| Wheel / pinch | Zoom (focal length) |
| Drag | Tilt |
| Tap / arrows | Pan |
| `C` | B/W display overlay |
| `0` / `R` | Level camera |
| `I` | Toggle stats overlay |

![CRT video feedback emulator](public/icon-512.png)