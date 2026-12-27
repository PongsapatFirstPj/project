const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const appSource = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');

function block(name) {
  const start = appSource.indexOf(`// === ${name} (self-contained) ===`);
  const end = appSource.indexOf(`// === End ${name.toLowerCase()} ===`);
  assert.ok(start >= 0 && end > start, `${name} block must exist in public/app.js`);
  return appSource.slice(start, end);
}

function setup(replies) {
  const { createAdaptivePace, createRequestGuard, classify403 } = new Function(
    `${block('Portal helpers')}\n${block('Request guard')}\nreturn { createAdaptivePace, createRequestGuard, classify403 };`
  )();
  const sent = [];
  const events = [];
  const pace = createAdaptivePace();
  const guard = createRequestGuard({
    fetch: async (url) => {
      sent.push(url);
      const [status, body] = replies.shift() || [200, {}];
      return new Response(JSON.stringify(body), { status });
    },
    pace,
    onExpired: () => events.push('expired'),
    onForbidden: (kind, message) => events.push(`${kind}:${message}`)
  });
  return { guard, pace, sent, events, classify403 };
}

test('403 messages are classified as prerequisite or rate limit', () => {
  const { classify403 } = setup([]);
  for (const message of ['กรุณาเรียนบทก่อนหน้า', 'ต้องเรียนให้ครบก่อน', 'ดูบทก่อนหน้าให้ครบ 60% ก่อน',
    'Complete the previous lesson to unlock', 'This item is locked']) {
    assert.strictEqual(classify403(message), 'prerequisite', message);
  }
  for (const message of ['ใจเย็น ค่อย ๆ ทบทวน', 'You are going too fast', 'rate limit', 'Forbidden', '', undefined]) {
    assert.strictEqual(classify403(message), 'rate', String(message));
  }
});

test('a prerequisite 403 does not raise the cooldown', async () => {
  const { guard, pace, events } = setup([[403, { error: 'กรุณาเรียนบทก่อนหน้า' }]]);
  const response = await guard.pacedFetch('/x');
  assert.strictEqual(pace.level(), 0);
  assert.deepStrictEqual(events, ['prerequisite:กรุณาเรียนบทก่อนหน้า']);
  assert.strictEqual((await response.json()).error, 'กรุณาเรียนบทก่อนหน้า', 'body stays readable');
});

test('a pace or unrecognised 403 still raises the cooldown', async () => {
  const { guard, pace } = setup([[403, { error: 'ใจเย็น ค่อย ๆ ทบทวน' }], [403, {}]]);
  await guard.pacedFetch('/x');
  await guard.pacedFetch('/x');
  assert.strictEqual(pace.level(), 2);
});

test('after a 401 nothing more is sent until the session is renewed', async () => {
  const { guard, sent, events } = setup([[401, { error: 'Unauthenticated' }]]);
  assert.strictEqual((await guard.apiFetch('/first')).status, 401);
  assert.strictEqual(guard.expired(), true);
  await assert.rejects(guard.apiFetch('/second'), (error) => error.status === 401 && error.cancelled === true);
  await assert.rejects(guard.pacedFetch('/third'));
  assert.deepStrictEqual(sent, ['/first']);
  assert.deepStrictEqual(events, ['expired']);
  guard.reset();
  await guard.apiFetch('/again');
  assert.deepStrictEqual(sent, ['/first', '/again']);
});

test('several requests in flight report the expiry once', async () => {
  const { guard, events } = setup([[401, {}], [419, {}]]);
  await Promise.all([guard.apiFetch('/a'), guard.apiFetch('/b')]);
  assert.deepStrictEqual(events, ['expired']);
});
