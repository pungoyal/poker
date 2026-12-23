// Minimal browser-direct streaming & model-discovery client for the AI coach.
// Supports Google Gemini, Anthropic Claude, OpenAI, OpenRouter, and local or
// self-hosted OpenAI-compatible endpoints (Ollama, LM Studio, etc.) straight
// from the browser with the player's own key. The WASM engine builds the
// conversation; this module only sends it, streams the reply, and lists models.

const ANTHROPIC_API_VERSION = '2026-10-21';
const ANTHROPIC_FALLBACK_BETA = 'server-side-fallback-2026-07-01';
const REQUEST_TIMEOUT_MS = 90_000;
const MODELS_TIMEOUT_MS = 15_000;
const MAX_ERROR_LEN = 220;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1']);

export const PROVIDER_ORDER = ['gemini', 'anthropic', 'openai', 'openrouter', 'custom'];

export const PROVIDERS = {
  gemini: {
    id: 'gemini',
    name: 'Google Gemini',
    short: 'Gemini',
    host: 'generativelanguage.googleapis.com',
    keyPlaceholder: 'AIza…',
    keyRequired: true,
    defaultModel: 'gemini-2.5-flash',
    presets: [
      { id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash', note: 'Fast' },
      { id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro', note: 'Deep' },
      { id: 'gemini-2.5-flash-lite', label: 'Gemini 2.5 Flash-Lite', note: 'Lite' },
    ],
  },
  anthropic: {
    id: 'anthropic',
    name: 'Anthropic Claude',
    short: 'Claude',
    host: 'api.anthropic.com',
    keyPlaceholder: 'sk-ant-…',
    keyRequired: true,
    defaultModel: 'claude-opus-5-5',
    presets: [
      { id: 'claude-opus-5-5', label: 'Claude Opus 5.5', note: 'Default' },
      { id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6', note: 'Balanced' },
      { id: 'claude-haiku-4-5', label: 'Claude Haiku 4.5', note: 'Fast' },
    ],
  },
  openai: {
    id: 'openai',
    name: 'OpenAI',
    short: 'OpenAI',
    host: 'api.openai.com',
    keyPlaceholder: 'sk-…',
    keyRequired: true,
    defaultModel: 'gpt-4.1-mini',
    presets: [
      { id: 'gpt-4.1-mini', label: 'GPT-4.1 mini', note: 'Fast' },
      { id: 'gpt-4.1', label: 'GPT-4.1', note: 'Deep' },
      { id: 'gpt-4o-mini', label: 'GPT-4o mini', note: 'Lite' },
      { id: 'o4-mini', label: 'o4-mini', note: 'Reasoning' },
    ],
  },
  openrouter: {
    id: 'openrouter',
    name: 'OpenRouter',
    short: 'OpenRouter',
    host: 'openrouter.ai',
    keyPlaceholder: 'sk-or-…',
    keyRequired: true,
    defaultModel: 'google/gemini-2.5-flash',
    presets: [
      { id: 'google/gemini-2.5-flash', label: 'Gemini 2.5 Flash', note: 'Fast' },
      { id: 'anthropic/claude-sonnet-4', label: 'Claude Sonnet 4', note: 'Balanced' },
      { id: 'openai/gpt-4.1-mini', label: 'GPT-4.1 mini', note: 'Fast' },
      { id: 'deepseek/deepseek-chat-v3-0324', label: 'DeepSeek V3', note: 'Value' },
    ],
  },
  custom: {
    id: 'custom',
    name: 'Local / Custom',
    short: 'Local / Custom',
    host: 'localhost:11434',
    keyPlaceholder: 'Optional for Ollama / LM Studio',
    keyRequired: false,
    defaultModel: '',
    defaultBaseUrl: 'http://localhost:11434/v1',
    presets: [],
  },
};

export function defaultProvidersConfig() {
  const out = {};
  for (const id of PROVIDER_ORDER) {
    const p = PROVIDERS[id];
    out[id] = {
      key: '',
      model: p.defaultModel,
      ...(p.defaultBaseUrl ? { baseUrl: p.defaultBaseUrl } : {}),
    };
  }
  return out;
}

/** Validates and normalizes an OpenAI-compatible base URL.
 *  Allows `https://` for any host and `http://` only for loopback (`localhost`,
 *  `127.0.0.1`). Rejects embedded credentials, query strings, and fragments. */
export function cleanBaseUrl(raw) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return '';
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return '';
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return '';
  if (parsed.protocol === 'http:') {
    if (!LOOPBACK_HOSTS.has(parsed.hostname)) return '';
  } else if (parsed.protocol !== 'https:') {
    return '';
  }
  const path = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}${path}`;
}

export function baseUrlHost(raw) {
  const clean = cleanBaseUrl(raw);
  if (!clean) return '';
  try { return new URL(clean).host; } catch { return ''; }
}

/** Normalizes saved settings, migrating both pre-PR-#13 (`{ apiKey, model }`)
 *  and PR-#13 (`{ model }` with separate `poker.apiKey`) layouts cleanly. */
export function normalizeSettings(raw = {}) {
  const providers = defaultProvidersConfig();
  if (raw?.providers && typeof raw.providers === 'object') {
    for (const id of PROVIDER_ORDER) {
      const saved = raw.providers[id];
      if (!saved || typeof saved !== 'object') continue;
      providers[id] = {
        ...providers[id],
        key: typeof saved.key === 'string' ? saved.key.trim() : '',
        model: typeof saved.model === 'string' ? saved.model.trim() : providers[id].model,
        ...(id === 'custom'
          ? { baseUrl: cleanBaseUrl(saved.baseUrl) || PROVIDERS.custom.defaultBaseUrl }
          : {}),
      };
    }
  } else {
    if (typeof raw?.apiKey === 'string' && raw.apiKey.trim()) {
      providers.anthropic.key = raw.apiKey.trim();
    }
    if (typeof raw?.model === 'string' && raw.model.trim()) {
      providers.anthropic.model = raw.model.trim();
    }
  }

  let provider = PROVIDER_ORDER.includes(raw?.provider) ? raw.provider : null;
  if (!provider) {
    provider = providers.anthropic.key ? 'anthropic' : 'gemini';
  }

  return {
    fourColour: raw?.fourColour ?? true,
    fast: Boolean(raw?.fast),
    provider,
    providers,
  };
}

/** Strips secret keys so `poker.settings` in localStorage never holds keys. */
export function stripProviderKeys(providers) {
  const out = {};
  for (const id of PROVIDER_ORDER) {
    const p = providers?.[id] ?? {};
    out[id] = {
      model: typeof p.model === 'string' ? p.model.trim() : '',
      ...(id === 'custom'
        ? { baseUrl: cleanBaseUrl(p.baseUrl) || PROVIDERS.custom.defaultBaseUrl }
        : {}),
    };
  }
  return out;
}

function safeRead(storage, key) {
  try { return storage?.getItem(key) ?? null; } catch { return null; }
}

function safeReadJson(storage, key) {
  const raw = safeRead(storage, key);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch { return null; }
}

/** Saves non-empty per-provider keys to sessionStorage (default) or localStorage
 *  (when `remember` is true), removing them from the other store and legacy slot. */
export function saveStoredKeys(providers, remember, { local, session, keysSlot, legacyKeySlot }) {
  const keys = {};
  for (const id of PROVIDER_ORDER) {
    const k = String(providers?.[id]?.key ?? '').trim();
    if (k) keys[id] = k;
  }
  let clearedAll = true;
  for (const s of [session, local]) {
    try { s?.removeItem(keysSlot); } catch { clearedAll = false; }
    try { s?.removeItem(legacyKeySlot); } catch { clearedAll = false; }
  }
  if (!Object.keys(keys).length) {
    return { ok: clearedAll, action: 'clear' };
  }
  try {
    (remember ? local : session).setItem(keysSlot, JSON.stringify(keys));
    return { ok: clearedAll, action: clearedAll ? 'save' : 'clear_other' };
  } catch {
    return { ok: false, action: 'save' };
  }
}

/** Loads settings + keys from browser storages with full legacy migration.
 *  Preserves sessionStorage-by-default: an empty legacy `apiKey: ""` NEVER
 *  flips `rememberKey` to true. */
export function loadStoredSettings({ local, session, settingsSlot, keysSlot, legacyKeySlot }) {
  const saved = safeReadJson(local, settingsSlot) ?? {};
  const hasLegacyKeyField = 'apiKey' in saved || PROVIDER_ORDER.some((id) => saved?.providers?.[id] && 'key' in saved.providers[id]);
  const hadNonEmptyEmbeddedKey = Boolean(
    (typeof saved.apiKey === 'string' && saved.apiKey.trim()) ||
    PROVIDER_ORDER.some((id) => typeof saved?.providers?.[id]?.key === 'string' && saved.providers[id].key.trim()),
  );

  const settings = normalizeSettings(saved);
  let rememberKey = false;

  const sessMap = safeReadJson(session, keysSlot);
  const persMap = safeReadJson(local, keysSlot);
  if (sessMap) {
    for (const id of PROVIDER_ORDER) {
      if (typeof sessMap[id] === 'string') settings.providers[id].key = sessMap[id].trim();
    }
  } else if (persMap) {
    rememberKey = true;
    for (const id of PROVIDER_ORDER) {
      if (typeof persMap[id] === 'string') settings.providers[id].key = persMap[id].trim();
    }
  } else {
    const sessLegacy = safeRead(session, legacyKeySlot)?.trim() ?? '';
    const persLegacy = safeRead(local, legacyKeySlot)?.trim() ?? '';
    if (sessLegacy) {
      settings.providers.anthropic.key = sessLegacy;
      if (!saved.provider) settings.provider = 'anthropic';
    } else if (persLegacy) {
      settings.providers.anthropic.key = persLegacy;
      if (!saved.provider) settings.provider = 'anthropic';
      rememberKey = true;
    } else if (hadNonEmptyEmbeddedKey) {
      rememberKey = true;
    }
  }

  if (hasLegacyKeyField) {
    try {
      local?.setItem(settingsSlot, JSON.stringify({
        fourColour: settings.fourColour,
        fast: settings.fast,
        provider: settings.provider,
        providers: stripProviderKeys(settings.providers),
      }));
    } catch { /* ignore storage quota errors on cleanup */ }
    if (hadNonEmptyEmbeddedKey) {
      saveStoredKeys(settings.providers, rememberKey, { local, session, keysSlot, legacyKeySlot });
    }
  }

  return { ...settings, rememberKey };
}

/** Resolves the active coach configuration and UI display labels. */
export function activeCoach(settings) {
  const providerId = PROVIDER_ORDER.includes(settings?.provider) ? settings.provider : 'gemini';
  const meta = PROVIDERS[providerId];
  const cfg = settings?.providers?.[providerId] ?? {};
  const key = String(cfg.key ?? '').trim();
  const model = String(cfg.model ?? '').trim() || meta.defaultModel;
  const baseUrl = providerId === 'custom' ? cleanBaseUrl(cfg.baseUrl || meta.defaultBaseUrl) : '';
  const configured = providerId === 'custom' ? Boolean(baseUrl && model) : Boolean(key);
  const preset = meta.presets.find((p) => p.id === model);
  const tail = model ? model.split('/').filter(Boolean).pop() : '';
  const shortModel = preset?.label ?? (tail || meta.short);
  const host = providerId === 'custom' ? (baseUrlHost(baseUrl) || meta.host) : meta.host;
  return { provider: providerId, meta, key, model, baseUrl, configured, shortModel, host };
}

function apiError(name, status, body) {
  let message = String(body ?? '').slice(0, MAX_ERROR_LEN);
  try {
    const parsed = JSON.parse(body);
    // Gemini streaming errors are frequently wrapped in a single-element JSON array.
    const root = Array.isArray(parsed) ? parsed[0] : parsed;
    const extracted = root?.error?.message ?? root?.message;
    if (typeof extracted === 'string' && extracted.trim()) {
      message = extracted.trim().slice(0, MAX_ERROR_LEN);
    }
  } catch { /* not JSON: show truncated body */ }
  if (status === 401 || status === 403) return `${name} rejected the API key (${status}): ${message}`;
  if (status === 404) return `${name} could not find that model or endpoint (404): ${message}`;
  if (status === 429) return `${name} is rate limiting or out of quota (429): ${message}`;
  return `${name} returned ${status}: ${message}`;
}

function combineSignals(externalSignal, timeoutMs) {
  const timeout = AbortSignal.timeout(timeoutMs);
  if (!externalSignal) return timeout;
  if (typeof AbortSignal.any === 'function') return AbortSignal.any([externalSignal, timeout]);
  const controller = new AbortController();
  const onAbort = (e) => controller.abort(e.target?.reason);
  if (externalSignal.aborted) {
    controller.abort(externalSignal.reason);
  } else {
    externalSignal.addEventListener('abort', onAbort, { once: true });
    timeout.addEventListener('abort', onAbort, { once: true });
  }
  return controller.signal;
}

async function readSSE(response, onEvent) {
  if (!response.body) throw new Error('the provider returned an empty response stream');
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  let dataLines = [];

  const flushEvent = () => {
    if (!dataLines.length) return;
    const payload = dataLines.join('\n').trim();
    dataLines = [];
    if (!payload || payload === '[DONE]') return;
    let event;
    try {
      event = JSON.parse(payload);
    } catch {
      return;
    }
    onEvent(event);
  };

  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += value;
      const lines = buffer.split('\n');
      buffer = lines.pop();
      for (const rawLine of lines) {
        const line = rawLine.replace(/\r$/, '');
        if (line === '') {
          flushEvent();
        } else if (line.startsWith('data:')) {
          dataLines.push(line.slice(5).trimStart());
        }
      }
    }
    const trailing = buffer.replace(/\r$/, '');
    if (trailing.startsWith('data:')) dataLines.push(trailing.slice(5).trimStart());
    flushEvent();
  } finally {
    await reader.cancel().catch(() => {});
  }
}

async function askAnthropic({ key, model, system, messages, signal }, onText) {
  const chosen = model || PROVIDERS.anthropic.defaultModel;
  const body = {
    model: chosen,
    max_tokens: 1024,
    stream: true,
    // Caches the conversation so far, so follow-ups in the same hand re-read cheaply.
    cache_control: { type: 'ephemeral' },
    system,
    messages,
    fallbacks: 'default',
  };
  // Only send effort on Opus/Sonnet 4.5+/5+ models that support output_config.effort.
  if (/^claude-(opus|sonnet)-(4-[56]|[5-9])/i.test(chosen)) {
    body.output_config = { effort: 'low' };
  }
  let response;
  try {
    response = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      signal,
      headers: {
        'content-type': 'application/json',
        'anthropic-version': ANTHROPIC_API_VERSION,
        'anthropic-beta': ANTHROPIC_FALLBACK_BETA,
        'anthropic-dangerous-direct-browser-access': 'true',
        'x-api-key': key,
      },
      body: JSON.stringify(body),
    });
  } catch (error) {
    if (error?.name === 'AbortError') throw error;
    throw new Error(`could not reach Claude (${error.message})`);
  }
  if (!response.ok) throw new Error(apiError('Claude', response.status, await response.text()));

  let [text, stop, usage] = ['', null, {}];
  await readSSE(response, (event) => {
    if (event.type === 'content_block_delta' && event.delta?.type === 'text_delta') {
      text += event.delta.text ?? '';
      onText(text);
    } else if (event.type === 'message_start') {
      usage = { ...event.message?.usage };
    } else if (event.type === 'message_delta') {
      stop = event.delta?.stop_reason ?? stop;
      usage = { ...usage, ...event.usage };
    } else if (event.type === 'error') {
      throw new Error(String(event.error?.message ?? 'the stream failed').slice(0, MAX_ERROR_LEN));
    }
  });
  console.debug('llm usage (anthropic)', usage);
  if (stop === 'refusal' && !text.trim()) throw new Error('Claude declined to answer');
  if (!text.trim()) throw new Error('Claude sent an empty reply');
  return text.trim();
}

function geminiGenerationConfig(model) {
  // Gemini 2.5 counts hidden thinking tokens against maxOutputTokens.
  // Keep Flash/Flash-Lite snappy at the table with 0 thinking budget; give Pro
  // bounded thinking headroom so visible text is never starved by MAX_TOKENS.
  if (/^gemini-2\.5-flash/i.test(model)) {
    return { maxOutputTokens: 1024, thinkingConfig: { thinkingBudget: 0 } };
  }
  if (/^gemini-2\.5-pro/i.test(model)) {
    return { maxOutputTokens: 2048, thinkingConfig: { thinkingBudget: 1024 } };
  }
  return { maxOutputTokens: 1024 };
}

async function askGemini({ key, model, system, messages, signal }, onText) {
  const chosen = (model || PROVIDERS.gemini.defaultModel).replace(/^models\//, '');
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(chosen)}:streamGenerateContent?alt=sse`;
  let response;
  try {
    response = await fetch(url, {
      method: 'POST',
      signal,
      headers: {
        'content-type': 'application/json',
        'x-goog-api-key': key,
      },
      body: JSON.stringify({
        system_instruction: { parts: [{ text: system }] },
        contents: messages.map((m) => ({
          role: m.role === 'assistant' ? 'model' : 'user',
          parts: [{ text: m.content }],
        })),
        generationConfig: geminiGenerationConfig(chosen),
      }),
    });
  } catch (error) {
    if (error?.name === 'AbortError') throw error;
    throw new Error(`could not reach Gemini (${error.message})`);
  }
  if (!response.ok) throw new Error(apiError('Gemini', response.status, await response.text()));

  let [text, finish, usage] = ['', null, {}];
  await readSSE(response, (event) => {
    if (event.error?.message) throw new Error(String(event.error.message).slice(0, MAX_ERROR_LEN));
    if (event.usageMetadata) usage = event.usageMetadata;
    const candidate = event.candidates?.[0];
    if (!candidate) return;
    if (candidate.finishReason) finish = candidate.finishReason;
    for (const part of candidate.content?.parts ?? []) {
      // Skip internal reasoning traces so only the coaching reply is shown.
      if (part.thought) continue;
      if (typeof part.text === 'string' && part.text) {
        text += part.text;
        onText(text);
      }
    }
  });
  console.debug('llm usage (gemini)', usage);
  if (!text.trim()) {
    if (finish && finish !== 'STOP') throw new Error(`Gemini stopped without text (${finish})`);
    throw new Error('Gemini sent an empty reply');
  }
  return text.trim();
}

async function askOpenAICompatible({ providerName, url, key, model, system, messages, tokenField, maxTokens, extraBody = {}, extraHeaders = {}, signal }, onText) {
  const headers = { 'content-type': 'application/json', ...extraHeaders };
  if (key) headers.authorization = `Bearer ${key}`;
  const payload = {
    model,
    stream: true,
    [tokenField]: maxTokens,
    ...extraBody,
    messages: [
      { role: 'system', content: system },
      ...messages.map((m) => ({ role: m.role, content: m.content })),
    ],
  };
  let response;
  try {
    response = await fetch(url, {
      method: 'POST',
      signal,
      headers,
      body: JSON.stringify(payload),
    });
  } catch (error) {
    if (error?.name === 'AbortError') throw error;
    const hint = providerName === 'Local / Custom' ? ' — check Base URL, CSP, and CORS headers' : '';
    throw new Error(`could not reach ${providerName} (${error.message})${hint}`);
  }
  if (!response.ok) throw new Error(apiError(providerName, response.status, await response.text()));

  const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
  if (contentType.includes('application/json') && !contentType.includes('text/event-stream')) {
    let data;
    try {
      data = await response.json();
    } catch {
      throw new Error(`${providerName} returned malformed JSON`);
    }
    if (data?.error?.message) throw new Error(String(data.error.message).slice(0, MAX_ERROR_LEN));
    const choice = data?.choices?.[0];
    const content = typeof choice?.message?.content === 'string' ? choice.message.content : '';
    const finish = choice?.finish_reason ?? null;
    if (!content.trim()) {
      if (choice?.message?.refusal) throw new Error(`${providerName} declined: ${String(choice.message.refusal).slice(0, MAX_ERROR_LEN)}`);
      if (finish && finish !== 'stop') throw new Error(`${providerName} stopped without text (${finish})`);
      throw new Error(`${providerName} sent an empty reply`);
    }
    onText(content.trim());
    return content.trim();
  }

  let [text, refusal, finish, usage] = ['', '', null, {}];
  await readSSE(response, (event) => {
    if (event.error?.message) throw new Error(String(event.error.message).slice(0, MAX_ERROR_LEN));
    if (event.usage) usage = event.usage;
    const choice = event.choices?.[0];
    if (choice?.finish_reason) finish = choice.finish_reason;
    const delta = choice?.delta;
    if (typeof delta?.content === 'string' && delta.content) {
      text += delta.content;
      onText(text);
    }
    if (typeof delta?.refusal === 'string' && delta.refusal) {
      refusal += delta.refusal;
    }
  });
  console.debug(`llm usage (${providerName.toLowerCase()})`, usage);
  if (!text.trim()) {
    if (refusal.trim()) throw new Error(`${providerName} declined: ${refusal.trim().slice(0, MAX_ERROR_LEN)}`);
    if (finish && finish !== 'stop') throw new Error(`${providerName} stopped without text (${finish})`);
    throw new Error(`${providerName} sent an empty reply`);
  }
  return text.trim();
}

/** Sends the engine-built conversation to the configured provider and streams
 *  the growing text via `onText`. Resolves with the final reply text. */
export async function askLLM({ provider, key, model, baseUrl, system, messages, signal: externalSignal }, onText) {
  const signal = combineSignals(externalSignal, REQUEST_TIMEOUT_MS);
  switch (provider) {
    case 'anthropic':
      return askAnthropic({ key, model, system, messages, signal }, onText);
    case 'gemini':
      return askGemini({ key, model, system, messages, signal }, onText);
    case 'openai': {
      const chosen = model || PROVIDERS.openai.defaultModel;
      const isReasoning = /^(o[134]|gpt-5)/i.test(chosen);
      const supportsEffort = /^(o[34]|gpt-5)/i.test(chosen);
      return askOpenAICompatible({
        providerName: 'OpenAI',
        url: 'https://api.openai.com/v1/chat/completions',
        key,
        model: chosen,
        system,
        messages,
        tokenField: 'max_completion_tokens',
        maxTokens: isReasoning ? 2048 : 1024,
        extraBody: supportsEffort ? { reasoning_effort: 'low' } : {},
        signal,
      }, onText);
    }
    case 'openrouter':
      return askOpenAICompatible({
        providerName: 'OpenRouter',
        url: 'https://openrouter.ai/api/v1/chat/completions',
        key,
        model: model || PROVIDERS.openrouter.defaultModel,
        system,
        messages,
        tokenField: 'max_tokens',
        maxTokens: 1024,
        extraHeaders: { 'X-Title': 'poker' },
        signal,
      }, onText);
    case 'custom': {
      const clean = cleanBaseUrl(baseUrl);
      if (!clean) throw new Error('Custom endpoint needs a valid https:// or http://localhost Base URL');
      if (!model) throw new Error('Custom endpoint needs a model ID');
      return askOpenAICompatible({
        providerName: 'Local / Custom',
        url: `${clean}/chat/completions`,
        key,
        model,
        system,
        messages,
        tokenField: 'max_tokens',
        maxTokens: 1024,
        signal,
      }, onText);
    }
    default:
      throw new Error(`unsupported provider '${provider}'`);
  }
}

const OPENAI_NON_CHAT = /(embedding|whisper|tts|dall-e|moderation|sora|transcribe|realtime|audio|image|babbage|davinci|omni-moderation)/i;

async function parseJsonOrThrow(response, name) {
  try {
    return await response.json();
  } catch {
    throw new Error(`${name} did not return valid JSON`);
  }
}

/** Verifies credentials and fetches available chat models from the provider. */
export async function fetchModels({ provider, key, baseUrl, signal: externalSignal }) {
  const signal = combineSignals(externalSignal, MODELS_TIMEOUT_MS);
  const trimmedKey = String(key ?? '').trim();

  if (provider === 'gemini') {
    if (!trimmedKey) throw new Error('Enter a Gemini API key first.');
    let response;
    try {
      response = await fetch('https://generativelanguage.googleapis.com/v1beta/models?pageSize=100', {
        signal,
        headers: { 'x-goog-api-key': trimmedKey },
      });
    } catch (error) {
      if (error?.name === 'AbortError') throw error;
      throw new Error(`Could not reach Gemini (${error.message})`);
    }
    if (!response.ok) throw new Error(apiError('Gemini', response.status, await response.text()));
    const data = await parseJsonOrThrow(response, 'Gemini');
    return (Array.isArray(data?.models) ? data.models : [])
      .filter((m) => m && Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes('generateContent'))
      .map((m) => {
        const id = String(m.name ?? '').replace(/^models\//, '');
        return { id, label: typeof m.displayName === 'string' && m.displayName ? m.displayName : id };
      })
      .filter((m) => m.id && !/(embedding|aqa|imagen|veo)/i.test(m.id))
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  if (provider === 'anthropic') {
    if (!trimmedKey) throw new Error('Enter an Anthropic API key first.');
    let response;
    try {
      response = await fetch('https://api.anthropic.com/v1/models?limit=100', {
        signal,
        headers: {
          'anthropic-version': ANTHROPIC_API_VERSION,
          'anthropic-dangerous-direct-browser-access': 'true',
          'x-api-key': trimmedKey,
        },
      });
    } catch (error) {
      if (error?.name === 'AbortError') throw error;
      throw new Error(`Could not reach Anthropic (${error.message})`);
    }
    if (!response.ok) throw new Error(apiError('Claude', response.status, await response.text()));
    const data = await parseJsonOrThrow(response, 'Claude');
    return (Array.isArray(data?.data) ? data.data : [])
      .filter((m) => m && typeof m.id === 'string' && m.id)
      .map((m) => ({ id: m.id, label: typeof m.display_name === 'string' && m.display_name ? m.display_name : m.id }));
  }

  if (provider === 'openai') {
    if (!trimmedKey) throw new Error('Enter an OpenAI API key first.');
    let response;
    try {
      response = await fetch('https://api.openai.com/v1/models', {
        signal,
        headers: { authorization: `Bearer ${trimmedKey}` },
      });
    } catch (error) {
      if (error?.name === 'AbortError') throw error;
      throw new Error(`Could not reach OpenAI (${error.message})`);
    }
    if (!response.ok) throw new Error(apiError('OpenAI', response.status, await response.text()));
    const data = await parseJsonOrThrow(response, 'OpenAI');
    return (Array.isArray(data?.data) ? data.data : [])
      .filter((m) => m && typeof m.id === 'string' && m.id && !OPENAI_NON_CHAT.test(m.id))
      .map((m) => ({ id: m.id, label: m.id }))
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  if (provider === 'openrouter') {
    if (!trimmedKey) throw new Error('Enter an OpenRouter API key first.');
    // Validate the key via /auth/key (models endpoint is public) and fetch catalog in parallel.
    const headers = { authorization: `Bearer ${trimmedKey}` };
    let authRes, modelsRes;
    try {
      [authRes, modelsRes] = await Promise.all([
        fetch('https://openrouter.ai/api/v1/auth/key', { signal, headers }),
        fetch('https://openrouter.ai/api/v1/models', { signal, headers }),
      ]);
    } catch (error) {
      if (error?.name === 'AbortError') throw error;
      throw new Error(`Could not reach OpenRouter (${error.message})`);
    }
    if (!authRes.ok) {
      modelsRes.body?.cancel?.().catch(() => {});
      throw new Error(apiError('OpenRouter', authRes.status, await authRes.text()));
    }
    if (!modelsRes.ok) {
      authRes.body?.cancel?.().catch(() => {});
      throw new Error(apiError('OpenRouter', modelsRes.status, await modelsRes.text()));
    }
    authRes.body?.cancel?.().catch(() => {});
    const data = await parseJsonOrThrow(modelsRes, 'OpenRouter');
    return (Array.isArray(data?.data) ? data.data : [])
      .filter((m) => m && typeof m.id === 'string' && m.id)
      .map((m) => ({ id: m.id, label: typeof m.name === 'string' && m.name ? m.name : m.id }))
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  if (provider === 'custom') {
    const clean = cleanBaseUrl(baseUrl);
    if (!clean) throw new Error('Enter a valid http://localhost or https:// Base URL first.');
    const headers = trimmedKey ? { authorization: `Bearer ${trimmedKey}` } : {};
    let response;
    try {
      response = await fetch(`${clean}/models`, { signal, headers });
    } catch (error) {
      if (error?.name === 'AbortError') throw error;
      throw new Error(`Could not reach ${clean}/models (${error.message}) — check URL, CSP, and CORS`);
    }
    if (!response.ok) throw new Error(apiError('Local / Custom endpoint', response.status, await response.text()));
    const data = await parseJsonOrThrow(response, 'Local / Custom endpoint');
    const list = Array.isArray(data?.data) ? data.data : Array.isArray(data?.models) ? data.models : [];
    return list
      .map((m) => {
        if (typeof m === 'string') return { id: m.trim(), label: m.trim() };
        if (!m || typeof m !== 'object') return { id: '', label: '' };
        const id = String(m.id ?? m.name ?? '').trim();
        const label = String(m.name || m.id || '').trim();
        return { id, label: label || id };
      })
      .filter((m) => m.id)
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  throw new Error(`Unsupported provider '${provider}'`);
}
