"""Download and prepare a model for a CLIF CLI run config.

usage: pull.py <e4b|26b> mlx | pull.py qwen4 omlx

Every model gets the "no-think" chat template patch: MedGemma 2 deliberates at
length before tool calls even with thinking disabled; prefilling an empty
thought channel cuts a tool step from ~60 s to ~2-7 s (see bench/RESULTS.md).
"""

import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

HOME = Path(os.environ.get("CLIF_HOME", Path.home() / ".clif"))
MODELS = HOME / "models"

# (hf repo, approx GB needed on disk while preparing, GB left afterwards)
SOURCES = {
    ("e4b", "mlx"): ("google/medgemma-2-E4B-it", 22, 4),
    ("26b", "mlx"): ("google/medgemma-2-26B-A4B-it", 70, 15),
}

GEN_PROMPT = "{{- '<|turn>model\\n' -}}\n"
NO_THINK = "{%- if not (enable_thinking | default(false)) -%}{{- '<|channel>thought\\n<channel|>' -}}{%- endif -%}\n"


def patch_template(text: str) -> str:
    """Insert an empty thought channel after the model turn opener when thinking is off."""
    if NO_THINK in text:
        return text
    if text.count(GEN_PROMPT) != 1:
        sys.exit("chat template layout changed upstream; cannot apply no-think patch")
    return text.replace(GEN_PROMPT, GEN_PROMPT + "        " + NO_THINK)


def check_disk(need_gb: int) -> None:
    MODELS.mkdir(parents=True, exist_ok=True)
    free = shutil.disk_usage(MODELS).free / 1e9
    if free < need_gb:
        sys.exit(f"Need ~{need_gb} GB free in {MODELS} while preparing; only {free:.0f} GB free.")


def pull_mlx(repo: str, out: Path) -> None:
    from huggingface_hub import snapshot_download
    import mlx.core as mx
    from mlx_lm import convert

    with tempfile.TemporaryDirectory(dir=MODELS) as tmp:
        src = snapshot_download(repo, local_dir=tmp)
        # On 16-24 GB machines the GPU path hits a Metal command-buffer timeout while saving.
        mx.set_default_device(mx.cpu)
        convert(src, mlx_path=str(out), quantize=True, q_bits=4)
    tpl = out / "chat_template.jinja"
    tpl.write_text(patch_template(tpl.read_text()))


# Qwen4 35B-A3B: mlx-lm has no qwen4_moe yet, so it runs on oMLX, pinned to the commit audited for network use
# (it has opt-in online features; clif runs every model server in a loopback-only sandbox anyway).
OMLX_PIN = "8afab1c"
QWEN4_REPO = "unsloth/Qwen4-35B-A3B-MLX-4bit"


def pull_qwen4_omlx() -> None:
    check_disk(40)
    venv = HOME / "omlx"
    if not (venv / "bin" / "omlx").exists():
        uv = shutil.which("uv") or sys.exit("uv not found (install.sh installs it).")
        subprocess.run([uv, "venv", "-q", str(venv), "--python", "3.12"], check=True)
        subprocess.run([uv, "pip", "install", "-q", "--python", str(venv / "bin" / "python"),
                        f"omlx @ git+https://github.com/jundot/omlx@{OMLX_PIN}"], check=True)
    from huggingface_hub import snapshot_download

    out = HOME / "omlx-models" / "qwen4-35b-a3b-4bit"
    # No remote code: the repo's tokenizer/processor .py files are never downloaded, so nothing can run them;
    # the standard tokenizer.json and chat_template.jinja are enough.
    snapshot_download(QWEN4_REPO, local_dir=out, ignore_patterns=["*.py"])
    print(f"Ready: {out}")


def main() -> None:
    if sys.argv[1:] == ["qwen4", "omlx"]:
        return pull_qwen4_omlx()
    if len(sys.argv) != 3:
        sys.exit(__doc__)
    size, backend = sys.argv[1], sys.argv[2]
    if (size, backend) not in SOURCES:
        sys.exit(f"No {backend} build for MedGemma 2 {size}. Available: e4b mlx, 26b mlx.")
    repo, need, _ = SOURCES[(size, backend)]
    check_disk(need)
    out = MODELS / f"mlx-medgemma-2-{size}-4bit"
    if out.exists():
        shutil.rmtree(out)
    pull_mlx(repo, out)
    print(f"Ready: {out}")


if __name__ == "__main__":
    main()
