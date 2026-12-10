# Fiber hold-invoice spike results (Task 1)

Status: IN PROGRESS. Steps 1-3 done, Steps 4-8 PENDING (need testnet funds from a human, and a Cloudflare Tunnel). Verdict: **PENDING**.

## Versions
- fnn: `Fiber v0.11.0-rc2 (b6f722f 2026-12-02)`, equal to the newest GitHub release tag `v0.11.0-rc2`. Binary `fnn_v0.11.0-rc2-x86_64-linux-portable`, in `~/.local/share/mucelent/bin/` (not in repo).
- `@nervosnetwork/fiber-js` 0.11.0-rc2 (pinned exact), vite 8, Playwright chromium for the headless check.

## Step status
| Step | Status |
|---|---|
| 1 fnn download and version check | PASS |
| 2 provider-a / provider-b configured, running, `node_info` answers | PASS (funding PENDING, needs a human at the Pudge faucet) |
| 3 browser spike page | PASS for start + address + reload-persistence (headless Chromium); funding PENDING |
| 4 open 500 CKB channel browser -> provider-a | PENDING |
| 5 hold-invoice round trip (pay, Received, settle, browser sees preimage) | PENDING |
| 6 cancel path + provider restart while Received | PENDING |
| 7 Cloudflare Tunnel `wss://` reachability | PENDING |
| 8 verdict GO / NO-GO | PENDING |

## Nodes (testnet)
| | provider-a | provider-b |
|---|---|---|
| P2P tcp / ws port | 8240 (`/ip4/…/tcp/8240` and `/ip4/…/tcp/8240/ws`, same port) | 8241 (same) |
| RPC | 127.0.0.1:8250 | 127.0.0.1:8251 |
| peer id | `Qmd2hMcQdjVPRgvaRkZ9Uvk2C8woD7G4mzV5cw8qhdbPrw` | `QmVoapQQKW61cV55v58JbGV5iv1FXr7z3T1bifozLWw5SZ` |
| pubkey | `0266c510efde4a6aff3dc2a018b995ee501584b924caa519ef9a867f796fb879f2` | `03d49ff2f3e8162aa69cf53ea00042db8dd680b330a8cf02f389e00b95c990be53` |
| CKB funding address | `ckt1qzda0cr08m85hc8jlnfp3zer7xulejywt49kt2rr0vthywaa50xwsq29xwy70hw2p79nmh5j5mn8xjyna7g2nxq0tplw6` | `ckt1qzda0cr08m85hc8jlnfp3zer7xulejywt49kt2rr0vthywaa50xwsqwgruvpnkr6snsyykdzwc7rn78k32kgclc4ur8dd` |
| ws multiaddr (local) | `/ip4/127.0.0.1/tcp/8240/ws/p2p/Qmd2hMcQdjVPRgvaRkZ9Uvk2C8woD7G4mzV5cw8qhdbPrw` | `/ip4/127.0.0.1/tcp/8241/ws/p2p/QmVoapQQKW61cV55v58JbGV5iv1FXr7z3T1bifozLWw5SZ` |

Data dirs `~/.local/share/mucelent/fnn/provider-{a,b}` (key, password file, store, `log/fnn.log`); not in the repo.
Start: `ops/fnn/run.sh provider-a` (and `provider-b`). Fund each with >= 300 CKB (a channel from the browser makes the provider contribute 61 CKB, plus fees).

### Config facts (fnn v0.11.0-rc2 source, `nervosnetwork/fiber` tag)
- WebSocket: no separate option. `fiber.reuse_port_for_websocket` (default true, `crates/fiber-lib/src/fiber/network.rs` ~L10625) adds a `/ws` listener on every tcp `listening_addr`. Log confirms `…/tcp/8240/ws/p2p/<id>`.
- Browser reachability over TLS needs a proxy that turns `wss://` into the ws port: `docs/fiber-node-wss.md`.
- Auto-accept: `fiber.open_channel_auto_accept_min_ckb_funding_amount` (min peer funding to auto-accept) and `fiber.auto_accept_channel_ckb_funding_amount` (what we contribute; 0 disables auto-accept). Set to 100 CKB and 61 CKB. `node_info` echoes both.
- Wallet key: `<base_dir>/ckb/key` plain hex (migrated to encrypted on start), password in env `FIBER_SECRET_KEY_PASSWORD`; the fiber identity key `fiber/sk` is auto-generated.

## Browser page
`scripts/spike/` (`npm install`, then `npx vite`, serve at http://127.0.0.1:5190). It needs cross-origin isolation (COOP `same-origin` + COEP `require-corp`, set in `vite.config.ts`) because fiber-js allocates `SharedArrayBuffer`s (two 50 MiB buffers) and runs two workers (fiber + IndexedDB). Node starts in about 1.5 s. Keys live in localStorage (`spike.fiberKey`, `spike.ckbKey`); IndexedDB prefix `/mucelent-spike`. Pitfall: the fiber-js README parses the config with yaml `schema: "failsafe"`, which cannot stringify booleans (`setIn(..., false)` throws "Tag not resolved for Boolean value"), while the core schema turns `0x00…545950455f4944` into a number and the wasm panics. Fix used: failsafe plus text replace of `announce_listening_addr`.
Browser CKB address is per browser profile (keys are in that profile). Open the page in your own browser to get the address to fund.

## Commands for Steps 4-6 (after funding)
```bash
# terminal 1: spike page
cd scripts/spike && npm install && npx vite          # http://127.0.0.1:5190
# step 4: in the page, peer = /ip4/127.0.0.1/tcp/8240/ws/p2p/Qmd2hMcQdjVPRgvaRkZ9Uvk2C8woD7G4mzV5cw8qhdbPrw, 500 CKB, "open channel"; then "list channels" until ChannelReady; note the time
# step 5
uv run --with httpx scripts/spike/provider.py invoice provider-a 20     # prints payment_hash on stderr, and the invoice string
# paste invoice into page, "pay invoice"
uv run --with httpx scripts/spike/provider.py status provider-a <hash>    # repeat until Received
uv run --with httpx scripts/spike/provider.py settle provider-a <hash>
# page: paste hash, "get_payment" -> expect status Success and payment_preimage == K (K in scripts/spike/.spike-secrets.json); save the JSON to web/src/fiber/__fixtures__/
# step 6
uv run --with httpx scripts/spike/provider.py invoice provider-a 20      # pay, then:
uv run --with httpx scripts/spike/provider.py cancel provider-a <hash>   # browser payment should go Failed, balance restored
# third invoice: pay it until Received, then restart:
kill $(cat ~/.local/share/mucelent/fnn/provider-a/fnn.pid); ops/fnn/run.sh provider-a
# check status is still Received, then settle
```

## Fixtures captured so far (`provider/tests/fixtures/fnn/`)
`node_info-testnet.json`, `new_invoice-hold.json`, `get_invoice-Open.json`, `cancel_invoice-Cancelled.json`. Still to capture: `get_invoice-Received`, `get_invoice-Paid`, `settle_invoice-ok`.
