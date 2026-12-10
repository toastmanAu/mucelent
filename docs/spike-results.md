# Fiber hold-invoice spike results (Task 1)

**Verdict: GO.** A browser Fiber node paid a hold invoice over a channel and read the preimage K from its own `get_payment` once the provider settled.

## Version
- fnn: `Fiber v0.11.0-rc2 (b6f722f 2026-12-02)`, equal to the newest GitHub release tag `v0.11.0-rc2`. Binary `fnn_v0.11.0-rc2-x86_64-linux-portable` in `~/.local/share/mucelent/bin/` (not in the repo).
- `@nervosnetwork/fiber-js` 0.11.0-rc2 (pinned exact), vite 8, Playwright chromium for the headless runs.

## Nodes (testnet)
| name | peer id | pubkey | CKB funding address | P2P tcp / ws port | RPC | public wss hostname |
|---|---|---|---|---|---|---|
| provider-a | `Qmd2hMcQdjVPRgvaRkZ9Uvk2C8woD7G4mzV5cw8qhdbPrw` | `0266c510efde4a6aff3dc2a018b995ee501584b924caa519ef9a867f796fb879f2` | `ckt1qzda0cr08m85hc8jlnfp3zer7xulejywt49kt2rr0vthywaa50xwsq29xwy70hw2p79nmh5j5mn8xjyna7g2nxq0tplw6` | 8240 (tcp and `/ws` on the same port) | 127.0.0.1:8250 | `mucelent-a-ws.wyltekindustries.com` |
| provider-b | `QmVoapQQKW61cV55v58JbGV5iv1FXr7z3T1bifozLWw5SZ` | `03d49ff2f3e8162aa69cf53ea00042db8dd680b330a8cf02f389e00b95c990be53` | `ckt1qzda0cr08m85hc8jlnfp3zer7xulejywt49kt2rr0vthywaa50xwsqwgruvpnkr6snsyykdzwc7rn78k32kgclc4ur8dd` | 8241 (same) | 127.0.0.1:8251 | `mucelent-b-ws.wyltekindustries.com` |
| browser | n/a | `035b7e57ad978570307fd05433064a7ec6fe2df3c5d6ceedf484d9a9bf3342ebd0` | `ckt1qzda0cr08m85hc8jlnfp3zer7xulejywt49kt2rr0vthywaa50xwsq236m0999mw246y8rsku99qg9rmf9wlqqgmytph5` | none (dial-out only) | n/a | n/a |

Local ws multiaddrs: `/ip4/127.0.0.1/tcp/8240/ws/p2p/Qmd2hMcQdjVPRgvaRkZ9Uvk2C8woD7G4mzV5cw8qhdbPrw` and `/ip4/127.0.0.1/tcp/8241/ws/p2p/QmVoapQQKW61cV55v58JbGV5iv1FXr7z3T1bifozLWw5SZ`. Public: `/dns4/mucelent-b-ws.wyltekindustries.com/tcp/443/wss/p2p/QmVoapQQKW61cV55v58JbGV5iv1FXr7z3T1bifozLWw5SZ` (a-ws is routed the same way but was not exercised).
Data dirs `~/.local/share/mucelent/fnn/provider-{a,b}` (key, password file, store, `log/fnn.log`), not in the repo. Start with `ops/fnn/run.sh provider-a` (and `provider-b`). Each provider was funded with 100,000 CKB from the faucet; a channel from the browser makes the provider contribute 100 CKB plus fees.

## Steps
| Step | Result | Timing | Evidence |
|---|---|---|---|
| 1 download fnn, version check | PASS | n/a | `fnn --version` = v0.11.0-rc2 = newest release tag |
| 2 providers configured, running, funded | PASS | n/a | `node_info` answers on both RPCs; 100,000 CKB each |
| 3 browser spike page | PASS | node starts in about 1.4 s | prints CKB address; same identity after reload (keys in localStorage) |
| 4 500 CKB channel browser -> provider-a (local ws) | PASS | ChannelReady 58 s after open (NegotiatingFunding 0 s, CollaboratingFundingTx 8 s, AwaitingTxSignatures 16 s, ChannelReady 58 s) | channel `0x35fa2957df2155989934dc45bc4bfbdb7eb817522a64e0bd3d57b9b034521f88`, outpoint `0x8d22a3bee448bfe9f4bdf9ae6402859890dd4c271742a1c5cfa008df721b248100000000` |
| 5 hold invoice 20 CKB: pay, Received, settle | PASS | browser Created -> Inflight in 35 ms; Success 6.0 s after settle | payment hash `0x8ed11bcac66b1b340278a6e495e6118d29187588244652d411e1aceac7262b69`; browser `payment_preimage` == K `0x97fec8e55423569c2110315b665090cf93a1fef0fedad213042c99ac9ca74dc8`; provider invoice Open -> Received -> Paid |
| 6a cancel path | PASS | browser Failed 2.0 s after cancel | payment hash `0xe8f9976c3c10b69bdb4985bf02330a3a423a5cd523b5f6cabc17117e3e187b66`; `cancel_invoice` accepted while Received (status Cancelled); `failed_error: "InvoiceCancelled"`; channel local balance back to `0x8d8f9fc00`, no pending TLC |
| 6b provider-a restart while Received | PASS | browser Success 23 s after settle (it had to reconnect) | payment hash `0x627995d57fdc4663e32251e41d474742ee714fb0a8d453b07fae6e82267e20d6`; still Received after restart, TLC `Inbound/Committed` still pending; settle still worked; preimage == K `0x15ebe08edaa0232e5ae524f07be2c20f84dde356628b5e7530f7dfbec1712827` |
| 7 Cloudflare Tunnel wss to provider-b, fresh 500 CKB channel plus one paid and settled hold invoice | PASS | ChannelReady 114 s (NegotiatingFunding 0 s, CollaboratingFundingTx 6 s, AwaitingTxSignatures 14 s); Success 2.0 s after settle | channel `0xb9b3b775aab7e35e389f0243ba56267212eb8e557b19d134a4d3ead51a190358`, outpoint `0x11d1dc063b5ffd4a20f781c91c4f2cf166a0e080f444c6250072644f10b63ed400000000`; payment hash `0xa1a1d59a5502ab33bfa0becd51e11ffed91b3b42877d959a5da479f40346ec41`; K `0x6c88655a29bad913e776d7e391ea27e3983dc9b7ceb36418b3df43c2301303bd` |
| 8 verdict | GO | | see below |

Funding tx hashes were not recorded; the channel outpoints above identify them (the outpoint starts with the funding tx hash).

## Verdict: GO
Steps 4 to 7 passed once the auto-accept config was fixed. No patching of fnn or fiber-js was needed, so the fallback "provider sends K after settling" is not required.
`get_payment` in fiber-js returns `payment_preimage` only once the payment is Success (absent while Inflight and when Failed), so K is readable client-side exactly when the provider settles. The fiber-js typed result omits the field; use `invokeCommand("get_payment")` or cast.

## Config facts (fnn v0.11.0-rc2 source, `nervosnetwork/fiber` tag)
- WebSocket: no separate option. `fiber.reuse_port_for_websocket` (default true, `crates/fiber-lib/src/fiber/network.rs` ~L10625) adds a `/ws` listener on every tcp `listening_addr`. Log confirms `…/tcp/8240/ws/p2p/<id>`.
- Browser reachability over TLS needs a proxy that turns `wss://` into the ws port: `docs/fiber-node-wss.md`.
- Auto-accept: `fiber.open_channel_auto_accept_min_ckb_funding_amount` (min peer funding to auto-accept) and `fiber.auto_accept_channel_ckb_funding_amount` (what we contribute; 0 disables auto-accept). Both set to 100 CKB. `node_info` echoes both.
- Wallet key: `<base_dir>/ckb/key` plain hex (migrated to encrypted on start), password in env `FIBER_SECRET_KEY_PASSWORD`; the fiber identity key `fiber/sk` is auto-generated.

## Findings worth carrying into the design
- Provider config: auto-accepting a channel requires our own contribution `auto_accept_channel_ckb_funding_amount` to be >= `open_channel_auto_accept_min_ckb_funding_amount` ("Failed to auto-accept … funding amount (61 CKB) should be greater than or equal to 100 CKB" otherwise; the browser then sits in NegotiatingFunding forever). Both set to 100 CKB. The provider therefore locks 100 CKB per channel.
- The browser node must stay alive during channel negotiation. Closing the page after `open_channel` leaves it in NegotiatingFunding and the provider never sees it.
- fnn state names are CamelCase (`ChannelReady`, `AwaitingTxSignatures`), not SCREAMING_CASE.
- Channel open time is dominated by CKB block confirmation (58 s and 114 s). A 500 CKB channel gives the browser 380 CKB spendable (the funding minus a 100 CKB reserve and fees; observed `local_balance` 0x8d8f9fc00 after a 20 CKB payment).
- `cancel_invoice` works on a hold invoice that is already Received (the README says only Open); the held TLC is failed back.
- Plain HTTP upgrade probes to the tunnelled port get 502 (fnn closes a handshake without the right sub-protocol); that is the probe, not the tunnel. The real browser wss connection works.
- Tunnel: `ops/cloudflared/mucelent.yml`, run with `cloudflared --config /home/phill/mucelent/ops/cloudflared/mucelent.yml tunnel run 25e3e197-2510-4caa-9061-e54b042f66e5` (always with --config). Log `~/.local/share/mucelent/cloudflared.log`. RPC ports 8250/8251 are not routed.
- Driver: `scripts/spike/drive.mjs` (Playwright, persistent profile `~/.local/share/mucelent/spike-browser`), actions `info|channels|open|payhold|getpay|abandon`.

## Browser page
`scripts/spike/` (`npm install`, then `npx vite`, serve at http://127.0.0.1:5190). It needs cross-origin isolation (COOP `same-origin` + COEP `require-corp`, set in `vite.config.ts`) because fiber-js allocates `SharedArrayBuffer`s (two 50 MiB buffers) and runs two workers (fiber + IndexedDB). Node starts in about 1.5 s. Keys live in localStorage (`spike.fiberKey`, `spike.ckbKey`); IndexedDB prefix `/mucelent-spike`. Pitfall: the fiber-js README parses the config with yaml `schema: "failsafe"`, which cannot stringify booleans (`setIn(..., false)` throws "Tag not resolved for Boolean value"), while the core schema turns `0x00…545950455f4944` into a number and the wasm panics. Fix used: failsafe plus text replace of `announce_listening_addr`.
Browser CKB address is per browser profile (keys are in that profile). Open the page in your own browser to get the address to fund.

## Fixture provenance
The statuses do NOT all come from one invoice: each fixture is the last response written to its file name, and files were overwritten by later runs, so the `get_invoice-*` files cover different invoices and nodes. Do not assume `Open`, `Received` and `Paid` belong to the same payment hash.

`provider/tests/fixtures/fnn/`:
- `new_invoice-hold.json`: provider-b, payment hash `0xa1a1d59a…ec41` (step 7 invoice; an earlier provider-a capture was overwritten).
- `get_invoice-Open.json`: provider-b, `0xa1a1d59a…ec41` (step 7 invoice, before payment).
- `get_invoice-Received.json`: provider-b, `0xa1a1d59a…ec41` (step 7 invoice, TLC held).
- `get_invoice-Paid.json`: provider-a, `0x627995d5…20d6` (step 6b invoice, after the restart and settle).
- `get_invoice-Cancelled.json`: provider-a, `0xe8f9976c…7b66` (step 6a invoice).
- `cancel_invoice-Cancelled.json`: provider-a, `0xe8f9976c…7b66` (step 6a invoice; it overwrote the cancel response of the very first test invoice).
- `settle_invoice-ok.json`: provider-b, the step 7 settle (empty result `{}`; the response carries no hash).
- `node_info-testnet.json`: provider-b (pubkey `03d49ff2…be53`).

`web/src/fiber/__fixtures__/` (browser node, `invokeCommand("get_payment")`):
- `get_payment-success.json`: payment hash `0x8ed11bca…2b69` (step 5, provider-a); contains the settled preimage, which is public once settled.
- `get_payment-failed.json`: payment hash `0xe8f9976c…7b66` (step 6a, provider-a), `failed_error: "InvoiceCancelled"`.

## Hold past invoice expiry (I-5, 2026-12-11, live testnet)
Question: once a hold invoice's own expiry passes while the payer's TLC is held, can the provider still
settle? Setup: the listener fnn (`ops/fnn/run.sh listener`, RPC 8252) paid a 1 CKB hold invoice from
provider-a's fnn (`expiry` 120 s, payment hash `0xd128ca9328053e6bce5bb203e511b4c01615551f7aed7f34ba17e81582b70c8c`)
over the listener's 200 CKB channel. Driver: a scratch script polling `get_invoice` / `get_payment`; the
preimage was never logged (only `has_preimage` and a hash check).

| t after pay | invoice (provider-a) | payment (listener) |
|---|---|---|
| +10 s, +60 s, +115 s | Received | Inflight |
| +125 s, +150 s, +180 s (past the 120 s expiry) | Received | Inflight |
| `settle_invoice` at +180 s | `ok` | |
| +5 s, +20 s, +40 s after settle | Paid | Success, preimage present, sha256 matches the hash |

Result: fnn keeps a held TLC past the invoice's expiry, and settling afterwards succeeds on both sides.
Source agrees (`fiber-lib/src/fiber/network.rs`, `timeout_hold_tlc`): the hold timeout
(`min(invoice timestamp + expiry, tlc.expiry)`, checked every 60 s by `CheckChannels`) is ignored once the
invoice is `Received`; the TLC is only failed back as it nears its own `tlc.expiry`
(`DEFAULT_FINAL_TLC_EXPIRY_DELTA` = 24 h for the final hop). So the invoice expiry bounds how long a payer
can start paying, not how long the provider may take to settle; the provider's own render timeout is what
bounds the hold in practice. No code change was needed.
