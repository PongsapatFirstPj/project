const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const read = (name) => fs.readFileSync(path.join(__dirname, '..', 'public', name), 'utf8');
const appSource = read('app.js');

const blockStart = appSource.indexOf('// === Portal helpers (self-contained) ===');
const blockEnd = appSource.indexOf('// === End portal helpers ===');

function helpers() {
  assert.ok(blockStart >= 0 && blockEnd > blockStart, 'portal helper block must exist in public/app.js');
  return new Function(`${appSource.slice(blockStart, blockEnd)}
    return { summarizeCourses, buildAccountSnapshot, courseBucket, courseMatchesFilter, createAdaptivePace,
      upsertReview, removeReview, reviewsFor, createRunQueue, markRunCourseDone, remainingRunIds, readJson, writeJson };`)();
}

const courses = [
  { course_id: 1, recid: 'a', percent: 100, module_code: '30000-1101', subject_th: 'ภาษาไทย', subject_en: 'Thai Language' },
  { course_id: 2, recid: 'b', percent: 64, module_code: '30000-1201', subject_th: 'ภาษาอังกฤษ', subject_en: 'English' },
  { course_id: 3, module_code: '30204-2001', subject_th: 'บัญชี', subject_en: 'Accounting' }
];

test('snapshot counts every course but averages only the registered ones', () => {
  const { summarizeCourses } = helpers();
  assert.deepStrictEqual(summarizeCourses(courses), { completed: 1, total: 3, percent: 82 });
  assert.deepStrictEqual(summarizeCourses([courses[2]]), { completed: 0, total: 1, percent: 0 });
  assert.deepStrictEqual(summarizeCourses([]), { completed: 0, total: 0, percent: 0 });
});

test('snapshot status follows errors and progress', () => {
  const { buildAccountSnapshot } = helpers();
  const make = (extra) => buildAccountSnapshot({ username: '001', fullName: 'ก', courses, now: 5, ...extra });
  assert.strictEqual(make({}).status, 'ค้าง');
  assert.strictEqual(make({ courses: [courses[0]] }).status, 'เสร็จ');
  assert.strictEqual(make({ courses: [] }).status, 'ยังไม่เช็ก');
  assert.strictEqual(make({ lastError: 'พัง' }).status, 'Error');
  assert.strictEqual(make({}).updatedAt, 5);
});

test('snapshot keeps the previous error and name unless a new value is given', () => {
  const { buildAccountSnapshot } = helpers();
  const previous = { lastError: 'พัง', fullName: 'สมชาย' };
  const kept = buildAccountSnapshot({ username: '001', courses, previous });
  assert.strictEqual(kept.lastError, 'พัง');
  assert.strictEqual(kept.fullName, 'สมชาย');
  assert.strictEqual(buildAccountSnapshot({ username: '001', courses, previous, lastError: '' }).lastError, '');
});

test('a failed course load does not stick once courses load again', () => {
  const { buildAccountSnapshot } = helpers();
  const previous = { lastError: 'โหลดรายวิชาไม่สำเร็จ', loadError: true };
  const snapshot = buildAccountSnapshot({ username: '001', courses, previous });
  assert.strictEqual(snapshot.lastError, '');
  assert.strictEqual(snapshot.status, 'ค้าง');
});

test('course filter matches code and both names, ignoring case and spaces', () => {
  const { courseMatchesFilter } = helpers();
  const ids = (query, filter = 'all') => courses.filter((c) => courseMatchesFilter(c, query, filter)).map((c) => c.course_id);
  assert.deepStrictEqual(ids('  english '), [2]);
  assert.deepStrictEqual(ids('30000'), [1, 2]);
  assert.deepStrictEqual(ids('บัญชี'), [3]);
  assert.deepStrictEqual(ids('', 'incomplete'), [2]);
  assert.deepStrictEqual(ids('', 'done'), [1]);
  assert.deepStrictEqual(ids('', 'unregistered'), [3]);
  assert.deepStrictEqual(ids('thai', 'incomplete'), []);
});

test('cooldown steps up on 429 and 403, is capped, and recovers after 8 successes', () => {
  const { createAdaptivePace } = helpers();
  const log = [];
  const pace = createAdaptivePace({ onChange: (change) => log.push(change) });
  assert.strictEqual(pace.factor(), 1);
  pace.record(429);
  assert.strictEqual(pace.level(), 1);
  assert.strictEqual(pace.factor(), 1.5);
  for (let i = 0; i < 10; i++) pace.record(403);
  assert.strictEqual(pace.level(), 4);
  assert.strictEqual(pace.factor(), 3);
  for (let i = 0; i < 7; i++) pace.record(200);
  pace.record(500); // neither a success nor a rate limit
  assert.strictEqual(pace.level(), 4);
  pace.record(202);
  assert.strictEqual(pace.level(), 3);
  assert.strictEqual(log.at(-1), 'down');
});

test('a rate limit resets the success streak', () => {
  const { createAdaptivePace } = helpers();
  const pace = createAdaptivePace();
  pace.record(429);
  for (let i = 0; i < 7; i++) pace.record(200);
  pace.record(429);
  for (let i = 0; i < 7; i++) pace.record(200);
  assert.strictEqual(pace.level(), 2);
});

test('retry boost slows the pace without stacking on the cooldown', () => {
  const { createAdaptivePace } = helpers();
  const pace = createAdaptivePace();
  pace.setBoost(1.75);
  assert.strictEqual(pace.factor(), 1.75);
  pace.record(429);
  assert.strictEqual(pace.factor(), 1.75);
  pace.record(429);
  assert.strictEqual(pace.factor(), 2);
  pace.setBoost(1);
  pace.reset();
  assert.strictEqual(pace.factor(), 1);
});

test('review queue dedupes per account, course and item and counts attempts', () => {
  const { upsertReview, removeReview, reviewsFor } = helpers();
  const item = { username: '001', courseId: '1', itemId: '9', reason: 'a', status: 403 };
  let queue = upsertReview([], item);
  queue = upsertReview(queue, { ...item, reason: 'b', status: null });
  queue = upsertReview(queue, { ...item, username: '002' });
  assert.strictEqual(queue.length, 2);
  const [mine] = reviewsFor(queue, '001');
  assert.strictEqual(mine.attempts, 2);
  assert.strictEqual(mine.reason, 'b');
  assert.deepStrictEqual(removeReview(queue, '001', '1', '9').map((e) => e.username), ['002']);
});

test('run queue tracks what is left and drops when everything is done', () => {
  const { createRunQueue, markRunCourseDone, remainingRunIds } = helpers();
  let state = createRunQueue({ username: '001', mode: 'parallel', videoTarget: 60, courseIds: ['1', '2'], now: 1 });
  state = markRunCourseDone(state, '1', 2);
  state = markRunCourseDone(state, '1', 3);
  assert.deepStrictEqual(remainingRunIds(state), ['2']);
  assert.deepStrictEqual(state.completedIds, ['1']);
  assert.deepStrictEqual(remainingRunIds(markRunCourseDone(state, '2', 4)), []);
});

test('stored JSON falls back when missing or damaged', () => {
  const { readJson, writeJson } = helpers();
  const map = new Map([['bad', '{']]);
  const storage = { getItem: (k) => map.get(k) ?? null, setItem: (k, v) => map.set(k, v) };
  assert.deepStrictEqual(readJson(storage, 'bad', []), []);
  assert.deepStrictEqual(readJson(storage, 'none', {}), {});
  writeJson(storage, 'x', [1]);
  assert.deepStrictEqual(readJson(storage, 'x', []), [1]);
});

test('page has the controls the features need', () => {
  const html = read('index.html');
  for (const id of ['accounts-overview', 'course-search', 'course-filter', 'course-empty', 'request-interval-seconds',
    'review-delay-seconds', 'activity-pace', 'review-queue-list', 'review-retry', 'review-clear', 'run-resume-banner']) {
    assert.ok(html.includes(`id="${id}"`), `missing #${id}`);
  }
});

test('front-end files are UTF-8 without BOM and have no damaged Thai', () => {
  for (const name of ['app.js', 'index.html', 'style.css']) {
    const source = read(name);
    assert.notStrictEqual(source.charCodeAt(0), 0xFEFF, `${name} has a BOM`);
    assert.ok(!source.includes('???'), `${name} has ???`);
    assert.ok(!source.includes('\uFFFD'), `${name} has replacement characters`);
  }
});
