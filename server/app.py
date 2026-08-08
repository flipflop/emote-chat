"""FastAPI app wiring the three engines + static web/ per ARCHITECTURE.md.

API under /api/*, web/ served at / (index.html at root). Binds 0.0.0.0:8123
via run.sh so phones on the LAN can connect; permissive CORS for LAN origins.
"""

import logging
import threading
from contextlib import asynccontextmanager

from fastapi import FastAPI, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from server import config
from server.chat_engine import ChatEngine
from server.emotion_engine import EmotionEngine
from server.tts_engine import TTSEngine

logging.basicConfig(
    level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s"
)
logger = logging.getLogger(__name__)

tts_engine = TTSEngine()
emotion_engine = EmotionEngine()
chat_engine = ChatEngine()


@asynccontextmanager
async def lifespan(_app: FastAPI):
    # TTS loads synchronously (fast, and /api/tts is useless without it).
    tts_engine.load()
    # Emotion model loads in a background thread (first-ever run downloads it);
    # requests that arrive earlier trigger/await the same lazy load.
    if config.EMOTION_EAGER_LOAD:
        threading.Thread(target=_load_emotion_quietly, daemon=True).start()
    yield


def _load_emotion_quietly():
    try:
        emotion_engine.load()
    except Exception:
        pass  # already logged; /api/emotion will retry and surface the error


app = FastAPI(title="emote-chat", lifespan=lifespan)
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],  # LAN-local app; permissive by design
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)


class ChatMessage(BaseModel):
    role: str
    content: str


class ChatRequest(BaseModel):
    messages: list[ChatMessage]
    user_emotion: str = "neutral"
    model: str | None = None  # optional override; invalid/absent -> config default


class TTSRequest(BaseModel):
    text: str
    emotion: str = "neutral"
    voice: str | None = None  # optional catalog voice; None -> emotion bank


@app.post("/api/emotion")
async def api_emotion(request: Request):
    wav_bytes = await request.body()
    if not wav_bytes:
        raise HTTPException(status_code=400, detail="Empty audio body")
    try:
        result = emotion_engine.analyze(wav_bytes)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except Exception as e:
        logger.exception("Emotion analysis failed")
        raise HTTPException(status_code=500, detail=f"Emotion analysis failed: {e}")
    return JSONResponse(result)


@app.post("/api/chat")
async def api_chat(req: ChatRequest):
    messages = [m.model_dump() for m in req.messages]
    if not messages:
        raise HTTPException(status_code=400, detail="messages must not be empty")
    try:
        result = chat_engine.chat(messages, req.user_emotion, model=req.model)
    except Exception as e:
        logger.exception("Chat request failed")
        raise HTTPException(status_code=502, detail=f"Ollama chat failed: {e}")
    return JSONResponse(result)


@app.post("/api/tts")
async def api_tts(req: TTSRequest):
    text = req.text.strip()
    if not text:
        raise HTTPException(status_code=400, detail="Text cannot be empty")
    if not tts_engine.ready:
        raise HTTPException(status_code=503, detail="TTS engine not loaded yet")
    emotion = req.emotion if req.emotion in config.EXPRESSED_EMOTIONS else "neutral"
    return StreamingResponse(
        tts_engine.stream_wav(text, emotion, voice=req.voice),
        media_type="audio/wav",
        headers={
            "Content-Disposition": "attachment; filename=generated_speech.wav",
            "Transfer-Encoding": "chunked",
        },
    )


@app.get("/api/models")
async def api_models():
    # HTTP 200 with an empty list when Ollama is down, per ARCHITECTURE.md.
    return {
        "models": chat_engine.list_models(),
        "default_model": config.OLLAMA_MODEL,
    }


@app.get("/api/voices")
async def api_voices():
    # "catalog" stays a plain name list (frontend contract); licenses ride
    # alongside so clients can display/enforce them without a schema break.
    return {
        "catalog": tts_engine.catalog_voices,
        "catalog_licenses": {
            v["name"]: v["license"] for v in tts_engine.catalog_voices_detailed
        },
        "default_voice": config.TTS_DEFAULT_VOICE,
    }


@app.get("/api/health")
async def api_health():
    return {
        "tts": tts_engine.ready,
        "emotion": emotion_engine.ready,
        "ollama": chat_engine.ollama_reachable(),
        "voices": tts_engine.voices,
    }


# Static site last so /api/* wins routing; html=True serves index.html at /.
app.mount("/", StaticFiles(directory=str(config.WEB_DIR), html=True), name="web")
