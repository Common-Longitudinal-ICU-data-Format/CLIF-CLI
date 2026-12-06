"""Download and prepare a MedGemma 2 model for a CLIF CLI run config.

usage: pull.py <e4b|26b> <mlx|litert>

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
BIN = Path(sys.executable).parent
MODELS = HOME / "models"

# (hf repo, approx GB needed on disk while preparing, GB left afterwards)
SOURCES = {
    ("e4b", "mlx"): ("google/medgemma-2-E4B-it", 22, 4),
    ("26b", "mlx"): ("google/medgemma-2-26B-A4B-it", 70, 15),
    ("e4b", "litert"): ("litert-community/medgemma-2-e4b-it-litert-lm", 16, 10),
}
LITERT_FILE = "medgemma-2-e4b-it.litertlm"

GEN_PROMPT = "{{- '<|turn>model\\n' -}}\n"
NO_THINK = "{%- if not (enable_thinking | default(false)) -%}{{- '<|channel>thought\\n<channel|>' -}}{%- endif -%}\n"


def patch_template(text: str) -> str:
    """Insert an empty thought channel after the model turn opener when thinking is off."""
    if NO_THINK in text:
        return text
    if text.count(GEN_PROMPT) != 1:
        sys.exit("chat template layout changed upstream; cannot apply no-think patch")
    return text.replace(GEN_PROMPT, GEN_PROMPT + "        " + NO_THINK)


def run(*cmd: str) -> None:
    print("+", " ".join(cmd), flush=True)
    subprocess.run(cmd, check=True)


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


def pull_litert(repo: str, model_id: str) -> None:
    from huggingface_hub import hf_hub_download

    cli = str(BIN / "litert-lm")
    with tempfile.TemporaryDirectory(dir=MODELS) as tmp:
        t = Path(tmp)
        src = hf_hub_download(repo, LITERT_FILE, local_dir=tmp)
        run(cli, "unpack", src, "--output-dir", str(t / "unpacked"), "--chat-template", str(t / "tpl.jinja"))
        os.remove(src)  # free 4.7 GB before repacking
        (t / "tpl.jinja").write_text(patch_template((t / "tpl.jinja").read_text()))
        packed = t / "model.litertlm"
        run(cli, "pack", str(t / "unpacked"), "--chat-template", str(t / "tpl.jinja"), "--output", str(packed))
        shutil.rmtree(t / "unpacked")
        subprocess.run([cli, "delete", model_id], capture_output=True)
        run(cli, "import", str(packed), model_id)


def main() -> None:
    if len(sys.argv) != 3:
        sys.exit(__doc__)
    size, backend = sys.argv[1], sys.argv[2]
    if (size, backend) not in SOURCES:
        sys.exit(f"No {backend} build for MedGemma 2 {size}. Available: e4b mlx, 26b mlx, e4b litert.")
    repo, need, _ = SOURCES[(size, backend)]
    check_disk(need)
    if backend == "mlx":
        out = MODELS / f"mlx-medgemma-2-{size}-4bit"
        if out.exists():
            shutil.rmtree(out)
        pull_mlx(repo, out)
        print(f"Ready: {out}")
    else:
        pull_litert(repo, f"clif-medgemma2-{size}")
        print(f"Ready: litert-lm model clif-medgemma2-{size}")


if __name__ == "__main__":
    main()
