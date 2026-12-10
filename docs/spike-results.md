# Fiber hold-invoice spike results (Task 1)

Status: COMPLETE. Verdict: **GO**.

## Versions
- fnn: `Fiber v0.11.0-rc2 (b6f722f 2026-12-02)`, equal to the newest GitHub release tag `v0.11.0-rc2`. Binary `fnn_v0.11.0-rc2-x86_64-linux-portable`, in `~/.local/share/mucelent/bin/` (not in repo).
- `@nervosnetwork/fiber-js` 0.11.0-rc2 (pinned exact), vite 8, Playwright chromium for the headless check.

## Step status
| Step | Status |
|---|---|
| 1 fnn download and version check | PASS |
| 2 provider-a ## Step status
| Step | Result | Notes |
|---|---|---|
| 1 fnn download and version check | PASS | v0.11.0-rc2 equals newest release tag |
| 2 provider-a / provider-b up, `node_info` answers, funded | PASS | each funded with 100,000 CKB from the faucet |
| 3 browser spike page | PASS | node starts in about 1.4 s, prints the CKB address, keeps identity across reload (keys in localStorage) |
| 4 500 CKB channel browser -> provider-a (local `ws`) | PASS | ChannelReady 58 s after open (NegotiatingFunding 0 s, CollaboratingFundingTx 8 s, AwaitingTxSignatures 16 s, ChannelReady 58 s). Channel `0x35fa2957df2155989934dc45bc4bfbdb7eb817522a64e0bd3d57b9b034521f88`, outpoint `0x8d22a3be…248100000000` |
| 5 hold invoice 20 CKB: pay, Received, settle | PASS | browser `get_payment`: Created -> Inflight (35 ms) -> Success, 6.0 s after the provider called settle; `payment_preimage` == K (`0x97fec8e5…4dc8`); provider invoice went Open -> Received -> Paid |
| 6a cancel path | PASS | invoice Received, then `cancel_invoice` accepted in Received state (status Cancelled); browser payment Failed 2.0 s later with `failed_error: "InvoiceCancelled"`; channel local balance back to 0x8d8f9fc00 (380 CKB), no pending TLC |
| 6b provider restart while Received | PASS | after killing and restarting provider-a the invoice was still Received (TLC `Inbound/Committed` still pending in the channel). `settle_invoice` still worked; the browser payment reached Success 23 s after the settle call (it had to reconnect) and its preimage equals K |
| 7 Cloudflare Tunnel `wss://` | PASS | browser opened a fresh 500 CKB channel to provider-b through `/dns4/mucelent-b-ws.wyltekindustries.com/tcp/443/wss/p2p/QmVoap…`; ChannelReady 114 s (testnet block time), channel `0xb9b3b775aab7e35e389f0243ba56267212eb8e557b19d134a4d3ead51a190358`; one hold invoice paid and settled over it (Success 2.0 s after settle, preimage == K `0x6c88655a…03bd`) |
| 8 verdict | **GO** | |

Preimage observation: `get_payment` in fiber-js returns `payment_preimage` once the payment is Success, and only then (absent while Inflight and when Failed), so K is readable client-side exactly when the provider settles. The fiber-js typed result omits the field, so use `invokeCommand("get_payment")` or cast.

## Findings worth carrying into the design
- Provider config: auto-accepting a channel requires our own contribution `auto_accept_channel_ckb_funding_amount` to be >= `open_channel_auto_accept_min_ckb_funding_amount` ("Failed to auto-accept … funding amount (61 CKB) should be greater than or equal to 100 CKB" otherwise; the browser then sits in NegotiatingFunding forever). Both set to 100 CKB. The provider therefore locks 100 CKB per channel.
- The browser node must stay alive during channel negotiation. Closing the page after `open_channel` leaves it in NegotiatingFunding and the provider never sees it.
- fnn state names are CamelCase (`ChannelReady`, `AwaitingTxSignatures`), not SCREAMING_CASE.
- Channel open time is dominated by CKB block confirmation (58 s and 114 s). A 500 CKB channel gives the browser 380 CKB spendable (the funding minus a 100 CKB reserve and fees; observed `local_balance` 0x8d8f9fc00 after a 20 CKB payment).
- `cancel_invoice` works on a hold invoice that is already Received (the README says only Open); the held TLC is failed back.
- Plain HTTP upgrade probes to the tunnelled port get 502 (fnn closes a handshake without the right sub-protocol); that is the probe, not the tunnel. The real browser wss connection works.
- Tunnel: `ops/cloudflared/mucelent.yml`, run with `cloudflared --config /home/phill/mucelent/ops/cloudflared/mucelent.yml tunnel run 25e3e197-2510-4caa-9061-e54b042f66e5` (always with --config). Log `~/.local/share/mucelent/cloudflared.log`. RPC ports 8250/8251 are not routed.
- Driver: `scripts/spike/drive.mjs` (Playwright, persistent profile `~/.local/share/mucelent/spike-browser`), actions `info|channels|open|payhold|getpay|abandon`.

/8240` and `/ip4/…/tcp/8240/ws`, same port) | 8241 (same) |
| RPC | 127.0.0.1:8250 | 127.0.0.1:8251 |
| peer id | `Qmd2hMcQdjVPRgvaRkZ9Uvk2C8woD7G4mzV5cw8qhdbPrw` | `QmVoapQQKW61cV55v58JbGV5iv1FXr7z3T1bifozLWw5SZ` |
| pubkey | `0266c510efde4a6aff3dc2a018b995ee501584b924caa519ef9a867f796fb879f2` | `03d49ff2f3e8162aa69cf53ea00042db8dd680b330a8cf02f389e00b95c990be53` |
| CKB funding address | `ckt1qzda0cr08m85hc8jlnfp3zer7xulejywt49kt2rr0vthywaa50xwsq29xwy70hw2p79nmh5j5mn8xjyna7g2nxq0tplw6` | `ckt1qzda0cr08m85hc8jlnfp3zer7xulejywt49kt2rr0vthywaa50xwsqwgruvpnkr6snsyykdzwc7rn78k32kgclc4ur8dd` |
| ws multiaddr (local) | `/ip4/127.0.0.1/tcp/8240/ws/p2p/Qmd2hMcQdjVPRgvaRkZ9Uvk2C8woD7G4mzV5cw8qhdbPrw` | `/ip4/127.0.0.1/tcp/8241/ws/p2p/QmVoapQQKW61cV55v58JbGV5iv1FXr7z3T1bifozLWw5SZ` |

Data dirs `~/.local/share/mucelent/fnn/provider-{a,b}` (key, password file, store, `log/fnn.log`); not in the repo.
Start: `ops/fnn/run.sh provider-a` (and `provider-b`). Fund each with >= 300 CKB (a channel from the browser makes the provider contribute 100 CKB, plus fees).

### Config facts (fnn v0.11.0-rc2 source, `nervosnetwork/fiber` tag)
- WebSocket: no separate option. `fiber.reuse_port_for_websocket` (default true, `crates/fiber-lib/src/fiber/network.rs` ~L10625) adds a `/ws` listener on every tcp `listening_addr`. Log confirms `…/tcp/8240/ws/p2p/<id>`.
- Browser reachability over TLS needs a proxy that turns `wss://` into the ws port: `docs/fiber-node-wss.md`.
- Auto-accept: `fiber.open_channel_auto_accept_min_ckb_funding_amount` (min peer funding to auto-accept) and `fiber.auto_accept_channel_ckb_funding_amount` (what we contribute; 0 disables auto-accept). Both set to 100 CKB. `node_info` echoes both.
- Wallet key: `<base_dir>/ckb/key` plain hex (migrated to encrypted on start), password in env `FIBER_SECRET_KEY_PASSWORD`; the fiber identity key `fiber/sk` is auto-generated.

## Browser page
`scripts/spike/` (`npm install`, then `npx vite`, serve at http://127.0.0.1:5190). It needs cross-origin isolation (COOP `same-origin` + COEP `require-corp`, set in `vite.config.ts`) because fiber-js allocates `SharedArrayBuffer`s (two 50 MiB buffers) and runs two workers (fiber + IndexedDB). Node starts in about 1.5 s. Keys live in localStorage (`spike.fiberKey`, `spike.ckbKey`); IndexedDB prefix `/mucelent-spike`. Pitfall: the fiber-js README parses the config with yaml `schema: "failsafe"`, which cannot stringify booleans (`setIn(..., false)` throws "Tag not resolved for Boolean value"), while the core schema turns `0x00…545950455f4944` into a number and the wasm panics. Fix used: failsafe plus text replace of `announce_listening_addr`.
Browser CKB address is per browser profile (keys are in that profile). Open the page in your own browser to get the address to fund.

## Fixtures (`provider/tests/fixtures/fnn/`, `web/src/fiber/__fixtures__/`)
`node_info-testnet`, `new_invoice-hold`, `get_invoice-{Open,Received,Paid,Cancelled}`, `settle_invoice-ok`, `cancel_invoice-Cancelled`; browser `get_payment-success` (contains the settled preimage of a spike invoice, public once settled) and `get_payment-failed`. Some provider fixtures were last overwritten by the provider-b run.

## Decision
GO. All of Steps 4-7 passed on the first full attempt after the auto-accept config fix; no patching of fnn or fiber-js was needed, so the "provider sends K after settling" fallback is not required.
