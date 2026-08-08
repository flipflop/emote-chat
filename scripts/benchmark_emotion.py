#!/usr/bin/env python3
"""Benchmark emotion2vec classification latency.

Loads the FunASR emotion2vec model named in server/config.py (falls back to
iic/emotion2vec_plus_base), classifies a reference WAV N times, and prints
mean / p95 latency.

Run inside the backend venv (needs funasr + torch):

    .venv/bin/python scripts/benchmark_emotion.py [path/to/test.wav]

Note: FunASR resolves "iic/..." ids via ModelScope by default; pass hub="hf"
to use the HuggingFace mirror (emotion2vec/...), which scripts/build_voice_bank
pre-fetched into the HF cache.
"""

import statistics
import sys
import time
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_WAV = (
    PROJECT_ROOT.parent / "Reference" / "emotion2vec-main" / "scripts" / "test.wav"
)
N_RUNS = 10


def get_model_id() -> str:
    """Read EMOTION_MODEL from server/config.py if the backend defines it."""
    sys.path.insert(0, str(PROJECT_ROOT))
    try:
        from server import config  # type: ignore

        for attr in ("EMOTION_MODEL", "EMOTION_MODEL_ID"):
            model_id = getattr(config, attr, None)
            if model_id:
                return model_id
    except Exception:
        pass
    return "iic/emotion2vec_plus_base"


def main() -> None:
    wav = Path(sys.argv[1]) if len(sys.argv) > 1 else DEFAULT_WAV
    if not wav.is_file():
        sys.exit(f"test wav not found: {wav}")

    model_id = get_model_id()
    print(f"model: {model_id}")
    print(f"wav:   {wav}")

    from funasr import AutoModel

    load_start = time.perf_counter()
    model = AutoModel(model=model_id, hub="hf", disable_update=True)
    print(f"model load: {time.perf_counter() - load_start:.1f}s")

    # Warm-up run (first call includes graph/feature init; excluded from stats).
    model.generate(str(wav), granularity="utterance", extract_embedding=False)

    latencies = []
    for i in range(N_RUNS):
        start = time.perf_counter()
        result = model.generate(
            str(wav), granularity="utterance", extract_embedding=False
        )
        latencies.append(time.perf_counter() - start)
        labels = result[0].get("labels") if result else None
        print(f"run {i + 1:2d}: {latencies[-1] * 1000:7.1f} ms  {labels}")

    latencies_ms = [t * 1000 for t in latencies]
    latencies_ms.sort()
    mean = statistics.mean(latencies_ms)
    p95 = latencies_ms[min(len(latencies_ms) - 1, int(round(0.95 * len(latencies_ms))) - 1)]
    print(f"\nmean: {mean:.1f} ms   p95: {p95:.1f} ms   (n={N_RUNS})")


if __name__ == "__main__":
    main()
