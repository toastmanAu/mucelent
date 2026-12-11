# Cover art: see it first, then pay to unlock

Design doc, 2026-12-11. An addition to Mucelent (see
`2026-12-10-fiber-song-studio-design.md`). Hackathon deadline unchanged:
Fri 18 Dec 2026, 23:59 UTC.

## 1. Intent and why

Phill's words: "the demonstration of pay to unlock is the key here."

Buying a song is pay-first: the listener pays before anything exists, because a
song costs 90 s of GPU. That shows the hold invoice and the key release, but the
listener still trusts the provider to render something good.

Cover art shows the other half. An image takes seconds, so the provider can
render before any payment. The listener sees four previews, picks one, and pays
a small hold invoice. The encrypted full-size image already exists, so the
provider settles at once, and settling releases the key. The listener sees what
they are buying and nobody has to be trusted. This is roadmap item 4 of the
submission ("render first, then pay to unlock"), working, for a second kind of
output.

## 2. Goals, non-goals, anti-goals

Goals

- After a song or instrumental is unlocked, the listener can ask for cover art
  and gets four options as free previews.
- Unlocking one option is a separate Fiber hold-invoice payment of 2 CKB over
  the channel that is already open. The preimage is that image's key.
- The full-size image decrypts in the browser, shows beside the song, and can
  be downloaded.
- It survives a reload: unlocked covers unlock again from the paying node, the
  way songs do. No key is stored in the browser.
- Works with the in-browser node and with a listener's own node.

Non-goals

- No image generation as a product of its own (no "make me an image" entry).
- No regenerating a set, no editing the prompt, no choosing sizes or styles.
- No embedding the cover into the audio file.
- No 3D models (roadmap only).

Anti-goals

- Mucelent must not start to read as a general GPU marketplace. Cover art is
  only reachable from a song the listener has already paid for.
- The song flow that is proven on testnet must not change behaviour.
- No key may be logged, stored in the browser, or returned before its own
  payment settles.

## 3. Constraints

- All constraints of the first design still hold: testnet only, the site never
  holds listener funds or keys, fresh code only, never commit keys.
- One GPU, one model in memory at a time. A cover job must never delay a paid
  render: covers queue behind songs and instrumentals, like free drafts.
- The image model runs in its own fresh venv under `/data/mucelent/venvs/`.
  ComfyUI and its model files are not used.
- Unpaid GPU work must stay bounded: previews are only offered on a settled
  request, one set per request.

## 4. Approaches considered

A. **Credit extra.** Spend credits on an owned song to get covers. Cheapest,
   but there is no payment, so it shows nothing about pay-to-unlock.
B. **See first, then pay to unlock.** Free previews, then a hold invoice per
   image. Chosen by Phill: it is the roadmap's atomic exchange, visible on
   camera in seconds.
C. **Bundled.** Covers ride on the song's key. Simplest, adds nothing.

## 5. Design

### Flow

1. The Song screen of an unlocked request shows "Create cover art".
2. The app calls the provider. The provider queues one `cover` job with the
   broker and the app shows "Making four covers".
3. The broker renders four 1024×1024 images. The provider keeps each full-size
   image privately (never served) and writes a 320 px watermarked JPEG preview.
4. The app shows the four previews and "Unlock full size · 2 CKB" on the
   selected one.
5. On Unlock the app asks the provider for that cover's invoice. The provider
   picks a fresh random 32-byte key K, encrypts the full-size image with the
   existing MUC1 format, and returns a hold invoice for `sha256(K)`, 2 CKB. The
   listener's node checks the amount and the hash against what the provider
   advertised, then pays. The encrypted image exists before the payment does.
6. The provider sees the payment held and settles immediately. The app waits for
   the preimage, checks it against the payment hash, fetches the blob,
   decrypts, and shows the full image with a Download button.
7. The other three stay available at 2 CKB each.

### Provider

- Config: `cover_price_shannons` (default 2 CKB; absent or 0 turns the feature
  off and `/info` says so). Both demo providers turn it on.
- Storage: a `covers` table, one row per option: request id, index 0–3, state
  (`pending`, `ready`, `invoiced`, `settled`, `failed`), payment hash, K,
  preview path, plain path, blob path. K is handled exactly like a song's K:
  never in any view, never logged.
- Files are served under a new, tightly matched name pattern
  (`{request id}-c{0-3}-preview.jpg`, `{request id}-c{0-3}.muc`), separate from
  the song pattern. The plain full-size file is never served.
- Endpoints, all keyed by the unguessable request id like iterations are:
  - `POST /requests/{rid}/covers` starts the set. Refused unless the request is
    settled; a second call returns the existing set.
  - Covers appear in `GET /requests/{rid}`: per option its state, preview URL,
    and, once invoiced, its payment hash and blob URL. Never K.
  - `POST /requests/{rid}/covers/{i}/invoice` returns the hold invoice. Calling
    it again while one is open returns the same invoice. After expiry or a
    cancel the row goes back to `ready`, and the next call makes a new K, a new
    blob and a new invoice, so a payment hash is never reused.
- A separate cover pass in the poll loop walks rows in state `invoiced` and
  asks the node for each invoice's status. Held: check the blob decrypts with
  K, then settle. Already paid (a crash after settling): mark `settled`.
  Expired or cancelled: back to `ready`. Three failed settles: cancel, so the
  payment returns.
- Each open cover invoice counts as one toward the existing per-IP (2) and
  global (20) caps on unpaid invoices. The card unlocks one cover at a time and
  each settles in seconds, so the cap is not normally met; if it is, the card
  shows the existing "too many open payments" message.
- Starting a set is limited to six per IP address per hour, like drafts.
- If the render fails, all four rows are `failed` and the listener may start
  the set once more. A second failure is final: the card says cover art is not
  available for this song. Rows that are `invoiced` or `settled` are never
  replaced.

### Broker

- A new job kind `cover`, low priority alongside `lyrics`, with the same
  aging rule so it is never starved.
- Backend: FLUX.2 klein 4B (Apache-2.0, ungated) through diffusers
  `Flux2KleinPipeline` on ROCm, in a runner subprocess like YuE2 and Stable
  Audio 3. Four seeds, four steps each. `scripts/setup-flux.sh` builds the venv
  and fetches the weights.
- The free-VRAM gate gets a measured need for `cover`.
- Prompt: a fixed template around the request's idea and style as the listener
  wrote them (already length-checked when the request was made), ending "no
  text, no lettering". No text-model call, so no extra model swap.

### App

- Song screen: a "Cover art" card under the player with the states
  not started → making → four previews → paying → unlocked.
- The Song screen is already reached through the gate that rebuilds the paying
  node after a reload (including the reconnect screen for a listener's own
  node), so a node is always present. Before paying, the card makes sure the
  channel to the provider is connected and has 2 CKB spendable, with the same
  call the Pay screen uses.
- Paying reuses the existing node code: inspect the invoice (amount must equal
  the advertised cover price, hash must match), pay, wait for the preimage.
- Nothing new is stored in the browser. The provider records a cover's payment
  hash before it returns the invoice and reports it in the request view; on
  reload, covers reported as settled are unlocked again by asking the paying
  node for the preimage of that hash.
- A failed payment shows the error with a retry, and the cover stays locked.
- The unlocked cover is shown as a blob URL (the page is cross-origin
  isolated), with Download.

## 6. My calls (not Phill's decisions)

- FLUX.2 klein 4B, not FLUX 3 klein: Apache-2.0 against a gated custom licence.
- The listener starts the set with a button; it is not rendered automatically
  on every song, to keep unpaid GPU work off the queue.
- One free set per request, no regenerate.
- Previews are 320 px with a visible "PREVIEW" watermark.
- Covers are offered for instrumentals as well as songs.
- 1024×1024, four seeds, four steps.
- Cover invoices expire after 600 s like song invoices.

## 7. Risks and what is honest to say

- **The model on this GPU is unproven.** FLUX.2 klein has not been run on ROCm
  in this project. The first task is a spike: four images, time and peak VRAM
  measured. If it does not run, stop and ask before choosing another model.
- **No content filter.** The prompt includes the listener's own idea text and
  the model has no safety filter. Only someone who has paid for a song reaches
  it, and it is testnet, but a real product needs a filter. This goes in the
  submission's limits.
- **Previews leak the composition.** A 320 px watermarked preview is enough to
  see the image. That is the point (see before you pay), and it is also why the
  unlock is cheap.
- **A screenshot of a preview is not protected,** only the full-size file is.
- **Small payments.** 2 CKB must be payable over the existing 200 CKB channel;
  the spike checks a 2 CKB hold invoice end to end, and that the in-browser
  node still returns the preimages of several earlier payments to one peer
  after a reload.

## 8. What is left to the builder

Table and column names, the watermark's look, the card's layout within the
existing design tokens, the exact prompt wording, and test structure.

## 9. After it works

Record a new demo (the cover unlock is the short, on-camera proof), and update
the README, the technical breakdown, the submission answers and the video
script.
