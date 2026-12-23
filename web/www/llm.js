const ANTHROPIC_API_VERSION = '2026-10-21';
const ANTHROPIC_FALLBACK_BETA = 'server-side-fallback-2026-07-01';
const REQUEST_TIMEOUT_MS = 90_000;
const MODELS_TIMEOUT_MS = 15_000;
const MAX_ERROR_LEN = 220;
const OPENAI_NON_CHAT = /(embedding|whisper|tts|dall-e|moderation|sora|transcribe|realtime|audio|image|babbage|davinci|omni-moderation)/i;

export const PROVIDERS = {
  gemini: {
    id: 'gemini', name: 'Google Gemini', short: 'Gemini',
    host: 'generativelanguage.googleapis.com', keyPlaceholder: 'AIza…',
    defaultModel: 'gemini-2.5-flash',
    presets: [
      { id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash', note: 'Fast' },
      { id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro', note: 'Deep' },
      { id: 'gemini-2.5-flash-lite', label: 'Gemini 2.5 Flash-Lite', note: 'Lite' },
    ],
  },
  anthropic: {
    id: 'anthropic', name: 'Anthropic Claude', short: 'Claude',
    host: 'api.anthropic.com', keyPlaceholder: 'sk-ant-…',
    defaultModel: 'claude-opus-5-5',
    presets: [
      { id: 'claude-opus-5-5', label: 'Claude Opus 5.5', note: 'Default' },
      { id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6', note: 'Balanced' },
      { id: 'claude-haiku-4-5', label: 'Claude Haiku 4.5', note: 'Fast' },
    ],
  },
  openai: {
    id: 'openai', name: 'OpenAI', short: 'OpenAI',
    host: 'api.openai.com', keyPlaceholder: 'sk-…',
    defaultModel: 'gpt-4.1-mini',
    presets: [
      { id: 'gpt-4.1-mini', label: 'GPT-4.1 mini', note: 'Fast' },
      { id: 'gpt-4.1', label: 'GPT-4.1', note: 'Deep' },
      { id: 'gpt-4o-mini', label: 'GPT-4o mini', note: 'Lite' },
      { id: 'o4-mini', label: 'o4-mini', note: 'Reasoning' },
    ],
  },
  openrouter: {
    id: 'openrouter', name: 'OpenRouter', short: 'OpenRouter',
    host: 'openrouter.ai', keyPlaceholder: 'sk-or-…',
    defaultModel: 'google/gemini-2.5-flash',
    presets: [
      { id: 'google/gemini-2.5-flash', label: 'Gemini 2.5 Flash', note: 'Fast' },
      { id: 'anthropic/claude-sonnet-4', label: 'Claude Sonnet 4', note: 'Balanced' },
      { id: 'openai/gpt-4.1-mini', label: 'GPT-4.1 mini', note: 'Fast' },
      { id: 'deepseek/deepseek-chat-v3-0324', label: 'DeepSeek V3', note: 'Value' },
    ],
  },
};

export const PROVIDER_ORDER = Object.keys(PROVIDERS);

const trunc = (s) => String(s ?? '').trim().slice(0, MAX_ERROR_LEN);

export function normalizeSettings(raw = {}) {
  const providers = {};
  for (const id of PROVIDER_ORDER) {
    const meta = PROVIDERS[id];
    const saved = raw?.providers?.[id];
    providers[id] = {
      key: typeof saved?.key === 'string' ? saved.key.trim() : '',
      model: typeof saved?.model === 'string' ? saved.model.trim() : meta.defaultModel,
    };
  }
  if (!raw?.providers) {
    if (typeof raw?.apiKey === 'string' && raw.apiKey.trim()) providers.anthropic.key = raw.apiKey.trim();
    if (typeof raw?.model === 'string' && raw.model.trim()) providers.anthropic.model = raw.model.trim();
  }
  const provider = PROVIDER_ORDER.includes(raw?.provider)
    ? raw.provider
    : (providers.anthropic.key ? 'anthropic' : 'gemini');
  return { fourColour: raw?.fourColour ?? true, fast: Boolean(raw?.fast), provider, providers };
}

export function stripProviderKeys(providers) {
  const out = {};
  for (const id of PROVIDER_ORDER) {
    const p = providers?.[id];
    out[id] = { model: typeof p?.model === 'string' ? p.model.trim() : '' };
  }
  return out;
}

const safeRead = (s, k) => { try { return s?.getItem(k) ?? null; } catch { return null; } };
const safeReadJson = (s, k) => {
  const raw = safeRead(s, k);
  if (!raw) return null;
  try { const v = JSON.parse(raw); return v && typeof v === 'object' ? v : null; } catch { return null; }
};

export function saveStoredKeys(providers, remember, { local, session, keysSlot, legacyKeySlot }) {
  const keys = {};
  for (const id of PROVIDER_ORDER) {
    const k = String(providers?.[id]?.key ?? '').trim();
    if (k) keys[id] = k;
  }
  let clearedAll = true;
  for (const s of [session, local]) {
    for (const slot of [keysSlot, legacyKeySlot]) {
      try { s?.removeItem(slot); } catch { clearedAll = false; }
    }
  }
  if (!Object.keys(keys).length) return { ok: clearedAll, action: 'clear' };
  try {
    (remember ? local : session).setItem(keysSlot, JSON.stringify(keys));
    return { ok: clearedAll, action: clearedAll ? 'save' : 'clear_other' };
  } catch {
    return { ok: false, action: 'save' };
  }
}

export function loadStoredSettings({ local, session, settingsSlot, keysSlot, legacyKeySlot }) {
  const saved = safeReadJson(local, settingsSlot) ?? {};
  const hasLegacyKeyField = 'apiKey' in saved || PROVIDER_ORDER.some((id) => saved?.providers?.[id] && 'key' in saved.providers[id]);
  // Only non-empty embedded keys opt into rememberKey; empty legacy `apiKey: ""` must stay session-scoped.
  const hadEmbeddedKey = Boolean(
    (typeof saved.apiKey === 'string' && saved.apiKey.trim()) ||
    PROVIDER_ORDER.some((id) => typeof saved?.providers?.[id]?.key === 'string' && saved.providers[id].key.trim()),
  );
  const settings = normalizeSettings(saved);
  let rememberKey = false;

  const sessMap = safeReadJson(session, keysSlot);
  const persMap = safeReadJson(local, keysSlot);
  const applyMap = (map) => {
    for (const id of PROVIDER_ORDER) {
      if (typeof map[id] === 'string') settings.providers[id].key = map[id].trim();
    }
  };
  if (sessMap) {
    applyMap(sessMap);
  } else if (persMap) {
    rememberKey = true;
    applyMap(persMap);
  } else {
    const sessLegacy = safeRead(session, legacyKeySlot)?.trim() ?? '';
    const persLegacy = safeRead(local, legacyKeySlot)?.trim() ?? '';
    if (sessLegacy || persLegacy) {
      settings.providers.anthropic.key = sessLegacy || persLegacy;
      if (!saved.provider) settings.provider = 'anthropic';
      rememberKey = !sessLegacy;
    } else if (hadEmbeddedKey) {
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
    } catch { /* ignore */ }
    if (hadEmbeddedKey) saveStoredKeys(settings.providers, rememberKey, { local, session, keysSlot, legacyKeySlot });
  }
  return { ...settings, rememberKey };
}

export function activeCoach(settings) {
  const provider = PROVIDER_ORDER.includes(settings?.provider) ? settings.provider : 'gemini';
  const meta = PROVIDERS[provider];
  const cfg = settings?.providers?.[provider] ?? {};
  const key = String(cfg.key ?? '').trim();
  const model = String(cfg.model ?? '').trim() || meta.defaultModel;
  const tail = model ? model.split('/').filter(Boolean).pop() : '';
  const shortModel = meta.presets.find((p) => p.id === model)?.label ?? (tail || meta.short);
  return { provider, meta, key, model, configured: Boolean(key), shortModel, host: meta.host };
}

function apiError(name, status, body) {
  let message = trunc(body);
  try {
    const parsed = JSON.parse(body);
    // Gemini streaming errors are often wrapped in a single-element JSON array.
    const root = Array.isArray(parsed) ? parsed[0] : parsed;
    const extracted = root?.error?.message ?? root?.message;
    if (typeof extracted === 'string' && extracted.trim()) message = trunc(extracted);
  } catch { /* non-JSON body */ }
  if (status === 401 || status === 403) return `${name} rejected the API key (${status}): ${message}`;
  if (status === 404) return `${name} could not find that model or endpoint (404): ${message}`;
  if (status === 429) return `${name} is rate limiting or out of quota (429): ${message}`;
  return `${name} returned ${status}: ${message}`;
}

function combineSignals(external, timeoutMs) {
  const timeout = AbortSignal.timeout(timeoutMs);
  if (!external) return timeout;
  if (typeof AbortSignal.any === 'function') return AbortSignal.any([external, timeout]);
  const controller = new AbortController();
  const onAbort = (e) => controller.abort(e.target?.reason);
  if (external.aborted) controller.abort(external.reason);
  else {
    external.addEventListener('abort', onAbort, { once: true });
    timeout.addEventListener('abort', onAbort, { once: true });
  }
  return controller.signal;
}

async function fetchChecked(url, options, name) {
  let response;
  try {
    response = await fetch(url, options);
  } catch (error) {
    if (error?.name === 'AbortError') throw error;
    throw new Error(`Could not reach ${name} (${error.message})`);
  }
  if (!response.ok) throw new Error(apiError(name, response.status, await response.text()));
  return response;
}

async function parseJson(response, name) {
  try { return await response.json(); } catch { throw new Error(`${name} did not return valid JSON`); }
}

async function readSSE(response, onEvent) {
  if (!response.body) throw new Error('the provider returned an empty response stream');
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  let dataLines = [];

  const flush = () => {
    if (!dataLines.length) return;
    const payload = dataLines.join('\n').trim();
    dataLines = [];
    if (!payload || payload === '[DONE]') return;
    let event;
    try { event = JSON.parse(payload); } catch { return; }
    onEvent(event);
  };

  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += value;
      const lines = buffer.split('\n');
      buffer = lines.pop();
      for (const raw of lines) {
        const line = raw.replace(/\r$/, '');
        if (line === '') flush();
        else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
      }
    }
    const tail = buffer.replace(/\r$/, '');
    if (tail.startsWith('data:')) dataLines.push(tail.slice(5).trimStart());
    flush();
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
    cache_control: { type: 'ephemeral' },
    system,
    messages,
    fallbacks: 'default',
  };
  // output_config.effort is rejected by older/Haiku models.
  if (/^claude-(opus|sonnet)-(4-[56]|[5-9])/i.test(chosen)) body.output_config = { effort: 'low' };

  const response = await fetchChecked('https://api.anthropic.com/v1/messages', {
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
  }, 'Claude');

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
      throw new Error(trunc(event.error?.message || 'the stream failed'));
    }
  });
  console.debug('llm usage (anthropic)', usage);
  if (stop === 'refusal' && !text.trim()) throw new Error('Claude declined to answer');
  if (!text.trim()) throw new Error('Claude sent an empty reply');
  return text.trim();
}

function geminiGenerationConfig(model) {
  // Thinking models count hidden reasoning tokens against maxOutputTokens; keep a
  // generous ceiling on unknown/newer models so thoughts never starve the reply.
  if (/^gemini-2\.5-flash/i.test(model)) return { maxOutputTokens: 1024, thinkingConfig: { thinkingBudget: 0 } };
  if (/^gemini-2\.5-pro/i.test(model)) return { maxOutputTokens: 4096, thinkingConfig: { thinkingBudget: 1024 } };
  return { maxOutputTokens: 8192 };
}

async function askGemini({ key, model, system, messages, signal }, onText) {
  const chosen = (model || PROVIDERS.gemini.defaultModel).replace(/^models\//, '');
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(chosen)}:streamGenerateContent?alt=sse`;
  const response = await fetchChecked(url, {
    method: 'POST',
    signal,
    headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
    body: JSON.stringify({
      system_instruction: { parts: [{ text: system }] },
      contents: messages.map((m) => ({
        role: m.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: m.content }],
      })),
      generationConfig: geminiGenerationConfig(chosen),
    }),
  }, 'Gemini');

  let [text, finish, usage] = ['', null, {}];
  await readSSE(response, (event) => {
    if (event.error?.message) throw new Error(trunc(event.error.message));
    if (event.usageMetadata) usage = event.usageMetadata;
    const candidate = event.candidates?.[0];
    if (!candidate) return;
    if (candidate.finishReason) finish = candidate.finishReason;
    for (const part of candidate.content?.parts ?? []) {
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
  const response = await fetchChecked(url, {
    method: 'POST',
    signal,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}`, ...extraHeaders },
    body: JSON.stringify({
      model,
      stream: true,
      [tokenField]: maxTokens,
      ...extraBody,
      messages: [
        { role: 'system', content: system },
        ...messages.map((m) => ({ role: m.role, content: m.content })),
      ],
    }),
  }, providerName);

  const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
  if (contentType.includes('application/json') && !contentType.includes('text/event-stream')) {
    const data = await parseJson(response, providerName);
    if (data?.error?.message) throw new Error(trunc(data.error.message));
    const choice = data?.choices?.[0];
    const content = typeof choice?.message?.content === 'string' ? choice.message.content : '';
    const finish = choice?.finish_reason ?? null;
    if (!content.trim()) {
      if (choice?.message?.refusal) throw new Error(`${providerName} declined: ${trunc(choice.message.refusal)}`);
      if (finish && finish !== 'stop') throw new Error(`${providerName} stopped without text (${finish})`);
      throw new Error(`${providerName} sent an empty reply`);
    }
    onText(content.trim());
    return content.trim();
  }

  let [text, refusal, finish, usage] = ['', '', null, {}];
  await readSSE(response, (event) => {
    if (event.error?.message) throw new Error(trunc(event.error.message));
    if (event.usage) usage = event.usage;
    const choice = event.choices?.[0];
    if (choice?.finish_reason) finish = choice.finish_reason;
    const delta = choice?.delta;
    if (typeof delta?.content === 'string' && delta.content) {
      text += delta.content;
      onText(text);
    }
    if (typeof delta?.refusal === 'string' && delta.refusal) refusal += delta.refusal;
  });
  console.debug(`llm usage (${providerName.toLowerCase()})`, usage);
  if (!text.trim()) {
    if (refusal.trim()) throw new Error(`${providerName} declined: ${trunc(refusal)}`);
    if (finish && finish !== 'stop') throw new Error(`${providerName} stopped without text (${finish})`);
    throw new Error(`${providerName} sent an empty reply`);
  }
  return text.trim();
}

export async function askLLM({ provider, key, model, system, messages, signal: externalSignal }, onText) {
  const signal = combineSignals(externalSignal, REQUEST_TIMEOUT_MS);
  switch (provider) {
    case 'anthropic':
      return askAnthropic({ key, model, system, messages, signal }, onText);
    case 'gemini':
      return askGemini({ key, model, system, messages, signal }, onText);
    case 'openai': {
      const chosen = model || PROVIDERS.openai.defaultModel;
      return askOpenAICompatible({
        providerName: 'OpenAI',
        url: 'https://api.openai.com/v1/chat/completions',
        key, model: chosen, system, messages,
        tokenField: 'max_completion_tokens',
        maxTokens: 4096,
        extraBody: /^(o[34]|gpt-5)/i.test(chosen) ? { reasoning_effort: 'low' } : {},
        signal,
      }, onText);
    }
    case 'openrouter':
      return askOpenAICompatible({
        providerName: 'OpenRouter',
        url: 'https://openrouter.ai/api/v1/chat/completions',
        key, model: model || PROVIDERS.openrouter.defaultModel, system, messages,
        tokenField: 'max_tokens', maxTokens: 4096,
        extraHeaders: { 'X-Title': 'poker' },
        signal,
      }, onText);
    default:
      throw new Error(`unsupported provider '${provider}'`);
  }
}

export async function fetchModels({ provider, key, signal: externalSignal }) {
  const signal = combineSignals(externalSignal, MODELS_TIMEOUT_MS);
  const trimmedKey = String(key ?? '').trim();
  const requireKey = (label) => { if (!trimmedKey) throw new Error(`Enter a ${label} API key first.`); };

  if (provider === 'gemini') {
    requireKey('Gemini');
    const res = await fetchChecked('https://generativelanguage.googleapis.com/v1beta/models?pageSize=100', {
      signal, headers: { 'x-goog-api-key': trimmedKey },
    }, 'Gemini');
    const data = await parseJson(res, 'Gemini');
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
    requireKey('Anthropic');
    const res = await fetchChecked('https://api.anthropic.com/v1/models?limit=100', {
      signal,
      headers: {
        'anthropic-version': ANTHROPIC_API_VERSION,
        'anthropic-dangerous-direct-browser-access': 'true',
        'x-api-key': trimmedKey,
      },
    }, 'Claude');
    const data = await parseJson(res, 'Claude');
    return (Array.isArray(data?.data) ? data.data : [])
      .filter((m) => m && typeof m.id === 'string' && m.id)
      .map((m) => ({ id: m.id, label: typeof m.display_name === 'string' && m.display_name ? m.display_name : m.id }));
  }

  if (provider === 'openai') {
    requireKey('OpenAI');
    const res = await fetchChecked('https://api.openai.com/v1/models', {
      signal, headers: { authorization: `Bearer ${trimmedKey}` },
    }, 'OpenAI');
    const data = await parseJson(res, 'OpenAI');
    return (Array.isArray(data?.data) ? data.data : [])
      .filter((m) => m && typeof m.id === 'string' && m.id && !OPENAI_NON_CHAT.test(m.id))
      .map((m) => ({ id: m.id, label: m.id }))
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  if (provider === 'openrouter') {
    requireKey('OpenRouter');
    // /models is public, so /auth/key verifies credentials in parallel.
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
    const data = await parseJson(modelsRes, 'OpenRouter');
    return (Array.isArray(data?.data) ? data.data : [])
      .filter((m) => m && typeof m.id === 'string' && m.id)
      .map((m) => ({ id: m.id, label: typeof m.name === 'string' && m.name ? m.name : m.id }))
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  throw new Error(`Unsupported provider '${provider}'`);
}
