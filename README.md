# Mucelent

> DRAFT — Phill to rewrite in his own voice before submitting.

**Type an idea. Get a song. Pay for it over Fiber, and the payment is the key.**

Type an idea for a song and get lyrics back for free. Pick a GPU provider, pay once over Fiber,
and the song unlocks the moment the provider is paid. Then make cover art for it: you see the
images first, and pay 2 CKB to unlock the one you want.

- **Live:** https://mucelent.wyltekindustries.com (since 2026-12-11)
- **Network:** CKB **testnet** only. No real money moves.
- **Hackathon:** "Show Me the Use Case: Fiber Network Product Hackathon" (Nervos).
- **More detail:** [technical breakdown](docs/technical-breakdown.md),
  [submission answers](docs/submission.md), [video script](docs/video-script.md),
  [operating notes and live results](docs/operating.md), [third-party code and models](docs/third-party.md),
  [ROCm notes](docs/rocm-notes.md).

<p align="center"><img src="docs/screenshots/01-idea-desktop.png" alt="The Mucelent landing page: Type an idea. Get a song." width="760"></p>

## Contents

- [Screenshots](#screenshots)
- [What it does](#what-it-does)
- [How Fiber is used](#how-fiber-is-used)
- [Models](#models)
- [Architecture](#architecture)
- [The key: preimage = decryption key](#the-key-preimage--decryption-key)
- [The GPU broker](#the-gpu-broker)
- [What works and what is simulated](#what-works-and-what-is-simulated)
- [Versions](#versions)
- [Repository layout](#repository-layout)
- [Running it](#running-it)
- [Tests](#tests)
- [Licences and credits](#licences-and-credits)
- [AI use](#ai-use)

## Screenshots

Taken on a phone-sized browser against the live site. The paid screens come from a real testnet
purchase from Loop Garage, whose songs are rendered by ACE Music v1 Flash (2026-12-17).

| 1. Idea | 2. Free draft | 3. Pick a studio | 4. Channel |
|:---:|:---:|:---:|:---:|
| <img src="docs/screenshots/01-idea.png" width="200" alt="Idea screen"> | <img src="docs/screenshots/02-draft.png" width="200" alt="Draft screen with lyrics and style"> | <img src="docs/screenshots/03-providers.png" width="200" alt="Provider list: Loop Garage on ACE Music, Night Owl Studio on YuE2"> | <img src="docs/screenshots/04-channel.png" width="200" alt="The browser node opening a channel to Loop Garage"> |
| One sentence, a style preset or "Surprise me", song or instrumental. | A local model writes lyrics and a style. You can edit both. | Each provider shows its price, song model and credit table. | A Fiber node in the tab opens a channel straight to the provider. |

| 5. Pay (hold invoice) | 6. Rendering | 7. Unlocked | 8. Cover art |
|:---:|:---:|:---:|:---:|
| <img src="docs/screenshots/05-pay.png" width="200" alt="Pay 12 CKB, held until the song is ready"> | <img src="docs/screenshots/06-rendering.png" width="200" alt="Rendering, payment held and delivered"> | <img src="docs/screenshots/07-unlocked-ace.png" width="200" alt="Unlocked song made with ACE Music, a second version, 6 credits left"> | <img src="docs/screenshots/08-cover-art.png" width="200" alt="Four watermarked cover previews and one unlocked full-size cover"> |
| The amount is read by your own node. The payment is held, not spent. | The Fiber payment trail: Held → Delivered → Settled. | Settling revealed the key; the song was decrypted in the browser. A new version cost 4 credits. | Four free watermarked previews; 2 CKB unlocks one at full size in about 3 s. |

## What it does

1. **Idea.** You type something like "sad country song about my dog". You can leave the style
   to the model ("Surprise me") or pick one of 80 style presets in 12 genre groups, and then only
   describe the subject. For an instrumental the question changes to how the track should sound:
   name instruments, a tempo, a mood or how it should build, and leave out whatever you like.
   You also pick its length, from 30 seconds to 5 minutes.
2. **Draft.** A local text model (`qwen4:35b-a3b`, on Ollama) writes lyrics and a style. With a
   preset chosen it writes the lyrics only, and the preset's tags are the style. An instrumental
   has no words to write, so the model fills a track brief instead (genre, mood, instruments,
   tempo, arrangement, sound), keeping anything you stated outright, and that brief is the prompt
   for the music model. Drafts are free: six an hour per IP address, per provider. You can edit them.
3. **Provider.** You pick a GPU provider. Each one shows its price, its song model and its credit
   table. Night Owl Studio renders songs with YuE2; Loop Garage renders songs with
   [ACE Music](https://acemusic.ai) v1 Flash and instrumentals with Stable Audio 3.
4. **Wallet.** A Fiber node starts in your browser tab. A testnet top-up button funds it, and it
   opens a channel straight to the provider. If you run your own `fnn`, you can use that instead.
5. **Pay.** Your node pays a Fiber **hold invoice**. The money is locked in the channel, not spent.
   From here on every screen carries a small "Fiber payment" trail: the payment hash and three
   steps, Held, Delivered and Settled, with a line saying what the payment is doing right now.
6. **Render.** The provider renders the song, encrypts it, and stores it.
7. **Unlock.** The provider settles the invoice. Settling reveals the preimage, and the preimage
   *is* the song's key. Your browser checks it against the payment hash and decrypts the song.
8. **Iterate.** The payment buys 10 credits for that request: a new song version costs 3 (4 at
   Loop Garage), an instrumental 2, a lyrics rewrite 1. Providers set their own costs.
9. **Cover art.** Under an unlocked song, "Create cover art" renders four images (FLUX.2 klein 4B).
   You see them as small watermarked previews for free. Pick one, click "Unlock full size · 2 CKB",
   and the full image appears about 3 s later, with a Download button.

If the render fails, the provider cancels the invoice and your payment goes back to your channel.

Songs you have paid for are listed under "Your songs", named after the idea you typed, so you can
close the page and come back to play one or spend its credits.

### Two ways round: pay first, or see first

The song is pay-first. You pay the provider's price (12 or 20 CKB), then the render happens, and
a failed render refunds you.

Cover art is the same primitive the other way round, and it is the clearer demonstration. The
work is done first. You see a watermarked preview for free. Paying is the same event as
unlocking: the preimage that settles the 2 CKB payment is the key that decrypts that exact image.
The provider cannot take the money without handing over the key, and you cannot get the full
image without paying. No account, no card, no escrow service, about 3 seconds.

## How Fiber is used

- **Hold invoice, preimage = key.** The provider picks a random 32-byte key K and invoices for
  `sha256(K)` without revealing K. Payment and key release are the same event.
- **Your own node.** The payer is a real Fiber node: `@nervosnetwork/fiber-js` in the tab by
  default, or your own `fnn` over JSON-RPC. The site never holds your funds or your keys.
- **Direct channels.** One channel per provider, opened by your node, reused for later songs. No hub.
- **Refund by cancel.** A failed render, or a GPU broker that stays unreachable for 60 s, makes the
  provider call `cancel_invoice`. The held payment returns.
- **On-chain provider registry.** Providers publish their endpoint and Fiber node in a CKB cell;
  the site lists providers from those cells (see [What works](#what-works-and-what-is-simulated)).

## Models

Every model runs locally on one Radeon RX 7900 XTX (24 GB, ROCm). Each provider chooses which
models it offers, and the app says which one made your song.

| Job | Model | Used by | Typical time (measured) | GPU memory gate | Licence |
|---|---|---|---|---|---|
| Lyrics, style, instrumental brief | qwen4 35B-A3B (`qwen4:35b-a3b-q4_K_M`, Ollama) | both providers (free drafts) | 13–42 s | 18 GiB | Apache-2.0 |
| Song with vocals | YuE2-3B + YuE2-Vae (`yue2-infer` 0.1.5) | Night Owl Studio | ~90 s for a 90 s song | 12 GiB | CC BY-NC 4.0 |
| Song with vocals | ACE Music v1 Flash (`acemusic` 0.3.0, ROCm vLLM) | Loop Garage | 90 s song in 57 s cold, 31 s warm | 19 GiB | ACE Music v1 Flash Community License |
| Instrumental | Stable Audio 3 Medium | Loop Garage | ~15 s | 9 GiB | Stability AI Community License |
| Cover art | FLUX.2 klein 4B (diffusers `Flux2KleinPipeline`, bf16) | both providers | four previews in 47 s | 19 GiB | Apache-2.0 |

ACE Music was added on 2026-12-17. Measured on this card it peaks at about 17 GiB above the
desktop's baseline whatever the song length (60 s, 300 s or an instrumental), so the broker asks
for 19 GiB free before loading it. Details in [docs/spike-results.md](docs/spike-results.md).

The site credits each model where it is used: the footer names the model behind every job, an
ACE Music provider's card and song screen say "made with ACE Music", and the Stable Audio credit
reads "Powered by Stability AI", as its licence asks.

## Architecture

```mermaid
flowchart LR
  subgraph Browser["Listener's browser"]
    App["React app<br/>(web/)"]
    Node["fiber-js node<br/>(wasm, in the tab)"]
    Dec["WebCrypto<br/>MUC1 decrypt"]
  end
  subgraph Host["Provider host (driveThree)"]
    Site["Site backend<br/>(site/, Hono)<br/>app, provider list, top-up"]
    PA["Provider A<br/>Night Owl Studio<br/>(provider/, FastAPI)"]
    PB["Provider B<br/>Loop Garage"]
    FA["fnn A"]
    FB["fnn B"]
    Broker["GPU broker<br/>(broker/)<br/>one job at a time"]
    GPU[("RX 7900 XTX<br/>qwen4 · YuE2 · ACE<br/>SA3 · FLUX.2 klein")]
  end
  Chain[("CKB testnet<br/>channels, registry cells")]
  App -- "HTTPS (Cloudflare Tunnel)" --> Site
  App -- "drafts, requests, blobs" --> PA & PB
  Node -- "wss: channel + hold-invoice payment" --> FA & FB
  PA --> FA
  PB --> FB
  PA & PB -- "render jobs" --> Broker --> GPU
  Node -. "funding tx" .-> Chain
  Site -. "reads registry" .-> Chain
  Node -- "preimage K" --> Dec
```

| Part | Code | Role |
|---|---|---|
| Listener app | `web/` (Vite 8, React 19) | Screens, the listener's Fiber node, in-browser decryption |
| Browser node | `web/src/fiber/BrowserNode.ts` | `@nervosnetwork/fiber-js` 0.11.0-rc2 (wasm) in the tab |
| Own-node client | `web/src/fiber/RpcNode.ts` | The same interface over a listener's own `fnn` JSON-RPC |
| Provider | `provider/` (Python, FastAPI) | Hold invoices, render loop, encryption, settle/cancel, credits, covers |
| Provider Fiber node | `fnn` v0.11.0-rc2, one per provider | Auto-accepts inbound channels |
| GPU broker | `broker/` (Python, FastAPI) | One GPU job at a time across both providers |
| Site backend | `site/` (Node, Hono) | Serves the app, provider list (registry or file), testnet top-up |

The full message sequence, with failure paths, is in
[docs/technical-breakdown.md](docs/technical-breakdown.md#the-paid-exchange).

## The key: preimage = decryption key

- K is 32 random bytes, made per request (`provider/mucelent_provider/crypto.py`).
- The invoice's payment hash is `sha256(K)`; the provider creates it without a preimage, so the
  node holds the payment until the provider settles.
- The AES key is `HKDF-SHA256(ikm=K, salt="", info="mucelent/song/v1", length=32)`.
- The encrypted file is `"MUC1" ‖ nonce(12) ‖ AES-256-GCM ciphertext ‖ tag(16)`.
- The provider settles only after the encrypted file is on disk and has been checked to decrypt
  with K. K is never logged or returned before settle.
- The browser reads K from its own node's completed payment, refuses unless K is 32 bytes and
  `sha256(K)` equals the payment hash, then decrypts with WebCrypto (`web/src/crypto/unlock.ts`).
  A shared golden vector pins the Python and TypeScript sides to the same bytes.

## The GPU broker

Both providers share one GPU, so `broker/` runs one job at a time with one model in memory:

- **Job kinds:** `lyrics`, `song` (YuE2), `song-ace` (ACE Music), `instrumental` (Stable Audio 3),
  `cover` (FLUX.2 klein). A provider maps its songs to `song` or `song-ace` with `song_engine` in
  its YAML config.
- **Paid work first.** Paid songs and instrumentals run before free drafts and cover sets.
- **One model at a time.** Switching kinds unloads the previous model. Each music and image model
  runs in its own subprocess and virtualenv, speaking JSON lines; unloading kills the whole
  process group, so its GPU memory is freed for certain. Ollama is told `keep_alive: 0`.
- **Free-memory gate.** Before loading, the broker checks free GPU memory against the model's need
  (table above). Other software on the machine (ComfyUI, the desktop) can then not cause an
  out-of-memory failure halfway through a paid render.
- **Idle unload.** ACE holds about 17.5 GiB and its worker keeps the GPU busy even when idle, so
  the broker unloads it after 10 minutes without a job (`MUCELENT_IDLE_UNLOAD_S` changes the time
  per kind; other models stay loaded until a different kind needs the GPU).
- **Queue estimate.** `/eta` feeds the "ready in" figure on the provider cards and progress screen.

## What works and what is simulated

Works, end to end, on CKB testnet (tx hashes in [docs/operating.md](docs/operating.md)):

- idea → draft → provider → top-up → channel → hold-invoice payment → render → settle → decrypt →
  a new version on credits, from the in-browser node;
- the same with Loop Garage's ACE Music songs, through the public site: paid 12 CKB, 90 s song
  rendered in 57.2 s with the model loaded cold, unlocked, then a new version in 30.9 s;
- the same purchase from a listener's own `fnn` over RPC, including resuming after a page reload;
- a preset draft through to a paid song, cover art and a lyrics rewrite that keeps the style, on
  the second provider;
- an instrumental from a one-line note: the brief kept the stated tempo and instruments in every
  draft tried, and two 60 s renders measured at the tempo asked for (80 and 174 BPM). Wording the
  arrangement as "starts with…, builds as…, ends with…" gave a clearer intro and fade than a list
  of stages, over three seeds; a mid-track event such as a drop is not reliably followed;
- the refund drill: the GPU broker is stopped mid-render, the provider cancels, the browser shows
  "Render failed — your payment was returned";
- cover art through the public site: four free previews in 47 s, two covers unlocked at 2 CKB each
  in 3.0 s from click to image, and a paid cover unlocked again after a reload with no new payment;
- a full song and an instrumental bought on a phone.

Simulated or limited:

- **One machine.** Both providers ("Night Owl Studio", 20 CKB; "Loop Garage", 12 CKB) run on one
  PC (driveThree, one Radeon RX 7900 XTX). Each has its own Fiber node, price and model list, but
  they share one GPU queue.
- **Testnet only.**
- **The top-up is a convenience, not an on-ramp.** It sends 1,000 testnet CKB from a faucet wallet
  Phill funds: once per node key and per address, at most three per IP and 40 in total per 24 h.
- **Free drafts are limited per IP address and per provider** (six an hour), not per person.
- **A free draft can time out.** In 2 of 4 tries on 2026-12-17/18 the lyrics model slowed to
  about 10 tokens/s and the draft hit the broker's 180 s limit; the page says so and a retry
  worked each time. The cause is not yet known.
- **Bring-your-own node was proven only on the same machine.** Over the internet your `fnn` needs
  to reach the provider's plain TCP P2P address, which is still a loopback address today.
- **Registry discovery uses an allowlist of registrant locks**, not open discovery. Both providers
  are registered on-chain (`0x37ea329fdb81cb568eaf1a0871781a972c1b24d345b5ab66a4b395088eb0568c`,
  `0x323e518c75aea898ea80b1faff2bb6cd457e038a3632e12ab5b840633bb1f063`) and the live site lists them from
  those cells; `site/providers.json` is only the fallback.
- **Pay first, for songs.** You pay before the render. The hold invoice means a failed render refunds you,
  but you are still trusting the provider to deliver a good song after it settles. Credits after
  the first render run on the provider's honesty. Cover art is see-first; songs are not yet.
- **The song credit follows the provider's current model**, not the model recorded with the song,
  so a provider that switches models would relabel its older songs.
- **Cover art limits.** One set of four per song (one retry if the render fails). No content
  filter on images or prompts. A preview can be screenshotted; the payment buys the full-size,
  unwatermarked file. A paid cover unlocks again only from the browser node that paid for it.
- **Not ready for mainnet on licence grounds.** YuE2 is non-commercial, and ACE Music's licence
  needs a separate written licence for a music-generation website, except a free, non-monetized
  demonstration. See [docs/submission.md](docs/submission.md).

## Versions

- Fiber: `fnn` v0.11.0-rc2 (`b6f722f`, 2026-12-02); `@nervosnetwork/fiber-js` 0.11.0-rc2.
  Still the newest release when checked on 2026-12-11.
- Text model: Ollama `qwen4:35b-a3b-q4_K_M`.
- Song: YuE2-3B + YuE2-Vae (`yue2-infer` 0.1.5) for Night Owl Studio; ACE Music v1 Flash
  (TimeDomain, `acemusic` 0.3.0, ROCm vLLM 0.34.0rc1, torch 2.13 + ROCm) for Loop Garage.
  Instrumental: Stable Audio 3 Medium.
- Cover art: FLUX.2 klein 4B (diffusers 0.43.0, `Flux2KleinPipeline`).
- GPU: ROCm 7.2 on gfx1100. See [docs/rocm-notes.md](docs/rocm-notes.md).

## Repository layout

| Path | What |
|---|---|
| `provider/` | Provider service (Python, FastAPI): hold invoices, encryption, settle/cancel, credits, cover art |
| `broker/` | Single-GPU job queue with text (Ollama), YuE2, ACE Music, Stable Audio 3 and FLUX.2 klein backends; each model's runner in `*_runner/` |
| `web/` | Listener app (Vite, React): screens, browser and RPC Fiber nodes, in-browser decrypt |
| `site/` | Site backend (Node, Hono): serves the app, provider list, registry reader, testnet top-up |
| `ops/` | `fnn` configs, systemd user units, Cloudflare Tunnel config, provider configs |
| `scripts/` | Model setup scripts, live-run drivers (`scripts/live/`), provider registration CLI |
| `docs/` | Technical breakdown, operating notes, spike results, licences, screenshots |

## Running it

Setup, units, ports and the live-run drivers are in [docs/operating.md](docs/operating.md).
In short, the demo runs as systemd user units: two `fnn` nodes, the broker, two providers, the
site and a Cloudflare Tunnel.

Model setup: `scripts/setup-yue2.sh`, `scripts/setup-sa3.sh` and `scripts/setup-flux.sh` build
fresh venvs for ROCm. ACE Music runs from its own install (`/data/ace-music`, overridable with
`MUCELENT_ACE_VENV` and `MUCELENT_ACE_MODELS`). There is no packaged provider install yet; the
operating notes show how the two demo providers are run.

A provider is configured by one YAML file (`ops/providers/a.yaml`, `b.yaml`): name, price,
kinds offered, credit costs, `song_engine: yue2 | ace`, cover price and caps.

## Tests

| Part | Command | Count (2026-12-18) |
|---|---|---|
| Broker | `cd broker && .venv/bin/pytest` | 279 |
| Provider | `cd provider && .venv/bin/pytest` | 223 |
| Web unit | `cd web && npx vitest run` | 296 |
| Web end-to-end (Playwright, fake node) | `cd web && npx playwright test` | 11 (+2 skipped) |
| Site | `cd site && npx vitest run` | 115 |

`npm run build` in `web/` also checks that no fake-node code reaches the production bundle.
The live testnet drivers (`scripts/live/drive.mjs`, `byo.mjs`) run the real flow headless against
the real site and are used for the results in [docs/operating.md](docs/operating.md).

## Licences and credits

Mucelent's code is new for this hackathon. Upstream code and model weights are listed in
[docs/third-party.md](docs/third-party.md).

- YuE2 weights by M-A-P: CC BY-NC 4.0 (non-commercial).
- Songs from Loop Garage are made with [ACE Music](https://acemusic.ai) v1 Flash, under the ACE
  Music v1 Flash Community License.
- Stable Audio 3 is under the Stability AI Community License; see [NOTICE](NOTICE).
  Powered by Stability AI.
- Cover art uses FLUX.2 klein 4B by Black Forest Labs (Apache-2.0).
- Lyrics use qwen4 by Alibaba Cloud (Apache-2.0).

Mucelent's own code is under the [MIT License](LICENSE). That licence does not cover the model
weights, which keep the licences above.

## AI use

The hackathon allows AI tools for research, development and documentation. Claude (Anthropic)
drafted the code under Phill's direction and review, drafted these documents, and drove the
scripted live testnet runs. Phill chose the product and made the design decisions recorded in
the spec, funded the testnet wallets, approved each live spend, and rewrote the documents.
Details in [docs/submission.md](docs/submission.md#ai-allowance-claim).
