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

Serves the built app from the Worker at **https://feedback.rgb.sk**.

1. Log in once: `npx wrangler login` (zone **rgb.sk** must be on your Cloudflare account).
2. Deploy: `npm run deploy`

Or add GitHub Actions secrets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` — pushes to `main` run [`.github/workflows/deploy.yml`](.github/workflows/deploy.yml).

## Controls

| Input | Action |
|--------|--------|
| Wheel | Zoom (focal length) |
| Drag | Tilt |
| Tap / arrows | Pan |
| `C` | B/W display overlay |
| `0` / `R` | Level camera |
| `I` | Toggle stats overlay |