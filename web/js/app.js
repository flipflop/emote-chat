/**
 * app.js — emote-chat orchestrator: wires STT + utterance capture + the three
 * API clients + streamed TTS playback into the conversation flow.
 *
 * Flow (per ARCHITECTURE.md):
 *   tap talk → stt.record() + capture.start()
 *   on commit (tap-to-stop OR auto-commit after VAD silence):
 *     → user bubble with transcript
 *     → POST wav to /api/emotion (parallel stage; badge "?" on failure)
 *     → POST /api/chat with message history + detected emotion
 *     → assistant bubble with reply + expressed-emotion badge
 *     → POST /api/tts and stream-play (skipped when muted)
 *
 * Every stage degrades gracefully: emotion failure → "neutral" is sent and the
 * badge shows "?"; chat failure → error note, conversation continues; TTS
 * failure → note on the bubble, text already shown.
 *
 * States: idle → listening → thinking → speaking → idle.
 * Tapping the big button while speaking barges in (stops playback and listens).
 */

import CONFIG from "./config.js";
import createSttService from "./stt-service.js";
import createAudioCapture from "./audio-capture.js";
import { analyzeEmotion } from "./emotion-client.js";
import { sendChat, fetchHealth } from "./chat-client.js";
import createTtsClient from "./tts-client.js";
import createSettings from "./settings.js";

// ------------------------------------------------------------------ services

const stt = createSttService();
const capture = createAudioCapture();
const tts = createTtsClient();

// ------------------------------------------------------------------ elements

const $ = (id) => document.getElementById(id);
const els = {
  messages: $("messages"),
  talkBtn: $("talk-btn"),
  talkLabel: $("talk-label"),
  muteBtn: $("mute-btn"),
  keyboardBtn: $("keyboard-btn"),
  textRow: $("text-row"),
  textForm: $("text-form"),
  textInput: $("text-input"),
  toast: $("toast"),
  pills: {
    stt: $("pill-stt"),
    tts: $("pill-tts"),
    emotion: $("pill-emotion"),
    ollama: $("pill-ollama"),
  },
};

// ------------------------------------------------------------------ state

let state = "idle"; // idle | listening | thinking | speaking
let muted = false;
const history = []; // [{role: "user"|"assistant", content: string}] — sent to /api/chat

let session = null;       // stt record() handle for the live turn
let committedText = "";   // accumulated committed transcript this turn
let partialText = "";     // live partial beyond the last commit
let autoCommitTimer = null;
let liveBubble = null;    // the in-progress user bubble while listening
let toastTimer = null;

const TALK_LABELS = {
  idle: "Tap to talk",
  listening: "Listening — tap to send",
  thinking: "Thinking…",
  speaking: "Speaking — tap to interrupt",
};

function setState(next) {
  state = next;
  els.talkBtn.dataset.state = next;
  els.talkBtn.disabled = next === "thinking";
  els.talkLabel.textContent = TALK_LABELS[next] || TALK_LABELS.idle;
}

// ------------------------------------------------------------------ UI helpers

function showToast(msg) {
  els.toast.textContent = msg;
  els.toast.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => els.toast.classList.remove("show"), 5000);
}

function scrollToEnd() {
  els.messages.scrollTop = els.messages.scrollHeight;
}

/** Append a message bubble; returns { root, text, badge } for later updates. */
function addBubble(role, text) {
  const root = document.createElement("div");
  root.className = `msg ${role}`;
  const bubble = document.createElement("div");
  bubble.className = "bubble";
  const textEl = document.createElement("div");
  textEl.className = "text";
  textEl.textContent = text;
  const badge = document.createElement("span");
  badge.className = "badge badge-pending";
  badge.textContent = "…";
  badge.title = role === "user" ? "Detected emotion" : "Expressed emotion";
  bubble.appendChild(textEl);
  bubble.appendChild(badge);
  root.appendChild(bubble);
  els.messages.appendChild(root);
  scrollToEnd();
  return { root, text: textEl, badge };
}

/** Set an emotion badge: label text + a per-emotion colour class. */
function setBadge(badgeEl, emotion, label) {
  badgeEl.className = `badge badge-${emotion}`;
  badgeEl.textContent = label;
}

/** Small grey note under a bubble (e.g. "voice unavailable"). */
function addNote(msg, text) {
  const note = document.createElement("div");
  note.className = "note";
  note.textContent = text;
  msg.root.appendChild(note);
  scrollToEnd();
}

/** Centered system/error line in the transcript. */
function addSystemNote(text) {
  const el = document.createElement("div");
  el.className = "system-note";
  el.textContent = text;
  els.messages.appendChild(el);
  scrollToEnd();
}

// Live (in-progress) transcript bubble while listening.
function showLive() {
  hideLive();
  liveBubble = document.createElement("div");
  liveBubble.className = "msg user live";
  const bubble = document.createElement("div");
  bubble.className = "bubble";
  const textEl = document.createElement("div");
  textEl.className = "text";
  textEl.textContent = "Listening…";
  bubble.appendChild(textEl);
  liveBubble.appendChild(bubble);
  liveBubble._text = textEl;
  els.messages.appendChild(liveBubble);
  scrollToEnd();
}

function renderLive() {
  if (!liveBubble) return;
  const joined = `${committedText} ${partialText}`.trim();
  liveBubble._text.textContent = joined || "Listening…";
  scrollToEnd();
}

function hideLive() {
  if (liveBubble) {
    liveBubble.remove();
    liveBubble = null;
  }
}

// ------------------------------------------------------------------ listening

function clearAutoCommit() {
  if (autoCommitTimer) {
    clearTimeout(autoCommitTimer);
    autoCommitTimer = null;
  }
}

/** After a VAD commit, end the turn automatically if silence continues. */
function scheduleAutoCommit() {
  clearAutoCommit();
  autoCommitTimer = setTimeout(() => finishTurn(), CONFIG.timings.autoCommitMs);
}

async function startListening() {
  if (!stt.isSupported()) {
    showToast("Voice input isn't available here (needs mic + HTTPS or localhost). Use the keyboard instead.");
    setTextRowVisible(true);
    return;
  }
  tts.stop(); // barge-in
  setState("listening");
  committedText = "";
  partialText = "";
  showLive();

  // Utterance capture runs in parallel with STT (separate tap on the same mic).
  // If it fails (rare: capture-specific), the turn still works — no emotion WAV.
  try {
    await capture.start();
  } catch (err) {
    console.warn("[capture] start failed — proceeding without emotion audio:", err);
  }

  session = stt.record({
    onPartial: (t) => {
      if (state !== "listening") return;
      partialText = t || "";
      if (partialText.trim()) clearAutoCommit(); // user resumed speaking
      renderLive();
    },
    onCommitted: (t) => {
      if (state !== "listening") return;
      committedText = t || "";
      partialText = "";
      renderLive();
      scheduleAutoCommit(); // VAD saw silence → end the turn if it holds
    },
    onError: (msg) => {
      showToast(msg);
      cancelListening();
    },
  });
}

function stopCaptureAndTakeWav() {
  let wav = null;
  try { wav = capture.takeUtteranceWav(); } catch (err) {
    console.warn("[capture] takeUtteranceWav failed:", err);
  }
  try { capture.stop(); } catch (_) {}
  return wav;
}

/** Commit the turn: tap-to-stop or auto-commit on VAD silence. */
function finishTurn() {
  if (state !== "listening") return;
  clearAutoCommit();
  if (session) { session.stop(); session = null; }
  const wav = stopCaptureAndTakeWav();
  const text = `${committedText} ${partialText}`.trim();
  hideLive();
  if (!text) {
    setState("idle");
    return;
  }
  runTurn(text, wav);
}

/** Abandon the turn (error path) — nothing is sent. */
function cancelListening() {
  clearAutoCommit();
  if (session) { session.stop(); session = null; }
  stopCaptureAndTakeWav(); // discard
  hideLive();
  setState("idle");
}

// ------------------------------------------------------------------ the turn

async function runTurn(text, wavBlob) {
  setState("thinking");

  const userMsg = addBubble("user", text);
  history.push({ role: "user", content: text });

  // ---- Stage 1: emotion (badge "?" on failure; chat proceeds regardless).
  let detected = "neutral";
  if (wavBlob) {
    try {
      const result = await analyzeEmotion(wavBlob);
      detected = CONFIG.emotions.detected.includes(result.label)
        ? result.label
        : "neutral";
      setBadge(userMsg.badge, detected, detected);
    } catch (err) {
      console.warn("[emotion] analysis failed:", err);
      setBadge(userMsg.badge, "unknown", "?");
    }
  } else {
    // Typed message or no usable audio — no detection to show.
    setBadge(userMsg.badge, "neutral", "neutral");
  }

  // ---- Stage 2: chat.
  let reply, emotion;
  try {
    ({ reply, emotion } = await sendChat(history.slice(), detected, {
      model: settings.getModel(), // null → server default (field omitted)
    }));
  } catch (err) {
    console.warn("[chat] failed:", err);
    addSystemNote(`Chat failed — ${err.message}. Check the status strip and try again.`);
    setState("idle");
    return;
  }
  history.push({ role: "assistant", content: reply });
  const asstMsg = addBubble("assistant", reply);
  setBadge(asstMsg.badge, emotion, emotion);

  // ---- Stage 3: TTS (skipped when muted; failure never hides the text).
  if (muted) {
    setState("idle");
    return;
  }
  setState("speaking");
  await tts.speak(reply, emotion, {
    voice: settings.getVoice(), // null → emotion bank (field omitted)
    onDone: () => {
      if (state === "speaking") setState("idle");
    },
    onError: (err) => {
      console.warn("[tts] failed:", err);
      addNote(asstMsg, "voice unavailable");
      if (state === "speaking") setState("idle");
    },
  });
}

// ------------------------------------------------------------------ controls

els.talkBtn.addEventListener("click", () => {
  if (state === "idle") {
    startListening();
  } else if (state === "listening") {
    finishTurn();
  } else if (state === "speaking") {
    tts.stop();
    startListening(); // barge in and talk
  }
  // "thinking" ignores taps (button is disabled anyway).
});

els.muteBtn.addEventListener("click", () => {
  muted = !muted;
  els.muteBtn.classList.toggle("active", muted);
  els.muteBtn.setAttribute("aria-pressed", String(muted));
  els.muteBtn.title = muted ? "Unmute voice replies" : "Mute voice replies";
  if (muted && state === "speaking") {
    tts.stop();
    setState("idle");
  }
});

function setTextRowVisible(visible) {
  els.textRow.classList.toggle("show", visible);
  els.keyboardBtn.classList.toggle("active", visible);
  els.keyboardBtn.setAttribute("aria-pressed", String(visible));
  if (visible) els.textInput.focus();
}

els.keyboardBtn.addEventListener("click", () => {
  setTextRowVisible(!els.textRow.classList.contains("show"));
});

els.textForm.addEventListener("submit", (e) => {
  e.preventDefault();
  const text = els.textInput.value.trim();
  if (!text) return;
  if (state === "listening") cancelListening();
  if (state === "speaking") tts.stop();
  if (state === "thinking") return; // one turn at a time
  els.textInput.value = "";
  runTurn(text, null); // no audio → neutral emotion, per contract
});

// ------------------------------------------------------------------ settings

// Gear panel: pick the /api/tts voice (one catalog voice, or the emotion bank)
// and the /api/chat model. The expressed-emotion badge on assistant bubbles is
// unaffected either way.
const settings = createSettings({
  onPreview: (voice) => {
    if (state === "listening" || state === "thinking") return; // one thing at a time
    if (state === "speaking") setState("idle"); // preview barges in on a reply
    tts.speak(CONFIG.voice.previewText, CONFIG.voice.previewEmotion, { voice });
  },
});

// ------------------------------------------------------------------ status strip

/** ok=true green, ok=false red, ok=null/undefined grey ("unknown"). */
function setPill(pill, ok) {
  pill.classList.remove("ok", "bad", "unknown");
  pill.classList.add(ok === true ? "ok" : ok === false ? "bad" : "unknown");
}

async function refreshHealth() {
  const h = await fetchHealth(); // never throws; null when server unreachable
  setPill(els.pills.tts, h ? !!h.tts : false);
  setPill(els.pills.emotion, h ? !!h.emotion : false);
  setPill(els.pills.ollama, h ? !!h.ollama : false);
}

// ------------------------------------------------------------------ boot

setState("idle");
setPill(els.pills.stt, null); // loading

if (stt.isSupported()) {
  stt.preload()
    .then(() => setPill(els.pills.stt, true))
    .catch((err) => {
      console.warn("[stt] preload failed:", err);
      setPill(els.pills.stt, false);
      setTextRowVisible(true);
    });
} else {
  setPill(els.pills.stt, false);
  setTextRowVisible(true); // no mic → text-only fallback front and centre
  showToast("Voice input isn't available — using text input.");
}

refreshHealth();
setInterval(refreshHealth, CONFIG.timings.healthPollMs);
