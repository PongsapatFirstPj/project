const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
const block = (start, end) => source.slice(source.indexOf(start), source.indexOf(end));

const { orderByDuration, runStaggered, scheduleOutcome } = new Function(
  `${block('// === Staggered scheduler (self-contained) ===', '// === End staggered scheduler ===')}
  return { orderByDuration, runStaggered, scheduleOutcome };`
)();

// Virtual time: every wait is resolved in order, without sleeping.
function createClock() {
  let time = 0;
  const sleepers = [];
  return {
    now: () => time,
    wait: (ms) => new Promise((resolve) => sleepers.push({ at: time + ms, resolve })),
    async drive(promise) {
      let finished = false;
      promise.finally(() => { finished = true; }).catch(() => {});
      for (let step = 0; !finished; step++) {
        await new Promise(setImmediate);
        if (finished) break;
        assert.ok(sleepers.length && step < 100000, 'the scheduler stalled');
        sleepers.sort((a, b) => a.at - b.at);
        const next = sleepers.shift();
        time = Math.max(time, next.at);
        next.resolve();
      }
      return promise;
    }
  };
}

const job = (name, kind = 'video', extra = {}) => ({ name, kind, duration: 0, takes: 1000, ...extra });

// answers: name -> the results of its successive attempts ('done' when used up).
async function simulate(jobs, { answers = {}, isStopped, onRun } = {}) {
  const clock = createClock();
  const starts = [];
  const active = new Map();
  const peak = {};
  await clock.drive(runStaggered(jobs, {
    now: clock.now,
    wait: clock.wait,
    isStopped,
    gap: (kind) => (kind === 'quiz' ? 1000 : 10000),
    cooldown: (attempt) => 30000 * attempt,
    run: async (entry) => {
      starts.push([entry.name, clock.now()]);
      active.set(entry.kind, (active.get(entry.kind) || 0) + 1);
      peak[entry.kind] = Math.max(peak[entry.kind] || 0, active.get(entry.kind));
      if (onRun) await onRun(entry);
      await clock.wait(entry.takes);
      active.set(entry.kind, active.get(entry.kind) - 1);
      return answers[entry.name]?.shift() || 'done';
    }
  }));
  return { starts, peak, names: starts.map(([name]) => name), at: (name) => starts.filter(([n]) => n === name).map(([, time]) => time) };
}

test('longest videos come first and unknown durations last, in their old order', () => {
  const ordered = orderByDuration([job('a'), job('b', 'video', { duration: 60 }), job('c', 'video', { duration: NaN }), job('d', 'video', { duration: 600 }), job('e', 'video', { duration: 90 })]);
  assert.deepStrictEqual(ordered.map((entry) => entry.name), ['d', 'e', 'b', 'a', 'c']);
});

test('videos start 10 seconds apart and run at the same time', async () => {
  const { starts, peak } = await simulate([job('short', 'video', { duration: 30, takes: 60000 }), job('long', 'video', { duration: 900, takes: 60000 }), job('mid', 'video', { duration: 300, takes: 60000 })]);
  assert.deepStrictEqual(starts, [['long', 0], ['mid', 10000], ['short', 20000]]);
  assert.strictEqual(peak.video, 3);
});

test('documents and quizzes each run one at a time, alongside the videos', async () => {
  const jobs = [job('d1', 'document'), job('d2', 'document'), job('v', 'video', { takes: 60000 }), job('q1', 'quiz', { takes: 90000 }), job('q2', 'quiz')];
  const { peak, at } = await simulate(jobs);
  assert.deepStrictEqual([peak.document, peak.quiz], [1, 1]);
  assert.deepStrictEqual([at('v'), at('d1'), at('d2'), at('q1'), at('q2')], [[0], [0], [10000], [0], [90000]]);
});

test('a quiz waits for the earlier items of its course', async () => {
  const video = job('v', 'video', { takes: 60000 });
  const quiz = job('q', 'quiz', { after: [video] });
  const { at } = await simulate([video, quiz]);
  assert.deepStrictEqual(at('q'), [60000]);
});

test('a 403 or 429 is retried after a cooldown at the back of the queue, three times at most', async () => {
  const jobs = [job('bad', 'document'), job('next', 'document')];
  const { names, at } = await simulate(jobs, { answers: { bad: ['retry', 'retry', 'retry', 'retry', 'retry'] } });
  assert.deepStrictEqual(names, ['bad', 'next', 'bad', 'bad', 'bad']);
  const times = at('bad');
  assert.ok(times[1] - times[0] >= 31000 && times[2] - times[1] >= 61000 && times[3] - times[2] >= 91000, times.join());
  assert.strictEqual(jobs[0].result, 'failed');
  assert.strictEqual(jobs[1].result, 'done');
});

test('a lesson-order lock is retried only once the earlier items are finished', async () => {
  const first = job('first', 'video', { duration: 100, takes: 400000 });
  const second = job('second', 'video', { duration: 50, earlier: [first] });
  const { at } = await simulate([first, second], { answers: { second: ['locked'] } });
  assert.strictEqual(at('second').length, 2);
  assert.strictEqual(at('second')[0], 10000);
  assert.ok(at('second')[1] >= 400000, String(at('second')[1]));
});

test('401 and 419 stop the whole queue at once', async () => {
  const createRequestGuard = new Function(`${block('// === Request guard (self-contained) ===', '// === End request guard ===')}\nreturn createRequestGuard;`)();
  for (const status of [401, 419]) {
    const guard = createRequestGuard({ fetch: async () => new Response('{}', { status }), pace: { record() {} } });
    const jobs = [job('a'), job('b'), job('c'), job('d', 'document'), job('e', 'document'), job('f', 'quiz'), job('g', 'quiz')];
    const { names } = await simulate(jobs, {
      isStopped: () => guard.expired(),
      onRun: async (entry) => { if (entry.name === 'a') await guard.apiFetch('/x'); }
    });
    assert.ok(!names.includes('b') && !names.includes('e') && !names.includes('g'), names.join());
  }
});

test('item results are sorted into done, retry, locked and failed', () => {
  const error = (status, extra = {}) => Object.assign(new Error('x'), { status, ...extra });
  const locked = (message) => /บทก่อนหน้า/.test(message);
  const check = (outcome, lastError, pending = false) => scheduleOutcome(outcome, lastError, { pending, isLockMessage: locked });
  assert.strictEqual(check('done'), 'done');
  assert.strictEqual(check('cancelled'), 'cancelled');
  assert.strictEqual(check('cooldown', error(403)), 'retry');
  assert.strictEqual(check('transient', error(502)), 'retry');
  assert.strictEqual(check('failed', error(429)), 'retry');
  assert.strictEqual(check('review', Object.assign(error(403), { message: 'ต้องเรียนบทก่อนหน้าก่อน' })), 'locked');
  assert.strictEqual(check('failed', error(undefined, { zeroProgress: true }), true), 'locked');
  assert.strictEqual(check('failed', error(undefined, { zeroProgress: true })), 'failed');
  assert.strictEqual(check('review', null), 'review');
  assert.strictEqual(check('failed', error(500)), 'failed');
});

test('only the selected-courses run uses the staggered scheduler, 10 seconds apart', () => {
  assert.match(source, /run: mode === 'selected' \? runStaggeredCourses :/);
  assert.match(source, /const VIDEO_GAP_MS = 10000;/);
  assert.match(source, /const MAX_ITEM_RETRIES = 3;/);
  assert.match(source, /if \(row\.scheduled\) return false;/);
});
