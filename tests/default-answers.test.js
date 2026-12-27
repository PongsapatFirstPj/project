const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const appSource = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
const start = appSource.indexOf('async function processItemSync(');
const end = appSource.indexOf('function openCourse(', start);

const quiz = [1, 2].map((id) => ({ quizid: id, choice: [{ choice_id: 'a' }, { choice_id: 'b' }] }));

// Runs the real processItemSync against stand-ins for the page.
function setup({ saved = null, config = { aiEnabled: false, enableFallback: false }, score, entries = quiz } = {}) {
  const calls = [];
  const submitted = [];
  const reply = (body, status = 200) => new Response(JSON.stringify(body), { status });
  const request = async (url, options) => {
    calls.push(url.split('?')[0]);
    if (url.startsWith('/api/sync/quiz/')) return reply(entries);
    if (url.startsWith('/api/sync/batch/')) {
      submitted.push(JSON.parse(options.body));
      return reply({ jobId: 'j' }, 202);
    }
    return reply({});
  };
  const deps = {
    submitSavedAnswers: async () => saved,
    restoreAnswersFromBrowser: async () => false,
    showSavedAnswerResult: () => true,
    loadSyncConfig: async () => config,
    apiFetch: request,
    pacedFetch: request,
    globalQuizRateGate: { sendQuizAnswer: (send) => send() },
    quizHeaders: () => ({}),
    paced: (ms) => ms,
    baseReviewPace: () => 3,
    pollSyncJob: async () => (score ? { score: score(submitted.at(-1)) } : {}),
    httpError: (message, status) => Object.assign(new Error(message), { status }),
    cancelledError: () => new Error('cancelled'),
    backupQuizSolutionToLocalStorage: () => {},
    saveQuizSolution: async () => true,
    formatMetric: String,
    progressCache: new Map(),
    loadCourseProgress: () => {},
    batchRunning: true,
    delay: async () => {},
    token: 't',
    window: { location: { hash: '' } }
  };
  const processItemSync = new Function(...Object.keys(deps), `${appSource.slice(start, end)}\nreturn processItemSync;`)(...Object.values(deps));
  const button = { textContent: 'เริ่มทำ', classList: { toggle() {} } };
  const run = () => processItemSync(button, { course_id: 1, recid: '2', open_id: '3' }, { itemid: 4 }, {});
  return { run, calls, submitted, button };
}

test('a quiz without saved answers is submitted with the first choices while AI is off', async () => {
  const { run, calls, submitted } = setup({ score: () => 2 });
  assert.strictEqual(await run(), true);
  assert.deepStrictEqual(submitted.map((body) => body.ans.map((entry) => entry.ans)), [['a', 'a']]);
  assert.ok(submitted[0].delayMs >= 6000, 'the review time is requested');
  assert.ok(!calls.some((url) => url.includes('/solve/')), 'the AI solver is not called');
});

test('saved answers still come first', async () => {
  const { run, calls } = setup({ saved: { complete: true } });
  assert.strictEqual(await run(), true);
  assert.deepStrictEqual(calls, []);
});

test('with refinement on, answers are changed until the score is full', async () => {
  const { run, submitted } = setup({
    config: { aiEnabled: false, enableFallback: true },
    score: (body) => body.ans.filter((entry) => entry.ans === 'b').length
  });
  assert.strictEqual(await run(), true);
  assert.deepStrictEqual(submitted.at(-1).ans.map((entry) => entry.ans), ['b', 'b']);
});

test('without a score from e-ed nothing is submitted again', async () => {
  const { run, submitted } = setup({ config: { aiEnabled: false, enableFallback: true } });
  const result = await run();
  assert.strictEqual(submitted.length, 1);
  assert.strictEqual(result.needsReview, true);
});

test('a question listed twice is submitted once', async () => {
  const { run, submitted } = setup({ score: () => 2, entries: [...quiz, ...quiz] });
  await run();
  assert.deepStrictEqual(submitted[0].ans.map((entry) => entry.quizid), ['1', '2']);
});
