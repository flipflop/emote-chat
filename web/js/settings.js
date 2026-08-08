/**
 * settings.js — the gear-button settings panel with the "Voice" dropdown
 * (ARCHITECTURE.md "Voice selection UX (web)") and the "Model" dropdown
 * ("Model selection UX (web)"). Formerly voice-settings.js.
 *
 * Voice: the dropdown's first entry is "Emotion bank — voice varies with mood"
 * (no `voice` field sent to /api/tts); the rest are catalog voices from
 * GET /api/voices (`{"catalog": [...], "default_voice": "..."}`), where one
 * voice keeps a consistent identity regardless of emotion. When the response
 * carries `catalog_licenses` (`{"<name>": "<license>"}`) each option label
 * gets a short license suffix (" — CC BY" / " — CC0" / " — non-commercial");
 * the field may be absent, in which case labels stay plain. Preselect order:
 * localStorage value if set ("" = emotion bank) → the API's default_voice →
 * emotion bank. Every change is persisted immediately.
 *
 * Model: options come from GET /api/models
 * (`{"models": [...], "default_model": "..."}`). Preselect order: localStorage
 * value if still installed → default_model. getModel() returns the selection
 * ONLY when it differs from default_model, so /api/chat omits `model` in the
 * default case. If the models list is empty (Ollama down) the dropdown shows
 * one disabled "Ollama unreachable" option and getModel() returns null, so
 * chat keeps using the server default.
 *
 *   createSettings({
 *     onPreview?: (voice: string|null) => void, // "Preview" button tapped
 *   }) → {
 *     getVoice(): string|null  // catalog name, or null in emotion-bank mode
 *     getModel(): string|null  // model override for /api/chat, or null
 *   }
 *
 * Degrades gracefully: if /api/voices or /api/models is unreachable at load,
 * the panel keeps working (emotion-bank mode / server-default model, plus any
 * previously stored voice so an old choice still reaches /api/tts) and retries
 * the failed fetch each time the panel is opened.
 */

import CONFIG from "./config.js";

const BANK = ""; // <option> value for emotion-bank mode ("" → omit `voice`)

export function createSettings({ onPreview } = {}) {
  const $ = (id) => document.getElementById(id);
  const els = {
    gear: $("settings-btn"),
    panel: $("settings-panel"),
    backdrop: $("settings-backdrop"),
    select: $("voice-select"),
    preview: $("voice-preview-btn"),
    note: $("voice-note"),
    modelSelect: $("model-select"),
  };

  let loaded = false;  // voice catalog successfully populated
  let loading = null;  // in-flight load promise (dedupes open-triggered retries)

  let modelsLoaded = false;   // non-empty models list populated
  let modelsLoading = null;   // in-flight /api/models promise
  let defaultModel = null;    // API's default_model (never sent as an override)

  // ---------------------------------------------------------------- persistence

  function readStored(key) {
    try { return localStorage.getItem(key); } catch (_) { return null; }
  }

  function writeStored(key, value) {
    try { localStorage.setItem(key, value); } catch (_) {}
  }

  /** Catalog voice to send on /api/tts, or null in emotion-bank mode. */
  function getVoice() {
    return els.select.value === BANK ? null : els.select.value;
  }

  /**
   * Model to send on /api/chat, or null. Non-null ONLY when the selection
   * differs from default_model (the server default needs no override).
   */
  function getModel() {
    if (!modelsLoaded || els.modelSelect.disabled) return null;
    const value = els.modelSelect.value;
    return value && value !== defaultModel ? value : null;
  }

  // ---------------------------------------------------------------- voice catalog

  function setNote(text) {
    els.note.textContent = text || "";
    els.note.classList.toggle("show", !!text);
  }

  function addOption(select, name, label, title) {
    const opt = document.createElement("option");
    opt.value = name;
    opt.textContent = label || name;
    if (title) opt.title = title;
    select.appendChild(opt);
  }

  /**
   * Short label suffix for a voice's license string, or "" when the license
   * is missing or unrecognized. Non-commercial is checked first so
   * "CC BY-NC 4.0" doesn't read as plain CC BY.
   */
  function licenseSuffix(license) {
    if (typeof license !== "string") return "";
    const l = license.toLowerCase();
    if (/\bnc\b|non-?commercial/.test(l)) return " — non-commercial";
    if (l.includes("cc0")) return " — CC0";
    if (/cc[- ]by/.test(l)) return " — CC BY";
    return "";
  }

  /** Rebuild catalog options (keeping the fixed emotion-bank entry first). */
  function populate(catalog, defaultVoice, licenses) {
    while (els.select.options.length > 1) els.select.remove(1);
    for (const name of catalog) {
      const license = licenses ? licenses[name] : undefined;
      addOption(els.select, name, name + licenseSuffix(license), license);
    }

    const stored = readStored(CONFIG.voice.storageKey);
    let choice = stored !== null ? stored : defaultVoice ?? BANK;
    if (choice !== BANK && !catalog.includes(choice)) {
      // Stale stored name (catalog changed) → fall back to the API default.
      choice = catalog.includes(defaultVoice) ? defaultVoice : BANK;
    }
    els.select.value = choice;
  }

  function loadCatalog() {
    if (loaded || loading) return loading;
    loading = (async () => {
      try {
        const res = await fetch(`${CONFIG.api.base}/voices`, { method: "GET" });
        if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
        const data = await res.json();
        if (!data || !Array.isArray(data.catalog)) {
          throw new Error("malformed /api/voices response (missing catalog)");
        }
        // Optional field: absent on older servers → plain labels.
        const licenses =
          data.catalog_licenses && typeof data.catalog_licenses === "object"
            ? data.catalog_licenses
            : null;
        populate(
          data.catalog,
          typeof data.default_voice === "string" ? data.default_voice : BANK,
          licenses
        );
        loaded = true;
        setNote("");
      } catch (err) {
        console.warn("[voices] catalog load failed:", err);
        // Keep a previously stored voice usable even without the catalog —
        // /api/tts validates names server-side anyway.
        const stored = readStored(CONFIG.voice.storageKey);
        if (stored && els.select.options.length === 1) {
          addOption(els.select, stored);
          els.select.value = stored;
        }
        setNote("Voice list unavailable — is the server running? Reopen to retry.");
      } finally {
        loading = null;
      }
    })();
    return loading;
  }

  // ---------------------------------------------------------------- models

  /** One disabled option; getModel() → null so chat uses the server default. */
  function showModelsUnavailable() {
    while (els.modelSelect.options.length) els.modelSelect.remove(0);
    const opt = document.createElement("option");
    opt.value = "";
    opt.textContent = "Ollama unreachable";
    opt.disabled = true;
    opt.selected = true;
    els.modelSelect.appendChild(opt);
    els.modelSelect.disabled = true;
  }

  /** Rebuild model options; preselect stored (if still installed) else default. */
  function populateModels(models, def) {
    while (els.modelSelect.options.length) els.modelSelect.remove(0);
    for (const name of models) addOption(els.modelSelect, name);
    els.modelSelect.disabled = false;

    const stored = readStored(CONFIG.model.storageKey);
    let choice = stored !== null && models.includes(stored) ? stored : def;
    if (!models.includes(choice)) choice = models[0]; // defensive: def missing
    els.modelSelect.value = choice;
  }

  function loadModels() {
    if (modelsLoaded || modelsLoading) return modelsLoading;
    modelsLoading = (async () => {
      try {
        const res = await fetch(`${CONFIG.api.base}/models`, { method: "GET" });
        if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
        const data = await res.json();
        if (!data || !Array.isArray(data.models)) {
          throw new Error("malformed /api/models response (missing models)");
        }
        if (data.models.length === 0) {
          // Contract: Ollama down → empty list with HTTP 200. Not "loaded",
          // so reopening the panel retries once Ollama is back.
          showModelsUnavailable();
          return;
        }
        defaultModel =
          typeof data.default_model === "string" ? data.default_model : null;
        populateModels(data.models, defaultModel);
        modelsLoaded = true;
      } catch (err) {
        console.warn("[models] list load failed:", err);
        showModelsUnavailable();
      } finally {
        modelsLoading = null;
      }
    })();
    return modelsLoading;
  }

  // ---------------------------------------------------------------- panel

  function isOpen() {
    return els.panel.classList.contains("open");
  }

  function setOpen(open) {
    els.panel.classList.toggle("open", open);
    els.backdrop.classList.toggle("open", open);
    els.gear.classList.toggle("active", open);
    els.gear.setAttribute("aria-expanded", String(open));
    if (open) {
      // Retry any list that failed (or was empty) at an earlier attempt.
      if (!loaded) loadCatalog();
      if (!modelsLoaded) loadModels();
    }
  }

  els.gear.addEventListener("click", () => setOpen(!isOpen()));
  els.backdrop.addEventListener("click", () => setOpen(false));
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && isOpen()) setOpen(false);
  });

  // ---------------------------------------------------------------- selection

  els.select.addEventListener("change", () => {
    // "" persists emotion-bank mode explicitly.
    writeStored(CONFIG.voice.storageKey, els.select.value);
  });

  els.modelSelect.addEventListener("change", () => {
    writeStored(CONFIG.model.storageKey, els.modelSelect.value);
  });

  els.preview.addEventListener("click", () => {
    if (typeof onPreview === "function") onPreview(getVoice());
  });

  loadCatalog(); // populate at page load, per contract
  loadModels();

  return { getVoice, getModel };
}

export default createSettings;
