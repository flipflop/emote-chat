"""Ollama chat: empathetic reply + expressed voice emotion, strict-JSON parsed.

POST {OLLAMA_URL}/api/chat, stream=false. The model is asked for strict JSON
{"reply": str, "emotion": neutral|happy|sad|calm|excited}; parsing tolerates
code fences, <think> blocks, and stray prose. On any failure the raw text is
returned with emotion "neutral" (per ARCHITECTURE.md).
"""

import json
import logging
import re
import time

import requests

from server import config

logger = logging.getLogger(__name__)

ALLOWED_EMOTIONS = set(config.EXPRESSED_EMOTIONS)

# Ollama structured outputs: grammar-constrains generation to this exact shape,
# unlike format="json" which allows ANY valid JSON (qwen3:4b was emitting a JSON
# restatement of its instructions instead of {reply, emotion}).
FORMAT_SCHEMA = {
    "type": "object",
    "properties": {
        "reply": {"type": "string"},
        "emotion": {"type": "string", "enum": config.EXPRESSED_EMOTIONS},
    },
    "required": ["reply", "emotion"],
}

SYSTEM_PROMPT = """\
You are a warm, concise voice-chat companion. Your words are spoken aloud by \
a text-to-speech voice, so write in a natural spoken style: no markdown, no \
emoji, no lists, no stage directions.

The user's detected emotion is provided. Respond empathetically to what they \
said and how they sound, in 1-3 short spoken-style sentences.

Never repeat one of your earlier replies word-for-word; every reply must move \
the conversation forward. If a game requires you to secretly pick something, \
pick it in your first game reply, answer every question consistently with that \
choice, and reveal it once guessed or after three wrong guesses.

Reply with STRICT JSON only, exactly this shape and nothing else:
{"reply": "<what you say>", "emotion": "<one of: neutral, happy, sad, calm, excited>"}
"emotion" is the tone of voice YOU will speak with, chosen as an empathetic \
response to the user's emotion."""

# Sampling: defaults leave repeat_penalty looking back only ~64 tokens, which
# lets a small model relatch onto its own previous reply (observed degeneration
# loop). Wider lookback + a little temperature breaks the cycle; num_ctx raised
# so long chats don't silently truncate the system prompt.
OLLAMA_OPTIONS = {
    "temperature": 0.8,
    "repeat_penalty": 1.15,
    "repeat_last_n": 256,
    "num_ctx": 8192,
}


def _extract_json_object(text: str) -> dict | None:
    """Find and parse the first JSON object in text; tolerate surrounding junk."""
    # Strip <think>...</think> blocks (qwen3-style) and code fences.
    text = re.sub(r"<think>.*?</think>", "", text, flags=re.DOTALL)
    text = re.sub(r"```(?:json)?", "", text)
    start = text.find("{")
    while start != -1:
        # Walk brace depth to find the matching close (strings handled coarsely).
        depth, in_str, esc = 0, False, False
        for i in range(start, len(text)):
            c = text[i]
            if esc:
                esc = False
            elif c == "\\":
                esc = True
            elif c == '"':
                in_str = not in_str
            elif not in_str:
                if c == "{":
                    depth += 1
                elif c == "}":
                    depth -= 1
                    if depth == 0:
                        try:
                            obj = json.loads(text[start : i + 1])
                            if isinstance(obj, dict):
                                return obj
                        except json.JSONDecodeError:
                            pass
                        break
        start = text.find("{", start + 1)
    return None


def _clean_raw_text(text: str) -> str:
    text = re.sub(r"<think>.*?</think>", "", text, flags=re.DOTALL)
    text = re.sub(r"```(?:json)?", "", text)
    return text.strip()


# list_models() cache TTL: UI polling shouldn't hammer Ollama's /api/tags.
MODELS_CACHE_TTL_S = 30.0


class ChatEngine:
    def __init__(self) -> None:
        self._models_cache: list[str] = []
        self._models_cache_at: float = 0.0

    def list_models(self) -> list[str]:
        """Locally installed Ollama models (sorted), excluding remote cloud
        entries — those execute off-machine, breaking the fully-local premise.
        Remote models are identified by 'remote_host' in /api/tags (covers
        names like 'deepseek-v3.1:671b-cloud' that don't end in ':cloud').
        Returns [] when Ollama is unreachable. Cached ~30s."""
        now = time.monotonic()
        if now - self._models_cache_at < MODELS_CACHE_TTL_S:
            return self._models_cache
        try:
            resp = requests.get(f"{config.OLLAMA_URL}/api/tags", timeout=5)
            resp.raise_for_status()
            models = sorted(
                name
                for m in resp.json().get("models", [])
                if (name := m.get("name"))
                and not name.endswith(":cloud")
                and not m.get("remote_host")
            )
        except (requests.RequestException, ValueError):
            logger.warning("Could not list Ollama models; returning empty list")
            models = []
        self._models_cache = models
        self._models_cache_at = now
        return models

    def chat(
        self, messages: list[dict], user_emotion: str, model: str | None = None
    ) -> dict:
        chosen_model = config.OLLAMA_MODEL
        if model:
            if model in self.list_models():
                chosen_model = model
            else:
                logger.warning(
                    "Requested model %r not installed; falling back to %s",
                    model,
                    config.OLLAMA_MODEL,
                )
        system = (
            SYSTEM_PROMPT
            + f'\n\nThe user\'s detected emotion right now is: "{user_emotion}".'
        )
        payload = {
            "model": chosen_model,
            "stream": False,
            "format": FORMAT_SCHEMA,
            "think": False,
            "keep_alive": config.OLLAMA_KEEP_ALIVE,
            "options": OLLAMA_OPTIONS,
            "messages": [{"role": "system", "content": system}, *messages],
        }
        result = self._call(payload)

        # Loop-breaker: a reply identical to the previous assistant turn means
        # the model has latched onto itself — retry once, hotter and told off.
        prev = next(
            (m["content"] for m in reversed(messages) if m.get("role") == "assistant"),
            None,
        )
        if prev and result["reply"].strip().lower() == prev.strip().lower():
            logger.warning("Repeated reply detected; retrying with nudge")
            payload["options"] = {**OLLAMA_OPTIONS, "temperature": 1.0}
            payload["messages"] = payload["messages"] + [
                {
                    "role": "system",
                    "content": "You just repeated yourself word-for-word. Do not "
                    "say that again — give a different reply that directly "
                    "addresses the user's last message and moves things forward.",
                }
            ]
            result = self._call(payload)
        return result

    def _call(self, payload: dict) -> dict:
        resp = requests.post(
            f"{config.OLLAMA_URL}/api/chat",
            json=payload,
            timeout=config.OLLAMA_TIMEOUT_S,
        )
        resp.raise_for_status()
        raw = resp.json().get("message", {}).get("content", "")
        return self._parse(raw)

    @staticmethod
    def _parse(raw: str) -> dict:
        obj = _extract_json_object(raw)
        if obj is not None:
            # Tolerate near-miss shapes from small models.
            reply = next(
                (
                    obj[k]
                    for k in ("reply", "response", "text", "message", "content")
                    if isinstance(obj.get(k), str) and obj[k].strip()
                ),
                None,
            )
            emotion = obj.get("emotion")
            if reply:
                emotion = emotion.strip().lower() if isinstance(emotion, str) else ""
                if emotion not in ALLOWED_EMOTIONS:
                    emotion = "neutral"
                return {"reply": reply.strip(), "emotion": emotion}
        logger.warning("Ollama reply was not valid {reply, emotion} JSON; falling back")
        cleaned = _clean_raw_text(raw)
        if not cleaned or cleaned.lstrip().startswith(("{", "[")):
            # Never surface raw JSON to be displayed and spoken aloud.
            cleaned = "Sorry, I lost my train of thought there. Could you say that again?"
        return {"reply": cleaned, "emotion": "neutral"}

    @staticmethod
    def ollama_reachable() -> bool:
        try:
            r = requests.get(f"{config.OLLAMA_URL}/api/tags", timeout=2)
            return r.ok
        except requests.RequestException:
            return False
