#!/usr/bin/env bash
# CLIF CLI installer: curl -fsSL https://raw.githubusercontent.com/Common-Longitudinal-ICU-data-Format/CLIF-CLI/main/install.sh | bash
set -euo pipefail

MLX_LM_VERSION=0.32.2
LITERT_VERSION=0.20.1
CLIF_HOME="${CLIF_HOME:-$HOME/.clif}"
CLIF_TARBALL="${CLIF_TARBALL:-https://github.com/Common-Longitudinal-ICU-data-Format/CLIF-CLI/archive/refs/heads/main.tar.gz}"
BIN_DIR="${BIN_DIR:-$HOME/.local/bin}"

die() { echo "clif install: $*" >&2; exit 1; }

OS="$(uname -s)"; ARCH="$(uname -m)"
case "$OS" in
  Darwin) [ "$ARCH" = arm64 ] || die "Intel Macs are not supported (Apple Silicon required)." ;;
  Linux) ;;
  *) die "only macOS (Apple Silicon) and Linux are supported." ;;
esac

# Node >= 22.19 for Pi.
if ! command -v node >/dev/null || ! node -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>22||(a==22&&b>=19)?0:1)'; then
  if [ "$OS" = Darwin ] && command -v brew >/dev/null; then brew install node; else die "install Node.js 22.19+ first."; fi
fi
command -v uv >/dev/null || { curl -LsSf https://astral.sh/uv/install.sh | sh; export PATH="$HOME/.local/bin:$PATH"; }

# CLIF CLI sources: this checkout if run from it, else the release tarball.
mkdir -p "$CLIF_HOME"
SRC="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" 2>/dev/null && pwd || true)"
rm -rf "$CLIF_HOME/app"
if [ -n "$SRC" ] && [ -f "$SRC/clif/bin/clif" ]; then
  cp -R "$SRC/clif" "$CLIF_HOME/app"
else
  tmp="$(mktemp -d)"; curl -fsSL "$CLIF_TARBALL" | tar -xz -C "$tmp" --strip-components=1
  cp -R "$tmp/clif" "$CLIF_HOME/app"; rm -rf "$tmp"
fi

echo "Installing Pi (pinned, cloud SDKs removed)..."
rm -rf "$CLIF_HOME/lib"
cp -R "$CLIF_HOME/app/deps" "$CLIF_HOME/lib"
npm ci --prefix "$CLIF_HOME/lib" --ignore-scripts --no-audit --no-fund >/dev/null
# Brand via Pi's own piConfig hook, and drop Pi's prebuilt bundle: clif runs the library build (app/cli.mjs).
PI_PKG="$CLIF_HOME/lib/node_modules/@earendil-works/pi-coding-agent"
node -e 'const fs=require("fs"),f=process.argv[1];const p=JSON.parse(fs.readFileSync(f));p.piConfig={name:"clif",configDir:".clif"};fs.writeFileSync(f,JSON.stringify(p,null,2))' "$PI_PKG/package.json"
rm -rf "$PI_PKG/dist/bundle" "$CLIF_HOME/lib/node_modules/.bin/pi"

echo "Installing local inference runtimes..."
[ -x "$CLIF_HOME/venv/bin/python" ] || uv venv -q -p 3.12 "$CLIF_HOME/venv"
PKGS=(huggingface_hub polars pyyaml)  # polars/pyyaml: /run scripts
[ "$OS" = Darwin ] && PKGS+=("mlx-lm==$MLX_LM_VERSION" "litert-lm==$LITERT_VERSION")
uv pip install -q -p "$CLIF_HOME/venv" "${PKGS[@]}"

mkdir -p "$BIN_DIR"
ln -sf "$CLIF_HOME/app/bin/clif" "$BIN_DIR/clif"
chmod +x "$CLIF_HOME/app/bin/clif"

RAM_GB=$(( $( [ "$OS" = Darwin ] && sysctl -n hw.memsize || awk '/MemTotal/{print $2*1024}' /proc/meminfo ) / 1073741824 ))
echo
echo "Installed. Next, download a model (needs a Hugging Face token with the MedGemma license accepted):"
if [ "$OS" = Darwin ]; then
  echo "  clif pull e4b mlx       # fastest (~4 GB)"
  echo "  clif pull e4b litert    # lightest RAM (~5 GB)"
  [ "$RAM_GB" -ge 24 ] && echo "  clif pull 26b mlx       # most capable (~15 GB, needs 24 GB+ RAM)"
else
  echo "  Linux: start any OpenAI-compatible local server (vLLM, SGLang, llama.cpp, LiteRT-LM),"
  echo "  then run clif and pick 'Custom' in /llm-run-config."
fi
echo "Then: cd your-project && clif"
case ":$PATH:" in *":$BIN_DIR:"*) ;; *) echo "Add $BIN_DIR to your PATH." ;; esac
