"""Speed of a local OpenAI-compatible model server: prefill tok/s, decode tok/s, TTFT, peak memory.

usage: python bench/speed.py <base_url> <model_id> [server_pid] [runs]
  e.g. python bench/speed.py http://127.0.0.1:18082/v1 qwen4-35b-a3b-4bit 12345

Method of bench/RESULTS.md: ~1024 prompt tokens, 256 output tokens, thinking off, one warm-up run, then the
median of the runs. Each prompt starts with a random tag so no prompt cache can serve it. Synthetic text only.
Peak memory: the largest physical footprint (macOS `footprint`, GPU memory included) of server_pid and its children.
"""

import json
import random
import re
import statistics
import subprocess
import sys
import threading
import time
import urllib.request

FILLER = (
    "The ward keeps a paper log of supply deliveries, staff rotations, and equipment checks. "
    "Each entry lists the item, the person who checked it, and a short note about its condition. "
)


def footprint_mb(pid: int) -> float:
    pids = [str(pid)] + subprocess.run(["pgrep", "-P", str(pid)], capture_output=True, text=True).stdout.split()
    total = 0.0
    for p in pids:
        out = subprocess.run(["footprint", "-p", p], capture_output=True, text=True).stdout
        m = re.search(r"Footprint:\s*([\d.]+)\s*(KB|MB|GB)", out)
        if m:
            total += float(m.group(1)) * {"KB": 1 / 1024, "MB": 1, "GB": 1024}[m.group(2)]
    return total


def run(base: str, model: str) -> dict:
    prompt = f"[{random.random():.12f}] " + FILLER * 28 + "\nWrite a long, detailed story about this ward."
    body = {
        "model": model,
        "messages": [{"role": "user", "content": prompt}],
        "max_tokens": 256,
        "max_completion_tokens": 256,
        "temperature": 0.7,
        "stream": True,
        "stream_options": {"include_usage": True},
        "chat_template_kwargs": {"enable_thinking": False},
    }
    req = urllib.request.Request(f"{base}/chat/completions", json.dumps(body).encode(), {"Content-Type": "application/json"})
    t0 = time.perf_counter()
    first = None
    usage = {}
    with urllib.request.urlopen(req, timeout=600) as r:
        for raw in r:
            line = raw.decode().strip()
            if not line.startswith("data:") or line == "data: [DONE]":
                continue
            chunk = json.loads(line[5:])
            delta = (chunk.get("choices") or [{}])[0].get("delta", {})
            if first is None and (delta.get("content") or delta.get("reasoning_content") or delta.get("reasoning")):
                first = time.perf_counter()
            usage = chunk.get("usage") or usage
    end = time.perf_counter()
    p, c = usage.get("prompt_tokens", 0), usage.get("completion_tokens", 0)
    ttft = first - t0
    return {"prompt": p, "completion": c, "ttft": ttft, "prefill": p / ttft, "decode": (c - 1) / (end - first)}


def main() -> None:
    if len(sys.argv) < 3:
        sys.exit(__doc__)
    base, model = sys.argv[1].rstrip("/"), sys.argv[2]
    pid = int(sys.argv[3]) if len(sys.argv) > 3 and sys.argv[3] != "-" else None
    runs = int(sys.argv[4]) if len(sys.argv) > 4 else 3
    peak = [0.0]
    stop = threading.Event()

    def sample():
        while not stop.is_set():
            peak[0] = max(peak[0], footprint_mb(pid))
            time.sleep(0.5)

    if pid:
        threading.Thread(target=sample, daemon=True).start()
    run(base, model)  # warm-up
    rs = [run(base, model) for _ in range(runs)]
    stop.set()
    med = {k: statistics.median(r[k] for r in rs) for k in ("prompt", "completion", "ttft", "prefill", "decode")}
    print(json.dumps({"model": model, "runs": runs, **{k: round(v, 2) for k, v in med.items()},
                      "peak_footprint_gb": round(peak[0] / 1024, 1) if pid else None,
                      "each": [{k: round(v, 2) for k, v in r.items()} for r in rs]}, indent=1))


if __name__ == "__main__":
    main()
