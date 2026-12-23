import assert from 'node:assert/strict';
import test from 'node:test';
import {
  PROVIDERS,
  activeCoach,
  askLLM,
  cleanBaseUrl,
  fetchModels,
  normalizeSettings,
} from '../www/llm.js';

function sseResponse(lines, status = 200) {
  const encoder = new TextEncoder();
  const body = new ReadableStream({
    start(controller) {
      for (const line of lines) controller.enqueue(encoder.encode(`${line}\n`));
      controller.close();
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

test('normalizeSettings migrates legacy Claude-only settings cleanly', () => {
  const migrated = normalizeSettings({
    fourColour: false,
    fast: true,
    apiKey: 'sk-ant-legacy',
    model: 'claude-sonnet-4-6',
  });
  assert.equal(migrated.fourColour, false);
  assert.equal(migrated.fast, true);
  assert.equal(migrated.provider, 'anthropic');
  assert.equal(migrated.providers.anthropic.key, 'sk-ant-legacy');
  assert.equal(migrated.providers.anthropic.model, 'claude-sonnet-4-6');
  assert.equal(migrated.providers.gemini.model, PROVIDERS.gemini.defaultModel);
});

test('normalizeSettings defaults fresh users to gemini and preserves per-provider keys', () => {
  const fresh = normalizeSettings({});
  assert.equal(fresh.provider, 'gemini');
  assert.equal(activeCoach(fresh).configured, false);

  const multi = normalizeSettings({
    provider: 'openai',
    providers: {
      gemini: { key: 'AIza-test', model: 'gemini-2.5-pro' },
      openai: { key: 'sk-openai', model: 'gpt-4.1-mini' },
      custom: { key: '', model: 'llama3.2', baseUrl: 'http://localhost:11434/v1/' },
    },
  });
  assert.equal(multi.providers.gemini.key, 'AIza-test');
  const coach = activeCoach(multi);
  assert.equal(coach.provider, 'openai');
  assert.equal(coach.configured, true);
  assert.equal(coach.shortModel, 'GPT-4.1 mini');

  const customCoach = activeCoach({ ...multi, provider: 'custom' });
  assert.equal(customCoach.configured, true);
  assert.equal(customCoach.baseUrl, 'http://localhost:11434/v1');
  assert.equal(customCoach.host, 'localhost:11434');
});

test('cleanBaseUrl rejects non-http(s) schemes', () => {
  assert.equal(cleanBaseUrl('https://api.groq.com/openai/v1/'), 'https://api.groq.com/openai/v1');
  assert.equal(cleanBaseUrl('http://localhost:11434/v1'), 'http://localhost:11434/v1');
  assert.equal(cleanBaseUrl('javascript:alert(1)'), '');
  assert.equal(cleanBaseUrl('not-a-url'), '');
});

test('askLLM streams Gemini SSE and ignores internal thought parts', async () => {
  let seenUrl = '';
  let seenHeaders = null;
  let seenBody = null;
  const chunks = [];

  await withMockFetch(async (url, opts) => {
    seenUrl = url;
    seenHeaders = opts.headers;
    seenBody = JSON.parse(opts.body);
    return sseResponse([
      'data: {"candidates":[{"content":{"parts":[{"text":"internal thinking","thought":true}]}}]}',
      'data: {"candidates":[{"content":{"parts":[{"text":"Call is best. "}]}}]}',
      'data: {"candidates":[{"content":{"parts":[{"text":"You need 25% equity and have 38%."}]},"finishReason":"STOP"}]}',
    ]);
  }, async () => {
    const full = await askLLM({
      provider: 'gemini',
      key: 'AIza-demo',
      model: 'gemini-2.5-flash',
      system: 'Be concise.',
      messages: [
        { role: 'user', content: 'Review this.' },
        { role: 'assistant', content: 'Call.' },
        { role: 'user', content: 'Why?' },
      ],
    }, (soFar) => chunks.push(soFar));

    assert.equal(full, 'Call is best. You need 25% equity and have 38%.');
    assert.deepEqual(chunks, ['Call is best. ', 'Call is best. You need 25% equity and have 38%.']);
    assert.match(seenUrl, /models\/gemini-2\.5-flash:streamGenerateContent\?alt=sse$/);
    assert.equal(seenHeaders['x-goog-api-key'], 'AIza-demo');
    assert.equal(seenBody.system_instruction.parts[0].text, 'Be concise.');
    assert.equal(seenBody.contents[1].role, 'model');
  });
});

test('askLLM streams Anthropic SSE with browser-access header and caching', async () => {
  let seenHeaders = null;
  let seenBody = null;

  await withMockFetch(async (_url, opts) => {
    seenHeaders = opts.headers;
    seenBody = JSON.parse(opts.body);
    return sseResponse([
      'data: {"type":"message_start","message":{"usage":{"input_tokens":120}}}',
      'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Fold "}}',
      'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"saves 12% pot."}}',
      'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}',
    ]);
  }, async () => {
    const full = await askLLM({
      provider: 'anthropic',
      key: 'sk-ant-demo',
      model: 'claude-opus-5-5',
      system: 'Coach system',
      messages: [{ role: 'user', content: 'Hi' }],
    }, () => {});
    assert.equal(full, 'Fold saves 12% pot.');
    assert.equal(seenHeaders['anthropic-dangerous-direct-browser-access'], 'true');
    assert.equal(seenHeaders['x-api-key'], 'sk-ant-demo');
    assert.deepEqual(seenBody.cache_control, { type: 'ephemeral' });
  });
});

test('askLLM streams OpenAI/OpenRouter and supports non-streaming Custom JSON fallback', async () => {
  await withMockFetch(async (url, opts) => {
    assert.equal(url, 'https://api.openai.com/v1/chat/completions');
    assert.equal(opts.headers.authorization, 'Bearer sk-oai');
    return sseResponse([
      'data: {"choices":[{"delta":{"content":"Bet 75% pot "}}]}',
      'data: {"choices":[{"delta":{"content":"for value."}}]}',
      'data: [DONE]',
    ]);
  }, async () => {
    const full = await askLLM({
      provider: 'openai',
      key: 'sk-oai',
      model: 'gpt-4.1-mini',
      system: 'Coach',
      messages: [{ role: 'user', content: 'Spot' }],
    }, () => {});
    assert.equal(full, 'Bet 75% pot for value.');
  });

  await withMockFetch(async (url, opts) => {
    assert.equal(url, 'http://localhost:11434/v1/chat/completions');
    assert.equal(opts.headers.authorization, undefined);
    return new Response(JSON.stringify({
      choices: [{ message: { content: 'Check back medium strength.' } }],
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  }, async () => {
    const updates = [];
    const full = await askLLM({
      provider: 'custom',
      key: '',
      baseUrl: 'http://localhost:11434/v1/',
      model: 'llama3.2',
      system: 'Coach',
      messages: [{ role: 'user', content: 'Spot' }],
    }, (s) => updates.push(s));
    assert.equal(full, 'Check back medium strength.');
    assert.deepEqual(updates, ['Check back medium strength.']);
  });
});

test('fetchModels verifies keys and filters chat models across providers', async () => {
  await withMockFetch(async () => new Response(JSON.stringify({
    models: [
      { name: 'models/gemini-2.5-flash', displayName: 'Gemini 2.5 Flash', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/text-embedding-004', displayName: 'Embedding', supportedGenerationMethods: ['embedContent'] },
    ],
  }), { status: 200 }), async () => {
    const models = await fetchModels({ provider: 'gemini', key: 'AIza-ok' });
    assert.deepEqual(models, [{ id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash' }]);
  });

  await withMockFetch(async (url) => {
    if (url.endsWith('/auth/key')) return new Response(JSON.stringify({ error: { message: 'Invalid key' } }), { status: 401 });
    return new Response(JSON.stringify({ data: [] }), { status: 200 });
  }, async () => {
    await assert.rejects(
      fetchModels({ provider: 'openrouter', key: 'sk-or-bad' }),
      /OpenRouter rejected the API key \(401\): Invalid key/,
    );
  });

  await withMockFetch(async () => new Response(JSON.stringify({
    data: [
      { id: 'gpt-4.1-mini' },
      { id: 'text-embedding-3-large' },
      { id: 'whisper-1' },
    ],
  }), { status: 200 }), async () => {
    const models = await fetchModels({ provider: 'openai', key: 'sk-ok' });
    assert.deepEqual(models, [{ id: 'gpt-4.1-mini', label: 'gpt-4.1-mini' }]);
  });
});
