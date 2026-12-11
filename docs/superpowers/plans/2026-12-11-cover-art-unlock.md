# Cover Art Unlock Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** After a song is unlocked, the listener gets four free cover-art previews and unlocks any of them at full size with its own 2 CKB Fiber hold invoice whose preimage is that image's key.

**Architecture:** A new low-priority broker job kind `cover` renders four images with FLUX.2 klein 4B in its own runner venv. The provider keeps the full-size images private, serves watermarked previews, and on request encrypts one image under a fresh key and issues a hold invoice for it; a cover pass in the poll loop settles as soon as the payment is held. The app adds a cover card to the Song screen that pays with the existing listener node and decrypts in the browser.

**Tech Stack:** Python 3.12 (FastAPI provider, broker), diffusers `Flux2KleinPipeline` on PyTorch ROCm, Pillow, sqlite; TypeScript, React, Vite, vitest, Playwright; Fiber `fnn` v0.11.0-rc2 and `@nervosnetwork/fiber-js` 0.11.0-rc2.

**Spec:** `docs/superpowers/specs/2026-12-11-cover-art-unlock-design.md` (binding). The first design, `docs/superpowers/specs/2026-12-10-fiber-song-studio-design.md`, still applies.

## Global Constraints

- CKB testnet only. Never commit keys, node data, weights or binaries.
- A key K is never logged, never put in any HTTP response, never stored in the browser, and never revealed before its own payment settles. Redact K from error text the way `service._redact` does.
- The proven song flow must not change behaviour: every existing test in `provider/`, `broker/`, `web/` (unit and e2e) and `site/` keeps passing unchanged, except where a test asserts a list this plan extends (kinds, view fields).
- Fresh code only. Do not read, copy or import from the user's other repositories. Do not use ComfyUI, `/data/ComfyUI`, `/data/venvs/yue2` or `/data/venvs/stable-audio-3`. The image venv is `/data/mucelent/venvs/flux`; weights go under `/data/mucelent/cache`.
- Do not touch the `fnn` on ports 8230/8231, `~/.cloudflared/config.yml`, or the faucet key (`~/.local/share/mucelent/faucet.env`). Do not decrypt the provider `fnn` keys. Do not expose any new port publicly.
- Never `pkill -f` or `pgrep -f … | xargs kill`; stop processes by PID or with `systemctl --user`.
- The live services run from this checkout. Do not restart `mucelent-*` units or rebuild `web/dist` except in Task 6.
- One GPU, one model in memory. A `cover` job is low priority exactly like `lyrics` (`LOW_PRIORITY_KINDS`, same aging rule).
- Cover price default: 2 CKB = `200_000_000` shannons. Preview: 320 px wide JPEG with a visible "PREVIEW" watermark. Full size: 1024×1024 PNG. Four options per set, indices 0–3. Cover invoice expiry: 600 s (`INVOICE_EXPIRY_S`).
- File names served by the provider: `{rid}-c{i}-preview.jpg` and `{rid}-c{i}.muc`, where `rid` is 32 lowercase hex and `i` is 0–3. The plain full-size file lives under the provider's `.work` directory and is never served.
- Encryption is the existing MUC1 format: `crypto.encrypt_song(k, plaintext)` / `crypto.decrypt_song`, `crypto.new_key()`, `crypto.payment_hash(k)`. The browser uses the existing unlock code in `web/src/crypto/unlock.ts`.
- Commit messages: conventional type prefix, trailer `Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>`. Commit on branch `feat/cover-art`; do not push.
- Copy in the UI is plain and short, like the existing screens. No provider-supplied text is rendered as HTML.

## Review Focus

1. **Paying twice for one cover.** The listener double-clicks Unlock, or reloads mid-payment and clicks again. Expected: one open invoice per cover (the provider returns the same invoice while it is open) and the card disables Unlock while a payment for that cover is in flight or the provider reports it `invoiced`.
2. **Invoice expires or is cancelled, then the listener retries.** Expected: the row returns to `ready`, the next invoice uses a new K, a new blob and a new payment hash; the old blob is gone or overwritten and the old K can never decrypt the new blob.
3. **Provider restarts between "payment held" and "settled", or right after settling.** Expected: the cover pass picks the row up from sqlite (`invoiced`), settles a held one, and marks an already-`Paid` one `settled`; no in-memory-only state is needed to finish.
4. **A hostile or broken request id / index in the URLs** (`/requests/../covers/9/invoice`, `/files/…` path tricks, an index of 4, a request that is not settled). Expected: 404 or 409 with a reason, never a file outside the data dir, never a song file served through the cover pattern.
5. **The image render fails or the broker restarts mid-set.** Expected: all four rows `failed`, one retry allowed, a second failure final ("cover art isn't available for this song"); `invoiced`/`settled` rows are never replaced; the card never spins forever.

---

### Task 1: Spike — FLUX.2 klein on this GPU, and a 2 CKB hold invoice

**Files:**
- Create: `scripts/setup-flux.sh`
- Create: `scripts/spike/flux_klein.py`
- Create: `scripts/spike/cover_invoice.py`
- Modify: `docs/spike-results.md` (append a "Cover art spike" section)

**Interfaces:**
- Produces: the venv `/data/mucelent/venvs/flux` (built by `scripts/setup-flux.sh`, modelled on `scripts/setup-sa3.sh`: same env vars `MUCELENT_VENV_ROOT`, `ROCM_INDEX`, `TORCH_VERSION`, pinned versions, safe to re-run), and the weights for `black-forest-labs/FLUX.2-klein-4B` under `/data/mucelent/cache/flux2-klein-4b` (override `MUCELENT_FLUX_WEIGHTS`). Later tasks rely on both paths and on the measured numbers.

- [ ] **Step 1: Write `scripts/setup-flux.sh`.** Build the venv with `uv`, PyTorch from the ROCm index, pinned `diffusers`, `transformers`, `accelerate`, `safetensors`, `pillow`. Download the weights with `hf download` (the repo is ungated, Apache-2.0) into the cache path. End by printing `torch.cuda.is_available()` and the device name. Read `docs/rocm-notes.md` first: it records what already broke on this card.
- [ ] **Step 2: Run it.** Expected: exit 0, `True`, a Radeon RX 7900 XTX device name.
- [ ] **Step 3: Write `scripts/spike/flux_klein.py`.** Load `Flux2KleinPipeline` on the GPU, render four 1024×1024 images from one prompt with four different seeds at four steps, save PNGs to a directory given on the command line, print load seconds, seconds per image, and `torch.cuda.max_memory_allocated()`; sample `/sys/class/drm/card*/device/mem_info_vram_used` for the device-level peak. Stop the broker's models from interfering: check `curl -s http://127.0.0.1:8300/eta` shows an empty queue before running.
- [ ] **Step 4: Run it and look at the four images** (Read each PNG). Expected: four distinct, coherent images; no NaN/black frames. If the pipeline cannot run on ROCm after reasonable fixes (dtype, attention slicing, VAE on float32, MIOpen settings from `rocm-notes.md`), stop and report BLOCKED with the exact error: the spec says to ask before choosing another model.
- [ ] **Step 5: Write and run `scripts/spike/cover_invoice.py`.** Using the existing manual listener `fnn` (RPC `127.0.0.1:8252`, config `ops/fnn/listener/config.yml`, already has a 200 CKB channel to provider-b at RPC `127.0.0.1:8251`; see `docs/operating.md` "Bring-your-own node" and `scripts/spike/` for the RPC shapes): create a 2 CKB hold invoice on provider-b for `sha256(K)`, pay it from the listener node, wait for `Received`, settle with K, confirm the payer's `get_payment` returns K. Then pay a second 2 CKB hold invoice the same way and confirm both preimages are still returned. Print the two payment hashes; never print K. If the listener `fnn` is not running, start it the way `docs/operating.md` describes and stop it by PID afterwards.
- [ ] **Step 6: Append the results to `docs/spike-results.md`:** versions pinned, load time, time per image, both VRAM peaks, the two payment hashes, any ROCm fix needed, and GO or NO-GO.
- [ ] **Step 7: Commit** `scripts/setup-flux.sh scripts/spike/flux_klein.py scripts/spike/cover_invoice.py docs/spike-results.md` as `feat: spike FLUX.2 klein on ROCm and a 2 CKB hold invoice`.

### Task 2: Broker — the `cover` job kind

**Files:**
- Create: `broker/runners/flux_runner.py` (or beside the existing runner scripts; follow where `yue2`/`sa3` runner scripts live)
- Create: `broker/mucelent_broker/backends/flux.py`
- Modify: `broker/mucelent_broker/backends/runner.py` (only as far as needed for a runner that returns a directory)
- Modify: `broker/mucelent_broker/queue.py` (`LOW_PRIORITY_KINDS`), `broker/mucelent_broker/app.py` (`SubmitBody.kind`), `broker/mucelent_broker/__main__.py` (`KINDS`, `real_backends`, `VRAM_NEED_GIB`), `broker/mucelent_broker/fake.py`
- Test: `broker/tests/test_flux.py`, additions to `broker/tests/test_queue.py`, `broker/tests/test_vram.py`

**Interfaces:**
- Consumes: Task 1's venv, weights path and measured numbers.
- Produces: `POST /jobs {"kind":"cover","params":{"prompt": str, "count": 4}}`. Optional `"seed": int`. When the job is `done`, `result_path` is a directory holding exactly `0.png` … `{count-1}.png`, each 1024×1024. `prompt` must be a non-empty string of at most 600 characters; `count` an integer 1–4. Bad params fail the job with a `BackendError` message, as the other backends do.
- Produces: `FluxBackend` with `kind = "cover"`, `typical_s` from the measured time for four images, the same `load()/unload()/run(params, out_dir)` protocol.

- [ ] **Step 1: Write failing tests in `broker/tests/test_flux.py`** against a fake runner script (copy the pattern in `tests/test_sa3.py`): `test_run_returns_directory_with_count_pngs`, `test_rejects_empty_or_overlong_prompt`, `test_rejects_count_out_of_range`, `test_runner_reporting_a_missing_image_fails`, `test_unload_mid_run_raises_backend_error`. In `test_queue.py`: `test_cover_is_low_priority_like_lyrics` (a `cover` submitted before a `song` runs after it; after `LYRICS_MAX_WAIT_S` it takes its turn). In `test_vram.py`: the default gate includes a `cover` need.
- [ ] **Step 2: Run them; expect failures** (`ModuleNotFoundError: mucelent_broker.backends.flux`, and the kind assertions).
- [ ] **Step 3: Implement.** `FluxBackend(RunnerBackend)` in `backends/flux.py`; the runner script loads the pipeline once and renders `count` seeds per job line. Extend `RunnerBackend` minimally so a subclass can validate a directory result; YuE2 and SA3 behaviour and tests stay unchanged. Add `"cover"` to `LOW_PRIORITY_KINDS`, `SubmitBody.kind`, `KINDS`, `real_backends()` and `FakeBackend`. Set `VRAM_NEED_GIB["cover"]` to Task 1's device-level peak rounded up plus about 1 GiB, with the measurement in the comment.
- [ ] **Step 4: Run `broker/.venv/bin/python -m pytest -q` in `broker/`.** Expected: all pass, including the previous 145.
- [ ] **Step 5: Real run without touching the live unit:** start a second broker on port 8399 with a temporary work dir (`MUCELENT_BROKER_WORK` or the existing override; read `app.default_work_dir`), submit one `cover` job, confirm four PNGs, stop it by PID. Record seconds in the report.
- [ ] **Step 6: Commit** as `feat: cover job kind on the GPU queue (FLUX.2 klein)`.

### Task 3: Provider — cover storage, rendering a set, previews, the view

**Files:**
- Create: `provider/mucelent_provider/cover_store.py`
- Create: `provider/mucelent_provider/covers.py`
- Modify: `provider/mucelent_provider/config.py`, `provider/mucelent_provider/media.py` (image preview helper), `provider/mucelent_provider/service.py` (wire-up only: construct `CoverService`, call its tick, add its routes, add `covers` to the view, extend file serving), `provider/mucelent_provider/broker_client.py` (`JobKind`), `provider/pyproject.toml` (Pillow)
- Test: `provider/tests/test_cover_store.py`, `provider/tests/test_covers.py`

**Interfaces:**
- Consumes: Task 2's job contract.
- Produces, config: `cover_price_shannons: int = 0` (0 = off) and `covers_per_ip_per_hour: int = 6`.
- Produces, `/info`: adds `"cover_price_shannons": int` (0 when off).
- Produces, `cover_store.CoverStore(conn_or_path)` on the same sqlite file, table `covers(request_id, idx, state, payment_hash, k, preview_path, plain_path, blob_path, settle_failures, invoiced_at, PRIMARY KEY(request_id, idx))` and a small `cover_sets(request_id PRIMARY KEY, attempts, job_state)` (or equivalent) so "one retry" survives a restart. Methods: `start_set(rid) -> int` (attempt number; raises `SetExists` / `SetFailedFinal`), `set_state(rid) -> "none"|"making"|"ready"|"failed"|"unavailable"`, `mark_ready(rid, idx, preview_path, plain_path)`, `mark_set_failed(rid)`, `covers(rid) -> list[Cover]`, `get(rid, idx) -> Cover`, `list_in(states) -> list[Cover]`, `set_invoice(rid, idx, k, payment_hash, blob_path)`, `key(rid, idx) -> bytes`, `transition(rid, idx, to)`, `bump_settle_failures(rid, idx) -> int`. `Cover` has no `k` field.
- Produces, HTTP:
  - `POST /requests/{rid}/covers` → 200 with the `covers` object below. Errors: 404 `not_found`; 409 `not_settled`; 400 `covers_off`; 429 `cover_limit`; 503 `broker_unavailable`; 409 `covers_unavailable` (second failure). A call while a set exists returns the existing set (200).
  - `GET /requests/{rid}` gains `"covers": {"state": "none"|"making"|"ready"|"failed"|"unavailable", "price_shannons": int, "items": [{"index": 0..3, "state": "ready"|"invoiced"|"settled", "preview_url": "/files/{rid}-c{i}-preview.jpg", "payment_hash": str|null, "blob_url": str|null}]}`; `items` is empty unless the set is `ready`. When covers are off the field is `null`. `payment_hash` and `blob_url` are set only in `invoiced` and `settled`.
  - `GET /files/{name}` also serves the two cover patterns, with media types `image/jpeg` and `application/octet-stream`.
- Produces, `CoverService`: `async tick()` (this task: poll the broker job of each `making` set; on `done` build previews and plain copies and mark rows `ready`; on `failed`/lost mark the set failed) and `requeue_on_startup()` (a set `making` at startup has lost its broker job: mark it failed, which allows the retry).

- [ ] **Step 1: Write failing tests.** `test_cover_store.py`: `test_start_set_once_then_exists`, `test_failed_set_allows_one_retry_then_final`, `test_retry_never_replaces_invoiced_or_settled_rows`, `test_cover_dataclass_has_no_key`, `test_set_invoice_then_key_round_trip`. `test_covers.py` (FastAPI test client with the fakes used in the existing provider tests): `test_start_requires_settled_request` (409 `not_settled`), `test_start_when_off_is_400`, `test_start_submits_one_cover_job_with_prompt_from_idea_and_style` (prompt contains the idea and style and ends with "no text, no lettering"; at most 600 chars), `test_second_start_returns_existing_set`, `test_done_job_makes_four_ready_items_with_previews` (previews are JPEG, 320 px wide, and differ from a plain downscale: the watermark is drawn), `test_failed_job_marks_set_failed_and_second_failure_is_final`, `test_view_never_contains_k_or_plain_path`, `test_cover_limit_per_ip` (seventh start in an hour from one client is 429), `test_files_serves_preview_but_not_plain_or_out_of_range_index` (`-c4-preview.jpg`, path tricks and the plain name are 404), `test_info_reports_cover_price`.
- [ ] **Step 2: Run them; expect failures.**
- [ ] **Step 3: Implement.** Keep `service.py` changes to wiring; the logic lives in `covers.py` and `cover_store.py`. The preview helper in `media.py` uses Pillow: resize to 320 px wide, draw "PREVIEW" diagonally and semi-transparent, save JPEG quality 80. Plain copies go to `self.work_dir`. Use `_write_atomic` for every file.
- [ ] **Step 4: Run `provider/.venv/bin/python -m pytest -q` in `provider/`.** Expected: all pass, including the previous 109.
- [ ] **Step 5: Commit** as `feat: provider renders a cover set and serves watermarked previews`.

### Task 4: Provider — cover invoices and the settle pass

**Files:**
- Modify: `provider/mucelent_provider/covers.py`, `provider/mucelent_provider/service.py` (open-invoice counting only)
- Test: `provider/tests/test_cover_payments.py`

**Interfaces:**
- Consumes: Task 3's `CoverStore`, `CoverService`, and the existing `FiberRpc.new_hold_invoice(amount_shannons, payment_hash, description, expiry_s)`, `invoice_status(payment_hash) -> "Open"|"Received"|"Paid"|"Expired"|"Cancelled"`, `settle(payment_hash, preimage)`, `cancel(payment_hash)`.
- Produces: `POST /requests/{rid}/covers/{i}/invoice` → `{"invoice_address": str, "payment_hash": str, "amount_shannons": int}`. Errors: 404 `not_found` (unknown request, index outside 0–3, covers off); 409 `not_ready` (set not ready, or this cover already `settled`); 429 `open_limit` / `too_many_open`; 502 `fiber_unavailable`.
- Behaviour: a `ready` cover gets a new K, `encrypt_song(K, plain bytes)` written to `{rid}-c{i}.muc`, the row set to `invoiced` with K and the hash stored before the node is called, then the hold invoice; if the node call fails the row returns to `ready` and the hash is cancelled best-effort. An `invoiced` cover returns its open invoice again (store the invoice address, or re-derive; the response must be the same invoice). The cover pass in `tick()` handles rows in `invoiced`: `Received` → check the blob decrypts with K, `settle`, mark `settled`; `Paid` → `settled`; `Expired`/`Cancelled` → back to `ready` with hash, K and blob cleared; a failed settle increments `settle_failures`, and at 3 the invoice is cancelled and the row returns to `ready`; an unknown invoice older than `STALE_INVOICE_S` → `ready`.
- Caps: each `invoiced` cover counts as one open unpaid invoice for its client (`open_invoices_of`) and toward `max_open_invoices`; the song-request path counts covers too.

- [ ] **Step 1: Write failing tests** with the fake Fiber RPC used by the existing provider tests: `test_invoice_for_ready_cover_is_a_hold_invoice_for_price_and_hash_of_k`, `test_invoice_response_and_view_never_contain_k`, `test_second_call_returns_the_same_open_invoice`, `test_held_payment_settles_on_next_tick_and_blob_decrypts_with_k`, `test_paid_status_after_restart_marks_settled`, `test_expired_invoice_returns_to_ready_and_next_invoice_has_new_hash_and_new_blob` (the old K fails to decrypt the new blob), `test_three_failed_settles_cancel_and_return_to_ready`, `test_node_failure_on_invoice_leaves_cover_ready`, `test_settled_cover_cannot_be_invoiced_again`, `test_index_out_of_range_or_unsettled_request_is_refused`, `test_open_cover_invoices_count_toward_per_ip_and_global_caps`, `test_k_is_redacted_from_logged_settle_errors` (caplog has no hex of K).
- [ ] **Step 2: Run them; expect failures.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run the full provider suite.** Expected: all pass.
- [ ] **Step 5: Commit** as `feat: pay-to-unlock hold invoices for cover art`.

### Task 5: App — the cover card

**Files:**
- Create: `web/src/screens/CoverCard.tsx`, `web/src/screens/CoverCard.test.tsx`
- Modify: `web/src/api/provider.ts` (+ its tests), `web/src/screens/Song.tsx`, `web/src/screens/Job.tsx`, `web/src/styles` (existing tokens only), `web/e2e/fakeProvider.ts`, `web/e2e/flow.spec.ts`

**Interfaces:**
- Consumes: Task 3 and 4's HTTP contract; `ListenerNode.openChannel`, `inspectInvoice(invoice) -> {paymentHash, amountShannons, currency}`, `pay(invoice, expectedPaymentHash)`, `waitPreimage(paymentHash, signal)`; the decrypt function in `web/src/crypto/unlock.ts`; `ProviderClient.fetchBytes`.
- Produces, `provider.ts`: `ProviderInfo.coverPriceShannons: bigint` (0n when absent); `RequestView.covers: CoverSet | null` with `CoverSet {state: "none"|"making"|"ready"|"failed"|"unavailable"; priceShannons: bigint; items: CoverItem[]}` and `CoverItem {index: number; state: "ready"|"invoiced"|"settled"; previewUrl: string; paymentHash: string|null; blobUrl: string|null}`; `ProviderClient.startCovers(id, signal?) -> Promise<CoverSet>`; `ProviderClient.coverInvoice(id, index, signal?) -> Promise<{invoice: string; paymentHash: string; amountShannons: bigint}>`. A provider that omits `covers` parses as `null` (older providers keep working). Unknown states are a `ProviderProtocolError`.
- Produces, `CoverCard`: props `{provider: ProviderClient; node: ListenerNode; entry: ProviderEntry; requestId: string; covers: CoverSet | null; onChanged: () => void}`; rendered by `Song` only when the song is unlocked and `covers` is not null.

- [ ] **Step 1: Write failing unit tests** in `CoverCard.test.tsx` with `FakeNode` and a stubbed `fetch`: `shows Create cover art when no set exists and starts one`, `shows four previews when the set is ready` (previews are fetched as bytes and shown as blob URLs), `unlock checks the invoice amount and hash before paying` (a wrong amount or hash shows an error and `pay` is never called), `unlock pays, waits for the key, decrypts and shows the full image with Download`, `Unlock is disabled while a payment for that cover is in flight or the provider reports it invoiced`, `a settled cover unlocks again on mount without paying` (reload path: `waitPreimage` with the reported hash), `a failed payment shows the error and leaves the cover locked with a retry`, `failed set offers one retry; unavailable shows the final message`, `aborts fetches and waits on unmount`. In the `provider.ts` tests: parsing of `covers`, `null` when absent, protocol error on a bad state.
- [ ] **Step 2: Run them; expect failures.**
- [ ] **Step 3: Implement.** Before paying, call `openChannel(pubkey, node.peerAddress(...), undefined, signal, price)` as `Pay.tsx` does, so the peer is connected and 2 CKB is spendable. K lives only in component state for the decrypt and is dropped after. While the set is `making`, poll through the existing request-view polling in `Job.tsx` (do not add a second poller). Copy: "Cover art", "Create cover art", "Making four covers…", "Pick one to unlock at full size", "Unlock full size · 2 CKB", "Unlocked", "Download", "Cover art isn't available for this song."
- [ ] **Step 4: Extend `e2e/fakeProvider.ts` and add `flow.spec.ts` test "cover art: previews are free, one unlocks with its own payment, and it survives a reload".**
- [ ] **Step 5: Run `npx vitest run`, `npx tsc --noEmit -p .`, `npx playwright test` in `web/`.** Expected: all pass, including the previous 207 unit and 9 e2e. Do not run `npm run build`.
- [ ] **Step 6: Commit** as `feat: cover art card with pay-to-unlock on the Song screen`.

### Task 6: Go live on testnet and prove it

**Files:**
- Modify: `ops/providers/a.yaml`, `ops/providers/b.yaml` (`cover_price_shannons: 200000000`), `scripts/live/drive.mjs` (a `cover` step), `docs/operating.md`
- Modify (if the broker unit needs the venv root or weights path): `ops/systemd/mucelent-broker.service`

**Interfaces:**
- Consumes: everything above.
- Produces: the live stack serving covers at https://mucelent.wyltekindustries.com, and recorded evidence.

- [ ] **Step 1:** Confirm the queue is idle (`curl -s http://127.0.0.1:8300/eta`), then `systemctl --user daemon-reload` and restart `mucelent-broker`, `mucelent-provider-a`, `mucelent-provider-b`; run `npm run build` in `web/` (the site serves `web/dist`; the build runs `check-no-fakes`). Confirm all units `active` and `/info` on both public provider hosts reports the cover price.
- [ ] **Step 2:** Extend the live driver and run it against the public site with a fresh browser profile: buy a song, create cover art, unlock one cover, reload, confirm it unlocks again, unlock a second cover. Record: top-up tx, song payment hash, the two cover payment hashes, seconds from "Create cover art" to four previews, seconds from Unlock to the decrypted image.
- [ ] **Step 3:** Expiry drill: request a cover invoice, do not pay, wait past 600 s (or use the manual listener `fnn` to cancel), confirm the cover is `ready` again and a new invoice has a different payment hash.
- [ ] **Step 4:** Confirm the proven song flow still works live (the same run covers it) and that a `cover` job submitted while a song is queued runs after it.
- [ ] **Step 5:** Write the results into `docs/operating.md` (a "Cover art (live testnet)" section, and the measured VRAM/time in the GPU section). Commit as `feat: cover art live on testnet`.

### Task 7: Documents

**Files:**
- Modify: `README.md`, `docs/technical-breakdown.md`, `docs/submission.md`, `docs/video-script.md`, `docs/third-party.md`, `NOTICE` (if the model licence requires a notice)

- [ ] **Step 1:** Update each document, keeping its DRAFT banner and plain voice: what cover art does; why it is the render-first, atomic form of pay-to-unlock and how it differs from the pay-first song; the measured results and payment hashes from Task 6; the limits (no content filter, previews show the picture, one set per song); roadmap item 4 reworded as "done for images, next for songs"; FLUX.2 klein 4B (Apache-2.0) in the third-party list and the licensing section; new video shots for the cover unlock with their narration lines.
- [ ] **Step 2:** Check every number, hash and name against `docs/operating.md` and the code. Commit as `docs: cover art, the see-first form of pay-to-unlock`.
