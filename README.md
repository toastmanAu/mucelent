# Mucelent

> DRAFT — Phill to rewrite in his own voice before submitting.

Type an idea for a song. Get lyrics back for free. Pick a GPU provider, pay once over Fiber,
and the song unlocks the moment the provider is paid. Then make cover art for it: you see the
images first, and pay 2 CKB to unlock the one you want.

- Hosted: https://mucelent.wyltekindustries.com (live since 2026-12-11)
- Network: CKB **testnet** only. No real money moves.
- Hackathon: "Show Me the Use Case: Fiber Network Product Hackathon" (Nervos).
- More detail: [technical breakdown](docs/technical-breakdown.md),
  [submission answers](docs/submission.md), [video script](docs/video-script.md),
  [operating notes and live results](docs/operating.md), [third-party code and models](docs/third-party.md).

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
3. **Provider.** You pick a GPU provider. Each one shows its price, its models and its credit table.
   A song is rendered with YuE2 or [ACE Music](https://acemusic.ai) v1 Flash, depending on the
   provider; an instrumental with Stable Audio 3.
4. **Wallet.** A Fiber node starts in your browser tab. A testnet top-up button funds it, and it
   opens a channel straight to the provider. If you run your own `fnn`, you can use that instead.
5. **Pay.** Your node pays a Fiber **hold invoice**. The money is locked in the channel, not spent.
   From here on every screen carries a small "Fiber payment" trail: the payment hash and three
   steps, Held, Delivered and Settled, with a line saying what the payment is doing right now.
6. **Render.** The provider renders the song, encrypts it, and stores it.
7. **Unlock.** The provider settles the invoice. Settling reveals the preimage, and the preimage
   *is* the song's key. Your browser checks it against the payment hash and decrypts the song.
8. **Iterate.** The payment buys 10 credits for that request: a new song version costs 3, an
   instrumental 2, a lyrics rewrite 1 (provider defaults; providers can change them).
9. **Cover art.** Under an unlocked song, "Create cover art" renders four images (FLUX.2 klein 4B).
   You see them as small watermarked previews for free. Pick one, click "Unlock full size · 2 CKB",
   and the full image appears about 3 s later, with a Download button.

If the render fails, the provider cancels the invoice and your payment goes back to your channel.

Songs you have paid for are listed under "Your songs", named after the idea you typed, so you can
close the page and come back to play one or spend its credits.

### Two ways round: pay first, or see first

The song is pay-first. You pay 20 CKB, then the render happens, and a failed render refunds you.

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

See [docs/technical-breakdown.md](docs/technical-breakdown.md) for the sequence diagram, the
encryption format and the bugs found on the live testnet.

## What works and what is simulated

Works, end to end, on CKB testnet (tx hashes in [docs/operating.md](docs/operating.md)):

- idea → draft → provider → top-up → channel → hold-invoice payment → render → settle → decrypt →
  a new version on credits, from the in-browser node;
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
  in 3.0 s from click to image, and a paid cover unlocked again after a reload with no new payment.

Simulated or limited:

- **One machine.** Both providers ("Night Owl Studio", 20 CKB; "Loop Garage", 12 CKB) run on one
  PC (driveThree, one Radeon RX 7900 XTX). Each has its own Fiber node, price and model list, but
  they share one GPU queue.
- **Testnet only.**
- **The top-up is a convenience, not an on-ramp.** It sends 1,000 testnet CKB from a faucet wallet
  Phill funds: once per node key and per address, at most three per IP and 40 in total per 24 h.
- **Free drafts are limited per IP address and per provider** (six an hour), not per person.
- **Bring-your-own node was proven only on the same machine.** Over the internet your `fnn` needs
  to reach the provider's plain TCP P2P address, which is still a loopback address today.
- **Registry discovery uses an allowlist of registrant locks**, not open discovery. Both providers
  are registered on-chain (`0x37ea329fdb81cb568eaf1a0871781a972c1b24d345b5ab66a4b395088eb0568c`,
  `0x323e518c75aea898ea80b1faff2bb6cd457e038a3632e12ab5b840633bb1f063`) and the live site lists them from
  those cells; `site/providers.json` is only the fallback.
- **Pay first, for songs.** You pay before the render. The hold invoice means a failed render refunds you,
  but you are still trusting the provider to deliver a good song after it settles. Credits after
  the first render run on the provider's honesty. Cover art is see-first; songs are not yet.
- **Cover art limits.** One set of four per song (one retry if the render fails). No content
  filter on images or prompts. A preview can be screenshotted; the payment buys the full-size,
  unwatermarked file. A paid cover unlocks again only from the browser node that paid for it.
  Not yet tried on a phone or on provider-b.

## Versions

- Fiber: `fnn` v0.11.0-rc2 (`b6f722f`, 2026-12-02); `@nervosnetwork/fiber-js` 0.11.0-rc2.
  Still the newest release when checked on 2026-12-11.
- Text model: Ollama `qwen4:35b-a3b-q4_K_M`.
- Song: YuE2-3B + YuE2-Vae (`yue2-infer` 0.1.5) for Night Owl Studio; ACE Music v1 Flash
  (TimeDomain, `acemusic`, ROCm vLLM) for Loop Garage. Instrumental: Stable Audio 3 Medium.
- Cover art: FLUX.2 klein 4B (diffusers 0.43.0, `Flux2KleinPipeline`).
- GPU: ROCm 7.2 on gfx1100. See [docs/rocm-notes.md](docs/rocm-notes.md).

## Repository layout

| Path | What |
|---|---|
| `provider/` | Provider service (Python, FastAPI): hold invoices, encryption, settle/cancel, credits |
| `broker/` | Single-GPU job queue with text (Ollama), YuE2, ACE Music, Stable Audio 3 and FLUX.2 klein backends |
| `web/` | Listener app (Vite, React): screens, browser and RPC Fiber nodes, in-browser decrypt |
| `site/` | Site backend (Node, Hono): serves the app, provider list, registry reader, testnet top-up |
| `ops/` | `fnn` configs, systemd user units, Cloudflare Tunnel config, provider configs |
| `scripts/` | Model setup scripts, live-run drivers, provider registration CLI |

## Running it

Setup, units, ports and the live-run drivers are in [docs/operating.md](docs/operating.md).
Model setup: `scripts/setup-yue2.sh`, `scripts/setup-sa3.sh` and `scripts/setup-flux.sh` build
fresh venvs for ROCm. There is no packaged provider install yet; the operating notes show how
the two demo providers are run.

## Licences and credits

Mucelent's code is new for this hackathon. Upstream code and model weights are listed in
[docs/third-party.md](docs/third-party.md). YuE2 weights are CC BY-NC 4.0 (non-commercial).
Stable Audio 3 is under the Stability AI Community License; see [NOTICE](NOTICE).
Powered by Stability AI. Cover art uses FLUX.2 klein 4B by Black Forest Labs (Apache-2.0).
Songs from Loop Garage are made with [ACE Music](https://acemusic.ai) v1 Flash, under the ACE
Music v1 Flash Community License.

Mucelent's own code is under the [MIT License](LICENSE). That licence does not cover the model
weights, which keep the licences above.

## AI use

The hackathon allows AI tools for research, development and documentation. Claude (Anthropic)
drafted the code under Phill's direction and review, drafted these documents, and drove the
scripted live testnet runs. Phill chose the product and made the design decisions recorded in
the spec, funded the testnet wallets, approved each live spend, and rewrote the documents.
Details in [docs/submission.md](docs/submission.md#ai-allowance-claim).
