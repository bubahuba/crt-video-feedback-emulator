# CRT video feedback emulator

Browser-based analog **video feedback** loop (camera → monitor) using WebGL2: zoom, tilt, pan, selectable view color modes.

**Shader:** [CRT_Video_Feedback.fs](public/CRT_Video_Feedback.fs) (ISF) 

## Develop

```bash
npm install
npm run dev
```

## Install (PWA)

After deploy or `npm run preview`, use **Add to Home Screen** (iOS) or **Install app** (Chrome/Android). The app runs offline after the first visit.

## Deploy (Cloudflare Workers)

```bash
npm run deploy
```

## Controls

| Input | Action |
|--------|--------|
| Wheel / pinch | Zoom (focal length) |
| Drag ↔ | Tilt |
| Drag ↕ | Cycle view color mode |
| Tap / arrows | Pan |
| `C` | Cycle view color mode |
| `0` / `R` | Level camera |
| `I` | Toggle info panel (on by default; **hold** on canvas on mobile) |

![CRT video feedback emulator](public/icon-512.png)