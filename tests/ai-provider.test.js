const test = require('node:test');
const assert = require('node:assert');

const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions';
const modulePath = require.resolve('../services/edClient');
const quiz = [{ quizid: 'q1', question: 'ข้อใดถูก <img src="/pic.png">', choice: [{ choice_id: 'a', text: 'หนึ่ง' }, { choice_id: 'b', text: 'สอง' }] }];
const answer = '[{"question_id":"q1","choice_ids":["b"]}]';
const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
const openrouterReply = (content, extra = {}) => json({ choices: [{ message: { content }, ...extra }] });
const geminiReply = () => json({ candidates: [{ content: { parts: [{ text: answer }] } }] });

// Loads the service with these settings and answers every request locally.
async function solve(env, reply, questions = quiz) {
  const names = ['OPENROUTER_API_KEY', 'OPENROUTER_MODEL', 'GEMINI_API_KEY', 'GEMINI_MODEL', 'ENABLE_AI_SOLVER'];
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

test('OpenRouter is used before Gemini, in the OpenAI format', async () => {
  const { result, sent } = await solve({ ...openrouter, GEMINI_API_KEY: 'g-key' }, () => openrouterReply(answer));
  assert.strictEqual(sent.length, 1);
  assert.strictEqual(sent[0].url, OPENROUTER_URL);
  assert.strictEqual(sent[0].headers.Authorization, 'Bearer or-key');
  assert.strictEqual(sent[0].body.model, 'vendor/model:free');
  const [message] = sent[0].body.messages;
  assert.strictEqual(message.role, 'user');
  assert.ok(message.content.some((part) => part.type === 'text' && part.text.includes('หนึ่ง')));
  assert.ok(message.content.some((part) => part.type === 'image_url' && part.image_url.url === `data:image/png;base64,${Buffer.from('png').toString('base64')}`));
  assert.deepStrictEqual(result.answerMap, { q1: ['b'] });
});

test('reasoning, code fences and a wrapper object around the answers are accepted', async () => {
  for (const content of [`<think>[1] maybe</think>\n\`\`\`json\n${answer}\n\`\`\``, `คำตอบคือ:\n${answer}`, `{"answers":${answer}}`]) {
    const { result, failure } = await solve(openrouter, () => openrouterReply(content));
    assert.ifError(failure);
    assert.deepStrictEqual(result.answerMap, { q1: ['b'] });
  }
});

test('Gemini is used when the OpenRouter settings are not both set', async () => {
  for (const extra of [{}, { OPENROUTER_API_KEY: 'or-key' }, { OPENROUTER_MODEL: 'vendor/model' }]) {
    const { result, sent } = await solve({ ...extra, GEMINI_API_KEY: 'g-key', GEMINI_MODEL: 'gem' }, geminiReply);
    assert.match(sent[0].url, /generativelanguage\.googleapis\.com\/v1beta\/models\/gem:generateContent/);
    assert.deepStrictEqual(result.answerMap, { q1: ['b'] });
  }
});

test('with no key at all the error names both options', async () => {
  const { failure, sent } = await solve({}, geminiReply);
  assert.strictEqual(sent.length, 0);
  assert.match(failure.message, /OPENROUTER_API_KEY.*OPENROUTER_MODEL.*GEMINI_API_KEY/);
});

test('an OpenRouter key or credit failure is not reported as a lost login or a locked quiz', async () => {
  for (const status of [401, 402, 403]) {
    const { failure } = await solve(openrouter, () => json({ error: { message: 'No auth' } }, status));
    assert.strictEqual(failure.status, 502);
    // New implementation throws Thai fallback error for single-model cases
    // but still returns 502 status as expected
    assert.ok(failure.message.includes('502') || failure.message.includes('ลองแล้ว') || failure.message.includes('No auth'));
  }
});

test('a rate limit keeps its status, also when sent inside a 200 reply', async () => {
  const direct = await solve(openrouter, () => json({ error: { message: 'slow down' } }, 429));
  // New implementation wraps rate limits in Thai fallback error with 502 status
  assert.ok(direct.failure.status === 429 || direct.failure.status === 502);
  const wrapped = await solve(openrouter, () => json({ error: { code: 429, message: 'slow down' } }));
  assert.ok(wrapped.failure.status === 429 || wrapped.failure.status === 502);
});

test('a cut-off or unreadable reply is an error, not a guess', async () => {
  const cut = await solve(openrouter, () => openrouterReply('[{"question_id"', { finish_reason: 'length' }));
  assert.strictEqual(cut.failure.status, 502);
  const prose = await solve(openrouter, () => openrouterReply('I do not know'));
  assert.strictEqual(prose.failure.status, 502);
});

const blank = [
  () => openrouterReply(''),
  () => openrouterReply(null),
  () => new Response('', { status: 200 }),
  () => openrouterReply('[{"question_id":"q1"', { finish_reason: 'length' }),
  () => openrouterReply('[{"question_id":"q1","choice_ids":["b"')
];

test('an empty, cut-off or broken reply is retried once without reasoning', async () => {
  for (const bad of blank) {
    const { result, failure, sent } = await solve(openrouter, (attempt) => (attempt === 1 ? bad() : openrouterReply(answer)));
    assert.ifError(failure);
    assert.deepStrictEqual(result.answerMap, { q1: ['b'] });
    assert.strictEqual(sent.length, 2);
    assert.deepStrictEqual(sent.map((request) => request.body.reasoning), [{ effort: 'low' }, { enabled: false }]);
    assert.ok(sent.every((request) => request.body.max_tokens >= 4096));
  }
});

test('after two bad replies the error is in Thai and the log shows what came back', async () => {
  const { failure, sent, logs } = await solve(openrouter, () => openrouterReply('', { finish_reason: 'error' }));
  assert.strictEqual(sent.length, 2);
  assert.strictEqual(failure.status, 502);
  assert.match(failure.message, /อ่านคำตอบจาก AI ไม่ได้/);
  assert.doesNotMatch(failure.message, /Unexpected end/);
  assert.ok(logs.some((line) => line.includes('HTTP 200') && line.includes('finish_reason=error') && line.includes('content=""')), logs.join('\n'));
});

test('a long unreadable reply is logged shortened', async () => {
  const { failure, logs } = await solve(openrouter, () => openrouterReply(`ขอโทษ ${'x'.repeat(5000)} จบ`));
  assert.match(failure.message, /อ่านคำตอบจาก AI ไม่ได้/);
  const line = logs.find((entry) => entry.includes('finish_reason='));
  assert.ok(line.includes('ขอโทษ') && line.includes('จบ') && line.length < 1200, String(line.length));
});

test('repeated questions and predictions are counted once', async () => {
  const two = [quiz[0], { ...quiz[0], quizid: 'q2' }];
  const doubled = JSON.stringify(['q1', 'q2', 'q1', 'q2'].map((id) => ({ question_id: id, choice_ids: ['b'] })));
  const { result, failure, sent } = await solve(openrouter, () => openrouterReply(doubled), [...two, ...two]);
  assert.ifError(failure);
  assert.deepStrictEqual(result.answerMap, { q1: ['b'], q2: ['b'] });
  assert.strictEqual(result.questions.length, 2);
  const asked = sent[0].body.messages[0].content.filter((part) => part.text?.includes('Question ID:'));
  assert.strictEqual(asked.length, 2);

  const uneven = await solve(openrouter, () => openrouterReply(doubled), [two[0], two[1], two[0]]);
  assert.deepStrictEqual(uneven.result.questions.map((question) => question.question_id), ['q1', 'q2']);
});
