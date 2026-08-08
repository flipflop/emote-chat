/**
 * chat-client.js — thin fetch wrappers for POST /api/chat and GET /api/health.
 *
 * Contract (ARCHITECTURE.md):
 *
 *   POST /api/chat
 *     Request:  { "messages": [{"role": "user|assistant", "content": "..."}],
 *                 "user_emotion": "happy|surprised|negative|neutral",
 *                 "model": "<installed model, optional>" }
 *     Response: { "reply": "...", "emotion": "neutral|happy|sad|calm|excited" }
 *     `emotion` is the VOICE emotion for TTS (bank set), chosen by the LLM as
 *     an empathetic response to user_emotion. Non-streaming in v1.
 *     `model` overrides config.OLLAMA_MODEL for that request; omitted here
 *     when the user's selection equals the server default (settings.js
 *     getModel() returns null in that case).
 *
 *   GET /api/health
 *     { "tts": bool, "emotion": bool, "ollama": bool, "voices": ["neutral", …] }
 *
 * Same-origin, base path from CONFIG.api.base. sendChat throws on failure —
 * the app shows an error bubble. fetchHealth NEVER throws — offline resolves
 * to null so the status strip can show "down".
 */

import CONFIG from "./config.js";

/**
 * Send the conversation to the LLM.
 *
 * @param {{role: "user"|"assistant", content: string}[]} messages - full history,
 *   newest (the just-spoken user turn) last.
 * @param {"happy"|"surprised"|"negative"|"neutral"} userEmotion - detected
 *   emotion of the newest user turn ("neutral" when unknown).
 * @param {{ signal?: AbortSignal, model?: string|null }} [opts] - `model`:
 *   installed Ollama model to use for this request; null/undefined → the field
 *   is omitted and the server default applies.
 * @returns {Promise<{reply: string, emotion: string}>} emotion is validated
 *   against the EXPRESSED set; anything else is coerced to "neutral".
 */
export async function sendChat(messages, userEmotion, { signal, model } = {}) {
  const base = CONFIG.api.base;
  const body = { messages, user_emotion: userEmotion };
  if (model) body.model = model; // only sent when it differs from the default
  const res = await fetch(`${base}/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok) {
    throw new Error(`Chat service returned ${res.status} ${res.statusText}`);
  }
  const data = await res.json();
  if (!data || typeof data.reply !== "string") {
    throw new Error("Chat service returned malformed JSON (missing reply)");
  }
  // Defensive client-side validation of the EXPRESSED-emotion vocabulary —
  // the server already repairs, but an unknown value must never reach /api/tts.
  const emotion = CONFIG.emotions.expressed.includes(data.emotion)
    ? data.emotion
    : "neutral";
  return { reply: data.reply, emotion };
}

/**
 * Backend health for the status strip. Never throws.
 * @returns {Promise<{tts: boolean, emotion: boolean, ollama: boolean, voices: string[]}|null>}
 *   null when the server itself is unreachable.
 */
export async function fetchHealth() {
  try {
    const res = await fetch(`${CONFIG.api.base}/health`, { method: "GET" });
    if (!res.ok) return null;
    return await res.json();
  } catch (_) {
    return null;
  }
}

export default sendChat;
