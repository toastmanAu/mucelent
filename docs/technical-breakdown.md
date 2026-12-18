# Technical breakdown

> DRAFT — Phill to rewrite in his own voice before submitting.

This covers how Mucelent uses Fiber, how the song key works, the see-first cover art unlock,
what happens when things fail, and the bugs the live testnet runs found. Live results and tx hashes are in
[operating.md](operating.md); upstream code and models are in [third-party.md](third-party.md).

## Parts

| Part | Code | Role |
|---|---|---|
| Listener app | `web/` (Vite, React) | Screens, the listener's Fiber node, in-browser decryption |
| Browser node | `web/src/fiber/BrowserNode.ts` | `@nervosnetwork/fiber-js` 0.11.0-rc2 (wasm) in the tab |
| Own-node client | `web/src/fiber/RpcNode.ts` | The same interface over a listener's own `fnn` JSON-RPC |
| Provider | `provider/` (Python, FastAPI) | Hold invoices, render loop, encryption, settle/cancel, credits |
| Provider Fiber node | `fnn` v0.11.0-rc2, one per provider | Auto-accepts inbound channels (100 CKB contribution) |
| GPU broker | `broker/` | One GPU job at a time: Ollama text, YuE2 or ACE Music song (per provider), Stable Audio 3 instrumental, FLUX.2 klein 4B cover art |
| Cover art | `provider/mucelent_provider/covers.py`, `web/src/screens/CoverCard.tsx` | Free previews, one hold invoice per cover unlock |
| Site backend | `site/` (Node, Hono) | Serves the app, provider list (file or registry), testnet top-up |

**Style presets.** The idea screen offers "Surprise me" or one of 80 presets in 12 genre groups
(`web/src/state/stylePresets.ts`). `POST /drafts` takes an optional `style`: one printable line of
at most 200 characters, checked at the provider and again in the broker; anything else is refused
with 422 and the draft is not counted. With a style, a song draft asks the text model for lyrics
only (a JSON schema with the single field `lyrics`) and returns the preset's tags unchanged. An
instrumental draft drops the vocal tag and keeps the preset as the genre of its track brief. The
style reaches the model inside a `<style>` tag that the system
prompt declares to be data, like the idea itself.

**Instrumental briefs.** An instrumental has no lyrics, so the text model fills a brief instead:
genre, mood, instruments, tempo in BPM, arrangement and sound, as a JSON schema with every field
required. The system prompt tells it to keep anything the listener stated outright and to fill in
only the rest. The broker checks each field (the tempo must be a whole number from 40 to 220),
cleans it to one line, and composes the Stable Audio prompt itself, as labelled parts joined by
` | ` and at most 500 characters (`compose_brief` in `broker/mucelent_broker/backends/text.py`).
The arrangement is worded "starts with…, builds as…, ends with…": over three seeds that phrasing
gave a quieter intro and a clearer fade than a list of stages, which measured the same as no
arrangement at all.

**The payment on screen.** `web/src/screens/FiberTrail.tsx` draws the hold invoice's progress on
the pay, progress and song screens: the payment hash and the steps Held, Delivered, Settled. Its
stage comes from the same phase the screens use, whose money facts come from the listener's own
node. The component has no property for the preimage, so the key cannot be drawn.

The site holds no listener funds and no listener keys. Browsers reach each provider's Fiber node
over `wss` through a Cloudflare Tunnel.

## The paid exchange

```
Listener tab            Provider service          GPU broker          Provider fnn
(fiber-js or own fnn)
     |  POST /drafts (idea)   |                          |                     |
     |----------------------->|  text job (qwen4) ------>|                     |
     |<----- lyrics, style ---|<-------------------------|                     |
     |                        |                          |                     |
     |  open_channel (once, on-chain funding tx) ---------------------------->|
     |                        |                          |                     |
     |  POST /requests        |  K = 32 random bytes     |                     |
     |----------------------->|  new_invoice(hash=sha256(K), no preimage) --->|
     |<-- invoice, hash ------|                          |                     |
     |  check hash + amount   |                          |                     |
     |  send_payment ------------------------------------------------------- >| TLC held
     |                        |<-- get_invoice: Received ----------------------|
     |                        |  render job ------------>|                     |
     |  GET /requests/{id}    |  (poll status)           |  YuE2 / ACE / SA3   |
     |                        |<-- wav ------------------|                     |
     |                        |  preview (clear), MUC1 blob = AES-GCM(HKDF(K)) |
     |                        |  check blob decrypts with K                    |
     |                        |  settle_invoice(hash, K) --------------------->|
     |<============ payment Success, payment_preimage = K ====================|
     |  sha256(K) == hash ?   |                          |                     |
     |  GET blob, decrypt in browser, play               |                     |

Failure:  render failed / broker gone > 60 s / finalize failed 3x
          -> cancel_invoice(hash) -> TLC failed back -> "your payment was returned"
```

## Key derivation and the MUC1 format

- K is 32 random bytes from `os.urandom`, made per request (`provider/mucelent_provider/crypto.py`).
- `payment_hash = sha256(K)`. Invoices use `hash_algorithm: "sha256"`.
- The AES key is `HKDF-SHA256(ikm=K, salt="", info="mucelent/song/v1", length=32)`.
  The `info` label keeps the AES key separate from the preimage itself, and versions the format.
- The blob is `"MUC1" ‖ nonce(12) ‖ AES-256-GCM ciphertext ‖ tag(16)`.
- The browser does the same with WebCrypto (`web/src/crypto/unlock.ts`). It refuses to decrypt
  unless K is exactly 32 bytes and `sha256(K)` equals the payment hash. A shared golden vector
  pins the Python and TypeScript sides to the same bytes.

## Why preimage = key gives "pay for decryption"

A Fiber payment completes only when the receiver reveals the preimage, and the payer's node
learns it from the completed payment (`get_payment` returns `payment_preimage` once the payment
is `Success`; checked in the day-1 spike, see [spike-results.md](spike-results.md)). If the
preimage is the key, then the provider cannot take the money without handing over the key,
and the key reaches the listener through Fiber itself, not through a separate message the
provider could hold back.

The provider never lets K out early. K is not logged, returned or put in an error before settle.
It settles only after the ciphertext is on disk and has been checked to decrypt with K
(`provider/mucelent_provider/service.py`).

## The pay-first trade-off

The listener pays before the render. This was a deliberate choice: one shared GPU cannot take
unpaid renders from anonymous visitors, and a held payment ties up the payer's own funds.

What the hold invoice protects:

- a failed render is cancelled, never settled, so the listener gets the funds back;
- the key is released only by the payment, and the payment hands it to the listener's node.

What it does not protect:

- an honest provider settles only after storing the ciphertext, but a provider running modified
  code could settle and then not serve the blob, or serve a poor song. The exchange is not atomic
  for the listener;
- credits spent on later versions are not enforced on-chain. They run on the provider's honesty.

A render-first, pay-to-unlock flow closes that gap. It now works for cover art (next section).
For songs it is still on the roadmap, for providers on dedicated machines, together with
reputation.

## Cover art: see first, then pay to unlock

The song is pay-first because a song costs about 90 s of GPU. An image costs seconds, so for
cover art the provider does the work first and the listener pays after seeing it.

```
Listener tab                     Provider service                 GPU broker / provider fnn
     |  POST /requests/{rid}/covers  |                                  |
     |------------------------------>|  one low-priority `cover` job -->|  FLUX.2 klein 4B
     |                               |<-- four 1024x1024 PNGs ----------|  4 seeds, 4 steps
     |                               |  keep full size private,         |
     |                               |  320 px JPEG preview, "PREVIEW"  |
     |<-- four previews (free) ------|                                  |
     |  pick one, "Unlock full size · 2 CKB"                            |
     |  POST .../covers/{i}/invoice  |  fresh K, MUC1 blob of the image |
     |                               |  new_invoice(sha256(K), 2 CKB, 600 s) ---------->|
     |<-- invoice, hash -------------|                                  |
     |  amount == advertised price?  |                                  |
     |  hash == reported hash?       |                                  |
     |  send_payment ------------------------------------------------------------------>| held
     |                               |  blob decrypts with K? then settle_invoice ----->|
     |<================ payment Success, payment_preimage = K ==========================|
     |  sha256(K) == hash? GET blob, decrypt in memory, show + Download                  |
```

- **The point.** The encrypted full-size image exists before the payment does. The preimage that
  settles the 2 CKB payment is the key to that exact image. The provider cannot take the money
  without handing over the key, and the listener cannot get the full image without paying. The
  listener has seen what they are buying, so this half of the exchange needs no trust in the
  provider. No account, no card, no escrow service. Click to image took 3.0 s live.
- **Same format as songs.** K is 32 random bytes, the blob is MUC1 (AES-256-GCM, key from
  HKDF-SHA256 of K), served under its own file name pattern. The plain full-size file is never
  served. The request view shows each cover's state, preview URL and, once invoiced, payment hash
  and blob URL. Never K, never a private path.
- **Prompt.** A fixed template around the listener's idea and style, ending "no text, no
  lettering". No language-model call, so no extra model swap.
- **One open invoice per cover.** Asking again returns the same invoice. After expiry or a cancel,
  the next invoice gets a new K, a new blob and a new payment hash, so a hash is never reused.
- **When a key may be forgotten.** Only once the node has provably let go of the invoice: the
  cancel succeeded, the status reads Cancelled or Expired, or the node itself answers "invoice not
  found" (fnn v0.11.0-rc2: JSON-RPC code -32000, message "invoice not found"). A node that does not
  answer is not proof, so the key is kept.
- **A held payment whose file does not decrypt is cancelled**, so the 2 CKB goes back. It is
  never settled.
- **Caps.** Open cover invoices count toward the per-IP (2) and global (20) open-invoice caps.
  Starting a set needs a paid, settled song; one set per song (one retry if the render fails);
  six sets per IP per hour; the job runs at low priority, behind paid renders.
- **Reload.** Nothing new is stored in the browser. The provider reports each settled cover's
  payment hash; after a reload the app asks the paying node for that hash's preimage and decrypts
  again, with no new payment. Live: about 3 s.
- **Model on this GPU.** FLUX.2 klein 4B in bf16 through diffusers `Flux2KleinPipeline` on ROCm.
  Load 8.8–22 s, about 3–6 s per image once warm, text encoder moved off the GPU after encoding.
  Torch peak 15.21 GiB, device-level share 17.4 GiB, so the queue waits for 19 GiB free. The very
  first image took 193 s while MIOpen searched kernels; turning MIOpen off (the YuE2 fix) silently
  corrupts images, so it stays on. Details in [spike-results.md](spike-results.md).

What cover art does not protect: a preview shows the whole picture at low resolution and can be
screenshotted; the payment buys the full-size, unwatermarked file. Previews cost the provider GPU
time before any payment, which the caps above bound.

## Refund paths

| Case | What the provider does | Where |
|---|---|---|
| Render job fails | `cancel_invoice`, state `cancelled` | `_on_rendering` |
| Broker unreachable for 60 s (`BROKER_LOSS_S`) while paid or rendering | `cancel_invoice`. Shorter outages resubmit the job | `_broker_unreachable` |
| Encrypt/attach fails 3 times | `cancel_invoice` | `_finalize` |
| Queue too long (`queue_eta_s > max_queue_eta_s`, default 1800 s) | Refuses to issue an invoice (503 `queue_full`); nobody pays | `create_request` |
| Too many unpaid invoices open (default 20) | Refuses (429 `too_many_open`) | `create_request` |
| Invoice expires or node drops the hold before settle | Marks the request `expired`; the TLC returns to the payer | `_on_invoiced`, `_on_ready` |
| Provider restarts with paid requests | Re-queues them; never settles without stored ciphertext | `service.py` loop |

The day-1 spike showed `cancel_invoice` works on an invoice that is already `Received`, and that a
held payment survives a provider `fnn` restart and can still be settled.

## Bring your own node

A listener who runs `fnn` enters its RPC URL on the Wallet screen. `RpcNode` drives the same
steps over JSON-RPC: connect to the provider, open the channel, pay, read the preimage.
The listener's node must allow the site's origin through `rpc.cors_*`. The RPC token is never
stored; after a reload the app asks the listener to reconnect and then resumes the request.
Proven on testnet with a listener `fnn` on the same machine (results in operating.md).

## Provider registry

Providers can announce themselves with a CKB cell: data `"MUCPROV1" ‖ JSON{id, url, fnn_pubkey}`,
at most 512 bytes, under the provider's own lock, no type script. The live 157-byte records each hold 218 CKB
of capacity. `scripts/register-provider.ts` builds the transaction; re-running it replaces the old
cell. Before broadcast it re-reads every input from its source transaction, so a lying indexer
cannot hide a different cell, and it refuses a fee of 0.01 CKB or more.

With `REGISTRY=1` the site reads cells for a configured list of registrant locks, drops any
provider whose `/info` pubkey differs from its cell, and falls back to `providers.json` when the
registry gives nothing usable. Discovery is not open: see the registry scan bug below.

Both providers were registered on 2026-12-11 with separate registrant keys (the provider `fnn`
keys are encrypted and were not used): Night Owl Studio
`0x37ea329fdb81cb568eaf1a0871781a972c1b24d345b5ab66a4b395088eb0568c` (block 23,346,054), Loop Garage
`0x323e518c75aea898ea80b1faff2bb6cd457e038a3632e12ab5b840633bb1f063` (block 23,346,055).
The live site runs with `REGISTRY=1` and lists both from those cells.

## Bugs found on the live testnet and fixed

All were found by driving the real app against real testnet nodes, after the unit suites passed.
Each fix was written test-first.

1. **15 s draft timeout** (`56ca867`, `0167e99`). The web client aborted every request after 15 s.
   A real qwen4 draft takes about 17 s warm and 42 s cold, so every first draft failed and still
   used up a free draft. Fix: drafts get 110 s in the browser; the provider gives up at 90 s
   (inside Cloudflare's ~100 s limit) and hands the draft back uncounted.
2. **Provider never cancelled on broker loss** (`035d79d`). In the failure drill the broker was
   stopped mid-render. The provider retried forever, the invoice stayed `Received`, and the
   listener watched "Rendering your song" for 5 minutes. Fix: after 60 s unreachable the provider
   cancels. Re-run: refund shown 62 s after the broker stopped, invoice `Cancelled`, no TLC left.
3. **Native `fnn` cannot dial `wss`** (`02d5135`). Providers advertised only their Cloudflare `wss`
   address. A listener's own `fnn` has `ws` but no TLS transport, so `connect_peer` returned success
   and then never connected; the app blamed the provider after 30 s. Fix: providers also publish a
   plain TCP `fnn_p2p_addr`; `RpcNode` dials that and refuses `wss` up front with a clear message.
4. **Registry scan timeout** (`5f2d846`). The first registry design scanned every secp256k1 cell
   with a `MUCPROV1` data prefix. On testnet that hit the indexer's 10 s timeout on all three nodes
   tried. An exact-lock query answers in about 220 ms. Fix: query a configured list of registrant
   locks; an overall 8 s deadline, a 60 s cache, and keeping the last good list on a failed refresh.
5. **SSRF and DNS rebinding** (`5818cf6`). A registry cell's url can point anywhere, including this
   machine's internal services. Fix: only http(s); private, loopback, link-local, ULA, multicast and
   similar addresses are refused; the address is checked again at connect time through an undici
   `Agent` lookup, so a host cannot pass the check and then resolve to an internal address;
   redirects are refused.

## Tests

Re-run 2026-12-11: provider 109 (pytest), broker 135 (pytest; 3 GPU tests deselected by default),
site 115 (vitest, plus `tsc --noEmit`), web 203 (vitest, plus `tsc`) and 9 Playwright e2e against a fake
provider and fake node (2 more screenshot specs run with `MUCELENT_SCREENS=<dir>`). Broker and backend
tests are in `broker/tests`.

At the time of the cover art live run (2026-12-11): broker 185 (re-run for this document, 4 GPU
tests deselected), provider 166, web 233 unit and 10 end-to-end. Each of the five cover art build
tasks had an independent review; the payment code also had a security-focused review, which found
one real gap (a key could be dropped for a payment that might still be held after a long node
outage), fixed before go-live. A final whole-branch review returned "ready to merge".

After style presets and their review (2026-12-12): broker 210, provider 201, web 256 unit and 11
end-to-end. An independent review of the presets and the connection fixes found one real gap (a
paid lyrics rewrite dropped the chosen style), fixed and checked live.

The same two latent patterns were in the older song payment path, and both are now fixed there
as well: a stale invoice is given up only once the node has let go of it, and a failed settle
keeps only the redacted error. An invoice the node never lets go of is given up after a ceiling
of about 26 hours (invoice expiry, plus the 24 hour final-hop TLC lifetime, plus margin), when no
payment can still be held. These fixes are covered by tests; no node outage was staged live.

## Third-party code

All Mucelent code was written fresh for the hackathon. Upstream packages and model weights are
used as published, not copied: YuE2 (`yue2-infer`), ACE Music v1 Flash (`acemusic`), Stable Audio 3, FLUX.2 klein 4B (through
diffusers), Fiber (`fnn`, `fiber-js`),
CCC, Ollama, and the npm and PyPI packages listed in [third-party.md](third-party.md).
ROCm problems and their fixes are in [rocm-notes.md](rocm-notes.md).
