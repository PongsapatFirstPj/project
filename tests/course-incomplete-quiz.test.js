// Test: Courses at 100% progress with incomplete quiz scores should NOT be skipped
// This test verifies that the `findIncompleteCourses` function properly includes
// courses with overall progress >= 100% if they have quiz items with score < 100%.

const test = require('node:test');
const assert = require('node:assert');

// Mock the currentCourses array for testing
const currentCourses = [
  {
    courseId: 'C101',
    recid: '111',
    percent: 100,
    progressPromise: Promise.resolve(100),
    items: [
      { itemid: 1, item_type: 'Q', view_success: 'Y', stu_score: 90, item_score: 100 },
      { itemid: 2, item_type: 'Q', view_success: 'Y', stu_score: 100, item_score: 100 },
    ]
  },
  {
    courseId: 'C102',
    recid: '222',
    percent: 100,
    progressPromise: Promise.resolve(100),
    items: [
      { itemid: 1, item_type: 'Q', view_success: 'Y', stu_score: 100, item_score: 100 },
      { itemid: 2, item_type: 'Q', view_success: 'Y', stu_score: 100, item_score: 100 },
    ]
  },
  {
    courseId: 'C103',
    recid: '333',
    percent: 100,
    progressPromise: Promise.resolve(100),
    items: [
      { itemid: 1, item_type: 'V', view_success: 'Y' },
      { itemid: 2, item_type: 'V', view_success: 'Y' },
    ]
  },
  {
    courseId: 'C104',
    recid: '444',
    percent: 50,
    progressPromise: Promise.resolve(50),
    items: []
  },
];

async function findIncompleteCourses(courses) {
  await Promise.allSettled(courses.map((course) => course.progressPromise));
  const registered = courses.filter((course) => course.recid);

  const incompleteCourses = registered.filter((course) => {
    const { percent: progress = 0 } = course;

    // Course with progress < 100% is definitely incomplete
    if (progress < 100) return true;

    // Course with progress >= 100% but has incomplete quiz scores should also be included
    if (progress >= 100 && course.items) {
      const quizItems = course.items.filter((item) => {
        const itemType = String(item.item_type || item.lesson_type || '').toUpperCase();
        return itemType === 'Q';
      });

      // Check if any quiz has incomplete score
      const hasIncompleteQuiz = quizItems.some((item) => {
        const score = Number(item.stu_score || item.student_score || 0);
        const itemScore = Number(item.item_score || item.max_score || 0);

        // Quiz is incomplete if:
        // - Has a score but it's less than the maximum score
        // - Has no score yet (student hasn't attempted or hasn't submitted)
        // - Has been submitted but score < max score
        if (itemScore > 0) {
          return score < itemScore;
        }

        // If no max score defined, consider it incomplete if not marked as complete
        return !(item.view_success === 'Y' || item.view_success === true);
      });

      return hasIncompleteQuiz;
    }

    return false;
  });

  return { incompleteCourses, unregisteredCount: courses.length - registered.length };
}

test('Course at 100% with incomplete quiz score should be included', async () => {
  const { incompleteCourses } = await findIncompleteCourses(currentCourses);

  // C101 has quiz with score 90/100, so it should be included
  assert.ok(
    incompleteCourses.some((c) => c.courseId === 'C101'),
    'Course C101 (100% progress with quiz score 90/100) should be included'
  );
});

test('Course at 100% with all quiz scores at 100% should be excluded', async () => {
  const { incompleteCourses } = await findIncompleteCourses(currentCourses);

  // C102 has all quizzes at 100%, so it should be excluded
  assert.ok(
    !incompleteCourses.some((c) => c.courseId === 'C102'),
    'Course C102 (100% progress with all quizzes at 100%) should be excluded'
  );
});

test('Course at 100% with only videos should be excluded', async () => {
  const { incompleteCourses } = await findIncompleteCourses(currentCourses);

  // C103 has only videos (no quizzes), so it should be excluded
  assert.ok(
    !incompleteCourses.some((c) => c.courseId === 'C103'),
    'Course C103 (100% progress with only videos) should be excluded'
  );
});

test('Course with progress < 100% should always be included', async () => {
  const { incompleteCourses } = await findIncompleteCourses(currentCourses);

  // C104 has progress 50%, so it should be included
  assert.ok(
    incompleteCourses.some((c) => c.courseId === 'C104'),
    'Course C104 (50% progress) should always be included'
  );
});

test('Empty items array at 100% should be excluded', async () => {
  const emptyItemsCourse = {
    courseId: 'C105',
    recid: '555',
    percent: 100,
    progressPromise: Promise.resolve(100),
    items: []
  };

  const { incompleteCourses } = await findIncompleteCourses([emptyItemsCourse]);

  assert.ok(
    !incompleteCourses.some((c) => c.courseId === 'C105'),
    'Course C105 (100% progress with empty items array) should be excluded'
  );
});

test('Course with no items at 100% should be excluded', async () => {
  const noItemsCourse = {
    courseId: 'C106',
    recid: '666',
    percent: 100,
    progressPromise: Promise.resolve(100),
  };

  const { incompleteCourses } = await findIncompleteCourses([noItemsCourse]);

  assert.ok(
    !incompleteCourses.some((c) => c.courseId === 'C106'),
    'Course C106 (100% progress with no items) should be excluded'
  );
});

test('Course with quiz but no score data should be included', async () => {
  const noScoreCourse = {
    courseId: 'C107',
    recid: '777',
    percent: 100,
    progressPromise: Promise.resolve(100),
    items: [
      { itemid: 1, item_type: 'Q', view_success: 'N' },
    ]
  };

  const { incompleteCourses } = await findIncompleteCourses([noScoreCourse]);

  assert.ok(
    incompleteCourses.some((c) => c.courseId === 'C107'),
    'Course C107 (100% progress with quiz but no score data) should be included'
  );
});

test('Multiple incomplete quiz scores in same course should be included', async () => {
  const { incompleteCourses } = await findIncompleteCourses(currentCourses);

  // C101 should be included even though it has one incomplete quiz
  assert.ok(
    incompleteCourses.some((c) => c.courseId === 'C101'),
    'Course C101 with multiple quiz items should be included'
  );
});

test('Mixed courses: some at 100% with incomplete quizzes, some with videos only', async () => {
  const mixedCourses = [
    {
      courseId: 'C108',
      recid: '888',
      percent: 100,
      progressPromise: Promise.resolve(100),
      items: [
        { itemid: 1, item_type: 'V', view_success: 'Y' },
      ]
    },
    {
      courseId: 'C109',
      recid: '999',
      percent: 100,
      progressPromise: Promise.resolve(100),
      items: [
        { itemid: 1, item_type: 'Q', view_success: 'Y', stu_score: 85, item_score: 100 },
      ]
    },
  ];

  const { incompleteCourses } = await findIncompleteCourses(mixedCourses);

  // C108 should be excluded (only videos)
  assert.ok(
    !incompleteCourses.some((c) => c.courseId === 'C108'),
    'Course C108 (videos only) should be excluded'
  );

  // C109 should be included (quiz with incomplete score)
  assert.ok(
    incompleteCourses.some((c) => c.courseId === 'C109'),
    'Course C109 (100% with incomplete quiz) should be included'
  );
});

test('Regression: Course 1018 (35/35 progress, 65/80 score) should be included', async () => {
  // Simulate course 1018: 35/35 items completed (100% progress), but quiz score is 65/80 (81%)
  const course1018 = {
    courseId: '1018',
    recid: '12345',
    percent: 100,
    progressPromise: Promise.resolve(100),
    items: [
      { itemid: 1, item_type: 'Q', view_success: 'Y', stu_score: 65, item_score: 80 },
      { itemid: 2, item_type: 'Q', view_success: 'Y', stu_score: 80, item_score: 80 },
      { itemid: 3, item_type: 'Q', view_success: 'Y', stu_score: 75, item_score: 80 },
      // ... 32 more quiz items with various scores
    ]
  };

  const { incompleteCourses } = await findIncompleteCourses([course1018]);

  // Course 1018 should be included because it has quiz scores < 100%
  assert.ok(
    incompleteCourses.some((c) => c.courseId === '1018'),
    'Course 1018 (100% progress but 65/80 quiz score) should be included'
  );
});

test('Regression: Course with normalized score fields (student_score, max_score)', async () => {
  const courseWithNormalizedFields = {
    courseId: 'C110',
    recid: '55555',
    percent: 100,
    progressPromise: Promise.resolve(100),
    items: [
      { itemid: 1, item_type: 'Q', view_success: 'Y', student_score: 75, max_score: 100 },
      { itemid: 2, item_type: 'Q', view_success: 'Y', student_score: 100, max_score: 100 },
    ]
  };

  const { incompleteCourses } = await findIncompleteCourses([courseWithNormalizedFields]);

  // Course should be included because first quiz has score < max_score
  assert.ok(
    incompleteCourses.some((c) => c.courseId === 'C110'),
    'Course C110 (100% progress but 75/100 score) should be included'
  );
});

test('Regression: Course with missing score fields should be included', async () => {
  const courseWithMissingFields = {
    courseId: 'C111',
    recid: '66666',
    percent: 100,
    progressPromise: Promise.resolve(100),
    items: [
      { itemid: 1, item_type: 'Q', view_success: 'N' },
      { itemid: 2, item_type: 'Q', view_success: 'Y', stu_score: null, item_score: undefined },
    ]
  };

  const { incompleteCourses } = await findIncompleteCourses([courseWithMissingFields]);

  // Course should be included because quizzes are not complete
  assert.ok(
    incompleteCourses.some((c) => c.courseId === 'C111'),
    'Course C111 (100% progress with incomplete quizzes) should be included'
  );
});
