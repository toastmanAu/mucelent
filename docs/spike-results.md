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

## Cover art spike (Task 1 of the cover art plan, 2026-12-11)

Two questions: does FLUX.2 klein 4B run on this card under ROCm, and does a 2 CKB hold invoice
work end to end? **Verdict: GO** on both.

### FLUX.2 klein 4B on the RX 7900 XTX

Venv `/data/mucelent/venvs/flux`, built by `scripts/setup-flux.sh` (re-run once to check it is safe
to repeat; exit 0, `torch.cuda.is_available(): True`, device `Radeon RX 7900 XTX`):

| package | version |
|---|---|
| python | 3.12 |
| torch | 2.14.1+rocm7.2 (HIP 7.2.53211, index `https://download.pytorch.org/whl/rocm7.2`) |
| diffusers | 0.43.0 (`Flux2KleinPipeline`) |
| transformers | 5.27.0 |
| accelerate | 1.16.0 |
| safetensors | 0.8.0 |
| pillow | 13.0.0 |
| huggingface-hub | 2.7.0 |

Weights: `black-forest-labs/FLUX.2-klein-4B` at revision `e7b7dc27f91deacad38e78976d1f2b499d76a294`,
diffusers layout only (the top-level single-file checkpoint and README JPEGs are skipped), 15 GB in
`/data/mucelent/cache/flux2-klein-4b`. Components: Qwen3 text encoder (8.0 GB bf16), transformer
(7.8 GB), VAE (0.17 GB). No `HSA_OVERRIDE_GFX_VERSION` needed; bf16 throughout.

Test: `scripts/spike/flux_klein.py OUT_DIR`, one prompt, seeds 1–4, 1024×1024, 4 steps (the model
is step-distilled; diffusers ignores `guidance_scale`). The broker's queue was empty for every run,
but its Stable Audio 3 runner stayed resident (~6.1 GB) and another user process held ~0.8 GB, so
**about 6.5–6.7 GiB of the card was taken before each run**. The broker only unloads a model on a
kind switch, so this is what a cover job will meet only if it runs outside the broker; inside the
broker, the previous model is unloaded first.

| run | load | s / image (seeds 1–4) | torch peak (load / renders) | device peak (all processes) | images |
|---|---:|---|---|---|---|
| A. everything on GPU | – | OOM in the VAE decode of seed 1 | 15.59 GiB + a 2.25 GiB request | card full | – |
| B. text encoder to CPU after encoding, cold MIOpen db | 9.3 s | 192.9, 16.5, 5.9, 2.8 | 15.21 / – GiB (renders not split in this run) | 23.91 GiB | 4 good |
| C. as B, `--no-miopen` (cudnn off) | 11.2 s | 3.0, 2.8, 2.8, 2.8 | 15.21 / 13.31 GiB | 22.14 GiB | **seed 1 good, seeds 2–4 corrupt** |
| D. as B, warm MIOpen db | 8.8 s | 4.3, 7.8, 4.1, 6.5 (mean 5.7) | 15.21 / 13.31 GiB | 23.90 GiB (baseline 6.52, delta 17.38) | 4 good, identical to B |

Load time includes moving the weights to the GPU; the page cache was warm (weights read once
before by the setup check). Run A asked for 15.59 GiB of weights plus 2.25 GiB for one decoder
convolution with only 1.36 GiB free, so on an otherwise empty card the all-on-GPU peak is at least
~18 GiB; it was not measured because the broker's resident model could not be evicted without
touching the broker. The torch peak during load (15.21 GiB) is the moment both the text encoder and
the transformer are on the GPU, before the encoder moves to the CPU.

The four images of B and D are distinct, coherent, on-prompt (lighthouse, aurora, cliff, sea), with
no NaN or black frames. Samples: `/data/mucelent/samples/cover-spike/` (not committed).

### ROCm findings

1. **First decode in a cold MIOpen database takes ~3 minutes** (run B, seed 1: 193 s; seeds 2
   and 3 were still slower, 16.5 s and 5.9 s, before settling at 2.8 s). MIOpen stores what it finds in `~/.cache/miopen` (user find-db), so a later
   process for the same user starts warm: run D's first image took 4.3 s. Whoever runs cover jobs
   should run as this user, or expect one slow first render per machine.
2. **Do not disable cudnn/MIOpen for this VAE.** The YuE2 fix (`torch.backends.cudnn.enabled =
   False`, rocm-notes YuE2 item 2) made renders fast (2.8 s) but **silently corrupted** seeds 2–4:
   the bottom ~15% of each image became a band of coloured noise and the rest went washed out and
   noisy. The log showed `HIPCachingAllocator ... OOM ... while trying to allocate 4831838208 bytes`
   during that run, yet no exception reached Python and the frames passed the script's
   blank-frame check (pixel std 26–27). Cause not isolated (PyTorch's own convolution path under
   memory pressure is the suspect). With MIOpen on, B and D produced identical pixel statistics.
   A cover runner must look at more than "not blank" if it ever changes conv backends.
3. Text encoder off the GPU after encoding saves ~7.5 GiB at render time and costs nothing per
   image when one prompt serves all four renders.
4. Cosmetic: diffusers warns `torch_dtype` is deprecated (use `dtype=`), and that the VAE config's
   `force_upcast` is unused.

### 2 CKB hold invoices (provider-b <- listener fnn, live testnet)

`python3 scripts/spike/cover_invoice.py`: the listener fnn (RPC 8252) was not running, so the
script started it with `ops/fnn/run.sh listener` and stopped it by PID at the end. Channel
`0x45fa56df…ac73` was `ChannelReady` (listener local 100 CKB). For each round a fresh K, a 2 CKB
(`200_000_000` shannons) hold invoice on provider-b for sha256(K), expiry 600 s:

| round | payment hash | Received after pay | settle -> payer Success |
|---|---|---:|---:|
| 1 | `0x34b8fde3614ea026b25b2e765cdca7d21040c120e9939ec6630e429471f6ed91` | 1.0 s | 2.0 s from pay |
| 2 | `0x44f840899e310fdececc7dcc8c1493012524a300312d79f112c76a7f5259c9cc` | 1.0 s | 2.0 s from pay |

Both invoices read `Paid` on provider-b; the listener's `get_payment` returned `Success` with a
preimage equal to its K for each, and a re-check after both rounds returned both preimages again.
K was never printed or logged. No code change was needed: 2 CKB clears every fnn floor.

### Verdict: GO

FLUX.2 klein 4B runs on this card with stock ROCm 7.2 PyTorch wheels, bf16, MIOpen at its default:
~4–8 s per 1024×1024 image once MIOpen is warm, ~9 s load, ~17.4 GiB device-level delta with the
text encoder moved to the CPU after encoding. The 2 CKB hold invoice flow works, twice in a row.

## ACE Music spike (2026-12-17, RX 7900 XTX)

ACE Music v1 Flash (`acemusic` 0.3.0, ROCm vLLM) measured through open-palette's `ace-worker`
with ComfyUI's models unloaded first. GPU memory from the amdgpu sysfs counter
(`mem_info_vram_used`) every 0.5 s; baseline 2.18 GiB.

| Run | Wall time | Peak over baseline |
|---|---|---|
| 60 s song, first render (models load on it) | 33.8 s | 16.75 GiB |
| 300 s song, warm | 100.0 s | 17.12 GiB |
| 120 s instrumental (no lyrics), warm | 39.1 s | 16.69 GiB |
| Idle between renders | | 16.76 GiB |

The footprint is flat: ACE's vLLM sizes its share from the card's total memory
(`acemusic/profile/device.py`, `vllm_budget`), not from what is free, so the figure is stable on
this card. Broker gate: `song-ace` = 19 GiB (17.12 rounded up, plus 1 GiB, as for cover art).

Then through Mucelent's own runner (`broker/ace_runner/run.py` via `AceBackend`): load 0.1 s
(models load on the first job), 30 s song in 29.5 s from cold, 48 kHz stereo 24-bit WAV, 18.54 GiB
used during the run. `unload()` ended all 35 processes in the runner's group (ACE's vLLM and audio
workers are its children, not a new session) and GPU memory returned to the 2.20 GiB baseline.

