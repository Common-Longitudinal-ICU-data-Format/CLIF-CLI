# MedGemma 2 local inference benchmarks

Machine: MacBook Air M4 (10-core GPU), 16 GB, macOS 26.5.2.
Test: 1024 prefill / 256 decode tokens, warm caches.

## On AC power, Low Power Mode off (the real numbers)

| Runtime | Model file | Backend | Prefill tok/s | Decode tok/s | TTFT | Peak RSS |
|---|---|---|---:|---:|---:|---:|
| LiteRT-LM 0.20.1 | medgemma-2-e4b-it.litertlm (4.7 GB) | GPU (WebGPU/Metal) | 543 | 25.0 | 1.9 s | 0.5 GB |
| LiteRT-LM 0.20.1 | same | CPU (XNNPACK, 4t) | 387 | 16.3 | 2.7 s | 3.8 GB |
| llama.cpp b12977 | ggml-org E4B Q4_K_M (5.65 GB) | Metal, FA on | 526 | 27.6 | – | ~5.3 GB |
| llama.cpp b12977 | same | CPU only | 54 | 14.3 | – | – |
| **mlx-lm 0.32.2** | local 4-bit convert (3.9 GB, 4.5 bpw) | Metal | **548** | **33.1** | – | 4.9 GB |

## Battery + Low Power Mode on (throttled, for reference)

| Runtime | Backend | Prefill | Decode |
|---|---|---:|---:|
| LiteRT-LM | GPU | 218 | 14.6 |
| LiteRT-LM | CPU | 220 | 9.6 |
| llama.cpp | Metal | 220 | 12.5 |
| llama.cpp | CPU | 29 | 7.8 |

Reference (Google model card, MacBook Pro M5, LiteRT): GPU 1109 / 58.1, CPU 661 / 35.1.

## LiteRT `serve` findings
- OpenAI-compatible; `tools` -> proper `tool_calls` response. Works.
- Thinking is ON by default. `reasoning_effort: "none"` disables it **only when no tools are sent**;
  with tools it still reasons (~700 tokens, ~60 s). Blocker for agent use; needs workaround.
- Use `max_completion_tokens` (`max_tokens` is ignored).
- Default context 4096 (dynamic, model max 32k): Pi's system prompt must be checked against this.
- Speculative decoding: not available in this .litertlm (no drafter).

## Ruled out on 16 GB
- MedGemma 2 26B-A4B: Q4 = 17.5 GB; no LiteRT build. Needs 24 GB+ Mac or Linux GPU.
- vLLM / SGLang: CUDA; Linux GPU servers only.
- MLX: no published build; converting locally (access approved 2026-12-06).

## Thinking with tools: root cause and fix (verified on MLX)
- Not a runtime bug: MedGemma 2 deliberates before tool calls even with `enable_thinking=false`
  (seen on both LiteRT and MLX). The stock template emits no thought-channel prefill when thinking is off.
- Fix: `nothink_template.jinja` adds `<|channel>thought\n<channel|>` after `<|turn>model\n` when
  `enable_thinking` is false. Tool calls drop from 223-300+ tokens / 7-9 s to 43-73 tokens / 1.6-2.6 s.
- mlx_lm.server with the patched template returns proper `tool_calls` (streaming and non-streaming).
- MLX conversion of bf16 weights must run on CPU (`mx.set_default_device(mx.cpu)`) on 16 GB: the GPU
  path hit a Metal command-buffer timeout.
- LiteRT: template is embedded in the .litertlm; applying the same fix needs `litert-lm unpack/pack`
  (untested).

## End-to-end agent runs (clif, Pi 1.8.0) — task: count rows in a CSV with the shell
- MLX E4B: 2-3 steps, 270-450 output tokens, 18-27 s, correct, no loops.
- LiteRT E4B GPU: correct but loops after answering (2,645 tokens, ~106 s). The GPU backend ignores
  temperature/top_p/top_k (identical outputs across runs); the CPU backend honors them.
- Pi's system prompt + tool definitions: ~1,700 tokens.

## Qwen4 35B-A3B on oMLX vs MedGemma 2 26B on MLX (2026-12-08)

Machine: MacBook Pro M5 Pro (20-core GPU), 64 GB, AC power. Test: `bench/speed.py` (~1,085 prefill / 256 decode
tokens, thinking off, one warm-up, median of 3, random prompt prefix so no prompt cache helps). Both servers ran
the way clif starts them: inside `clif/sandbox/loopback-only.sb`.

| Model | Runtime | Weights | Prefill tok/s | Decode tok/s | TTFT | Peak footprint |
|---|---|---|---:|---:|---:|---:|
| MedGemma 2 26B-A4B | mlx-lm 0.32.2 | local 4-bit convert | 2,432 | 68.5 | 0.44 s | 17.0 GB |
| **Qwen4 35B-A3B** | oMLX 0.8.6rc1 (`8afab1c`), MTP on | `unsloth/Qwen4-35B-A3B-MLX-4bit` (35.5 GB) | **2,546** | **80.8** | **0.43 s** | 24.0 GB |

- Qwen4 decode varies more run to run (78.6-85.0 tok/s) because MTP draft acceptance depends on the text.
- First request after start: ~7 s model load + warm-up.
- No remote code: the repo's `.py` files are not downloaded; `tokenizer.json` and `chat_template.jinja` suffice.
- Tool calls: with a bash tool and "set up this uv project and run run_pipeline.py", Qwen4 returned structured
  `tool_calls` (inspects the project first), not commands written as text.
- Network: during and after the bench the server held one socket, its `127.0.0.1:18082` listener; no sandbox
  denials in its log. On disk it keeps hourly token counts (`usage.sqlite3`) and a count-only INFO log, no prompt text.
