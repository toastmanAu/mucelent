# Mucelent: hackathon submission

> DRAFT — Phill to rewrite in his own voice before submitting.

Entry for "Show Me the Use Case: Fiber Network Product Hackathon"
(https://talk.nervos.org/t/show-me-the-use-case-fiber-network-product-hackathon-announcement/11371).
Submitted through CKBoost. Deadline Fri 18 Dec 2026, 23:59 UTC.

The sections follow the announcement's deliverables list, in its order.

## Project summary

Mucelent turns a typed idea into a finished song. A local text model writes the lyrics and style
for free; the listener can also pick one of 80 style presets and only describe the subject. The
listener picks a GPU provider and pays once over Fiber. The provider renders the
song, encrypts it, and settles the payment. Settling reveals the preimage, and the preimage is the
song's decryption key, so the listener's own Fiber node receives the key at the moment the
provider is paid. If the render fails, the payment is returned.

Each provider chooses its own models. Night Owl Studio sings with YuE2 and Loop Garage with ACE
Music v1 Flash; instrumentals use Stable Audio 3, lyrics qwen4, and cover art FLUX.2 klein 4B.

Cover art shows the same primitive the other way round. After a song is unlocked, the provider
renders four cover images first, and the listener sees them as watermarked previews for free.
Unlocking one at full size is a 2 CKB hold invoice, and the preimage that settles it is the key
to that exact image. Paying is the same event as unlocking: about 3 seconds, no account, no
card, no escrow service.

The listener's Fiber node runs in the browser tab. Nothing needs installing, and the site never
holds the listener's funds or keys.

## Team

**Wyltek Industries.** One member: Phill (solo entry).

## Hosted product interface

https://mucelent.wyltekindustries.com (live since 2026-12-11)

The demo runs on CKB testnet. A "Top me up" button gives a new browser node 1,000 testnet CKB.

## Target audience and market research

- **Listeners:** hobby songwriters and content creators who want a song from an idea without a
  monthly subscription. They pay per song, in small amounts, with no account.
- **Providers:** people with a capable GPU that sits idle. They run the provider service with
  their own Fiber node, set a price, and get paid per request.

Subscription music generators charge a monthly fee for a credit allowance. Mucelent sells one
request at a time and lets the payment itself unlock the result. A card payment cannot do that,
because it cannot carry a decryption key.

### Market research (desk research, 11 Dec 2026)

Figures marked "company-claimed" are self-reported and unaudited. Sources marked † were taken
from search summaries and not opened in full; open them before relying on them.

**Demand is large, and mostly casual.**

- Suno says it has 2 million paid subscribers and $300M in annual recurring revenue, and that
  "over 100 million people have used Suno" (company-claimed, CEO post of 25 Feb 2026, reported by
  [Music Business Worldwide, 26 Feb 2026](https://www.musicbusinessworldwide.com/suno-hits-2m-paid-subscribers-300m-annual-revenue/)).
  Taken together, about 2 in 100 people who tried it pay. That ratio is our arithmetic on two
  company claims, not a published figure.
- Suno raised "over $400 million" at a $5.4B valuation in June 2026
  ([Suno blog, 3 Jun 2026](https://suno.com/blog/series-d-announcement)). The same post describes
  the use: birthday, graduation and work-event songs, families, first-time music makers.
- MIDiA put generative-AI and stem-separation tool revenue at $333M in 2025, with 63M monthly
  active users†
  ([trade coverage, Apr 2026](https://weraveyou.com/2026/04/ai-music-tools-651-percent-revenue-ims-2026/)).
  Grand View Research sizes the "AI music generator" market at $856M in 2025†
  ([report page](https://www.grandviewresearch.com/industry-analysis/ai-music-generator-market-report)).
  Estimates differ about threefold by definition, so we treat them as an order of magnitude.

**A subscription no longer means you keep what you make.**

- Suno's pricing page (read 11 Dec 2026, https://suno.com/pricing): Free has no commercial use
  and no monthly song downloads; Pro is $10 a month with 20 downloads; Premier is $30 with 60;
  Platinum is $120 with 120.
- The download caps began on 3 Sep 2026 and apply to older songs too
  ([Music Business Worldwide, 11 Aug 2026](https://www.musicbusinessworldwide.com/suno-limits-subscribers-downloads-per-month/)).
  On Pro and Premier that works out to about $0.50 per song you can keep ($10 / 20, $30 / 60).
  That is our arithmetic, and it is the nearest thing to a per-song price in this market.
- Udio disabled downloads on the day it settled with Universal Music Group (29 Oct 2025)†
  ([Rolling Stone](https://www.rollingstone.com/music/music-features/ai-music-universal-music-group-settlement-udio-1235457945/)).

**Licensing is reshaping the incumbents.**

- Warner Music Group settled with Suno and licensed it in November 2025
  ([Music Business Worldwide, 25 Nov 2025](https://www.musicbusinessworldwide.com/warner-music-group-settles-with-suno-strikes-first-of-its-kind-deal-with-ai-song-generator/)).
  Other label suits are reported as still open†. A new entrant carries the same training-data
  risk; see [Licensing and market viability](#licensing-and-market-viability).
- AI tracks passed 50% of daily uploads to Deezer in June 2026 but only 1 to 3% of streams, and
  in a Deezer/Ipsos survey of 9,000 people 97% could not tell AI music from human music
  ([Deezer newsroom, 21 Jul 2026](https://newsroom-deezer.com/2026/07/ai-music-exceeds-50-percent-daily-uploads-deezer/)).
  People make far more of this music than anyone listens to, which fits personal, one-off use.

**What this supports, and what it does not.**

- Supported: many people want a song now and then, few of them subscribe, and subscribers now
  get a limited number of songs they can keep. A product that sells one song, with the file
  delivered to the buyer, addresses that group.
- Not supported: we found no data showing that people prefer paying per song over subscribing.
  That is the assumption Mucelent has to test.
- No real price comparison is possible yet. Mucelent's 12 and 20 CKB prices are testnet values
  chosen for the demo, not a tested market price.

### User validation

None was done inside the hackathon window, and we say so. The first test is simple: share the
public link with people who have used Suno, and record whether they finish a purchase, how long
the wallet and channel steps take them, and whether they would pay per song.

## Product-market fit and user acquisition

Why Fiber fits: a song request is a small, one-off payment for compute, which is one of the
hackathon's suggested themes. The hold invoice lets the provider take payment only by releasing
the key, and lets it refund a failed render by cancelling. A cover art unlock is 2 CKB and takes
about 3 seconds, over the channel the listener already has.

How users would be acquired, in order:

1. **Free drafts as the hook.** Anyone can get lyrics for an idea without paying or signing up.
   Paying is the step after they like the draft. Style presets (80, in 12 genre groups) mean a
   first-time visitor needs no music vocabulary: they pick a genre and type a subject.
2. **Shareable songs.** Each finished song is a file the listener owns and can post. (A "made
   with Mucelent" link on shared songs is on the roadmap; it is not built.)
3. **The CKB and Fiber community first.** People who already hold CKB and want to try Fiber with
   something other than a transfer.
4. **GPU owners as providers.** Every provider has a reason to bring listeners to its own listing.

What would slow adoption, and has to be said: the first purchase from a provider includes a
channel opening on-chain (about 1 to 2 minutes on testnet), and a real launch needs mainnet CKB,
which most listeners do not hold.

## Video demonstration

https://mucelent.wyltekindustries.com/demo-video (script:  [video-script.md](video-script.md)).

## Technical breakdown: how Fiber is used

- **Hold invoice.** The provider calls `new_invoice` with a payment hash and no preimage. The
  listener's payment is held in the channel until the provider settles or cancels.
- **Preimage = key.** The preimage K is 32 random bytes. The song is encrypted with an AES-256-GCM
  key derived from K by HKDF. Settling reveals K to the payer's node, which checks
  `sha256(K)` against the payment hash and decrypts in the browser.
- **Browser node.** `@nervosnetwork/fiber-js` 0.11.0-rc2 runs in the tab. It is funded by the
  top-up, opens a channel directly to the chosen provider (no hub), and pays. A listener can use
  their own `fnn` over JSON-RPC instead.
- **Refunds.** A failed render, or a GPU broker unreachable for 60 s, makes the provider cancel the
  invoice. The held payment returns to the listener's channel.
- **Pay-first trade-off (songs).** The listener pays before the render, so anonymous visitors cannot queue
  unpaid work on the GPU. The hold invoice makes a failed render safe, and it makes the key release
  depend on the payment. It does not stop a dishonest provider from settling and then serving
  nothing useful. For songs, a render-first unlock is still on the roadmap.
- **See first, then pay (cover art).** The provider renders four images before any payment and
  serves 320 px watermarked previews. On "Unlock full size · 2 CKB" it picks a fresh K, encrypts
  that image (same MUC1 format), and returns a 2 CKB hold invoice for `sha256(K)`, 600 s expiry.
  The listener's node pays only if the amount equals the advertised cover price and the hash
  matches what the provider reported. When the payment is held, the provider checks the stored
  file decrypts with K, then settles; if it does not decrypt, it cancels and the 2 CKB goes back.
  The provider cannot take the money without handing over the key, and the listener cannot get
  the full image without paying. This is the stronger demonstration of the same primitive: the
  listener sees the work before paying.

Full detail, with a sequence diagram: [technical-breakdown.md](technical-breakdown.md).

## What works and what is simulated

### Works (CKB testnet, real nodes, real app)

Main run, in-browser node (2026-12-10/11, from [operating.md](operating.md)):

| Step | Result |
|---|---|
| Top-up, 1,000 CKB via `/api/topup` | `0x534a81e45b1eec2af448d742be4c4827d04c32f17dfe4fd9b4edf1554f749dee` (block 23,343,235) |
| Channel, 500 CKB, browser → Night Owl Studio | funding tx `0x0af52d93f17e536c006e4c9a9ec570a30b19b0f591bde4fd55fb705ad81f7cb4` (block 23,343,239) |
| 20 CKB hold invoice, settled | payment hash `0xdf22d56eac918f084aacfb2a0cd2dfe9351baa6d6a30c3ac2c3831103baab265` |
| Idea → unlocked song | 259 s, including a 108 s channel opening and a 90 s YuE2 song |
| One new version on credits (10 → 7) | 93 s |

The browser node reached the provider over the public `wss` address through the Cloudflare Tunnel.

Failure drill (broker stopped mid-render, after the fix): the provider cancelled and the browser
showed "Render failed — your payment was returned" 62 s later. Payment hash
`0xfda97ae50e8b92506c3422392f13ad2886403192a7c466a6a5a9d8f89f263e36`, invoice `Cancelled`,
no payment left held on the channel.

Bring your own node (2026-12-11): top-up
`0xdfb24bd88dea8e3a6750a2b7a9c35bc677b3a167ee9b096ef82f206a9ba2b4d2` (block 23,343,486), funding tx
`0xfabc6b7406541a30f442eb958bd29f064370f46e2838388f4bddd26971e89c78` (block 23,343,529), payment
hash `0x50bf6bfa0ce1b3a6bc1c5c1993e73fb6619c1118aff08654d455f5903c0dd41e`, settled. The page was
reloaded 20 s into the render; the app resumed after reconnecting and the song unlocked.
Idea → unlocked in 181 s.

Phone, public site (2026-12-11): Phill bought a song from Night Owl Studio on a phone, through
the public site at https://mucelent.wyltekindustries.com, with the in-browser node. Top-up
`0x0a8307e4d562f9f3d2c92f35a4d5ebc0eecfbf531d5ee85a71e826d6d0606249` (block 23,347,025), 20 CKB hold
invoice settled, payment hash `0x6782c41b006687b789c1a3d79b1d65a44e3bb6cc42e466fbf18806810f725a44`.
From the server logs: draft requested 12:01:55, top-up sent 12:02:32, paid request created
12:04:34, settled 12:06:21 (ACDT). That is 266 s from the draft request to settlement, with
107 s from the paid request to settlement.

Cover art, public site, fresh headless browser, Night Owl Studio (11 Dec 2026, UTC): top-up
`0x0c980c4fa3ec036a4dd5aa02ca8b245b35567270936d636c3772884f757afc04` (block 23,349,107); song
payment hash `0x084991cfb4ce7b3f960301c6d89a9cef7dcdccf4a79b377e830019b316cc236d`, 127 s from
"Pay 20 CKB" to unlocked.

| Step | Result |
|---|---|
| "Create cover art" → four previews | 47.2 s (model load 22.0 s, four images 17.2 s) |
| Unlock cover 1, 2 CKB | payment hash `0x0d794913622f6236baa76282b39383d3971b5da3e6f31871f24420d2e330b396`, 3.0 s click to image |
| Reload, reopen the song | cover 1 unlocked again in about 3 s, no new payment |
| Unlock cover 3, 2 CKB | payment hash `0x2f22df3b972bbfacf6673004cce87131d6290aba13b9939b42be4a23db8d8a32`, 3.0 s |
| Listener spend | 24 CKB over one channel |

A cancel drill on the same request showed that a cancelled cover invoice is replaced by one with
a new key and a new payment hash, and that the provider never put a key or a private file path in
the request view. Details in [operating.md](operating.md#cover-art-live-testnet-2026-12-11).

### Simulated or limited

- **All providers run on one machine.** "Night Owl Studio" (20 CKB, songs) and "Loop Garage"
  (12 CKB, songs and instrumentals) are separate processes on driveThree, one Radeon RX 7900 XTX.
  Each has its own Fiber node, price and model list. They share one GPU queue, so they are not
  independent operators.
- **Testnet only.** No real money moves.
- **The faucet top-up is a convenience, not a real on-ramp.** It sends 1,000 testnet CKB from a
  wallet Phill funds: once per node key and once per address, ever; at most three per IP per 24 h
  (IPv6 counted per /48); and at most 40 in total per 24 h (`FAUCET_DAILY_CAP`). A real product
  needs listeners to bring their own CKB.
- **Free drafts are limited per IP address and per provider.** Six an hour each (IPv6 counted per
  /48), at most two unpaid invoices open per IP, and drafts are refused while the GPU queue is
  busy. Failed and timed-out drafts are not counted. Many addresses still get more; it protects the
  GPU from casual overuse, not from a determined user.
- **Bring-your-own node was proven only locally.** Over the internet, a listener's `fnn` needs a
  reachable plain TCP P2P address for the provider (it cannot dial `wss`). Today that address is
  loopback. An https site calling a local `http://127.0.0.1` node may also be blocked by Chrome's
  Private Network Access rules; that is untested.
- **Registry discovery uses a configured lock allowlist, not open discovery.** The site only lists
  registry cells under locks the operator has added to `REGISTRY_LOCKS`.
  Both providers are registered (2026-12-11): Night Owl Studio
  `0x37ea329fdb81cb568eaf1a0871781a972c1b24d345b5ab66a4b395088eb0568c` (block 23,346,054), Loop Garage
  `0x323e518c75aea898ea80b1faff2bb6cd457e038a3632e12ab5b840633bb1f063` (block 23,346,055). The live
  site lists them from those cells; `site/providers.json` is the fallback.
- **Pay first, for songs.** The listener pays upfront for a song. The hold invoice makes that safe against a failed
  render, not against a dishonest provider. Credits after the first render are not enforced.
  Cover art is see-first; songs are not yet.
- **Cover art limits.** One set of four per song, with one retry if the render fails. No content
  filter on images or prompts; a real product needs one. A preview shows the whole picture at low
  resolution and can be screenshotted: the payment buys the full-size, unwatermarked file.
  Previews cost the provider GPU time before any payment, bounded by: a paid, settled song is
  required, one set per song, six sets per IP per hour, low queue priority. A paid cover unlocks
  again only from the browser node that paid. Cover files are never cleaned up (about 8–14 MB per
  song with covers). Not proven live: a cover unlock on a phone, a second provider, a cover job
  arriving while a song is queued (queue tests only).
- **Node outages are covered by tests only.** The cover art reviews found two latent weaknesses
  that were also in the older song payment code: a node that stays unreachable was treated as
  "invoice unknown" after about 70 minutes, and a failed settle could put raw node text in the
  log. Both are fixed in both paths. No node outage was staged on testnet to prove it live.
- **Public access.** The site and both provider APIs are public over a Cloudflare Tunnel.

## Roadmap and go-to-market

Roadmap, nearest first:

1. **Registry type script.** Deploy one well-known type script for `MUCPROV1` cells, so the site can
   find every provider with a single exact type search. That makes discovery open instead of
   allowlisted.
2. **Several machines, several operators.** Package the provider (service, `fnn`, broker, setup
   scripts) so another GPU owner can run it, and get at least one provider running somewhere
   other than driveThree.
   A permanent provider needs a dedicated GPU host: the demo shares a desktop PC. Buying one
   (about AUD $6,000) costs the same as about a year of hiring a 32 GB GPU server (about AUD $500
   a month). See [operating.md](operating.md#gpu-concurrency-memory-protection-and-hosting).
3. **Provider reputation.** Listener ratings tied to settled payment hashes, so only paying
   listeners rate. Later, a provider deposit in the registry cell that can be lost for bad service.
4. **Render first, then pay to unlock.** Done for images: cover art renders first, shows free
   previews, and uses the hold invoice only for the unlock (live on testnet since 2026-12-11).
   Next for songs: once providers run on their own machines, render a song before payment, let
   the listener hear a preview, and use the hold invoice only for the unlock.
5. **Mainnet.** Mainnet Fiber nodes, real CKB, no faucet, and a clear way for listeners to get CKB
   into a browser node or connect a wallet.
6. **Commercial models.** Move the default song model to one whose licence allows commercial use
   (see below), and let providers declare the licence of each model they offer.
7. Per-iteration micropayments, publishing finished songs to CKBFS, and a "made with Mucelent"
   link on shared songs.

Go-to-market: start with the CKB community on testnet and then mainnet, with free drafts as the
entry point and shared songs as the referral loop. Recruit providers from the same community,
since they already run nodes. First channels: a Nervos Talk post with
sample songs, the Build on CKB Telegram group, and the CKB community Discord.

## Licensing and market viability

- **YuE2 (song model).** The YuE2-3B and YuE2-Vae weights are CC BY-NC 4.0, and the optional
  RS-FTW-4.6B fine-tune is CC BY-NC-SA 4.0. NonCommercial means a provider cannot sell songs made
  with these weights, and Mucelent cannot run a paid song service on them on mainnet. The testnet
  demo moves no real value. A commercial launch has to use a different song model or get a
  commercial licence from the rights holders.
- **ACE Music v1 Flash (Loop Garage's song model).** ACE Music v1 Flash Community License
  (TimeDomain). Commercial use is allowed under US $500k annual revenue, but section 4.3 asks for a
  separate written licence for any website built mainly to generate music, whatever the revenue.
  Its exception (c) covers a free, non-monetized demonstration that is not presented as a
  production service; the testnet demo moves no real value and is presented as a demo. So ACE
  does not remove the mainnet blocker either: a paid song service on mainnet needs a licence from
  TimeDomain (or from YuE2's rights holders). The licence also requires "ACE Music" linked to
  https://acemusic.ai where music is made or played: the provider card, the song screen and the
  footer show it, and so does the README.
- **Stable Audio 3 (instrumental model).** Stability AI Community License. Free for research,
  non-commercial use, and commercial use by an entity under US $1M annual revenue. It requires a
  copy of the licence for users, the `NOTICE` file, and "Powered by Stability AI" shown on the
  product. The app footer shows it. Outputs must follow Stability AI's Acceptable Use Policy.
- **Gemma terms.** Stable Audio 3 bundles Google's T5Gemma text encoder, under the Gemma Terms of
  Use. Its use restrictions apply to the hosted service, and the Notice line is in `NOTICE`.
- **qwen4 (lyrics model).** Apache License 2.0 (Copyright 2026 Alibaba Cloud), read from the
  installed model with `ollama show qwen4:35b-a3b-q4_K_M --license`. It allows commercial use; the
  weights are only called locally, not redistributed.
- **FLUX.2 klein 4B (cover art model).** By Black Forest Labs, Apache License 2.0, ungated
  (`black-forest-labs/FLUX.2-klein-4B`, pinned revision). It allows commercial use. It runs
  locally through Hugging Face diffusers; the weights are not redistributed. We chose it over
  FLUX 3 klein, which has a gated custom licence. The model has no safety filter and Mucelent adds
  none yet (see the limits above).
- **Training data.** We do not know exactly what music the song models were trained on. Model
  makers in this field face open questions about training on copyrighted recordings. A commercial
  launch should prefer models with documented, licensed training data.
- **Voice likeness.** A model can produce a voice that sounds like a real singer. A real product
  needs terms that forbid imitating a named artist and a way to take down songs that do.
- **Providers are responsible for their models.** Each provider chooses the models it runs and
  must follow their licences. The registry and provider info should state the licence of each
  model, so listeners know what they can do with the song.
- **Ownership of output.** Under the Stability AI licence, generated outputs belong to the user who
  made them, as far as the law allows. YuE2's licence restricts commercial use of the output.
  The Apache-2.0 licence of FLUX.2 klein 4B places no restriction on the images.

## AI-allowance claim

The announcement allows AI tools for research, development and documentation, and lets a
successful submission claim up to $20 as an AI tooling allowance.
This entry claims the $20 allowance, for Claude Code (Anthropic), the tool used throughout.

- **Claude (Anthropic)** drafted the code under Phill's direction and review, wrote the tests,
  drove the scripted live testnet runs, and drafted these documents.
- **Phill** chose the idea and the product, made the design decisions recorded in the spec
  (pay-first hold invoice with the preimage as the key, browser node by default with
  bring-your-own node, one-machine simulation, all code written fresh), funded the testnet
  wallets, approved each live spend, reviewed the work, rewrote every document in his own voice
  and recorded the video.
- Local AI models are part of the product: qwen4 writes lyrics, YuE2, ACE Music and Stable Audio 3
  make the audio, FLUX.2 klein 4B makes the cover art.

## Third-party code and models

See [third-party.md](third-party.md) and [`NOTICE`](../NOTICE). In short: Fiber (`fnn` and
`fiber-js` 0.11.0-rc2, MIT for fiber-js), YuE2 (`yue2-infer`, CC BY-NC 4.0 weights), ACE Music v1 Flash (ACE Music v1 Flash Community
License), Stable Audio 3
(MIT code, Stability AI Community License weights, Gemma terms for the encoder), FLUX.2 klein 4B
(Apache-2.0 weights, run with diffusers), CCC, Ollama, and
the npm and PyPI packages listed there. None of Phill's earlier projects were copied or imported.
