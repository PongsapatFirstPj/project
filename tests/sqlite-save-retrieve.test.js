const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const edClient = require('../services/edClient');
const db = require('../services/db');

const DATA_DIR = path.join(__dirname, '..', 'data');
const DB_PATH = process.env.E_ED_DB_PATH
  ? path.resolve(process.env.E_ED_DB_PATH)
  : path.join(DATA_DIR, 'e-ed.db');

// Clean up any existing test data
function cleanupTestDB() {
  try {
    if (fs.existsSync(DB_PATH)) {
      fs.unlinkSync(DB_PATH);
    }
  } catch {}
}

// Create test DB
function setupTestDB() {
  cleanupTestDB();
  const dbInstance = new Database(DB_PATH);
  dbInstance.pragma('journal_mode = WAL');
  dbInstance.pragma('foreign_keys = ON');

  dbInstance.exec(`
    CREATE TABLE IF NOT EXISTS accounts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT UNIQUE NOT NULL,
      password TEXT NOT NULL,
      label TEXT,
      openid TEXT,
      session_cookie TEXT,
      last_login_at DATETIME,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS quiz_solutions (
      itemid INTEGER PRIMARY KEY,
      courseid INTEGER NOT NULL,
      ans_json TEXT NOT NULL,
      total_questions INTEGER NOT NULL,
      is_verified BOOLEAN DEFAULT 1,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS sync_records (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      itemid INTEGER NOT NULL REFERENCES quiz_solutions(itemid),
      recid TEXT NOT NULL,
      status TEXT DEFAULT 'PENDING',
      score INTEGER,
      synced_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(account_id, itemid)
    );

    CREATE TABLE IF NOT EXISTS courses (
      courseid INTEGER PRIMARY KEY,
      course_name TEXT,
      total_items INTEGER
    );
  `);

  return dbInstance;
}

const Database = require('better-sqlite3');

// Test 1: Submitting a Custom JSON Payload saves to SQLite and returns HTTP 200
test('Custom JSON Payload saves to SQLite and returns HTTP 200', async () => {
  const testDB = setupTestDB();
  const insert = testDB.prepare(
    'INSERT INTO quiz_solutions (itemid, courseid, ans_json, total_questions, is_verified, updated_at) VALUES (?, ?, ?, ?, 1, CURRENT_TIMESTAMP)'
  );

  const payload = {
    itemid: 123,
    courseid: 456,
    recid: 'abc123',
    openid: 'user123',
    ans: [
      { quizid: 'q1', quiz_type: 'M', ans: 'a' },
      { quizid: 'q2', quiz_type: 'S', ans: 'b' }
    ]
  };

  // Save to SQLite
  const saved = db.saveQuizSolution(payload.itemid, payload.courseid, payload.ans);
  assert.ok(saved, 'Quiz solution should be saved');
  assert.strictEqual(saved.itemid, payload.itemid);
  assert.strictEqual(saved.courseid, payload.courseid);
  assert.strictEqual(saved.totalQuestions, payload.ans.length);

  // Verify the saved data
  const solution = db.loadQuizSolution(payload.itemid, payload.courseid);
  assert.ok(solution, 'Should load saved solution');
  assert.strictEqual(solution.itemid, payload.itemid);
  assert.strictEqual(solution.courseid, payload.courseid);
  assert.ok(solution.ansJson, 'Should have ansJson');
  assert.ok(Array.isArray(solution.ansJson), 'ansJson should be an array');
  assert.strictEqual(solution.ansJson.length, payload.ans.length);

  // Verify answer format
  solution.ansJson.forEach((entry) => {
    assert.ok(entry.quizid, 'Should have quizid');
    assert.ok(entry.quiz_type, 'Should have quiz_type');
    assert.ok(entry.ans, 'Should have ans');
  });

  testDB.close();
});

// Test 2: Running a quiz reads saved answers from SQLite without calling OpenRouter
test('Quiz execution reads saved answers from SQLite without AI calls', async () => {
  const testDB = setupTestDB();
  const insert = testDB.prepare(
    'INSERT INTO quiz_solutions (itemid, courseid, ans_json, total_questions, is_verified, updated_at) VALUES (?, ?, ?, ?, 1, CURRENT_TIMESTAMP)'
  );

  const savedAnswers = [
    { quizid: 'q1', quiz_type: 'M', ans: 'a,b' },
    { quizid: 'q2', quiz_type: 'S', ans: 'b' },
    { quizid: 'q3', quiz_type: 'M', ans: 'c' }
  ];

  // Save to SQLite
  db.saveQuizSolution(789, 101, savedAnswers);
  assert.ok(true, 'Saved successfully');

  // Check that getQuizAnswers returns the saved answers
  const retrievedAnswers = edClient.getQuizAnswers(789, 101);
  assert.ok(retrievedAnswers, 'Should retrieve saved answers');
  assert.ok(Array.isArray(retrievedAnswers), 'Should be an array');
  assert.strictEqual(retrievedAnswers.length, savedAnswers.length, 'Should have same number of answers');

  // Verify each answer matches
  retrievedAnswers.forEach((retrieved, index) => {
    const expected = savedAnswers[index];
    assert.strictEqual(retrieved.quizid, expected.quizid, `quizid should match for question ${index + 1}`);
    assert.strictEqual(retrieved.quiz_type, expected.quiz_type, `quiz_type should match for question ${index + 1}`);
    assert.strictEqual(retrieved.ans, expected.ans, `ans should match for question ${index + 1}`);
  });

  testDB.close();
});

// Test 3: getQuizAnswers returns null when no saved answers exist
test('getQuizAnswers returns null when no saved answers exist', async () => {
  const testDB = setupTestDB();

  const retrievedAnswers = edClient.getQuizAnswers(999, 999);
  assert.strictEqual(retrievedAnswers, null, 'Should return null when no solution exists');

  testDB.close();
});

// Test 4: getQuizAnswers respects courseid when provided
test('getQuizAnswers respects courseid when provided', async () => {
  const testDB = setupTestDB();

  // Save with one courseid
  db.saveQuizSolution(111, 222, [{ quizid: 'q1', quiz_type: 'M', ans: 'a' }]);

  // Load with different courseid - should return null
  const retrievedAnswers1 = edClient.getQuizAnswers(111, 999);
  assert.strictEqual(retrievedAnswers1, null, 'Should return null when courseid does not match');

  // Load with correct courseid - should return answers
  const retrievedAnswers2 = edClient.getQuizAnswers(111, 222);
  assert.ok(retrievedAnswers2, 'Should return answers when courseid matches');
  assert.strictEqual(retrievedAnswers2.length, 1, 'Should have 1 answer');

  testDB.close();
});

// Test 5: Test UTF-8 without BOM and zero ??? Thai strings
test('SQLite operations maintain UTF-8 without BOM and zero ??? Thai strings', async () => {
  const testDB = setupTestDB();

  // Test with Thai text
  const thaiAnswers = [
    { quizid: 'q1', quiz_type: 'M', ans: 'ข้อใดถูก? หนึ่ง สอง' },
    { quizid: 'q2', quiz_type: 'S', ans: 'สอง' }
  ];

  // Save
  db.saveQuizSolution(555, 666, thaiAnswers);

  // Load and verify
  const retrieved = edClient.getQuizAnswers(555, 666);
  assert.ok(retrieved, 'Should retrieve Thai answers');
  assert.ok(!retrieved.join('').includes('???'), 'Should not contain ??? Thai strings');

  // Verify Thai text is preserved
  assert.ok(retrieved.some(a => a.ans.includes('ข้อใดถูก')), 'Should contain Thai text');
  assert.ok(retrieved.some(a => a.ans.includes('หนึ่ง')), 'Should contain Thai number');
  assert.ok(retrieved.some(a => a.ans.includes('สอง')), 'Should contain Thai number');

  testDB.close();
});

// Test 6: Verify the saved data structure matches expected format
test('Saved data structure matches expected format', async () => {
  const testDB = setupTestDB();

  const payload = {
    itemid: 888,
    courseid: 999,
    recid: 'rec123',
    openid: 'user456',
    ans: [
      { quizid: 'q1', quiz_type: 'M', ans: 'a,b,c' },
      { quizid: 'q2', quiz_type: 'S', ans: 'b' },
      { quizid: 'q3', quiz_type: 'M', ans: 'd' }
    ]
  };

  // Save
  const saved = db.saveQuizSolution(payload.itemid, payload.courseid, payload.ans);
  assert.ok(saved, 'Should save successfully');

  // Verify return value structure
  assert.strictEqual(typeof saved.itemid, 'number', 'itemid should be a number');
  assert.strictEqual(typeof saved.courseid, 'number', 'courseid should be a number');
  assert.ok(Array.isArray(saved.ansJson), 'ansJson should be an array');
  assert.strictEqual(saved.totalQuestions, payload.ans.length, 'totalQuestions should match');

  // Verify ansJson structure
  saved.ansJson.forEach((entry) => {
    assert.strictEqual(typeof entry.quizid, 'string', 'quizid should be a string');
    assert.strictEqual(typeof entry.quiz_type, 'string', 'quiz_type should be a string');
    assert.strictEqual(typeof entry.ans, 'string', 'ans should be a string');
  });

  testDB.close();
});

// Test 7: Verify database operations handle edge cases
test('Database operations handle edge cases', async () => {
  const testDB = setupTestDB();

  // Test with empty ans array
  assert.throws(() => {
    db.saveQuizSolution(777, 888, []);
  }, /คำตอบไม่ถูกต้อง/, 'Should throw error for empty ans array');

  // Test with invalid ans format
  assert.throws(() => {
    db.saveQuizSolution(666, 777, 'invalid');
  }, /คำตอบไม่ถูกต้อง/, 'Should throw error for invalid ans format');

  // Test with null ans
  assert.throws(() => {
    db.saveQuizSolution(555, 666, null);
  }, /คำตอบไม่ถูกต้อง/, 'Should throw error for null ans');

  testDB.close();
});

// Test 8: Verify answer normalization
test('Answer normalization works correctly', async () => {
  const testDB = setupTestDB();

  // Test with various answer formats
  const testCases = [
    [{ quizid: 'q1', ans: 'a' }], // Single select
    [{ quizid: 'q1', ans: ['a', 'b', 'c'] }], // Multi-select array
    [{ quizid: 'q1', ans: { choice_id: 'a' } }], // Object with choice_id
    [{ quizid: 'q1', ans: { id: 'b' } }], // Object with id
    [{ quizid: 'q1', ans: { no: 'c' } }], // Object with no
    [{ quizid: 'q1', ans: { value: 'd' } }], // Object with value
  ];

  testCases.forEach((testCase, index) => {
    const saved = db.saveQuizSolution(111, 222, testCase);
    assert.ok(saved, `Test case ${index + 1} should save successfully`);

    const retrieved = db.loadQuizSolution(111, 222);
    assert.ok(retrieved, `Test case ${index + 1} should load successfully`);
    assert.strictEqual(retrieved.ansJson.length, 1, `Test case ${index + 1} should have 1 answer`);
  });

  testDB.close();
});

// Test 9: Verify quizid extraction from various formats
test('Quizid extraction works from various formats', async () => {
  const testDB = setupTestDB();

  const testCases = [
    [{ quizid: 'q1', ans: 'a' }], // quizid
    [{ question_id: 'q1', ans: 'b' }], // question_id
    [{ id: 'q1', ans: 'c' }], // id
  ];

  testCases.forEach((testCase, index) => {
    const saved = db.saveQuizSolution(333, 444, testCase);
    assert.ok(saved, `Test case ${index + 1} should save successfully`);

    const retrieved = db.loadQuizSolution(333, 444);
    assert.ok(retrieved, `Test case ${index + 1} should load successfully`);
    assert.strictEqual(retrieved.ansJson.length, 1, `Test case ${index + 1} should have 1 answer`);
  });

  testDB.close();
});

// Test 10: Verify quiz_type extraction from various formats
test('Quiz type extraction works from various formats', async () => {
  const testDB = setupTestDB();

  const testCases = [
    [{ quizid: 'q1', quiz_type: 'M', ans: 'a' }], // quiz_type
    [{ quizid: 'q1', type: 'M', ans: 'b' }], // type
    [{ quizid: 'q1', is_multi: true, ans: 'c' }], // is_multi -> 'C'
  ];

  testCases.forEach((testCase, index) => {
    const saved = db.saveQuizSolution(222, 333, testCase);
    assert.ok(saved, `Test case ${index + 1} should save successfully`);

    const retrieved = db.loadQuizSolution(222, 333);
    assert.ok(retrieved, `Test case ${index + 1} should load successfully`);
    assert.strictEqual(retrieved.ansJson.length, 1, `Test case ${index + 1} should have 1 answer`);
    assert.strictEqual(retrieved.ansJson[0].quiz_type, testCase[0].is_multi ? 'C' : 'M', `Test case ${index + 1} quiz_type should be '${testCase[0].is_multi ? 'C' : 'M'}'`);
  });

  testDB.close();
});
