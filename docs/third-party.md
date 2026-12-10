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
