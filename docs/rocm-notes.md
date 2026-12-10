# ROCm notes

Problems hit while running Mucelent's GPU backends on driveThree (Radeon RX 7900 XTX, gfx1100,
24 GB, ROCm 7.2.2), and what fixed each.

## YuE2 (Task 9)

### 1. `yue2-infer` pins a CUDA torch

`yue2-infer` 0.1.5 requires `torch==2.10.0`. Installing it normally pulls the CUDA wheel from
PyPI. The PyTorch ROCm 7.2 index has no 2.10 build (it starts at 2.13); 2.10 exists only for
ROCm 7.0.

**Fix:** `scripts/setup-yue2.sh` installs `torch==2.14.1` from
`https://download.pytorch.org/whl/rocm7.2` (the index is picked from `/opt/rocm/.info/version`),
then the wheel's other pins as given, then the wheel itself with `--no-deps`. Nothing in
`yue2-infer` broke on 2.14.1: `enable_gqa` SDPA, CUDA (HIP) graphs and
`aten._flash_attention_forward` all work. Both AR stages report `execution: cuda_graph` and
`attention: flash`.

### 2. VAE decode spends minutes in MIOpen

On the first render, `Decoding audio` took **113 s** for 30 s of audio, with repeated warnings:

```
MIOpen(HIP): Warning [IsEnoughWorkspace] [GetSolutionsFallback WTI] Solver <GemmFwdRest>, workspace required: 129024000, provided ptr: 0 size: 0
```

MIOpen searches convolution kernels for the VAE's 1-D convs, and PyTorch gives it no
workspace, so it falls back to slow solvers. Measured on a 750-frame (30 s) decode in a fresh
process:

| Setting | 1st decode | 2nd decode |
|---|---:|---:|
| default (MIOpen) | 41.9 s | 4.3 s |
| `MIOPEN_FIND_MODE=FAST` | 1.0 s | 0.3 s |
| `torch.backends.cudnn.enabled = False` | 0.6 s | 0.3 s |

**Fix:** the runner sets `torch.backends.cudnn.enabled = False`, so PyTorch uses its own
convolution path instead of MIOpen. The decoded audio is bit-identical to the MIOpen path
(max abs difference 0.0 on a 300-frame test). Nothing else in YuE2 uses convolutions, and the
flash attention path does not go through cuDNN/MIOpen. A 90 s song now decodes in 3.4 s.

### 3. Slower AR decoding than the model card's 4090 numbers (accepted)

The model card gives ~139 tokens/s on an RTX 4090. Here the ABC plan runs at ~40–50 tokens/s
and the semantic stage at ~51–55 tokens/s with HIP graphs and flash attention. This is the
dominant cost (about 44 s of semantic tokens for a 90 s song). Not fixed; it fits the demo
budget. Possible later work: the card's `fp8` quantisation or the vLLM backend, neither tried.

### 4. Weight hashing on every load (mitigated)

`YuE2Pipeline` hashes every weight file with SHA-256 on each load, even with
`verify_hashes=False` (it still computes the identity). That is ~34 s for YuE2-3B + VAE from a
cold page cache and ~6 s warm. The broker reloads the song model whenever it switches kinds,
which is every request (lyrics first, then song).

**Fix:** the runner wraps upstream's `model_identity` with a cache keyed on each file's path,
size and mtime (`/data/mucelent/cache/yue2-identity.json`). The first load of a weight file
still runs the full upstream integrity check; later loads reuse it while the file is unchanged.
Load time dropped to 4–5 s for YuE2-3B.

### 5. uv hardlink warning (cosmetic)

The venv (`/data`) and uv's cache (`~/.cache`) are on different filesystems, so uv warns that
it falls back to copying. The setup script exports `UV_LINK_MODE=copy`.

### Not a problem

- `torch.cuda.is_available()` is `True` with no `HSA_OVERRIDE_GFX_VERSION`; gfx1100 is
  supported natively by the ROCm 7.2 wheels.
- BF16 works (`torch.cuda.is_bf16_supported()` passes the pipeline's check).
- `torch.cuda.set_per_process_memory_fraction` (used by the pipeline) works on HIP.
