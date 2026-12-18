# Third-party code and models

Mucelent's own code is written for this project. These upstream pieces are used as they are,
not copied into the repository.

## YuE2 song backend (Task 9)

| What | Source | Licence | How Mucelent uses it |
|---|---|---|---|
| `yue2-infer` 0.1.5 (the `yue2` Python package: `YuE2Pipeline`, prompt protocol, sampler, NAR flow matching, VAE decode) | Wheel `yue2_infer-0.1.5-py3-none-any.whl` in the model repo https://huggingface.co/m-a-p/YuE2-3B, sha256 `8801e2c0d969db02df78d2994150b4ccd86077d87c24fdb8509b1f6f31462641` | The wheel ships only the YuE2 weight licence (CC BY-NC 4.0, which states it does not relicense code) and the notices below; no separate code licence is stated. Treated as "use as published, do not redistribute". | Installed into the YuE2 venv by `scripts/setup-yue2.sh` (`--no-deps`) and called as a library from `broker/yue2_runner/run.py`. |
| `modeling_yue2.py` (model architecture, `trust_remote_code` file) | https://huggingface.co/m-a-p/YuE2-3B | As above | Read only; the identical module inside `yue2-infer` is what runs. |
| `modeling_vae.py` Oobleck VAE + SnakeBeta, inside `yue2-infer` | Derived from stable-audio-tools (commit `a6ae0cdf`) and BigVGAN | MIT (Stability AI 2023), MIT (NVIDIA 2022) | Runs inside `yue2-infer`. |
| YuE2-3B weights | https://huggingface.co/m-a-p/YuE2-3B | CC BY-NC 4.0 | Default song model, loaded from the local HF cache. |
| YuE2-Vae weights | https://huggingface.co/m-a-p/YuE2-Vae | CC BY-NC 4.0 | Audio decoder (48 kHz stereo). |
| YuE2-RS-FTW-4.6B weights (community fine-tune, 38 layers) | Local copy at `/data/hf-models/YuE2-RS-FTW-4.6B` (HF repo `goldhub/YuE2-RS-FTW-4.6B`) | CC BY-NC-SA 4.0 | Optional, via `MUCELENT_YUE2_MODEL=/data/hf-models/YuE2-RS-FTW-4.6B`. |
| YuE2 model card and `examples/tonight-awake.json` | https://huggingface.co/m-a-p/YuE2-3B | CC BY-NC 4.0 | Read for the prompt format and section-tag spelling. |

Attribution, as the weight licence asks: songs are generated with **YuE2** (YuE2-3B or the
RS-FTW-4.6B fine-tune, decoded with YuE2-Vae), from https://huggingface.co/m-a-p/YuE2-3B.
The NonCommercial terms apply to generated output use under those weights; Mucelent is a
testnet hackathon demo.

### Python packages in the YuE2 venv (from PyPI / the PyTorch index)

| Package | Version | Licence |
|---|---|---|
| torch (ROCm 7.2 build, https://download.pytorch.org/whl/rocm7.2) | 2.14.1+rocm7.2 | BSD-3-Clause |
| transformers | 4.57.6 | Apache-2.0 |
| huggingface-hub | 0.36.2 | Apache-2.0 |
| safetensors | 0.7.0 | Apache-2.0 |
| accelerate | 1.13.0 | Apache-2.0 |
| tiktoken | 0.12.0 | MIT |
| numpy | 2.2.6 | BSD-3-Clause |
| scipy (48 kHz to 44.1 kHz resampling) | 1.16.3 | BSD-3-Clause |
| soundfile | 0.13.1 | BSD-3-Clause (libsndfile: LGPL-2.1) |

The weights themselves are not in the repository; they stay in `/data/huggingface-cache` and
`/data/hf-models`.

## ACE Music song backend (Loop Garage)

| What | Source | Licence | How Mucelent uses it |
|---|---|---|---|
| `acemusic` 0.3.0 (pipeline, session, option checks, WAV writer) | https://github.com/ACE-Music/ACE-Music-V1-Flash, commit `1ee1691`, installed at `/data/ace-music` | Apache-2.0 (code) | Called as a library from `broker/ace_runner/run.py`, in ACE's own venv (`/data/ace-music/.venv`). Generation options mirror open-palette's `studio/ace_worker.py` in Direct mode. |
| ACE Music v1 Flash weights (language model, DiT, decoder) | `/data/ace-music/models` | ACE Music v1 Flash Community License (TimeDomain, Inc.) | Loop Garage's song model (`song_engine: ace`, broker kind `song-ace`). |

Attribution, as the licence asks: "ACE Music" linked to https://acemusic.ai on the provider card and
the song screen for an ACE provider, in the footer, and in the README. Commercial use is limited by
the licence's section 4 (see "Licensing and market viability" in [submission.md](submission.md)):
a website built mainly for music generation needs a separate written licence from TimeDomain,
except a free, non-monetized demonstration.

### Python packages in the ACE venv

| Package | Version | Licence |
|---|---|---|
| vllm (ROCm build) | 0.34.0rc1.dev1108+gf8b29fab4.rocm100 | Apache-2.0 |
| torch (ROCm build) | 2.13.0+rocm10.0.0 | BSD-3-Clause and others (as published) |
| numpy | 2.4.6 | BSD-3-Clause |
| soundfile | 0.14.0 | BSD-3-Clause (libsndfile: LGPL-2.1) |

## Text model (drafts)

| What | Source | Licence | How Mucelent uses it |
|---|---|---|---|
| qwen4 35B-A3B, Q4_K_M (`qwen4:35b-a3b-q4_K_M`) | Ollama library model, pulled into the local Ollama on driveThree | **Apache License 2.0**, "Copyright 2026 Alibaba Cloud", as printed by `ollama show qwen4:35b-a3b-q4_K_M --license` on 2026-12-11 | Writes the draft lyrics and style through the broker's text backend (Ollama HTTP API on 127.0.0.1). Weights are not in the repository and are not redistributed. |

Apache 2.0 allows commercial use; redistributing the weights would need the licence text and any
NOTICE kept with them. Mucelent only calls the model locally.

## Stable Audio 3 instrumental backend (Task 10)

| What | Source | Licence | How Mucelent uses it |
|---|---|---|---|
| `stable-audio-3` 0.1.0 (the `stable_audio_3` package: DiT, SAME autoencoder, T5Gemma conditioner, sampler) | https://github.com/Stability-AI/stable-audio-3 at commit `4007b6f2987bcb760626c2b4ae3e3541753984e9`, archive sha256 `db5770798bf673f9421e22df5627b951b9c7cdb15815c38e27b433633b6f5723` (not on PyPI) | MIT (code) | Installed into the SA3 venv by `scripts/setup-sa3.sh` (`--no-deps`) and called as a library from `broker/sa3_runner/run.py` (`load_diffusion_cond` + `StableAudioModel.generate`). Not modified; the runner wraps the loaded model's `pretransform.decode` at run time to keep headroom (see `docs/rocm-notes.md`). |
| Stable Audio 3 Medium weights (`model.safetensors`, `model_config.json`) | https://huggingface.co/stabilityai/stable-audio-3-medium, local copy at `/data/models/stable-audio-3/medium` | **Stability AI Community License** (`LICENSE.md` in the weights dir, last updated 2024-07-05) | Instrumental model, loaded from the local directory (`MUCELENT_SA3_WEIGHTS` overrides). Nothing is downloaded: the runner points the T5Gemma conditioner at the bundled encoder instead of the config's `repo_id`, and runs with `HF_HUB_OFFLINE=1`. |
| T5Gemma `t5gemma-b-b-ul2` text encoder (bundled in the weights dir) | https://huggingface.co/google/t5gemma-b-b-ul2, redistributed inside the Stable Audio 3 repo | **Gemma Terms of Use** (`LICENSE_GEMMA.md` in the weights dir) | Encodes the style prompt for conditioning. |
| `small-sfx` weights | `/data/models/stable-audio-3/small-sfx` | Stability AI Community License | **Not used** (sound-effects model). |

### Obligations

**Stability AI Community License.** Research, non-commercial and commercial use by an entity
under US $1M annual revenue is free. Clause 4(a), because Mucelent makes a service that uses
the model available to third parties:

1. provide a copy of the Agreement to those third parties (link the weights' `LICENSE.md`, i.e.
   https://huggingface.co/stabilityai/stable-audio-3-medium/blob/main/LICENSE.md);
2. keep a "Notice" text file with the line *"This Stability AI Model is licensed under the
   Stability AI Community License, Copyright © Stability AI Ltd. All Rights Reserved"*. That is
   the repository's top-level `NOTICE`;
3. **prominently display "Powered by Stability AI"** on a related website, UI, blog post, about
   page or product documentation. Mucelent's site footer must show it (web task).

Clause 4(b): outputs must follow Stability AI's Acceptable Use Policy and must not be used to
create or improve another foundational generative AI model. Clause 4(c)(i): no trademark
licence beyond the "Powered by Stability AI" line. Clause 4(c)(iii): as between Mucelent and
Stability AI, generated outputs belong to the user who generated them, to the extent the law
allows.

**Gemma Terms of Use** (the bundled T5Gemma encoder). Section 3.2 and the Gemma Prohibited Use
Policy (https://ai.google.dev/gemma/prohibited_use_policy) apply to its use. Section 3.1 applies
to distribution, which includes offering its functionality as a hosted service: the site's
terms of use should carry the 3.2 use restrictions and tell users they apply; any
distribution other than a hosted service needs the Notice line *"Gemma is provided under and
subject to the Gemma Terms of Use found at ai.google.dev/gemma/terms"*, which is also in
`NOTICE`. Mucelent does not modify the encoder.

### Python packages in the SA3 venv (from PyPI / the PyTorch index)

Versions follow upstream's `uv.lock`, except torch and torchaudio (ROCm builds, see
`docs/rocm-notes.md`).

| Package | Version | Licence |
|---|---|---|
| torch (ROCm 7.2 build, https://download.pytorch.org/whl/rocm7.2) | 2.14.1+rocm7.2 | BSD-3-Clause |
| torchaudio (ROCm 7.2 build, `--no-deps`) | 2.11.0+rocm7.2 | BSD-2-Clause |
| transformers | 5.8.0 | Apache-2.0 |
| huggingface-hub | 1.7.1 | Apache-2.0 |
| tokenizers | 0.22.2 | Apache-2.0 |
| safetensors | 0.7.0 | Apache-2.0 |
| einops | 0.8.2 | MIT |
| einops-exts | 0.0.4 | MIT |
| numpy | 2.2.6 | BSD-3-Clause |
| scipy | 1.16.3 | BSD-3-Clause |
| soundfile | 0.13.1 | BSD-3-Clause (libsndfile: LGPL-2.1) |
| tqdm | 4.67.3 | MPL-2.0 and MIT |
| packaging | 26.0 | Apache-2.0 or BSD-2-Clause |

Attribution for generated instrumentals: made with **Stable Audio 3 Medium** by Stability AI.
Powered by Stability AI.

## FLUX.2 klein cover art backend

| What | Source | Licence | How Mucelent uses it |
|---|---|---|---|
| FLUX.2 klein 4B weights (Qwen3 text encoder, transformer, VAE; diffusers layout only) | https://huggingface.co/black-forest-labs/FLUX.2-klein-4B at revision `e7b7dc27f91deacad38e78976d1f2b499d76a294` (ungated), local copy at `/data/mucelent/cache/flux2-klein-4b` | **Apache License 2.0** (Black Forest Labs) | Cover art: four 1024×1024 images per set, four steps each, bf16 on ROCm. Fetched by `scripts/setup-flux.sh`; loaded by `broker/flux_runner/run.py` through diffusers `Flux2KleinPipeline`. Not modified, not redistributed. |

Apache 2.0 allows commercial use. Redistributing the weights would need the licence text and any
NOTICE kept with them; Mucelent only runs them locally. The model has no safety filter, and
Mucelent adds none yet.

### Python packages in the FLUX venv (`/data/mucelent/venvs/flux`, from PyPI / the PyTorch index)

Pinned by `scripts/setup-flux.sh`; versions as proven in `docs/spike-results.md`.

| Package | Version | Licence |
|---|---|---|
| torch (ROCm 7.2 build, https://download.pytorch.org/whl/rocm7.2) | 2.14.1+rocm7.2 | BSD-3-Clause |
| diffusers (`Flux2KleinPipeline`) | 0.43.0 | Apache-2.0 |
| transformers | 5.27.0 | Apache-2.0 |
| accelerate | 1.16.0 | Apache-2.0 |
| safetensors | 0.8.0 | Apache-2.0 |
| pillow | 13.0.0 | MIT-CMU |
| huggingface-hub | 2.7.0 | Apache-2.0 |

### Provider

The provider (`provider/`) now depends on **Pillow** (MIT-CMU; 13.0.0 in `provider/uv.lock`) to
make the 320 px watermarked JPEG previews.

## Site backend (Task 11)

npm packages in `site/` (exact versions pinned by `site/package-lock.json`). Mucelent's site
code is written for this project; these are installed, not copied.

| Package | Version | Licence | Use |
|---|---|---|---|
| hono | 5.0.1 | MIT | HTTP routing, body limit middleware |
| @hono/node-server | 2.1.11 | MIT | Node HTTP adapter, static files, peer address |
| @ckb-ccc/core | 1.24.0 | MIT | Testnet address parsing; building, signing and sending the top-up transaction |
| better-sqlite3 | 13.2.0 | MIT | Top-up limit store (bundles SQLite, public domain) |
| typescript (dev) | 7.0.2 | Apache-2.0 | Type checking |
| vitest (dev) | 5.1.2 | MIT | Tests |
| tsx (dev) | 4.23.15 | MIT | Runs the TypeScript entry point (`npm start`) |
| @types/node, @types/better-sqlite3 (dev) | 26.6.12, 9.6.0 | MIT | Type definitions |

`@ckb-ccc/core` pulls in further transitive dependencies (noble curves/hashes, bech32, ws,
ethers, @joyid/ckb); see the lock file.

## Web app (Task 12)

Mucelent's own code is written for this project; these are installed from npm, not copied.

| Package | Version | Licence | Use |
|---|---|---|---|
| react, react-dom | 19.3.1 | MIT | UI |
| idb | 8.0.4 | ISC | Small promise wrapper over IndexedDB (request persistence) |
| vite (dev) | 8.4.2 | MIT | Dev server and bundler |
| @vitejs/plugin-react (dev) | 6.3.1 | MIT | React transform for Vite |
| typescript (dev) | 7.0.2 | Apache-2.0 | Type checking |
| vitest (dev) | 5.1.2 | MIT | Tests |
| jsdom (dev) | 29.1.1 | MIT | Browser DOM for tests |
| fake-indexeddb (dev) | 6.2.9 | Apache-2.0 | IndexedDB in tests |
| @testing-library/react, @testing-library/dom (dev) | 16.3.3, 10.4.2 | MIT | Component tests |
| @types/react, @types/react-dom (dev) | 19.3.3, 19.3.0 | MIT | Type definitions |

The app footer names the model behind each job and carries the licence attributions: "Lyrics:
Qwen · Songs: YuE2 by M-A-P (CC BY-NC 4.0) or ACE Music v1 Flash, depending on the studio ·
Instrumentals: Stable Audio 3, Powered by Stability AI · Cover art: FLUX.2 klein by Black Forest
Labs". "Powered by Stability AI" links to https://stability.ai/ and "ACE Music" to
https://acemusic.ai. An ACE provider's card and its song screen also say "made with ACE Music".


## Listener Fiber node (Task 13)

Installed from npm into `web/`, pinned exactly; not copied.

| Package | Version | Licence | Use |
|---|---|---|---|
| @nervosnetwork/fiber-js | 0.11.0-rc2 | MIT | Fiber node in the browser (wasm + workers), used by `BrowserNode` |
| yaml | 2.9.1 | ISC | Editing fiber-js's default config (failsafe schema) for a browser node |

fiber-js brings `async-mutex` (MIT) and `stream-browserify` (MIT); see the lock file.

## Listener flow end-to-end tests (Task 16)

Dev dependencies of `web/`, installed from npm; none of them is in the production bundle
(`npm run build` greps `dist/` for the test-only node and fails if it is there).

| Package | Version | Licence | Use |
|---|---|---|---|
| @playwright/test (dev) | 1.65.2 (pinned: Chromium revision 1255) | Apache-2.0 | E2E runner and the screenshots in `web/e2e/` |
| hono (dev) | 5.0.1 | MIT | The in-process fake provider in `web/e2e/fakeProvider.ts` (same version as `site/`) |
| @hono/node-server (dev) | 2.1.11 | MIT | Serves that fake on a random local port |
| @types/node (dev) | 26.6.12 | MIT | Types for the e2e files only (`web/e2e/tsconfig.json`) |

Playwright downloads its own Chromium build (BSD-3-Clause, with the usual Chromium third-party
notices) into the user's cache; it is not part of the repository.

## Site (TypeScript) dependencies added for the provider registry (Task 19)

| Package | Version | Licence | How Mucelent uses it |
|---|---|---|---|
| `undici` (npm) | 8.14.1 (pinned) | MIT | `site/src/registry.ts`: an `Agent` with a connect-time `lookup` pin for registry `/info` fetches (SSRF / DNS-rebinding guard). Node's global fetch is undici, but Node does not export `Agent`, so the npm package is needed. |
