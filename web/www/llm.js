// Minimal browser-direct streaming & model-discovery client for the AI coach.
// Supports Google Gemini, Anthropic Claude, OpenAI, OpenRouter, and any
// OpenAI-compatible endpoint (Ollama, LM Studio, Groq, etc.) straight from the
// browser with the player's own key. The WASM engine builds the conversation;
// this module only sends it, streams the reply, and lists available models.

const ANTHROPIC_API_VERSION = '2026-10-21';
const ANTHROPIC_FALLBACK_BETA = 'server-side-fallback-2026-07-01';
const REQUEST_TIMEOUT_MS = 90_000;
const MODELS_TIMEOUT_MS = 15_000;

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
    name: 'Custom / Local',
    short: 'Custom',
    host: 'your configured endpoint',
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

/** Normalizes saved settings, migrating legacy Claude-only `{ apiKey, model }`. */
export function normalizeSettings(raw = {}) {
  const providers = defaultProvidersConfig();
  if (raw?.providers && typeof raw.providers === 'object') {
    for (const id of PROVIDER_ORDER) {
      const saved = raw.providers[id];
      if (!saved || typeof saved !== 'object') continue;
      providers[id] = {
        ...providers[id],
        key: typeof saved.key === 'string' ? saved.key : '',
        model: typeof saved.model === 'string' ? saved.model : providers[id].model,
        ...(id === 'custom'
          ? { baseUrl: typeof saved.baseUrl === 'string' && saved.baseUrl.trim() ? saved.baseUrl : PROVIDERS.custom.defaultBaseUrl }
          : {}),
      };
    }
  } else if (typeof raw?.apiKey === 'string' && raw.apiKey.trim()) {
    // Seamless upgrade for players who already saved an Anthropic key.
    providers.anthropic.key = raw.apiKey.trim();
    if (typeof raw.model === 'string' && raw.model.trim()) {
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

/** Validates and trims an OpenAI-compatible base URL (http/https only). */
export function cleanBaseUrl(raw) {
  const trimmed = String(raw ?? '').trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return '';
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
  return trimmed;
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
  const shortModel = preset?.label ?? (model ? model.split('/').pop() : meta.short);
  let host = meta.host;
  if (providerId === 'custom' && baseUrl) {
    try { host = new URL(baseUrl).host; } catch { /* keep fallback */ }
  }
  return { provider: providerId, meta, key, model, baseUrl, configured, shortModel, host };
}

function apiError(name, status, body) {
  let message = body.slice(0, 220);
  try {
    const parsed = JSON.parse(body);
    message = parsed?.error?.message ?? parsed?.message ?? message;
  } catch { /* not JSON: show as received */ }
  if (status === 401 || status === 403) return `${name} rejected the API key (${status}): ${message}`;
  if (status === 404) return `${name} could not find that model or endpoint (404): ${message}`;
  if (status === 429) return `${name} is rate limiting or out of quota (429): ${message}`;
  return `${name} returned ${status}: ${message}`;
}

async function readSSE(response, onEvent) {
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += value;
    const lines = buffer.split('\n');
    buffer = lines.pop();
    for (const rawLine of lines) {
      const line = rawLine.trimEnd();
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;
      let event;
      try {
        event = JSON.parse(payload);
      } catch {
        continue;
      }
      onEvent(event);
    }
  }
  if (buffer.trim().startsWith('data:')) {
    const payload = buffer.trim().slice(5).trim();
    if (payload && payload !== '[DONE]') {
      try { onEvent(JSON.parse(payload)); } catch { /* trailing partial chunk */ }
    }
  }
}

async function askAnthropic({ key, model, system, messages, signal }, onText) {
  const chosen = model || PROVIDERS.anthropic.defaultModel;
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
      body: JSON.stringify({
        model: chosen,
        max_tokens: 1024,
        stream: true,
        // Caches the conversation so far, so follow-ups in the same hand re-read cheaply.
        cache_control: { type: 'ephemeral' },
        system,
        messages,
        output_config: { effort: 'low' },
        fallbacks: 'default',
      }),
    });
  } catch (error) {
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
      throw new Error(event.error?.message ?? 'the stream failed');
    }
  });
  console.debug('llm usage (anthropic)', usage);
  if (stop === 'refusal' && !text.trim()) throw new Error('Claude declined to answer');
  if (!text.trim()) throw new Error('Claude sent an empty reply');
  return text.trim();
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
        generationConfig: { maxOutputTokens: 1024 },
      }),
    });
  } catch (error) {
    throw new Error(`could not reach Gemini (${error.message})`);
  }
  if (!response.ok) throw new Error(apiError('Gemini', response.status, await response.text()));

  let [text, finish, usage] = ['', null, {}];
  await readSSE(response, (event) => {
    if (event.error?.message) throw new Error(event.error.message);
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

async function askOpenAICompatible({ providerName, url, key, model, system, messages, extraHeaders = {}, signal }, onText) {
  const headers = { 'content-type': 'application/json', ...extraHeaders };
  if (key) headers.authorization = `Bearer ${key}`;
  let response;
  try {
    response = await fetch(url, {
      method: 'POST',
      signal,
      headers,
      body: JSON.stringify({
        model,
        stream: true,
        messages: [
          { role: 'system', content: system },
          ...messages.map((m) => ({ role: m.role, content: m.content })),
        ],
      }),
    });
  } catch (error) {
    const hint = providerName === 'Custom' ? ' — check Base URL and CORS headers' : '';
    throw new Error(`could not reach ${providerName} (${error.message})${hint}`);
  }
  if (!response.ok) throw new Error(apiError(providerName, response.status, await response.text()));

  const contentType = response.headers.get('content-type') ?? '';
  if (contentType.includes('application/json') && !contentType.includes('text/event-stream')) {
    const data = await response.json();
    const content = data?.choices?.[0]?.message?.content ?? '';
    if (!content.trim()) throw new Error(`${providerName} sent an empty reply`);
    onText(content.trim());
    return content.trim();
  }

  let [text, usage] = ['', {}];
  await readSSE(response, (event) => {
    if (event.error?.message) throw new Error(event.error.message);
    if (event.usage) usage = event.usage;
    const delta = event.choices?.[0]?.delta?.content;
    if (typeof delta === 'string' && delta) {
      text += delta;
      onText(text);
    }
  });
  console.debug(`llm usage (${providerName.toLowerCase()})`, usage);
  if (!text.trim()) throw new Error(`${providerName} sent an empty reply`);
  return text.trim();
}

/** Sends the engine-built conversation to the configured provider and streams
 *  the growing text via `onText`. Resolves with the final reply text. */
export async function askLLM({ provider, key, model, baseUrl, system, messages }, onText) {
  const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  switch (provider) {
    case 'anthropic':
      return askAnthropic({ key, model, system, messages, signal }, onText);
    case 'gemini':
      return askGemini({ key, model, system, messages, signal }, onText);
    case 'openai':
      return askOpenAICompatible({
        providerName: 'OpenAI',
        url: 'https://api.openai.com/v1/chat/completions',
        key,
        model: model || PROVIDERS.openai.defaultModel,
        system,
        messages,
        signal,
      }, onText);
    case 'openrouter':
      return askOpenAICompatible({
        providerName: 'OpenRouter',
        url: 'https://openrouter.ai/api/v1/chat/completions',
        key,
        model: model || PROVIDERS.openrouter.defaultModel,
        system,
        messages,
        extraHeaders: {
          'HTTP-Referer': typeof location !== 'undefined' ? location.origin : '',
          'X-Title': 'poker',
        },
        signal,
      }, onText);
    case 'custom': {
      const clean = cleanBaseUrl(baseUrl);
      if (!clean) throw new Error('Custom endpoint needs a valid http(s) Base URL');
      if (!model) throw new Error('Custom endpoint needs a model ID');
      return askOpenAICompatible({
        providerName: 'Custom',
        url: `${clean}/chat/completions`,
        key,
        model,
        system,
        messages,
        signal,
      }, onText);
    }
    default:
      throw new Error(`unsupported provider '${provider}'`);
  }
}

const OPENAI_NON_CHAT = /(embedding|whisper|tts|dall-e|moderation|sora|transcribe|realtime|audio|image|babbage|davinci|omni-moderation)/i;

/** Verifies credentials and fetches available chat models from the provider. */
export async function fetchModels({ provider, key, baseUrl }) {
  const signal = AbortSignal.timeout(MODELS_TIMEOUT_MS);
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
      throw new Error(`Could not reach Gemini (${error.message})`);
    }
    if (!response.ok) throw new Error(apiError('Gemini', response.status, await response.text()));
    const data = await response.json();
    return (data.models ?? [])
      .filter((m) => Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes('generateContent'))
      .map((m) => ({
        id: String(m.name ?? '').replace(/^models\//, ''),
        label: m.displayName || String(m.name ?? '').replace(/^models\//, ''),
      }))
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
      throw new Error(`Could not reach Anthropic (${error.message})`);
    }
    if (!response.ok) throw new Error(apiError('Claude', response.status, await response.text()));
    const data = await response.json();
    return (data.data ?? [])
      .map((m) => ({ id: m.id, label: m.display_name || m.id }))
      .filter((m) => m.id);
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
      throw new Error(`Could not reach OpenAI (${error.message})`);
    }
    if (!response.ok) throw new Error(apiError('OpenAI', response.status, await response.text()));
    const data = await response.json();
    return (data.data ?? [])
      .map((m) => ({ id: m.id, label: m.id }))
      .filter((m) => m.id && !OPENAI_NON_CHAT.test(m.id))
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
      throw new Error(`Could not reach OpenRouter (${error.message})`);
    }
    if (!authRes.ok) throw new Error(apiError('OpenRouter', authRes.status, await authRes.text()));
    if (!modelsRes.ok) throw new Error(apiError('OpenRouter', modelsRes.status, await modelsRes.text()));
    const data = await modelsRes.json();
    return (data.data ?? [])
      .map((m) => ({ id: m.id, label: m.name || m.id }))
      .filter((m) => m.id)
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  if (provider === 'custom') {
    const clean = cleanBaseUrl(baseUrl);
    if (!clean) throw new Error('Enter a valid http(s) Base URL first.');
    const headers = trimmedKey ? { authorization: `Bearer ${trimmedKey}` } : {};
    let response;
    try {
      response = await fetch(`${clean}/models`, { signal, headers });
    } catch (error) {
      throw new Error(`Could not reach ${clean}/models (${error.message}) — check URL and CORS`);
    }
    if (!response.ok) throw new Error(apiError('Custom endpoint', response.status, await response.text()));
    const data = await response.json();
    const list = Array.isArray(data.data) ? data.data : Array.isArray(data.models) ? data.models : [];
    return list
      .map((m) => {
        const id = typeof m === 'string' ? m : (m.id ?? m.name ?? '');
        const label = typeof m === 'string' ? m : (m.name || m.id || '');
        return { id, label };
      })
      .filter((m) => m.id)
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  throw new Error(`Unsupported provider '${provider}'`);
}
