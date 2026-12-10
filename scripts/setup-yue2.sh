#!/usr/bin/env bash
# Build the YuE2 runtime in its own venv, on ROCm, for the Mucelent broker.
#
#   MUCELENT_VENV_ROOT  where venvs live          (default /data/mucelent/venvs)
#   HF_HOME             Hugging Face cache        (default /data/huggingface-cache)
#   ROCM_INDEX          PyTorch ROCm wheel index  (default: picked from /opt/rocm/.info/version)
#   TORCH_VERSION       torch to install          (default 2.14.1)
#
# The venv ends up at $MUCELENT_VENV_ROOT/yue2. Re-running is safe: it reuses the venv
# and reinstalls the pinned packages. The script ends by printing torch.cuda.is_available()
# and the device name.
set -euo pipefail
export UV_LINK_MODE=copy   # venv and uv cache sit on different filesystems

VENV_ROOT="${MUCELENT_VENV_ROOT:-/data/mucelent/venvs}"
VENV="$VENV_ROOT/yue2"
export HF_HOME="${HF_HOME:-/data/huggingface-cache}"
TORCH_VERSION="${TORCH_VERSION:-2.14.1}"
PYTHON_VERSION="3.12"

# The upstream inference package ships as a wheel inside the model repo (see its model card).
YUE2_REPO="m-a-p/YuE2-3B"
YUE2_WHEEL="yue2_infer-0.1.5-py3-none-any.whl"
YUE2_WHEEL_SHA256="8801e2c0d969db02df78d2994150b4ccd86077d87c24fdb8509b1f6f31462641"

if [[ -z "${ROCM_INDEX:-}" ]]; then
    if [[ ! -r /opt/rocm/.info/version ]]; then
        echo "setup-yue2: /opt/rocm/.info/version not found; set ROCM_INDEX" >&2
        exit 1
    fi
    rocm_mm="$(cut -d. -f1,2 /opt/rocm/.info/version)"   # e.g. 7.2
    ROCM_INDEX="https://download.pytorch.org/whl/rocm${rocm_mm}"
fi

command -v uv >/dev/null || { echo "setup-yue2: uv is required" >&2; exit 1; }

echo "== venv: $VENV (python $PYTHON_VERSION)"
mkdir -p "$VENV_ROOT"
if [[ ! -x "$VENV/bin/python" ]]; then
    uv venv --python "$PYTHON_VERSION" "$VENV"
fi
PY="$VENV/bin/python"

echo "== torch $TORCH_VERSION from $ROCM_INDEX"
uv pip install --python "$PY" --index-url "$ROCM_INDEX" "torch==$TORCH_VERSION"

# yue2-infer pins torch==2.10.0 (a CUDA build). Its other pins are installed as given; the
# wheel itself goes in with --no-deps so the ROCm torch above is kept. See docs/rocm-notes.md.
echo "== upstream YuE2 requirements"
uv pip install --python "$PY" \
    "transformers==4.57.6" "huggingface-hub==0.36.2" "safetensors==0.7.0" \
    "tiktoken==0.12.0" "numpy==2.2.6" "soundfile==0.13.1" "accelerate==1.13.0" \
    "scipy==1.16.3"

echo "== $YUE2_WHEEL from $YUE2_REPO"
wheel_path="$("$PY" -c "
from huggingface_hub import hf_hub_download
print(hf_hub_download('$YUE2_REPO', '$YUE2_WHEEL'))
")"
echo "$YUE2_WHEEL_SHA256  $wheel_path" | sha256sum --check --quiet
# uv wants the wheel's own file name; the HF cache path is a symlink with that name.
uv pip install --python "$PY" --no-deps "$wheel_path"

echo "== check"
"$PY" - <<'EOF'
import torch, transformers, yue2
print("torch", torch.__version__, "hip", torch.version.hip)
print("transformers", transformers.__version__, "yue2-infer", yue2.__version__)
print("torch.cuda.is_available():", torch.cuda.is_available())
print("device:", torch.cuda.get_device_name(0) if torch.cuda.is_available() else "none")
EOF
