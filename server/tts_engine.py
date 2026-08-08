"""pocket-tts wrapper: one model, per-emotion voice states, streaming WAV bytes.

Ported from pocket-tts's own server pattern (Reference/pocket-tts-main/
pocket_tts/main.py l.101-178): generation runs in a worker thread that writes
WAV bytes (header first, then PCM) into a queue via stream_audio_chunks; the
generator drains the queue so FastAPI's StreamingResponse can send chunks as
soon as they exist.
"""

import io
import json
import logging
import threading
from pathlib import Path
from queue import Queue

from pocket_tts.data.audio import stream_audio_chunks
from pocket_tts.models.tts_model import TTSModel
from pocket_tts.utils.utils import _ORIGINS_OF_PREDEFINED_VOICES

from server import config

logger = logging.getLogger(__name__)


class _FileLikeToQueue(io.IOBase):
    """Adapts stream_audio_chunks's file interface onto a Queue."""

    def __init__(self, queue: Queue):
        super().__init__()
        self.queue = queue

    def write(self, data):
        self.queue.put(bytes(data))
        return len(data)

    def flush(self):
        pass

    def close(self):
        self.queue.put(None)
        super().close()


class TTSEngine:
    def __init__(self):
        self.model: TTSModel | None = None
        self.voice_states: dict[str, dict] = {}  # emotion -> model state
        self.catalog_states: dict[str, dict] = {}  # catalog voice name -> model state
        self._generate_lock = threading.Lock()  # generate_audio_stream is not thread-safe
        self._catalog_lock = threading.Lock()  # guards lazy catalog_states loads

    @property
    def ready(self) -> bool:
        return self.model is not None and bool(self.voice_states)

    @property
    def voices(self) -> list[str]:
        return sorted(self.voice_states.keys())

    @property
    def catalog_voices(self) -> list[str]:
        """Sorted pocket-tts predefined (catalog) voice names.

        Filtered to commercially-safe licenses (config.VOICE_LICENSES) unless
        config.ALLOW_NC_VOICES opts in to non-commercial/undocumented voices.
        Unknown names (not in VOICE_LICENSES) are treated as non-commercial.
        """
        names = sorted(_ORIGINS_OF_PREDEFINED_VOICES)
        if config.ALLOW_NC_VOICES:
            return names
        return [
            name for name in names
            if config.VOICE_LICENSES.get(name, {}).get("commercial", False)
        ]

    @property
    def catalog_voices_detailed(self) -> list[dict]:
        """Catalog voices as [{"name", "license", "commercial"}], same filtering
        as catalog_voices."""
        return [
            {
                "name": name,
                "license": config.VOICE_LICENSES.get(name, {}).get(
                    "license", "undocumented"
                ),
                "commercial": config.VOICE_LICENSES.get(name, {}).get(
                    "commercial", False
                ),
            }
            for name in self.catalog_voices
        ]

    def load(self):
        """Load model once at startup, then the voice bank (or fallback)."""
        logger.info("Loading pocket-tts model (CPU)...")
        self.model = TTSModel.load_model()  # default English config; weights
        # resolve to kyutai/pocket-tts-without-voice-cloning from the HF cache
        # when the gated cloning weights are unavailable.
        self._load_voice_bank()
        logger.info("TTS ready; voices: %s", self.voices)

    # -- voice bank -----------------------------------------------------------

    def _load_voice_bank(self):
        manifest_path = config.VOICES_MANIFEST
        entries = {}
        if manifest_path.is_file():
            try:
                entries = json.loads(manifest_path.read_text())
            except (json.JSONDecodeError, OSError) as e:
                logger.warning("Could not parse %s: %s", manifest_path, e)

        for emotion, entry in (entries or {}).items():
            file_name = entry.get("file") if isinstance(entry, dict) else None
            if not file_name:
                logger.warning("Voice manifest entry %r has no 'file'; skipping", emotion)
                continue
            path = Path(file_name)
            if not path.is_absolute():
                path = config.VOICES_DIR / path
            if not path.is_file():
                logger.warning("Voice file missing for %r: %s; skipping", emotion, path)
                continue
            try:
                self.voice_states[emotion] = self.model.get_state_for_audio_prompt(path)
                logger.info("Loaded voice state %r from %s", emotion, path.name)
            except Exception as e:
                logger.warning("Failed to load voice %r from %s: %s", emotion, path, e)

        if not self.voice_states:
            logger.warning(
                "Voice bank missing/empty (%s) — falling back to built-in voice %r "
                "for ALL emotions; TTS will not be emotionally styled.",
                manifest_path, config.TTS_FALLBACK_VOICE,
            )
            fallback_state = self.model.get_state_for_audio_prompt(config.TTS_FALLBACK_VOICE)
            for emotion in config.EXPRESSED_EMOTIONS:
                self.voice_states[emotion] = fallback_state

    # -- catalog voices (lazy, cached) ----------------------------------------

    def state_for_voice(self, name: str) -> dict:
        """Lazily load and cache the model state for a catalog voice name.

        A bare catalog name (e.g. "jane") is a valid audio-prompt reference for
        get_state_for_audio_prompt; the resulting state is cached in memory.
        """
        with self._catalog_lock:
            state = self.catalog_states.get(name)
            if state is None:
                state = self.model.get_state_for_audio_prompt(name)
                self.catalog_states[name] = state
                logger.info("Loaded catalog voice state %r", name)
            return state

    def state_for_emotion(self, emotion: str) -> dict:
        if emotion not in self.voice_states:
            emotion = "neutral"
        state = self.voice_states.get(emotion)
        if state is None:
            # neutral itself absent from a partial bank: use any loaded state
            state = next(iter(self.voice_states.values()))
        return state

    # -- streaming synthesis --------------------------------------------------

    def stream_wav(self, text: str, emotion: str, voice: str | None = None):
        """Yield WAV bytes chunks (RIFF header first) for the given text/emotion.

        voice: optional catalog voice name. Valid -> that one voice is used for
        all emotions (consistent identity). None/invalid -> per-emotion bank.
        """
        if not self.ready:
            raise RuntimeError("TTS engine not loaded")
        if voice is not None and voice in self.catalog_voices:
            model_state = self.state_for_voice(voice)
        else:
            if voice is not None:
                logger.warning(
                    "Catalog voice %r unknown or excluded by licensing "
                    "(see config.VOICE_LICENSES / EMOTION_ALLOW_NC_VOICES); "
                    "falling back to emotion bank",
                    voice,
                )
            model_state = self.state_for_emotion(emotion)
        queue: Queue = Queue()

        def worker():
            try:
                with self._generate_lock:
                    audio_chunks = self.model.generate_audio_stream(
                        model_state=model_state, text_to_generate=text
                    )
                    stream_audio_chunks(
                        _FileLikeToQueue(queue), audio_chunks,
                        self.model.config.mimi.sample_rate,
                    )
            except Exception:
                logger.exception("TTS generation failed")
                queue.put(None)

        thread = threading.Thread(target=worker, daemon=True)
        thread.start()
        while True:
            data = queue.get()
            if data is None:
                break
            yield data
        thread.join()
