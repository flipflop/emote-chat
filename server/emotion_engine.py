"""emotion2vec_plus utterance emotion classification via FunASR.

Accepts 16 kHz mono PCM16 WAV bytes, returns the ARCHITECTURE.md response
shape. Selection rule ported from Reference/athena-emotion2vec/patches/
talk-llama/talk-llama.cpp l.1640-1682: pick the best REAL emotion (skipping
neutral/other/unknown) and emit it when it clears its per-class floor —
regardless of whether neutral has the plurality; angry/disgusted/fearful/sad
collapse to the coarse label "negative" (floors gate on the coarse label).
"""

import io
import logging
import threading

import numpy as np

from server import config

logger = logging.getLogger(__name__)

TARGET_SR = 16000


class EmotionEngine:
    def __init__(self):
        self.model = None
        self._lock = threading.Lock()
        self._load_error: str | None = None

    @property
    def ready(self) -> bool:
        return self.model is not None

    def load(self):
        """Idempotent, thread-safe load (startup thread or first request)."""
        with self._lock:
            if self.model is not None:
                return
            try:
                from funasr import AutoModel

                logger.info(
                    "Loading emotion model %s (hub=%s)... first run downloads it",
                    config.EMOTION_MODEL, config.EMOTION_HUB,
                )
                self.model = AutoModel(
                    model=config.EMOTION_MODEL,
                    hub=config.EMOTION_HUB,
                    disable_update=True,
                    disable_pbar=True,
                    log_level="ERROR",
                )
                self._load_error = None
                logger.info("Emotion model loaded")
            except Exception as e:
                self._load_error = str(e)
                logger.exception("Emotion model failed to load")
                raise

    # -- audio decode ---------------------------------------------------------

    @staticmethod
    def _decode_wav(wav_bytes: bytes) -> np.ndarray:
        """WAV bytes -> float32 mono 16 kHz numpy array."""
        import soundfile as sf

        data, sr = sf.read(io.BytesIO(wav_bytes), dtype="float32", always_2d=True)
        mono = data.mean(axis=1)
        if sr != TARGET_SR:
            from scipy.signal import resample_poly

            from math import gcd

            g = gcd(int(sr), TARGET_SR)
            mono = resample_poly(mono, TARGET_SR // g, int(sr) // g).astype(np.float32)
        return np.ascontiguousarray(mono, dtype=np.float32)

    # -- classification -------------------------------------------------------

    def analyze(self, wav_bytes: bytes) -> dict:
        if self.model is None:
            self.load()
        if config.EMOTION_DEBUG_SAVE:
            try:
                config.EMOTION_DEBUG_PATH.write_bytes(wav_bytes)
            except OSError:
                pass
        audio = self._decode_wav(wav_bytes)
        if audio.size == 0:
            raise ValueError("Empty audio")
        rms = float(np.sqrt((audio ** 2).mean()))
        logger.info("emotion audio: %.2fs rms=%.4f", audio.size / TARGET_SR, rms)

        rec = self.model.generate(
            audio, fs=TARGET_SR, granularity="utterance", extract_embedding=False
        )
        result = rec[0]
        labels = [lab.split("/")[-1].strip() for lab in result["labels"]]
        raw_scores = [float(s) for s in result["scores"]]
        scores = {name: 0.0 for name in config.RAW_EMOTION_CLASSES}
        for name, score in zip(labels, raw_scores):
            if name in scores:
                scores[name] = score
            else:
                scores["unknown"] += score

        return self._select(scores)

    @staticmethod
    def _select(scores: dict[str, float]) -> dict:
        # Best REAL emotion, skipping neutral/other/unknown.
        best_class, best_p = None, -1.0
        for name in config.RAW_EMOTION_CLASSES:
            if name in config.SKIP_CLASSES:
                continue
            if scores[name] > best_p:
                best_class, best_p = name, scores[name]

        coarse = "negative" if best_class in config.NEGATIVE_CLASSES else best_class
        floor = config.EMOTION_FLOORS.get(coarse, 1.0)
        emit = best_class is not None and best_p >= floor

        if emit:
            label, raw_label, confidence = coarse, best_class, best_p
        else:
            label = "neutral"
            # raw_label reports the overall argmax so calibration reads true.
            raw_label = max(scores, key=scores.get)
            confidence = scores[raw_label]

        logger.info(
            "emotion: %s -> pick=%s p=%.3f floor=%.2f %s",
            " ".join(f"{k}={v:.3f}" for k, v in scores.items()),
            best_class, best_p, floor, "EMIT" if emit else "drop",
        )
        return {
            "label": label,
            "raw_label": raw_label,
            "confidence": round(float(confidence), 4),
            "scores": {k: round(float(v), 4) for k, v in scores.items()},
        }
