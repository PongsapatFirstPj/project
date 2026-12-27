const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const appSource = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');

function helpers() {
  const start = appSource.indexOf('// === Portal helpers (self-contained) ===');
  const end = appSource.indexOf('// === End portal helpers ===');
  return new Function(`${appSource.slice(start, end)}\nreturn { progressCardData, progressCardFileName };`)();
}

test('card data comes from the course and its progress', () => {
  const { progressCardData } = helpers();
  const data = progressCardData(
    { module_code: '0217', subject_th: 'การออกแบบเว็บ', year: 2568, term: 1 },
    { topic_success: 14, topic_total: 14, learn_percent: 100, score_student: 39.5, score_total: 40, score_percent: 98.75 }
  );
  assert.deepStrictEqual(data, {
    code: '0217', title: 'การออกแบบเว็บ', year: '2568', term: '1',
    topics: '14/14', topicPercent: '100%', score: '39.5/40', scorePercent: '99%'
  });
});

test('missing values show a dash and the current term is the default', () => {
  const { progressCardData } = helpers();
  const data = progressCardData({ code: 'A1' }, {}, {});
  assert.strictEqual(data.topics, '—');
  assert.strictEqual(data.scorePercent, '—');
  assert.strictEqual(data.year, '2569');
  assert.strictEqual(data.term, '2');
});

test('file name uses the course code without characters a file cannot have', () => {
  const { progressCardFileName } = helpers();
  assert.strictEqual(progressCardFileName('30000-1101', '7'), '30000-1101_progress.png');
  assert.strictEqual(progressCardFileName('ab/c: d', '7'), 'ab-c-d_progress.png');
  assert.strictEqual(progressCardFileName('', '7'), '7_progress.png');
});

test('avatar route only requests e-ed avatars, sharpest width first', async (t) => {
  process.env.E_ED_DB_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'e-ed-card-')), 'card.db');
  process.env.UPSTREAM_BASE = 'https://e-ed.e-tech.ac.th';
  const express = require('express');
  const router = require('../routes/avatar');
  const realFetch = global.fetch;
  const upstream = [];
  let reply;
  global.fetch = async (url, options = {}) => {
    if (String(url).startsWith('http://127.0.0.1')) return realFetch(url, options);
    upstream.push({ url: String(url), headers: Object.keys(options.headers || {}).map((name) => name.toLowerCase()) });
    return reply(String(url));
  };
  const logs = [];
  const realLog = console.log;
  console.log = (...args) => logs.push(args.join(' '));
  const server = express().use('/api', router).listen(0, '127.0.0.1');
  t.after(() => { server.close(); global.fetch = realFetch; console.log = realLog; });
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}/api/proxy-avatar/`;
  const get = (id) => realFetch(base + id);
  const jpeg = () => new Response(new Uint8Array([255, 216, 255, 217]), { headers: { 'content-type': 'image/jpeg' } });

  for (const id of ['..%2F..%2Fadmin', 'a%3Fx%3D1', 'https%3A%2F%2Fevil.example', 'x'.repeat(40)]) {
    assert.strictEqual((await get(id)).status, 400, id);
  }
  assert.strictEqual(upstream.length, 0, 'rejected requests never go upstream');

  reply = jpeg;
  const image = await get('6800000000001');
  assert.strictEqual(image.status, 200);
  assert.strictEqual(image.headers.get('content-type'), 'image/jpeg');
  assert.deepStrictEqual([...new Uint8Array(await image.arrayBuffer())], [255, 216, 255, 217]);
  assert.strictEqual(upstream.length, 1, 'one request: no session handshake');
  assert.strictEqual(upstream[0].url, 'https://e-ed.e-tech.ac.th/api/avatar/6800000000001?width=120');
  assert.ok(!upstream[0].headers.includes('authorization') && !upstream[0].headers.includes('cookie'), 'sends no credentials');
  assert.ok(logs.some((line) => ['userId=6800000000001', upstream[0].url, 'status=200', 'content-type=image/jpeg']
    .every((part) => line.includes(part))), logs.join('\n'));

  upstream.length = 0;
  reply = (url) => (url.endsWith('width=120') ? new Response('', { status: 500 }) : jpeg());
  assert.strictEqual((await get('1')).status, 200);
  assert.deepStrictEqual(upstream.map((r) => r.url.split('?')[1]), ['width=120', 'width=50']);

  reply = () => new Response('<svg/>', { headers: { 'content-type': 'image/svg+xml' } });
  assert.strictEqual((await get('1')).status, 404, 'scripts-capable images are refused');

  upstream.length = 0;
  reply = () => new Response('', { status: 302, headers: { location: 'https://evil.example/a.png' } });
  assert.strictEqual((await get('1')).status, 404);
  assert.ok(upstream.every((r) => r.url.startsWith('https://e-ed.e-tech.ac.th/api/avatar/')), 'foreign redirect not followed');
});
