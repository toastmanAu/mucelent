# Mucelent site backend

Hosts the web app (`../web/dist`, built in Task 12), lists GPU providers, and gives a new
listener's in-browser Fiber node a one-time **testnet** top-up of 1,000 CKB.

```bash
cd site
npm install
FAUCET_PRIVKEY=0x… npm start     # refuses to start without it
npm test && npx tsc --noEmit
```

## Environment

| Variable | Default | Meaning |
|---|---|---|
| `FAUCET_PRIVKEY` | (required) | Testnet faucet key. Environment only; never commit it, never log it. |
| `PORT` / `HOST` | `8480` / `127.0.0.1` | Listen address. cloudflared connects on localhost. |
| `CKB_RPC_URL` | CCC public testnet | Use only this node (no public fallbacks). |
| `LIMITS_DB` | `site/data/limits.sqlite` | Top-up limit store. |
| `WEB_DIST` | `../web/dist` | Static web app. Missing: non-API paths return 404. |
| `PROVIDERS_FILE` | `site/providers.json` | Provider base URLs. |

## API

- `GET /api/providers` → `[{...info, url, online: true}]` or `{url, online: false}` per provider.
  Each `/info` is fetched concurrently with a 2 s timeout; the list is cached for 5 s.
- `POST /api/topup {address, nodePubkey}` → `{txHash}`. `address` must be a testnet `ckt1…`
  address; `nodePubkey` a 33-byte compressed secp256k1 key in hex. Limits: one top-up per
  node pubkey ever, three per client IP (IPv6: per /64) per rolling 24 h; over the limit is
  `429 {reason, faucetUrl: "https://faucet.nervos.org"}`. Bodies over 2 KB get 413.
  `503 faucet_unavailable` means nothing was sent and the limit was released; `502
  topup_uncertain` means the send may have reached the node, so the limit is kept.

Every response carries `Cross-Origin-Opener-Policy: same-origin` and
`Cross-Origin-Embedder-Policy: require-corp` (fiber-js needs SharedArrayBuffer).
`CF-Connecting-IP` is trusted only from a loopback peer (the local cloudflared).

## Providers

`providers.json` is seeded with two local placeholders, `http://127.0.0.1:8500` and
`http://127.0.0.1:8501`. **The real provider URLs are set in Task 17.**
