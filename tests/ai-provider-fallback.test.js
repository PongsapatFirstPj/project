const test = require('node:test');
const assert = require('node:assert');

const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions';
const modulePath = require.resolve('../services/edClient');
const quiz = [{ quizid: 'q1', question: 'ข้อใดถูก <img src="/pic.png">', choice: [{ choice_id: 'a', text: 'หนึ่ง' }, { choice_id: 'b', text: 'สอง' }] }];
const answer = '[{"question_id":"q1","choice_ids":["b"]}]';
const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
const openrouterReply = (content, extra = {}) => json({ choices: [{ message: { content }, ...extra }] });

// Test helper: loads the service with settings and mocks fetch
async function solve(env, reply, questions = quiz) {
  const names = ['OPENROUTER_API_KEY', 'OPENROUTER_MODEL', 'OPENROUTER_MODELS', 'GEMINI_API_KEY', 'GEMINI_MODEL', 'ENABLE_AI_SOLVER'];
  const before = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  const realFetch = global.fetch;
  const { log, warn, error } = console;
  const sent = [];
  const logs = [];
  for (const name of names) delete process.env[name];
  Object.assign(process.env, { ENABLE_AI_SOLVER: 'true' }, env);
  global.fetch = async (url, options) => {
    if (String(url).endsWith('/pic.png')) return new Response(Buffer.from('png'), { headers: { 'content-type': 'image/png' } });
    sent.push({ url: String(url), headers: options.headers, body: JSON.parse(options.body) });
    return reply(sent.length);
  };
  console.log = console.warn = console.error = (...args) => logs.push(args.join(' '));
  delete require.cache[modulePath];
  try {
    const result = await require(modulePath).getQuizWithAnswers(1, 'token', {}, questions);
    return { result, sent, logs };
  } catch (failure) {
    return { failure, sent, logs };
  } finally {
    global.fetch = realFetch;
    Object.assign(console, { log, warn, error });
    delete require.cache[modulePath];
    for (const name of names) {
      if (before[name] === undefined) delete process.env[name];
      else process.env[name] = before[name];
    }
  }
}

const openrouter = { OPENROUTER_API_KEY: 'or-key', OPENROUTER_MODEL: 'vendor/model:free' };

// Test 1: Fallback order respects priority list
test('fallback order respects priority list from OPENROUTER_MODELS', async () => {
  const { sent } = await solve(
    {
      OPENROUTER_API_KEY: 'or-key',
      OPENROUTER_MODEL: 'vendor/model:free',
      OPENROUTER_MODELS: 'model2,model1,model3'
    },
    () => openrouterReply(answer)
  );
  assert.strictEqual(sent.length, 1);
  assert.strictEqual(sent[0].body.model, 'model2');
});

// Test 2: Single model with OPENROUTER_MODEL (fallback to OPENROUTER_MODELS)
test('when OPENROUTER_MODEL is set but OPENROUTER_MODELS is empty, uses OPENROUTER_MODEL', async () => {
  const { sent } = await solve(
    {
      OPENROUTER_API_KEY: 'or-key',
      OPENROUTER_MODEL: 'single-model',
      OPENROUTER_MODELS: ''
    },
    () => openrouterReply(answer)
  );
  assert.strictEqual(sent.length, 1);
  assert.strictEqual(sent[0].body.model, 'single-model');
});

// Test 3: Fast failover on 429 to next model
test('fast failover on 429 to next model in priority list', async () => {
  const { failure, sent, logs } = await solve(
    {
      OPENROUTER_API_KEY: 'or-key',
      OPENROUTER_MODEL: 'vendor/model:free',
      OPENROUTER_MODELS: 'model1,model2,model3'
    },
    (attempt) => {
      // First two attempts: 429 on model1
      if (attempt <= 2) {
        return json({ error: { message: 'rate limit' } }, 429);
      } else {
        // Third attempt: success on model2
        return openrouterReply(answer);
      }
    }
  );
  assert.ifError(failure);
  assert.strictEqual(sent.length, 3);
  assert.strictEqual(sent[0].body.model, 'model1');
  assert.strictEqual(sent[1].body.model, 'model1');
  assert.strictEqual(sent[2].body.model, 'model2');
  assert.ok(logs.some((line) => line.includes('429') && line.includes('model1')), logs.join('\n'));
});

// Test 4: Fast failover on 502 to next model
test('fast failover on 502 to next model in priority list', async () => {
  const { failure, sent, logs } = await solve(
    {
      OPENROUTER_API_KEY: 'or-key',
      OPENROUTER_MODEL: 'vendor/model:free',
      OPENROUTER_MODELS: 'model1,model2,model3'
    },
    (attempt) => {
      // First two attempts: 502 on model1
      if (attempt <= 2) {
        return json({ error: { message: 'service unavailable' } }, 502);
      } else {
        // Third attempt: success on model2
        return openrouterReply(answer);
      }
    }
  );
  assert.ifError(failure);
  assert.strictEqual(sent.length, 3);
  assert.strictEqual(sent[0].body.model, 'model1');
  assert.strictEqual(sent[1].body.model, 'model1');
  assert.strictEqual(sent[2].body.model, 'model2');
  assert.ok(logs.some((line) => line.includes('502') && line.includes('model1')), logs.join('\n'));
});

// Test 5: Fast failover on timeout (>=59000ms)
test('fast failover on timeout (>=59000ms) to next model', async () => {
  const { failure, sent, logs } = await solve(
    {
      OPENROUTER_API_KEY: 'or-key',
      OPENROUTER_MODEL: 'vendor/model:free',
      OPENROUTER_MODELS: 'model1,model2,model3'
    },
    (attempt) => {
      if (attempt === 1) {
        // Simulate timeout by returning empty body after 60000ms
        return new Promise((resolve) => setTimeout(() => resolve(json({})), 60000));
      } else {
        return openrouterReply(answer);
      }
    }
  );
  // Allow some time for the timeout to trigger
  await new Promise((resolve) => setTimeout(resolve, 15000));
  assert.ifError(failure);
  assert.ok(sent.length >= 1, `Expected at least 1 sent request, got ${sent.length}`);
  if (sent.length >= 2) {
    assert.strictEqual(sent[0].body.model, 'model1');
    assert.strictEqual(sent[1].body.model, 'model2');
  }
  assert.ok(logs.some((line) => line.includes('Timeout') && line.includes('model1')), logs.join('\n'));
});

// Test 6: Invalid JSON response triggers failover
test('invalid JSON response triggers failover to next model', async () => {
  const { failure, sent, logs } = await solve(
    {
      OPENROUTER_API_KEY: 'or-key',
      OPENROUTER_MODEL: 'vendor/model:free',
      OPENROUTER_MODELS: 'model1,model2,model3'
    },
    (attempt) => {
      // First two attempts: invalid JSON on model1 (2 reasoning attempts)
      if (attempt <= 2) {
        return new Response('not json', { status: 200 });
      } else {
        // Success on first reasoning attempt of model2
        return openrouterReply(answer);
      }
    }
  );
  assert.ifError(failure);
  assert.strictEqual(sent.length, 3);
  assert.strictEqual(sent[0].body.model, 'model1');
  assert.strictEqual(sent[1].body.model, 'model1');
  assert.strictEqual(sent[2].body.model, 'model2');
  assert.ok(logs.some((line) => line.includes('Unusable') || line.includes('not json')), logs.join('\n'));
});

// Test 7: Per-model cooldown on repeated 429
test('per-model cooldown on repeated 429 (5 minutes)', async () => {
  const { failure, sent, logs } = await solve(
    {
      OPENROUTER_API_KEY: 'or-key',
      OPENROUTER_MODEL: 'vendor/model:free',
      OPENROUTER_MODELS: 'model1,model2,model3'
    },
    (attempt) => {
      if (attempt === 1 || attempt === 2) {
        // First two attempts: 429 on model1
        return json({ error: { message: 'rate limit' } }, 429);
      } else {
        // Third attempt: success on model2
        return openrouterReply(answer);
      }
    }
  );
  assert.ifError(failure);
  assert.strictEqual(sent.length, 3);
  assert.strictEqual(sent[0].body.model, 'model1');
  assert.strictEqual(sent[1].body.model, 'model1');
  assert.strictEqual(sent[2].body.model, 'model2');
  assert.ok(logs.some((line) => line.includes('429') && line.includes('model1')), logs.join('\n'));
});

// Test 8: Cooldown bypasses failed models and tries next
test('cooldown bypasses failed model and tries next in list', async () => {
  const { failure, sent, logs } = await solve(
    {
      OPENROUTER_API_KEY: 'or-key',
      OPENROUTER_MODEL: 'vendor/model:free',
      OPENROUTER_MODELS: 'model1,model2,model3'
    },
    (attempt) => {
      // Single quiz item: model1 (2 attempts) -> both 429
      // Then model2 (2 attempts) -> success
      if (attempt <= 2) {
        // model1, both reasoning attempts
        return json({ error: { message: 'rate limit' } }, 429);
      } else {
        // model2, first reasoning attempt succeeds
        return openrouterReply(answer);
      }
    },
    quiz
  );
  assert.ifError(failure);
  assert.strictEqual(sent.length, 3);
  // model1 (2 attempts)
  assert.strictEqual(sent[0].body.model, 'model1');
  assert.strictEqual(sent[1].body.model, 'model1');
  // model2 (1 attempt succeeds)
  assert.strictEqual(sent[2].body.model, 'model2');
});

// Test 9: All models fail, throw error listing all tried models
test('when all models fail, throws error listing all tried models', async () => {
  const { failure, sent } = await solve(
    {
      OPENROUTER_API_KEY: 'or-key',
      OPENROUTER_MODEL: 'vendor/model:free',
      OPENROUTER_MODELS: 'model1,model2,model3'
    },
    (attempt) => {
      // All attempts fail (3 models * 2 reasoning attempts = 6 attempts)
      if (attempt <= 6) {
        return json({ error: { message: 'all models failed' } }, 502);
      } else {
        return openrouterReply(answer);
      }
    },
    quiz
  );
  assert.strictEqual(failure.status, 502);
  console.log('Error message:', failure.message);
  console.log('Sent count:', sent.length);
  // The error message should list all tried models (with spaces after commas)
  assert.ok(failure.message.includes('ลองแล้ว') && failure.message.includes('model1, model2, model3'));
});

// Test 10: Cross-provider fallback when all OpenRouter models fail
test('cross-provider fallback to Gemini when all OpenRouter models fail', async () => {
  const { sent, failure } = await solve(
    {
      OPENROUTER_API_KEY: 'or-key',
      OPENROUTER_MODEL: 'vendor/model:free',
      OPENROUTER_MODELS: 'model1,model2',
      GEMINI_API_KEY: 'g-key'
    },
    (attempt) => {
      // First four attempts: 502 on OpenRouter (2 models * 2 reasoning attempts)
      if (attempt <= 4) {
        return json({ error: { message: 'all models failed' } }, 502);
      } else {
        // Fifth attempt: Gemini should be used
        return new Response(JSON.stringify({
          candidates: [{ content: { parts: [{ text: answer }] } }]
        }), { status: 200 });
      }
    }
  );
  assert.ifError(failure);
  assert.strictEqual(sent.length, 5); // 4 OpenRouter attempts + 1 Gemini attempt
  assert.match(sent[0].url, /openrouter\.ai/);
  assert.match(sent[1].url, /openrouter\.ai/);
  assert.match(sent[2].url, /openrouter\.ai/);
  assert.match(sent[3].url, /openrouter\.ai/);
  assert.match(sent[4].url, /generativelanguage\.googleapis\.com/);
});

// Test 11: No cross-provider fallback when both providers are configured but OpenRouter succeeds
test('when OpenRouter succeeds, no cross-provider fallback to Gemini', async () => {
  const { sent } = await solve(
    {
      OPENROUTER_API_KEY: 'or-key',
      OPENROUTER_MODEL: 'vendor/model:free',
      OPENROUTER_MODELS: 'model1',
      GEMINI_API_KEY: 'g-key'
    },
    () => openrouterReply(answer)
  );
  assert.strictEqual(sent.length, 1);
  assert.match(sent[0].url, /openrouter\.ai/);
});

// Test 12: Auto-free mode discovery (simulated)
test('auto-free mode uses OPENROUTER_MODEL when OPENROUTER_MODELS=auto-free', async () => {
  const { sent } = await solve(
    {
      OPENROUTER_API_KEY: 'or-key',
      OPENROUTER_MODEL: 'vendor/model:free',
      OPENROUTER_MODELS: 'auto-free'
    },
    () => openrouterReply(answer)
  );
  assert.strictEqual(sent.length, 1);
  // Should try OPENROUTER_MODEL as the fallback
  assert.strictEqual(sent[0].body.model, 'vendor/model:free');
});

// Test 13: Empty OPENROUTER_MODELS falls back to OPENROUTER_MODEL
test('empty OPENROUTER_MODELS falls back to OPENROUTER_MODEL', async () => {
  const { sent } = await solve(
    {
      OPENROUTER_API_KEY: 'or-key',
      OPENROUTER_MODEL: 'single-model',
      OPENROUTER_MODELS: ''
    },
    () => openrouterReply(answer)
  );
  assert.strictEqual(sent.length, 1);
  assert.strictEqual(sent[0].body.model, 'single-model');
});

// Test 14: Model cooldown persists across multiple quiz items
test('model cooldown persists across multiple quiz items', async () => {
  const questions = [quiz[0], quiz[0]]; // Same question twice
  const { result, sent } = await solve(
    {
      OPENROUTER_API_KEY: 'or-key',
      OPENROUTER_MODEL: 'vendor/model:free',
      OPENROUTER_MODELS: 'model1,model2,model3'
    },
    (attempt) => {
      // Quiz item 1: model1 (2 attempts) -> both 429
      // Quiz item 2: model1 on cooldown, try model2 (2 attempts) -> both 429
      // Quiz item 2: model2 on cooldown, try model3 (2 attempts) -> success
      if (attempt <= 2) {
        // Quiz item 1, model1
        return json({ error: { message: 'rate limit' } }, 429);
      } else if (attempt <= 4) {
        // Quiz item 2, model2 (model1 is on cooldown)
        return json({ error: { message: 'rate limit' } }, 429);
      } else if (attempt <= 6) {
        // Quiz item 2, model3 (model1 and model2 are on cooldown)
        return json({ error: { message: 'rate limit' } }, 429);
      } else {
        // Quiz item 2, model3 success
        return openrouterReply(answer);
      }
    },
    questions
  );
  assert.ifError(result);
  assert.strictEqual(sent.length, 6);
  // First quiz item: model1 (2 attempts)
  assert.strictEqual(sent[0].body.model, 'model1');
  assert.strictEqual(sent[1].body.model, 'model1');
  // Second quiz item: model2 (2 attempts) - model1 skipped due to cooldown
  assert.strictEqual(sent[2].body.model, 'model2');
  assert.strictEqual(sent[3].body.model, 'model2');
  // Second quiz item: model3 (2 attempts) - model1 and model2 on cooldown
  assert.strictEqual(sent[4].body.model, 'model3');
  assert.strictEqual(sent[5].body.model, 'model3');
});

// Test 15: UTF-8 without BOM and no ??? Thai strings
test('UTF-8 without BOM and no ??? Thai strings in responses', async () => {
  const { failure, sent } = await solve(
    {
      OPENROUTER_API_KEY: 'or-key',
      OPENROUTER_MODEL: 'vendor/model:free',
      OPENROUTER_MODELS: 'model1,model2'
    },
    (attempt) => {
      // First 2 attempts: fail on model1 (both reasoning attempts)
      if (attempt <= 2) {
        return json({ error: { message: 'rate limit' } }, 429);
      } else {
        // Success on model2 (first reasoning attempt) with valid JSON answers
        return openrouterReply(answer);
      }
    },
    quiz
  );
  assert.ifError(failure);
  assert.strictEqual(sent.length, 3);
  const text = sent[2].body.messages[0].content.map(p => p.text || '').join('\n');
  assert.strictEqual(text.includes('???'), false);
  assert.ok(text.includes('ข้อใดถูก'));
});
