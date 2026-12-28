# audiostreamlogger frontend

The web UI: a player with waveform for the recorded hours, plus the admin screens
under `/settings`. All UI text is Dutch/English as in the app itself; this README is
English like the rest of the docs.

## Stack

React 19, Vite 8, TypeScript 7, Mantine 9, wavesurfer.js 8 (with the Regions
plugin) and Vitest 5. Exact pins live in `package.json`.

## Run

The host has no Node, so run these in a Node container or locally if you have Node:

```sh
npm ci
npm run dev                 # Vite dev server (http://localhost:5173)
npm run build               # tsc -b && vite build
npm run test -- --run       # Vitest, single run
```

The app expects `/api`, `/auth`, `/util`, `/audio` and `/video` on the same origin, so in production it
is served by the bundled nginx (`Dockerfile.frontend`), which proxies to the api.

## More

- Architecture: [`docs/ARCHITECTURE.md`](../../docs/ARCHITECTURE.md)
- Tests and CI: [`docs/TESTING.md`](../../docs/TESTING.md)
