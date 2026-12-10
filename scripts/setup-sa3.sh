#!/usr/bin/env bash
# Build the Stable Audio 3 runtime in its own venv, on ROCm, for the Mucelent broker.
#
#   MUCELENT_VENV_ROOT  where venvs live          (default /data/mucelent/venvs)
#   ROCM_INDEX          PyTorch ROCm wheel index  (default: picked from /opt/rocm/.info/version)
#   TORCH_VERSION       torch to install          (default 2.14.1, same as the YuE2 venv)
#
# The venv ends up at $MUCELENT_VENV_ROOT/sa3. Re-running is safe: it reuses the venv and
# reinstalls the pinned packages. No weights are downloaded: the runner loads the local copy
# at /data/models/stable-audio-3/medium (override with MUCELENT_SA3_WEIGHTS). The script ends
# by printing torch.cuda.is_available() and the device name.
set -euo pipefail
export UV_LINK_MODE=copy   # venv and uv cache sit on different filesystems

VENV_ROOT="${MUCELENT_VENV_ROOT:-/data/mucelent/venvs}"
VENV="$VENV_ROOT/sa3"
TORCH_VERSION="${TORCH_VERSION:-2.14.1}"
TORCHAUDIO_VERSION="2.11.0"   # the last torchaudio release; see docs/rocm-notes.md
PYTHON_VERSION="3.12"

# Upstream inference library (not on PyPI): https://github.com/Stability-AI/stable-audio-3
SA3_COMMIT="4007b6f2987bcb760626c2b4ae3e3541753984e9"
SA3_SHA256="db5770798bf673f9421e22df5627b951b9c7cdb15815c38e27b433633b6f5723"
SA3_URL="https://github.com/Stability-AI/stable-audio-3/archive/${SA3_COMMIT}.tar.gz"

if [[ -z "${ROCM_INDEX:-}" ]]; then
    if [[ ! -r /opt/rocm/.info/version ]]; then
        echo "setup-sa3: /opt/rocm/.info/version not found; set ROCM_INDEX" >&2
        exit 1
    fi
    rocm_mm="$(cut -d. -f1,2 /opt/rocm/.info/version)"   # e.g. 7.2
    ROCM_INDEX="https://download.pytorch.org/whl/rocm${rocm_mm}"
fi

command -v uv >/dev/null || { echo "setup-sa3: uv is required" >&2; exit 1; }

echo "== venv: $VENV (python $PYTHON_VERSION)"
mkdir -p "$VENV_ROOT"
if [[ ! -x "$VENV/bin/python" ]]; then
    uv venv --python "$PYTHON_VERSION" "$VENV"
fi
PY="$VENV/bin/python"

echo "== torch $TORCH_VERSION from $ROCM_INDEX"
uv pip install --python "$PY" --index-url "$ROCM_INDEX" "torch==$TORCH_VERSION"
# torchaudio stopped at 2.11 and pins torch==2.11.0, so it goes in with --no-deps. Upstream only
# uses its pure-PyTorch transforms (Resample) on the inference path.
uv pip install --python "$PY" --index-url "$ROCM_INDEX" --no-deps "torchaudio==$TORCHAUDIO_VERSION"

# stable-audio-3 pins torch==2.7.1 (a CUDA build). Its other requirements are installed at the
# versions in its own uv.lock; the package itself goes in with --no-deps so the ROCm torch above
# is kept. No flash-attn: upstream falls back to PyTorch SDPA (see docs/rocm-notes.md).
echo "== upstream stable-audio-3 requirements (versions from its uv.lock)"
uv pip install --python "$PY" \
    "einops==0.8.2" "einops-exts==0.0.4" "numpy==2.2.6" "packaging==26.0" \
    "safetensors==0.7.0" "tqdm==4.67.3" "huggingface-hub==1.7.1" "transformers==5.8.0" \
    "soundfile==0.13.1" "scipy==1.16.3"

echo "== stable-audio-3 @ $SA3_COMMIT"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
curl -fsSL -o "$tmp/stable-audio-3-${SA3_COMMIT}.tar.gz" "$SA3_URL"
echo "$SA3_SHA256  $tmp/stable-audio-3-${SA3_COMMIT}.tar.gz" | sha256sum --check --quiet
uv pip install --python "$PY" --no-deps "$tmp/stable-audio-3-${SA3_COMMIT}.tar.gz"

echo "== check"
"$PY" - <<'EOF'
import torch, torchaudio, transformers, stable_audio_3
from importlib.metadata import version
print("torch", torch.__version__, "hip", torch.version.hip, "torchaudio", torchaudio.__version__)
print("transformers", transformers.__version__, "stable-audio-3", version("stable-audio-3"))
print("torch.cuda.is_available():", torch.cuda.is_available())
print("device:", torch.cuda.get_device_name(0) if torch.cuda.is_available() else "none")
EOF
