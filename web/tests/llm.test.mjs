import assert from 'node:assert/strict';
import test from 'node:test';
import {
  PROVIDERS,
  activeCoach,
  askLLM,
  cleanBaseUrl,
  fetchModels,
  loadStoredSettings,
  normalizeSettings,
  saveStoredKeys,
  stripProviderKeys,
} from '../www/llm.js';

function makeStorage(initial = {}, { failRemove = false } = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: (k) => {
      if (failRemove) throw new Error('blocked');
      map.delete(k);
    },
    dump: () => Object.fromEntries(map),
  };
}

function sseResponse(chunks, { status = 200, onCancel } = {}) {
  const encoder = new TextEncoder();
  const body = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
    cancel() {
      onCancel?.();
    },
  });
  return new Response(body, { status, headers: { 'content-type': 'text/event-stream' } });
}

function withMockFetch(handler, fn) {
  const original = globalThis.fetch;
  globalThis.fetch = handler;
  return Promise.resolve()
    .then(fn)
    .finally(() => { globalThis.fetch = original; });
}

const SLOTS = {
  settingsSlot: 'poker.settings',
  keysSlot: 'poker.apiKeys',
  legacyKeySlot: 'poker.apiKey',
};

test('pre-PR-#13 empty apiKey does NOT silently enable rememberKey', () => {
  const local = makeStorage({
    'poker.settings': JSON.stringify({ fourColour: true, fast: false, apiKey: '', model: '' }),
  });
  const session = makeStorage();
  const loaded = loadStoredSettings({ local, session, ...SLOTS });
  assert.equal(loaded.rememberKey, false);
  assert.equal(loaded.provider, 'gemini');
  assert.equal(loaded.providers.anthropic.key, '');
  // Legacy empty apiKey field is stripped from poker.settings without writing poker.apiKeys.
  assert.equal('apiKey' in JSON.parse(local.getItem('poker.settings')), false);
  assert.equal(local.getItem('poker.apiKeys'), null);
  assert.equal(session.getItem('poker.apiKeys'), null);

  // Pre-PR-#13 non-empty apiKey preserves rememberKey = true and moves key to poker.apiKeys.
  const localLegacy = makeStorage({
    'poker.settings': JSON.stringify({ fourColour: true, fast: false, apiKey: 'sk-ant-old', model: 'claude-sonnet-4-6' }),
  });
  const loadedLegacy = loadStoredSettings({ local: localLegacy, session: makeStorage(), ...SLOTS });
  assert.equal(loadedLegacy.rememberKey, true);
  assert.equal(loadedLegacy.provider, 'anthropic');
  assert.equal(loadedLegacy.providers.anthropic.key, 'sk-ant-old');
  assert.equal(loadedLegacy.providers.anthropic.model, 'claude-sonnet-4-6');
  assert.equal('apiKey' in JSON.parse(localLegacy.getItem('poker.settings')), false);
  assert.deepEqual(JSON.parse(localLegacy.getItem('poker.apiKeys')), { anthropic: 'sk-ant-old' });
});

test('PR #13 separate poker.apiKey + custom model migrates cleanly without dropping model', () => {
  const local = makeStorage({
    'poker.settings': JSON.stringify({ fourColour: false, fast: true, model: 'claude-sonnet-4-6' }),
  });
  const session = makeStorage({ 'poker.apiKey': 'sk-ant-sess' });
  const loaded = loadStoredSettings({ local, session, ...SLOTS });
  assert.equal(loaded.provider, 'anthropic');
  assert.equal(loaded.rememberKey, false);
  assert.equal(loaded.providers.anthropic.key, 'sk-ant-sess');
  assert.equal(loaded.providers.anthropic.model, 'claude-sonnet-4-6');

  // Local persisted PR #13 key preserves rememberKey = true.
  const local2 = makeStorage({
    'poker.settings': JSON.stringify({ model: 'claude-haiku-4-5' }),
    'poker.apiKey': 'sk-ant-pers',
  });
  const loaded2 = loadStoredSettings({ local: local2, session: makeStorage(), ...SLOTS });
  assert.equal(loaded2.rememberKey, true);
  assert.equal(loaded2.providers.anthropic.key, 'sk-ant-pers');
  assert.equal(loaded2.providers.anthropic.model, 'claude-haiku-4-5');
});

test('saveStoredKeys isolates sessionStorage vs localStorage and strips keys from settings', () => {
  const local = makeStorage({ 'poker.apiKey': 'old' });
  const session = makeStorage();
  const providers = normalizeSettings({
    providers: {
      gemini: { key: 'AIza-1', model: 'gemini-2.5-flash' },
      openai: { key: 'sk-1', model: 'gpt-4.1-mini' },
    },
  }).providers;

  assert.equal(stripProviderKeys(providers).gemini.key, undefined);

  // Default: sessionStorage only.
  let res = saveStoredKeys(providers, false, { local, session, ...SLOTS });
  assert.deepEqual(res, { ok: true, action: 'save' });
  assert.equal(local.getItem('poker.apiKeys'), null);
  assert.equal(local.getItem('poker.apiKey'), null);
  assert.deepEqual(JSON.parse(session.getItem('poker.apiKeys')), { gemini: 'AIza-1', openai: 'sk-1' });

  // Remember = true moves keys to localStorage and clears sessionStorage.
  res = saveStoredKeys(providers, true, { local, session, ...SLOTS });
  assert.deepEqual(res, { ok: true, action: 'save' });
  assert.equal(session.getItem('poker.apiKeys'), null);
  assert.deepEqual(JSON.parse(local.getItem('poker.apiKeys')), { gemini: 'AIza-1', openai: 'sk-1' });

  // Clearing other store failure is surfaced accurately.
  const brokenLocal = makeStorage({ 'poker.apiKeys': '{"gemini":"AIza-1"}' }, { failRemove: true });
  const res2 = saveStoredKeys(providers, false, { local: brokenLocal, session, ...SLOTS });
  assert.deepEqual(res2, { ok: false, action: 'clear_other' });
});

test('cleanBaseUrl enforces https or loopback http and rejects credentials, query, and hash', () => {
  assert.equal(cleanBaseUrl('https://api.example.com/v1/'), 'https://api.example.com/v1');
  assert.equal(cleanBaseUrl('http://localhost:11434/v1/'), 'http://localhost:11434/v1');
  assert.equal(cleanBaseUrl('http://127.0.0.1:1234/v1'), 'http://127.0.0.1:1234/v1');
  assert.equal(cleanBaseUrl('http://api.example.com/v1'), '');
  assert.equal(cleanBaseUrl('http://192.168.1.5:11434/v1'), '');
  assert.equal(cleanBaseUrl('https://user:pass@api.example.com/v1'), '');
  assert.equal(cleanBaseUrl('https://api.example.com/v1?foo=bar'), '');
  assert.equal(cleanBaseUrl('https://api.example.com/v1#frag'), '');
  assert.equal(cleanBaseUrl('javascript:alert(1)'), '');
});

test('activeCoach handles trailing slashes and unconfigured custom endpoints', () => {
  const s = normalizeSettings({
    provider: 'openrouter',
    providers: { openrouter: { key: 'sk-or', model: 'google/' } },
  });
  assert.equal(activeCoach(s).shortModel, 'google');

  const sSlash = normalizeSettings({
    provider: 'openrouter',
    providers: { openrouter: { key: 'sk-or', model: '/' } },
  });
  assert.equal(activeCoach(sSlash).shortModel, PROVIDERS.openrouter.short);

  const customBad = normalizeSettings({
    provider: 'custom',
    providers: { custom: { key: '', model: '', baseUrl: 'http://remote.invalid/v1' } },
  });
  assert.equal(customBad.providers.custom.baseUrl, PROVIDERS.custom.defaultBaseUrl);
  assert.equal(activeCoach(customBad).configured, false);
});

test('askLLM sets Gemini 2.5 thinkingConfig, strips thoughts, and unwraps array errors', async () => {
  const bodies = [];
  await withMockFetch(async (_url, opts) => {
    bodies.push(JSON.parse(opts.body));
    return sseResponse([
      'data: {"candidates":[{"content":{"parts":[{"text":"hidden","thought":true}]}}]}\n\n',
      'data: {"candidates":[{"content":{"parts":[\ndata: {"text":"Call is best."}]}}]}\n\n',
    ]);
  }, async () => {
    const flash = await askLLM({
      provider: 'gemini',
      key: 'AIza-demo',
      model: 'gemini-2.5-flash',
      system: 'Coach',
      messages: [{ role: 'user', content: 'Hi' }],
    }, () => {});
    assert.equal(flash, 'Call is best.');
    assert.deepEqual(bodies[0].generationConfig, { maxOutputTokens: 1024, thinkingConfig: { thinkingBudget: 0 } });

    await askLLM({
      provider: 'gemini',
      key: 'AIza-demo',
      model: 'gemini-2.5-pro',
      system: 'Coach',
      messages: [{ role: 'user', content: 'Hi' }],
    }, () => {});
    assert.deepEqual(bodies[1].generationConfig, { maxOutputTokens: 2048, thinkingConfig: { thinkingBudget: 1024 } });
  });

  await withMockFetch(async () => new Response(
    JSON.stringify([{ error: { code: 400, message: 'API key not valid.' } }]),
    { status: 400 },
  ), async () => {
    await assert.rejects(
      askLLM({ provider: 'gemini', key: 'bad', model: 'gemini-2.5-flash', system: 'S', messages: [] }, () => {}),
      /Gemini returned 400: API key not valid\./,
    );
  });
});

test('askLLM gates Anthropic effort to supported models and cancels SSE reader on error', async () => {
  const bodies = [];
  let cancelled = false;

  await withMockFetch(async (_url, opts) => {
    bodies.push(JSON.parse(opts.body));
    return sseResponse([
      'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Fold."}}\n\n',
    ]);
  }, async () => {
    await askLLM({ provider: 'anthropic', key: 'sk-ant', model: 'claude-opus-5-5', system: 'S', messages: [] }, () => {});
    await askLLM({ provider: 'anthropic', key: 'sk-ant', model: 'claude-haiku-4-5', system: 'S', messages: [] }, () => {});
    assert.equal(bodies[0].max_tokens, 1024);
    assert.deepEqual(bodies[0].output_config, { effort: 'low' });
    assert.equal(bodies[1].output_config, undefined);
  });

  await withMockFetch(async () => {
    const encoder = new TextEncoder();
    let sent = false;
    const body = new ReadableStream({
      pull(controller) {
        if (!sent) {
          sent = true;
          controller.enqueue(encoder.encode('data: {"type":"error","error":{"message":"overloaded"}}\n\n'));
        }
      },
      cancel() {
        cancelled = true;
      },
    });
    return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  }, async () => {
    await assert.rejects(
      askLLM({ provider: 'anthropic', key: 'sk-ant', model: 'claude-opus-5-5', system: 'S', messages: [] }, () => {}),
      /overloaded/,
    );
    assert.equal(cancelled, true);
  });
});

test('askLLM sets OpenAI/OpenRouter token limits, omits HTTP-Referer, and handles refusals/errors', async () => {
  const seen = [];
  await withMockFetch(async (url, opts) => {
    seen.push({ url, headers: opts.headers, body: JSON.parse(opts.body) });
    if (seen.length === 1) {
      return sseResponse(['data: {"choices":[{"delta":{"content":"Bet half pot."}}]}\n\ndata: [DONE]\n\n']);
    }
    if (seen.length === 2) {
      return sseResponse(['data: {"choices":[{"delta":{"refusal":"Cannot assist"}}]}\n\ndata: [DONE]\n\n']);
    }
    return new Response(JSON.stringify({ error: { message: 'Provider overloaded' } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }, async () => {
    const out = await askLLM({ provider: 'openai', key: 'sk-oai', model: 'o4-mini', system: 'S', messages: [] }, () => {});
    assert.equal(out, 'Bet half pot.');
    assert.equal(seen[0].body.max_completion_tokens, 2048);
    assert.equal(seen[0].body.reasoning_effort, 'low');
    assert.equal(seen[0].body.max_tokens, undefined);

    await assert.rejects(
      askLLM({ provider: 'openai', key: 'sk-oai', model: 'gpt-4.1-mini', system: 'S', messages: [] }, () => {}),
      /OpenAI declined: Cannot assist/,
    );
    assert.equal(seen[1].body.max_completion_tokens, 1024);
    assert.equal(seen[1].body.reasoning_effort, undefined);

    await assert.rejects(
      askLLM({ provider: 'openrouter', key: 'sk-or', model: 'google/gemini-2.5-flash', system: 'S', messages: [] }, () => {}),
      /Provider overloaded/,
    );
    assert.equal(seen[2].headers['HTTP-Referer'], undefined);
    assert.equal(seen[2].body.max_tokens, 1024);
  });

  // Empty reply with finish_reason: length surfaces diagnostic reason; non-string content doesn't crash.
  await withMockFetch(async () => sseResponse([
    ': OPENROUTER PROCESSING\r\n',
    'data: {"choices":[{"delta":{},"finish_reason":"length"}]}\r\n',
  ]), async () => {
    await assert.rejects(
      askLLM({ provider: 'openai', key: 'sk-oai', model: 'o4-mini', system: 'S', messages: [] }, () => {}),
      /OpenAI stopped without text \(length\)/,
    );
  });
});

test('askLLM handles Custom auth headers, uppercase Application/JSON, CRLF SSE, and trailing data', async () => {
  const seen = [];
  await withMockFetch(async (url, opts) => {
    seen.push({ url, headers: opts.headers });
    if (seen.length === 1) {
      return new Response(JSON.stringify({ choices: [{ message: { content: 'Check back.' } }] }), {
        status: 200,
        headers: { 'content-type': 'Application/JSON; charset=utf-8' },
      });
    }
    return sseResponse([
      ': heartbeat\r\n\r\n',
      'data: {"choices":[{"delta":{"content":"Raise "}}]}\r\n\r\n',
      'data: {"choices":[{"delta":{"content":"to 3x."}}]}',
    ]);
  }, async () => {
    const jsonReply = await askLLM({
      provider: 'custom',
      key: '',
      baseUrl: 'http://localhost:11434/v1/',
      model: 'llama3.2',
      system: 'S',
      messages: [],
    }, () => {});
    assert.equal(jsonReply, 'Check back.');
    assert.equal(seen[0].headers.authorization, undefined);

    const sseReply = await askLLM({
      provider: 'custom',
      key: 'local-secret',
      baseUrl: 'http://localhost:11434/v1',
      model: 'llama3.2',
      system: 'S',
      messages: [],
    }, () => {});
    assert.equal(sseReply, 'Raise to 3x.');
    assert.equal(seen[1].headers.authorization, 'Bearer local-secret');
  });
});

test('askLLM honors external AbortSignal cancellation', async () => {
  const controller = new AbortController();
  controller.abort();
  await withMockFetch(async (_url, opts) => {
    assert.equal(opts.signal.aborted, true);
    throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
  }, async () => {
    await assert.rejects(
      askLLM({
        provider: 'gemini',
        key: 'AIza',
        model: 'gemini-2.5-flash',
        system: 'S',
        messages: [],
        signal: controller.signal,
      }, () => {}),
      { name: 'AbortError' },
    );
  });
});

test('fetchModels covers Gemini, OpenAI, Anthropic, OpenRouter cancellation, and Custom Ollama/malformed responses', async () => {
  await withMockFetch(async () => new Response(JSON.stringify({
    models: [
      { name: 'models/gemini-2.5-flash', displayName: 'Gemini 2.5 Flash', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/imagen-3.0', displayName: 'Imagen', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/text-embedding-004', displayName: 'Embed', supportedGenerationMethods: ['embedContent'] },
    ],
  }), { status: 200 }), async () => {
    const models = await fetchModels({ provider: 'gemini', key: 'AIza' });
    assert.deepEqual(models, [{ id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash' }]);
  });

  await withMockFetch(async () => new Response(JSON.stringify({
    data: [{ id: 'gpt-4.1-mini' }, { id: 'whisper-1' }, { id: 'text-embedding-3-small' }],
  }), { status: 200 }), async () => {
    const models = await fetchModels({ provider: 'openai', key: 'sk-oai' });
    assert.deepEqual(models, [{ id: 'gpt-4.1-mini', label: 'gpt-4.1-mini' }]);
  });

  await withMockFetch(async () => new Response(JSON.stringify({
    data: [{ id: 'claude-sonnet-4-6', display_name: 'Claude Sonnet 4.6' }],
  }), { status: 200 }), async () => {
    const models = await fetchModels({ provider: 'anthropic', key: 'sk-ant' });
    assert.deepEqual(models, [{ id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6' }]);
  });

  let modelsBodyCancelled = false;
  await withMockFetch(async (url) => {
    if (url.endsWith('/auth/key')) return new Response(JSON.stringify({ error: { message: 'Invalid key' } }), { status: 401 });
    return new Response(new ReadableStream({ cancel() { modelsBodyCancelled = true; } }), { status: 200 });
  }, async () => {
    await assert.rejects(
      fetchModels({ provider: 'openrouter', key: 'sk-or-bad' }),
      /OpenRouter rejected the API key \(401\): Invalid key/,
    );
    assert.equal(modelsBodyCancelled, true);
  });

  await withMockFetch(async () => new Response(JSON.stringify({
    models: [null, { name: 'qwen2.5:7b' }, 'llama3.2', { id: 42 }],
  }), { status: 200 }), async () => {
    const models = await fetchModels({ provider: 'custom', key: '', baseUrl: 'http://localhost:11434/v1' });
    assert.deepEqual(models, [
      { id: '42', label: '42' },
      { id: 'llama3.2', label: 'llama3.2' },
      { id: 'qwen2.5:7b', label: 'qwen2.5:7b' },
    ]);
  });

  await withMockFetch(async () => new Response('<html>404</html>', { status: 200 }), async () => {
    await assert.rejects(
      fetchModels({ provider: 'custom', key: '', baseUrl: 'http://localhost:11434/v1' }),
      /did not return valid JSON/,
    );
  });
});
