#!/usr/bin/env bash
# Build the FLUX.2 klein (4B) image runtime in its own venv, on ROCm, for Mucelent cover art.
#
#   MUCELENT_VENV_ROOT     where venvs live          (default /data/mucelent/venvs)
#   ROCM_INDEX             PyTorch ROCm wheel index  (default: picked from /opt/rocm/.info/version)
#   TORCH_VERSION          torch to install          (default 2.14.1, same as the other venvs)
#   MUCELENT_FLUX_WEIGHTS  where the weights go      (default /data/mucelent/cache/flux2-klein-4b)
#
# The venv ends up at $MUCELENT_VENV_ROOT/flux. Re-running is safe: it reuses the venv,
# reinstalls the pinned packages, and `hf download` skips files already present. The weights
# are black-forest-labs/FLUX.2-klein-4B (ungated, Apache-2.0) at a pinned revision, diffusers
# layout only. The script ends by printing torch.cuda.is_available() and the device name.
set -euo pipefail
export UV_LINK_MODE=copy   # venv and uv cache sit on different filesystems

VENV_ROOT="${MUCELENT_VENV_ROOT:-/data/mucelent/venvs}"
VENV="$VENV_ROOT/flux"
TORCH_VERSION="${TORCH_VERSION:-2.14.1}"
PYTHON_VERSION="3.12"
WEIGHTS="${MUCELENT_FLUX_WEIGHTS:-/data/mucelent/cache/flux2-klein-4b}"

FLUX_REPO="black-forest-labs/FLUX.2-klein-4B"
FLUX_REVISION="e7b7dc27f91deacad38e78976d1f2b499d76a294"

if [[ -z "${ROCM_INDEX:-}" ]]; then
    if [[ ! -r /opt/rocm/.info/version ]]; then
        echo "setup-flux: /opt/rocm/.info/version not found; set ROCM_INDEX" >&2
        exit 1
    fi
    rocm_mm="$(cut -d. -f1,2 /opt/rocm/.info/version)"   # e.g. 7.2
    ROCM_INDEX="https://download.pytorch.org/whl/rocm${rocm_mm}"
fi

command -v uv >/dev/null || { echo "setup-flux: uv is required" >&2; exit 1; }

echo "== venv: $VENV (python $PYTHON_VERSION)"
mkdir -p "$VENV_ROOT"
if [[ ! -x "$VENV/bin/python" ]]; then
    uv venv --python "$PYTHON_VERSION" "$VENV"
fi
PY="$VENV/bin/python"

echo "== torch $TORCH_VERSION from $ROCM_INDEX"
uv pip install --python "$PY" --index-url "$ROCM_INDEX" "torch==$TORCH_VERSION"

# Flux2KleinPipeline arrived in diffusers 0.37. The pins below are the versions this venv was
# proven with (docs/spike-results.md, "Cover art spike"). None of them depends on torch, so the
# ROCm build above is kept.
echo "== diffusers and friends"
uv pip install --python "$PY" \
    "diffusers==0.43.0" "transformers==5.27.0" "accelerate==1.16.0" \
    "safetensors==0.8.0" "pillow==13.0.0" "huggingface-hub==2.7.0"

# Diffusers layout only: the top-level flux-2-klein-4b.safetensors is a single-file copy of the
# transformer (another ~8 GB) and the JPEGs are README samples.
echo "== weights: $FLUX_REPO @ $FLUX_REVISION -> $WEIGHTS"
mkdir -p "$WEIGHTS"
"$VENV/bin/hf" download "$FLUX_REPO" --revision "$FLUX_REVISION" --local-dir "$WEIGHTS" \
    --include "model_index.json" --include "LICENSE.md" --include "scheduler/*" \
    --include "text_encoder/*" --include "tokenizer/*" --include "transformer/*" --include "vae/*"

echo "== check"
"$PY" - <<'EOF'
import torch, diffusers, transformers
print("torch", torch.__version__, "hip", torch.version.hip)
print("diffusers", diffusers.__version__, "transformers", transformers.__version__)
from diffusers import Flux2KleinPipeline  # noqa: F401  (fails here if diffusers is too old)
print("torch.cuda.is_available():", torch.cuda.is_available())
print("device:", torch.cuda.get_device_name(0) if torch.cuda.is_available() else "none")
EOF
