# Mucelent: idea-to-song, paid once over Fiber, made by a network of GPU hosts

Design doc, 2026-12-10. Working name "Mucelent" (the project folder), not final.
Target: "Show Me the Use Case: Fiber Network Product Hackathon"
(https://talk.nervos.org/t/show-me-the-use-case-fiber-network-product-hackathon-announcement/11371).
**Hard deadline: Fri 18 Dec 2026, 23:59 UTC** (Sat 19 Dec ~09:29 ACDT). No extensions.

## 1. Intent and why

A Suno-style product. Someone types a plain idea ("sad country song about my dog")
and gets a finished song. Behind it:

- a local text model turns the idea into a style prompt and full lyrics;
- YuE2 renders a full song with vocals, or Stable Audio renders an instrumental;
- the listener pays once, upfront, over Fiber, and that payment buys a credit
  allowance to iterate on that one request;
- the songs are made by independent GPU operators ("providers") who run a
  packaged provider node. Anyone with a GPU can host one.

The "decentralised" claim rests on two things. Payment runs peer to peer over
Fiber, and the song's decryption key can only be released by the payment itself
(the provider is paid exactly when the listener's node learns the key). And generation comes from whichever provider the listener chooses, not
from one company.

Why this hackathon: it asks for a user-facing product that uses Fiber for a real
use case. Pay-as-you-go access to compute is one of its suggested themes, and
"pay once, the song unlocks the moment the provider is paid" is something a card
payment cannot do.

Commercial licensing of model output and training data is out of scope for the
build. No real value moves: CKB testnet only. Licensing still has to be addressed
in the written submission (market viability is judged); see §9.

## 2. Hackathon constraints (from the announcement post)

- **New projects only.** Exact text: "Pre-existing or repurposed projects are not
  eligible." **Decided by Phill: all of Phill's own repos are off limits; write
  everything fresh.** That includes open-palette (YuE2/SA3 workers, prompt wizard),
  fiber-wallet / chain-pay / neuron (Fiber RPC clients), html-jukebox / hot-chicks
  (CKBFS publishing) and any ROCm fixes kept in them. Reading them to remember how
  something behaves is fine; copying or importing is not.
  Allowed, and disclosed in the technical breakdown: upstream third-party code and
  packages (YuE's own inference code, Stable Audio's library, Fiber itself, pip/npm
  packages), third-party model weights already downloaded on `/data`, and Ollama.
- **Runtimes (builder's call):** do not reuse `/data/venvs/yue2` or
  `/data/venvs/stable-audio-3`, which may carry Phill's own patches. The repo ships
  its own setup script that builds fresh venvs from upstream requirements on ROCm.
  This doubles as the "a host can run it" install path. Budget time for
  rediscovering ROCm problems with YuE.
- **User-facing product.** "Infrastructure-focused projects are not eligible." The
  pitch, the site and the video lead with the listener. The provider network is
  shown as how it works, not as the product.
- **Deliverables:** a publicly hosted interface; a demo video; a technical
  breakdown including how Fiber is used; target audience / market / go-to-market;
  a roadmap; the AI-allowance claim. The submission must state what is fully
  working and what is mocked or simulated.
- **Fiber:** no shared LSP. We run our own testnet nodes.
- **Judged on (no weights):** functional completeness, user flow and experience,
  relevance to Fiber and CKB, technical soundness, user friendliness, market
  viability, documentation quality, practical usefulness, potential for further
  development.
- **AI use** is allowed. The organisers warn that unedited AI text scores badly and
  that entrants must be able to explain their code and README.

## 3. Goals, non-goals, anti-goals

**Goals**
- A stranger on the public URL can go from typed idea to a played, decrypted song
  with a real Fiber testnet hold-invoice payment in the flow.
- The key exchange works and can be shown: the song stays encrypted until the
  provider settles, and settling hands the listener the key.
- At least two providers with different prices or models, chosen by the listener.
- Credits: after the paid first render, the listener can iterate (rewrite lyrics,
  re-render, switch style) until the credits run out.
- A provider node that a host could run: one command, one config file.

**Non-goals**
- Mainnet, or real money.
- Accounts, logins, email.
- Protecting against a provider who delivers a *bad* song. The preview and
  (if time allows) ratings cover that; the exchange only guarantees delivery.
- Trustless enforcement of credits after the first render. Those run on the
  provider's honesty.
- Training or fine-tuning models.

**Anti-goals** (failure even if it technically works)
- A demo where Fiber is decorative: a payment that could be removed without
  changing anything. The payment must gate the key.
- Something that reads as infrastructure to the judges (a provider dashboard
  with a music feature attached).
- Anything that looks like it was carried over from open-palette.
- A flow that needs the listener to install a Fiber node or wallet to try it.
  (The browser node avoids this; the bring-your-own-node path is optional.)
- The site holding listener funds or keys.
- A demo that only works on localhost.

## 4. Approaches considered

1. **Thin new app using open-palette as the GPU backend.** Least new code. Ruled
   out by the "new projects only / repurposed" rule, and it would make the
   product depend on an existing application.
2. **Add the features inside open-palette.** Fastest first screen. Ruled out for
   the same reason, and it buries the provider-network story.
3. **New standalone repo with its own fresh inference workers (chosen).** Phill
   chose this: the hackathon needs a new, standalone project. The cost is writing
   the YuE2, Stable Audio and text-model workers again from the model libraries.

Payment-protection choices, also decided by Phill:
- Trust only (pay, hope): rejected, no answer to "what stops them taking the money".
- **Hold invoice settled on first delivery (chosen),** in the form **B1: the
  preimage is the decryption key** (§6).
- Pay per iteration (streamed micropayments): rejected, it drops "pay once upfront".
- B2, the user releases the preimage after listening: rejected, the provider can
  be stiffed.

## 5. What it is made of

```
 Listener's browser ─── public website (one origin, via Cloudflare Tunnel)
                              │
                     Listener's OWN Fiber node, in the tab (fiber-js / WASM)
                     or the listener's own fnn over RPC (advanced)
                     - opens a channel directly to the chosen provider
                     - pays the hold invoice, reads K, decrypts in the browser
                     Site backend: serves the app, reads the provider list
                     (registry), runs the testnet top-up faucet. Holds no
                     listener funds and no listener keys.
                              │  HTTP
          ┌───────────────────┼───────────────────┐
     Provider A           Provider B          (Provider C)
     own Fiber node       own Fiber node
     provider service     provider service
          └──── shared GPU job queue on driveThree ────┘
                text worker (Ollama) / YuE2 worker / Stable Audio worker
```

**Decided by Phill:** everything sits behind one website. For the hackathon all of
it runs on Phill's machine (driveThree: RX 7900 XTX 24 GB, ROCm). The multiple
providers are separate processes on that one machine, each with its own Fiber
testnet node, its own price and its own model list. This is stated openly as
simulated in the submission.

**Listener's node: decided by Phill, option C (2026-12-10).** The listener creates a
real channel with the service provider and pays over Fiber themselves. Nothing is
custodial.
- **Default path: a Fiber node in the browser** using `@nervosnetwork/fiber-js`
  (npm, same version as the node: 0.11.0-rc2 today). The node's key lives in the
  browser's storage. No install, so judges can try it.
- **Advanced path: bring your own node.** A listener who runs `fnn` gives the site
  their node's RPC address and the same flow runs against it.
- **Funding (builder's call):** the browser node needs testnet CKB to fund a channel.
  The site has a "top me up" button that sends a fixed amount of testnet CKB from a
  faucet wallet Phill funds, limited per browser/node so it cannot be drained. The
  Pudge faucet is linked as the alternative.
- **Channels:** one channel per provider the listener uses, opened directly (no hub),
  reused for later songs. Opening is an on-chain transaction, so the first purchase
  from a provider includes a confirmation wait; the UI shows it as its own visible
  step ("opening your channel with Provider A…"). Providers must accept inbound
  channels automatically, and the listener funds them (the listener is the payer).
- **Key loss:** if the listener clears browser storage, the browser node's key and its
  channel funds are gone. Testnet only, so acceptable; the UI warns once and offers a
  key export.

### Parts

- **Website (listener).** Idea box → generated lyrics and style shown for edit →
  pick a provider (price, models, credit table, queue length) → pay → progress →
  preview plays → "unlocked" moment when the payment settles → full song plays
  and downloads → iteration panel showing credits left. Simple, warm, one task per
  screen; the payment step must be visible, not hidden.
- **Provider service.** One process per provider. HTTP API for: describe self
  (price, credits, models), open a request (returns hold invoice), report request
  status, accept an iteration, fetch preview, fetch encrypted song. Talks to its
  own Fiber node RPC. Holds per-request state: K, payment hash, credits left,
  history of renders.
- **Workers.** New code. A text worker using Ollama (lyrics + style tags, structured
  output YuE2 understands: sectioned lyrics like `[verse]`, `[chorus]`). A YuE2
  worker and a Stable Audio worker, each a long-lived process with the model
  loaded on demand. **One GPU job at a time on driveThree**: a single queue shared
  by all local providers, with models unloaded between kinds of job so the 24 GB
  card is never asked to hold YuE2, Stable Audio and the LLM together.
- **Registry.** Where the site learns which providers exist. Tier 1: a config
  file. Tier 2: one CKB testnet cell per provider (endpoint, Fiber node id, price,
  credit table, models), read by the site; capacity acts as a deposit.
- **Provider dashboard** (tier 3): earnings, queue, price and credit settings.

## 6. The paid exchange (B1), step by step

1. The listener submits an idea to a chosen provider. If their node has no channel
   with that provider yet, it opens and funds one first (on-chain, one-time).
2. The provider makes a fresh random 32-byte key K and issues a **hold invoice**
   for `payment_hash = hash(K)`, for the price of the whole credit allowance.
   Confirmed in Phill's local Fiber source (`ckb-fiber`, Mar 2026):
   `new_invoice` takes `payment_hash` with no preimage ("hold invoice") and
   `settle_invoice` settles with the preimage. The hash function must match
   what the invoice declares (Fiber invoices carry a hash algorithm; use the same
   one for `hash(K)`).
3. The listener's node pays. The funds are held in the channel; neither side
   can spend them.
4. The provider confirms the payment is held, then writes lyrics (unless the
   listener already approved them) and renders.
5. The provider encrypts the full song with a key derived from K (AES-256-GCM),
   makes a short low-quality preview in the clear, and serves both.
6. The provider calls `settle_invoice` with K. The payment completes and K
   travels back to the payer.
7. The listener side reads K from the completed payment, checks `hash(K)`
   matches, decrypts and plays the song.
8. If the provider never settles, the held payment expires and the listener's
   funds return. The site shows that outcome as "refunded".

**What this does and does not guarantee (decided by Phill, 2026-12-10): pay first.**
The listener pays (the hold invoice locks their funds) *before* any render, so an
anonymous visitor cannot spam the single GPU without tying up their own money.
The cost: the provider can settle at any time, including without serving the song,
so the exchange is **not** atomic for the listener. The honest claim is "the key is
released only by the payment, and the payment hands it to you", not "you get the
song if and only if the provider is paid". The submission says this plainly.
Rejected for now: render first, then pay to unlock (a true atomic swap), because on
one demo machine it lets anyone queue unpaid renders. It goes in the roadmap for a
production build on dedicated provider servers, alongside provider reputation.

After step 6, the request has credits left. Each iteration (lyrics rewrite, new
render, style change, extend) spends credits per the provider's credit table and
is delivered unencrypted (or under the same K). **No further payment, no further
enforcement.**

Credits are tied to the request, and the request is tied to its payment hash.
No accounts.

**Preimage readback (checked 2026-12-10):** Phill's local checkout (Mar 2026)
does NOT return the preimage from `get_payment`. Upstream Fiber does:
`GetPaymentCommandResult.payment_preimage` ("the preimage learned from a successful
payment attempt") is present in release **v0.10.1** (13 Nov 2026) and in
v0.11.0-rc2. **Decision (Phill): all nodes run the newest Fiber release, currently v0.11.0-rc2 (2 Dec 2026).** Re-check for a newer release (rc3 / v0.11.0 final) at the start of the build and before the demo; pin the exact version used in the README. If the newest release breaks something in the spike, record it and raise it with Phill rather than silently dropping back to v0.10.1. The day-1 spike
proves it end to end on testnet with a **fiber-js browser node** as payer: browser
node funded -> opens a channel to a provider `fnn` -> pays a hold invoice -> provider
settles -> browser node reads `payment_preimage`. It and also checks: the hold invoice
timeout covers a queued render, and a held payment survives a provider node restart.

**Day-1 decision rule (builder's call):** if the readback works, carry on. If it
fails on the newest release, do not spend more than half a day patching Fiber: fall back to
"provider sends K right after settling" and say plainly in the submission that the
key handover then relies on the provider.

**Topology (decided by Phill):** the listener opens a channel directly with the
provider. No hub.

**Lyric drafts before payment (builder's call):** drafting lyrics and style from the
idea is free and done by the chosen provider's text worker, limited per browser
session (a few drafts) so an anonymous visitor cannot tie up the GPU. Free drafts are
the "try before you buy" step; the paid allowance starts at the first render.

## 7. Delivery tiers (scope for 8 days)

**Must ship**
- Public site with the full listener flow above, on a public URL.
- Text worker, YuE2 worker, Stable Audio worker, single GPU queue.
- Provider service with hold invoice, encrypt, settle, credits.
- Two or three providers on driveThree with their own testnet Fiber nodes that
  accept inbound channels.
- Listener's Fiber node in the browser (fiber-js): fund via top-up, open channel,
  pay, read K. Testnet top-up faucet with per-node limits.
- Provider list from a config file.
- Submission docs: what works, what is simulated, how Fiber is used.

**Should ship**
- Bring-your-own-node path (listener's `fnn` over RPC). Phill chose C, so both
  paths are in scope; the browser path ships first because judges will use it.
- CKB testnet registry cells for providers, read by the site.

**Nice to have**
- Provider dashboard. Ratings. Publishing finished songs to CKBFS.

## 8. Risks

- **Preimage readback** (§6). Day 1.
- **Render time vs. invoice expiry and visitor patience.** A YuE2 full song takes
  minutes; several judges at once means a queue. Show queue position and ETA;
  consider short default song lengths for the demo.
- **VRAM.** Only one big model resident at a time; text model choice must fit
  alongside nothing else (e.g. a 9B Qwen on Ollama with keep-alive off).
- **driveThree must be up and reachable** while judges look. Tunnel and services
  need to restart on their own.
- **fiber-js is a release candidate.** Browser storage, peer connections from a tab
  to a provider node (WebSocket transport, reachable through the tunnel), and
  behaviour when the tab is closed mid-payment all need proving on day 1.
- **Channel open wait** on first purchase (on-chain confirmation). Must be a clear
  UI step, not a frozen screen.
- **Faucet wallet** must hold enough testnet CKB for every judge's channel, and its
  per-node limit must stop one visitor draining it.
- **Provider nodes must be reachable** by browser nodes from the public internet.
- **Writing the workers fresh** costs more time than porting. Treat the YuE2
  worker as the second-riskiest item.

## 9. Submission story (not code, but judged)

- Audience: hobbyist songwriters and content creators who want a song from an idea
  without a subscription; GPU owners who want to earn from idle cards.
- Market viability needs an honest licensing section: which models allow
  commercial use and under what terms, training-data and voice-likeness risk, and
  how a real launch would choose models.
- Roadmap: render-first atomic unlock on dedicated provider servers, mainnet, listener wallets, registry on mainnet, ratings and
  stake/slash for providers, per-iteration micropayments, CKBFS publishing.

**Writing (builder's call):** Claude drafts the README, technical breakdown and video
script; Phill rewrites them in his own voice. The last full day before the deadline
is held for that and the video, because the organisers mark down unedited AI text.

## 10. Left to the builder

Language and framework for each part (the provider side is expected to be Python
because the models are Python; the site may be anything). Exact HTTP API shapes.
Encryption details beyond "AES-256-GCM keyed from K". Preview length and quality.
Credit prices. The registry cell's data layout. UI look and layout. Process
supervision and the tunnel setup.
