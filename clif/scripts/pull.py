"""Download and prepare a MedGemma 2 model for a CLIF CLI run config.

usage: pull.py <e4b|26b> mlx

Every model gets the "no-think" chat template patch: MedGemma 2 deliberates at
length before tool calls even with thinking disabled; prefilling an empty
thought channel cuts a tool step from ~60 s to ~2-7 s (see bench/RESULTS.md).
"""

import os
import shutil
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


def main() -> None:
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
