const loginScreen = document.querySelector('#login-screen');
const coursesScreen = document.querySelector('#courses-screen');
const activityScreen = document.querySelector('#activity-screen');
const loginForm = document.querySelector('#login-form');
const loginButton = document.querySelector('#login-button');
const loginMessage = document.querySelector('#login-message');
const coursesContent = document.querySelector('#courses-content');
const courseScreen = document.querySelector('#course-screen');
const courseItemsContent = document.querySelector('#course-items-content');
const previewModal = document.querySelector('#preview-modal');
const previewModalContent = document.querySelector('#preview-modal-content');
const previewModalEndpoint = document.querySelector('#preview-modal-endpoint');
const previewModalToken = document.querySelector('#preview-modal-token');
const customPayloadModal = document.querySelector('#custom-payload-modal');
const customPayloadInput = document.querySelector('#custom-payload-input');
const customPayloadResponse = document.querySelector('#custom-payload-response');
const customPayloadSubmit = document.querySelector('#custom-payload-submit');
const learnerGreeting = document.querySelector('#learner-greeting');
const runAllCourseButton = document.querySelector('#run-all-course-btn');
const stopAllCourseButton = document.querySelector('#stop-all-course-btn');
const courseBatchStatus = document.querySelector('#course-batch-status');
const runAllCoursesButton = document.querySelector('#run-all-courses-btn');
const runParallelCoursesButton = document.querySelector('#run-parallel-courses-btn');
const runSelectedButton = document.querySelector('#run-selected-courses');
const skipCurrentCourseButton = document.querySelector('#skip-current-course-btn');
const stopAllCoursesButton = document.querySelector('#stop-all-courses-btn');
const activityStopButton = document.querySelector('#activity-stop-job-btn');
const allCoursesBatchStatus = document.querySelector('#all-courses-batch-status');
const accountsModal = document.querySelector('#accounts-modal');
const accountsList = document.querySelector('#saved-accounts-list');
const accountsMessage = document.querySelector('#accounts-message');
const accountSingleForm = document.querySelector('#account-single-form');
const accountBulkForm = document.querySelector('#account-bulk-form');
let previewReturnFocus = null;
const AUTH_KEY = 'e-ed.auth';
let savedAuth = null;
try {
  const storedAuth = JSON.parse(sessionStorage.getItem(AUTH_KEY) || 'null');
  if (storedAuth && typeof storedAuth.username === 'string' && typeof storedAuth.token === 'string') savedAuth = storedAuth;
} catch {}
let currentCourses = [];
let activeCourse = null;
let batchRunning = false;
let batchAbortRequested = false;
let allCoursesAbortRequested = false;
const progressCache = new Map();
const QUIZ_SOLUTIONS_KEY = 'e-ed.quizSolutions';

// === Batch course ordering and skip helpers (self-contained) ===
// "รันทุกวิชาตามลำดับ" runs standard courses first and defers English /
// >60-item courses to the end. The skip flag aborts only the currently
// active course (Phase 1 loop or Phase 2 task) without cancelling the batch.
// A "card" is a course object, or anything carrying one as courseData.
let skipCurrentCourse = false;
let currentBatchCard = null;
const skippedBatchCards = new Set();

function getCourseTitleText(courseData) {
  const course = courseData || {};
  return [course.subject_th, course.name_th, course.name, course.subject_en, course.name_en, course.title]
    .filter((value) => value != null && value !== '')
    .join(' ');
}

// The progress request already made for a course, if any.
function getCourseProgress(courseId, recid) {
  return progressCache.get(`${courseId}:${recid}`) || null;
}

function getCourseItemCount(card) {
  const course = (card && card.courseData) || card || {};
  const direct = [
    course.item_count, course.total_items, course.total_item_count, course.item_total,
    course.items_count, course.lesson_count, course.total_lessons, course.quiz_count,
    course.total_quizzes, course.num_items, course.count,
  ].map((value) => Number(value)).find((value) => Number.isFinite(value) && value > 0);
  if (direct != null) return direct;
  if (Array.isArray(course.items)) return course.items.length;
  if (Array.isArray(course.lessons)) return course.lessons.length;
  if (Array.isArray(course.quizzes)) return course.quizzes.length;
  return 0;
}

function isDeferredBatchCourse(card) {
  const course = (card && card.courseData) || card || {};
  return /อังกฤษ|English/i.test(getCourseTitleText(course)) || getCourseItemCount(card) > 60;
}

function partitionBatchCourses(cards) {
  const standardCourses = [];
  const deferredCourses = [];
  for (const card of cards || []) {
    (isDeferredBatchCourse(card) ? deferredCourses : standardCourses).push(card);
  }
  return { standardCourses, deferredCourses, orderedCourses: [...standardCourses, ...deferredCourses] };
}

function setCurrentBatchCard(card) {
  currentBatchCard = card || null;
  skipCurrentCourse = false; // Reset skip flag for the new card
}

function clearCurrentBatchCard(card) {
  if (!card || currentBatchCard === card) currentBatchCard = null;
}

function requestSkipCurrentCourse() {
  if (currentBatchCard) skippedBatchCards.add(currentBatchCard);
  skipCurrentCourse = true;
}

function wasBatchCourseSkipped(card) {
  return !!card && skippedBatchCards.has(card);
}

function isBatchCourseCancelled(card, batchAborted = false) {
  return !!batchAborted
    || wasBatchCourseSkipped(card)
    || (!!skipCurrentCourse && currentBatchCard === card);
}

function resetBatchSkipState() {
  // skipCurrentCourse is reset together with the remembered courses.
  skipCurrentCourse = false;
  currentBatchCard = null;
  skippedBatchCards.clear();
}

// === Global Quiz Rate Gate (Prevent HTTP 403) ===
// Spaces quiz submissions 2500-3000ms apart across all courses. Each caller
// reserves the next slot before waiting, so parallel courses cannot share one.
class GlobalQuizRateGate {
  constructor(minSpacingMs = 2500, maxSpacingMs = 3000) {
    this.minSpacingMs = minSpacingMs;
    this.maxSpacingMs = maxSpacingMs;
    this.lastQuizTime = 0;
  }

  async waitForQuizTurn() {
    const spacing = this.minSpacingMs + Math.random() * (this.maxSpacingMs - this.minSpacingMs);
    const now = Date.now();
    const turn = Math.max(now, this.lastQuizTime + spacing);
    this.lastQuizTime = turn;
    if (turn > now) await new Promise((resolve) => setTimeout(resolve, turn - now));
  }

  async sendQuizAnswer(submit) {
    await this.waitForQuizTurn();
    return submit();
  }
}

const globalQuizRateGate = new GlobalQuizRateGate();

// === Cross-Course Parallel Video Execution ===
// High-concurrency worker pool for parallel video processing across courses.
// Max 8 workers with 1,500-2,500ms staggered launches to avoid burst rate limits.
class VideoWorkerPool {
  constructor(maxWorkers = 8) {
    this.maxWorkers = maxWorkers;
    this.queue = [];
    this.active = new Map();
    this.completed = 0;
    this.failed = 0;
  }

  async add(task) {
    return new Promise((resolve, reject) => {
      this.queue.push({ task, resolve, reject });
      this.process();
    });
  }

  async process() {
    while (this.active.size < this.maxWorkers && this.queue.length > 0) {
      if (allCoursesAbortRequested) {
        // Drain queued tasks as Cancelled so their add() promises settle;
        // otherwise Promise.allSettled in Phase 2 would hang after a stop.
        while (this.queue.length > 0) {
          const queued = this.queue.shift();
          queued.reject(new Error('Cancelled'));
        }
        break;
      }
      const { task, resolve, reject } = this.queue.shift();
      const workerId = `worker-${Date.now()}-${Math.random()}`;
      this.active.set(workerId, task);
      // Stagger start by 1,500-2,500ms to avoid burst rate limit triggers (8 workers launch over 12-20s)
      const staggerMs = 1500 + Math.floor(Math.random() * 1001);
      await delay(staggerMs);
      task.execute()
        .then((result) => {
          this.completed++;
          resolve(result);
        })
        .catch((error) => {
          this.failed++;
          reject(error);
        })
        .finally(() => {
          this.active.delete(workerId);
          this.process();
        });
    }
  }

  getStatus() {
    return {
      active: this.active.size,
      queued: this.queue.length,
      maxWorkers: this.maxWorkers,
      completed: this.completed,
      failed: this.failed
    };
  }

  clear() {
    this.queue = [];
    this.active.clear();
    this.completed = 0;
    this.failed = 0;
  }
}

/**
 * GlobalStepQueue enforces a minimum gap between consecutive /step heartbeat
 * requests across ALL active workers. Workers still sleep their own random
 * 20–30s stride locally, but every outbound /step network call is routed
 * through this serial pacer so upstream sees ≤ 1 request per 1,500ms,
 * staying below Laravel's per-minute throttle without losing concurrency.
 */
class GlobalStepQueue {
  constructor(minGapMs = 1500) {
    this.minGapMs = minGapMs;
    this.lastStepAt = 0;
    this.activeStepCount = 0;
  }

  /** Reserves the next free slot, then waits for it. */
  async acquire() {
    const now = Date.now();
    const turn = Math.max(now, this.lastStepAt + this.minGapMs);
    this.lastStepAt = turn;
    this.activeStepCount++;
    if (turn > now) await new Promise((resolve) => setTimeout(resolve, turn - now));
  }

  release() {
    this.activeStepCount = Math.max(0, this.activeStepCount - 1);
  }

  getStatus() {
    return {
      minGapMs: this.minGapMs,
      lastStepAt: this.lastStepAt,
      activeSteps: this.activeStepCount
    };
  }
}

/** Global singleton instance shared by all VideoWorkerPool workers. */
const globalStepQueue = new GlobalStepQueue(1500);

function getQuizSolutionFromLocalStorage(itemid) {
  try {
    const all = JSON.parse(localStorage.getItem(QUIZ_SOLUTIONS_KEY) || '{}');
    return all[String(itemid)] || null;
  } catch { return null; }
}

function backupQuizSolutionToLocalStorage(itemid, ansJson, courseid) {
  try {
    const existing = JSON.parse(localStorage.getItem(QUIZ_SOLUTIONS_KEY) || '{}');
    existing[String(itemid)] = { ansJson, courseid, savedAt: Date.now() };
    localStorage.setItem(QUIZ_SOLUTIONS_KEY, JSON.stringify(existing));
  } catch {}
}

let username = savedAuth?.username || '';
let token = savedAuth?.token || '';

// === Portal helpers (self-contained) ===
// Account snapshots, course filtering, adaptive pacing, the needs-review queue
// and the resumable run queue. No DOM here; storage is passed in.
function readJson(storage, key, fallback) {
  try { return JSON.parse(storage.getItem(key)) ?? fallback; } catch { return fallback; }
}

function writeJson(storage, key, value) {
  try { storage.setItem(key, JSON.stringify(value)); } catch {}
}

// A course counts as finished at 100%; the average covers registered courses only.
function summarizeCourses(courses) {
  const percents = courses.filter((course) => course.recid).map((course) => Number(course.percent) || 0);
  return {
    completed: percents.filter((percent) => percent >= 100).length,
    total: courses.length,
    percent: percents.length ? Math.round(percents.reduce((sum, percent) => sum + percent, 0) / percents.length) : 0
  };
}

function buildAccountSnapshot({ username, fullName, courses, lastError, previous, now = Date.now() }) {
  const summary = summarizeCourses(courses);
  // A failed course load is over once courses load; a failed run is remembered.
  const error = lastError ?? (previous?.loadError ? '' : previous?.lastError ?? '');
  const status = error ? 'Error' : !summary.total ? 'ยังไม่เช็ก' : summary.completed === summary.total ? 'เสร็จ' : 'ค้าง';
  return { username, fullName: fullName || previous?.fullName || '', ...summary, status, lastError: error, updatedAt: now };
}

function courseBucket(course) {
  if (!course.recid) return 'unregistered';
  return (Number(course.percent) || 0) >= 100 ? 'done' : 'incomplete';
}

function courseMatchesFilter(course, query, filter) {
  if (filter !== 'all' && courseBucket(course) !== filter) return false;
  const needle = String(query || '').trim().toLowerCase();
  if (!needle) return true;
  return [course.module_code, course.code, course.course_code, course.subject_th, course.name_th, course.name,
    course.subject_en, course.name_en].some((value) => String(value ?? '').toLowerCase().includes(needle));
}

// 429 and 403 raise the cooldown a level; a run of successes lowers it again.
// boost is a floor used by the slower retry of the needs-review queue.
function createAdaptivePace({ maxLevel = 4, step = 0.5, recoverAfter = 8, onChange = () => {} } = {}) {
  let level = 0;
  let streak = 0;
  let boost = 1;
  return {
    level: () => level,
    factor: () => Math.max(boost, 1 + step * level),
    setBoost(value) {
      boost = value;
      onChange('boost');
    },
    record(status) {
      if (status === 429 || status === 403) {
        streak = 0;
        if (level >= maxLevel) return;
        level++;
        onChange('up', status);
      } else if (status >= 200 && status < 300 && level > 0 && ++streak >= recoverAfter) {
        streak = 0;
        level--;
        onChange('down', status);
      }
    },
    reset() {
      level = 0;
      streak = 0;
      onChange('reset');
    }
  };
}

function isSameReviewItem(entry, username, courseId, itemId) {
  return entry.username === username && entry.courseId === courseId && entry.itemId === itemId;
}

function upsertReview(queue, item) {
  const previous = queue.find((entry) => isSameReviewItem(entry, item.username, item.courseId, item.itemId));
  return [...queue.filter((entry) => entry !== previous), { ...item, attempts: (previous?.attempts || 0) + 1 }];
}

function removeReview(queue, username, courseId, itemId) {
  return queue.filter((entry) => !isSameReviewItem(entry, username, courseId, itemId));
}

function reviewsFor(queue, username) {
  return queue.filter((entry) => entry.username === username);
}

function createRunQueue({ username, mode, videoTarget, courseIds, now = Date.now() }) {
  return { username, mode, videoTarget, courseIds, completedIds: [], failedCount: 0, updatedAt: now };
}

function markRunCourseDone(state, courseId, now = Date.now()) {
  if (state.completedIds.includes(courseId)) return state;
  return { ...state, completedIds: [...state.completedIds, courseId], updatedAt: now };
}

function remainingRunIds(state) {
  return state.courseIds.filter((id) => !state.completedIds.includes(id));
}

// A 403 is either a lesson-order lock (waiting will not help) or e-ed asking
// for a slower pace. Unrecognised ones count as pace.
function classify403(message) {
  return /บทก่อนหน้า|บทเรียนก่อนหน้า|เนื้อหาก่อนหน้า|ต้องเรียน|ต้องผ่าน|ต้องดู|60\s*%|previous\s+(lesson|chapter|item|topic)|prerequisite|unlock|locked/i
    .test(String(message || '')) ? 'prerequisite' : 'rate';
}

function progressCardData(course, progress, profile = {}) {
  const known = (value) => value != null && value !== '' && Number.isFinite(Number(value));
  const count = (done, total) => (known(done) && known(total) ? `${Number(done)}/${Number(total)}` : '—');
  const percent = (value) => (known(value) ? `${Math.round(Number(value))}%` : '—');
  const pick = (...values) => String(values.find((value) => value != null && value !== '') ?? '');
  return {
    code: pick(course.module_code, course.code, course.course_code),
    title: pick(course.subject_th, course.name_th, course.name, course.subject_en),
    year: pick(course.year, course.academic_year, profile.year, 2569),
    term: pick(course.term, course.semester, profile.term, 2),
    topics: count(progress.topic_success, progress.topic_total),
    topicPercent: percent(progress.learn_percent),
    score: count(progress.score_student, progress.score_total),
    scorePercent: percent(progress.score_percent)
  };
}

function progressCardFileName(code, courseId) {
  const safe = String(code || courseId).replace(/[\\/:*?"<>|\s]+/g, '-').replace(/^-+|-+$/g, '');
  return `${safe || courseId}_progress.png`;
}
// === End portal helpers ===

// === Request guard (self-contained) ===
// Every request made with an e-ed token goes through here. After a 401 nothing
// more is sent until reset(), and 403s are classified before they slow us down.
function createRequestGuard({ fetch, pace, onExpired = () => {}, onForbidden = () => {} }) {
  let expired = false;
  const expire = () => {
    if (expired) return;
    expired = true;
    onExpired();
  };
  // status and message of an answer from e-ed, direct or through a job.
  const note = (status, message) => {
    if (status === 401 || status === 419) return expire();
    if (status !== 403) return pace.record(status);
    const kind = classify403(message);
    onForbidden(kind, String(message || ''));
    if (kind === 'rate') pace.record(403);
  };
  const apiFetch = async (url, options) => {
    if (expired) {
      const error = new Error('เซสชันหมดอายุ (401)');
      error.status = 401;
      error.cancelled = true;
      throw error;
    }
    const response = await fetch(url, options);
    if (response.status === 401 || response.status === 419) expire();
    return response;
  };
  const pacedFetch = async (url, options) => {
    const response = await apiFetch(url, options);
    const body = response.status === 403 ? await response.clone().json().catch(() => ({})) : {};
    note(response.status, body.error || body.message);
    return response;
  };
  return { apiFetch, pacedFetch, note, expired: () => expired, reset: () => { expired = false; } };
}
// === End request guard ===

const SNAPSHOTS_KEY = 'e-ed.accountSnapshots';
const REVIEW_QUEUE_KEY = 'e-ed.reviewQueue';
const RUN_QUEUE_KEY = 'e-ed.runQueue';
const PACE_KEY = 'e-ed.pace';
const RETRY_PACE_FACTOR = 1.75;

// === Adaptive pacing ===
// The two inputs are the baseline and are never rewritten; the cooldown only
// scales the delays used at run time.
const requestIntervalInput = document.getElementById('request-interval-seconds');
const reviewPaceInput = document.getElementById('review-delay-seconds');

const adaptivePace = createAdaptivePace({
  onChange: (change, status) => {
    applyPace();
    if (change === 'up') {
      liveActivityMonitor.logActivity('warning', '', '', `e-ed ตอบ ${status} ชะลอจังหวะเป็น Cooldown Lv.${adaptivePace.level()} (${paceSummary()})`);
    } else if (change === 'down') {
      liveActivityMonitor.logActivity('success', '', '', adaptivePace.level()
        ? `คำขอสำเร็จต่อเนื่อง ลดเหลือ Cooldown Lv.${adaptivePace.level()} (${paceSummary()})`
        : `กลับสู่จังหวะปกติ (${paceSummary()})`);
    }
  }
});

function baseRequestInterval() {
  const value = requestIntervalInput.value === '' ? NaN : Number(requestIntervalInput.value);
  return Number.isFinite(value) ? Math.min(60, Math.max(0, value)) : 1.2;
}

function baseReviewPace() {
  const value = Number(reviewPaceInput.value);
  return value > 0 ? Math.min(30, Math.max(1, value)) : 3;
}

function effectiveRequestInterval() {
  return Math.min(60, Math.round(baseRequestInterval() * adaptivePace.factor() * 10) / 10);
}

function paced(ms) {
  return Math.round(ms * adaptivePace.factor());
}

function paceSummary() {
  const review = Math.round(baseReviewPace() * adaptivePace.factor() * 10) / 10;
  return `คำขอทุก ${effectiveRequestInterval()} วินาที · ทบทวน ${review} วินาที/ข้อ`;
}

function applyPace() {
  globalStepQueue.minGapMs = paced(1500);
  globalQuizRateGate.minSpacingMs = paced(2500);
  globalQuizRateGate.maxSpacingMs = paced(3000);
  document.getElementById('activity-pace').textContent = `จังหวะปัจจุบัน: ${paceSummary()}`;
  const badge = document.getElementById('activity-cooldown');
  badge.hidden = adaptivePace.level() === 0;
  badge.textContent = `Cooldown Lv.${adaptivePace.level()}`;
}

const PREREQUISITE_LABEL = 'ต้องเรียนบทก่อนหน้าก่อน';

const requestGuard = createRequestGuard({
  fetch: (url, options) => fetch(url, options),
  pace: adaptivePace,
  onExpired: () => handleSessionExpired(),
  onForbidden: (kind, message) => {
    liveActivityMonitor.logActivity('warning', '', '', kind === 'prerequisite'
      ? `403: ${PREREQUISITE_LABEL} (ล็อกตามลำดับบทเรียน ไม่เพิ่ม Cooldown) ${message}`.trim()
      : `403: e-ed ให้ชะลอจังหวะ (เพิ่ม Cooldown) ${message}`.trim());
  }
});
const { apiFetch, pacedFetch } = requestGuard;

function quizHeaders() {
  return {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
    'X-Request-Interval-Seconds': String(effectiveRequestInterval())
  };
}

{
  const stored = readJson(localStorage, PACE_KEY, {});
  if (stored.interval != null) requestIntervalInput.value = stored.interval;
  if (stored.review != null) reviewPaceInput.value = stored.review;
  [requestIntervalInput, reviewPaceInput].forEach((input) => input.addEventListener('input', () => {
    writeJson(localStorage, PACE_KEY, { interval: requestIntervalInput.value, review: reviewPaceInput.value });
    applyPace();
  }));
}

// === Live Activity Monitor ===
const ACTIVITY_STATUS_CLASS = {
  'กำลังทำ': 'active',
  'รอคิว': 'queued',
  'เสร็จสิ้น': 'success',
  'หยุดแล้ว': 'queued',
  'ข้าม/ผิดพลาด': 'error',
  'กำลังรอ Retry': 'retrying'
};

const liveActivityMonitor = {
  activeCourses: new Map(), // courseId -> course activity data
  logEntries: [],
  maxLogEntries: 200,
  logFilter: 'all',

  init() {
    document.getElementById('courses-tab').addEventListener('click', () => showView('courses'));
    document.getElementById('activity-tab').addEventListener('click', () => showView('activity'));
    document.getElementById('activity-log-clear').addEventListener('click', () => this.clearLog());
    const filterButtons = [...document.querySelectorAll('.activity-filter-button')];
    const selectFilter = (selected) => {
      this.logFilter = selected.dataset.filter;
      filterButtons.forEach((button) => {
        button.classList.toggle('active', button === selected);
        button.setAttribute('aria-pressed', String(button === selected));
      });
      this.renderLogFeed();
    };
    filterButtons.forEach((button) => {
      button.setAttribute('aria-pressed', String(button.classList.contains('active')));
      button.addEventListener('click', () => selectFilter(button));
    });
  },

  // level: info | success | warning | error
  logActivity(level, courseId, lessonTitle, message) {
    const courseName = this.activeCourses.get(String(courseId))?.courseName || '';
    const entry = { timestamp: new Date(), level, courseId, courseName, lessonTitle, message };
    this.logEntries.push(entry);
    const trimmed = this.logEntries.length > this.maxLogEntries;
    if (trimmed) this.logEntries = this.logEntries.slice(-this.maxLogEntries);
    if (this.logFilter !== 'all' && this.logFilter !== level) return;
    if (trimmed) this.renderLogFeed();
    else this.appendLogEntry(entry);
  },

  appendLogEntry(entry) {
    const feed = document.getElementById('activity-log-feed');
    // Follow the newest entry only while the reader is already at the bottom.
    const following = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 40;
    feed.querySelector('.activity-log-placeholder')?.remove();
    const row = document.createElement('div');
    row.className = `activity-log-entry ${entry.level}`;
    const time = document.createElement('time');
    time.className = 'activity-log-time';
    time.textContent = entry.timestamp.toTimeString().split(' ')[0];
    const message = document.createElement('div');
    message.className = 'activity-log-message';
    const source = [entry.courseName, entry.lessonTitle].filter(Boolean).join(' / ');
    if (source) {
      const label = document.createElement('strong');
      label.textContent = source;
      message.append(label);
    }
    message.append(document.createTextNode(entry.message));
    row.append(time, message);
    feed.append(row);
    if (following) feed.scrollTop = feed.scrollHeight;
  },

  renderLogFeed() {
    const feed = document.getElementById('activity-log-feed');
    const entries = this.logEntries.filter((entry) => this.logFilter === 'all' || entry.level === this.logFilter);
    feed.replaceChildren();
    if (!entries.length) {
      this.showPlaceholder(feed, this.logEntries.length ? 'ไม่มีกิจกรรมที่ตรงกับการกรอง' : 'ยังไม่มีกิจกรรมในการทำงานสด');
      return;
    }
    entries.forEach((entry) => this.appendLogEntry(entry));
    feed.scrollTop = feed.scrollHeight;
  },

  clearLog() {
    this.logEntries = [];
    const feed = document.getElementById('activity-log-feed');
    feed.replaceChildren();
    this.showPlaceholder(feed, 'ล้าง Log แล้ว');
  },

  showPlaceholder(container, text) {
    const placeholder = document.createElement('div');
    placeholder.className = 'activity-log-placeholder';
    placeholder.textContent = text;
    container.append(placeholder);
  },

  getCourseStatus(courseId) {
    return this.activeCourses.get(String(courseId)) || null;
  },

  updateCourseActivity(courseId, patch) {
    const key = String(courseId);
    const course = this.activeCourses.get(key) || {
      courseId: key, courseName: '', status: 'รอคิว', currentLesson: '', itemType: '',
      progress: 0, completedLessons: 0, errorCount: 0
    };
    this.activeCourses.set(key, Object.assign(course, patch));
    this.render();
  },

  resetCourses() {
    this.activeCourses.clear();
    this.render();
  },

  render() {
    this.updateKPIs();
    if (!activityScreen.hidden) this.renderActivityMonitor();
  },

  updateKPIs() {
    const courses = [...this.activeCourses.values()];
    const sum = (key) => courses.reduce((total, course) => total + course[key], 0);
    const countStatus = (...statuses) => courses.filter((course) => statuses.includes(course.status)).length;
    document.getElementById('activity-kpi-active').textContent = countStatus('กำลังทำ');
    document.getElementById('activity-kpi-completed').textContent = sum('completedLessons');
    document.getElementById('activity-kpi-pending').textContent = countStatus('กำลังทำ', 'รอคิว', 'กำลังรอ Retry');
    document.getElementById('activity-kpi-errors').textContent = sum('errorCount');
  },

  renderActivityMonitor() {
    const container = document.getElementById('activity-courses');
    container.replaceChildren();
    if (!this.activeCourses.size) {
      this.showPlaceholder(container, 'ยังไม่มีวิชาที่กำลังทำหรือรอคิว เริ่มได้จากแท็บรายวิชาของฉัน');
      return;
    }
    const add = (parent, tag, className, text) => {
      const element = document.createElement(tag);
      element.className = className;
      if (text != null) element.textContent = text;
      parent.append(element);
      return element;
    };
    for (const course of this.activeCourses.values()) {
      const card = add(container, 'article', 'activity-course-card');
      const header = add(card, 'div', 'activity-course-header');
      add(header, 'h3', 'activity-course-code', course.courseName || course.courseId);
      add(header, 'span', `activity-course-status ${ACTIVITY_STATUS_CLASS[course.status] || ''}`.trim(), course.status);
      const lesson = [course.itemType, course.currentLesson].filter(Boolean).join(': ');
      if (lesson) add(card, 'p', 'activity-course-lesson-title', lesson);
      const track = add(card, 'div', 'progress-track');
      track.setAttribute('role', 'progressbar');
      track.setAttribute('aria-label', `ความคืบหน้า ${course.courseName || course.courseId}`);
      track.setAttribute('aria-valuemin', '0');
      track.setAttribute('aria-valuemax', '100');
      track.setAttribute('aria-valuenow', String(course.progress));
      add(track, 'span', 'progress-bar').style.width = `${course.progress}%`;
      add(card, 'p', 'activity-course-progress-text', `ทำแล้ว ${course.progress}% ของรายการในวิชา`);
    }
  }
};

// The course page and the course list share the first tab.
function showView(view) {
  const onActivity = view === 'activity';
  const onCourse = !onActivity && history.state?.view === 'course' && activeCourse;
  loginScreen.hidden = true;
  activityScreen.hidden = !onActivity;
  courseScreen.hidden = !onCourse;
  coursesScreen.hidden = onActivity || Boolean(onCourse);
  document.getElementById('courses-tab').setAttribute('aria-selected', String(!onActivity));
  document.getElementById('activity-tab').setAttribute('aria-selected', String(onActivity));
  if (onActivity) liveActivityMonitor.renderActivityMonitor();
}

liveActivityMonitor.init();
applyPace();

function closePreviewModal() {
  previewModal.hidden = true;
  previewModal.setAttribute('aria-hidden', 'true');
  previewModalEndpoint.value = '';
  previewModalToken.value = '';
  previewModalContent.textContent = '';
  previewReturnFocus?.focus();
}

document.querySelector('#preview-modal-close').addEventListener('click', closePreviewModal);
document.querySelector('#preview-modal-close-btn').addEventListener('click', closePreviewModal);
previewModal.addEventListener('click', (event) => {
  if (event.target === previewModal) closePreviewModal();
});
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !previewModal.hidden) closePreviewModal();
  if (event.key === 'Escape' && !customPayloadModal.hidden) closeCustomPayloadModal();
});
function closeCustomPayloadModal() {
  customPayloadModal.hidden = true;
  customPayloadModal.setAttribute('aria-hidden', 'true');
  document.querySelector('#custom-payload-open').focus();
}

document.querySelector('#custom-payload-open').addEventListener('click', () => {
  customPayloadResponse.textContent = '';
  customPayloadModal.hidden = false;
  customPayloadModal.setAttribute('aria-hidden', 'false');
  customPayloadInput.focus();
});
document.querySelector('#custom-payload-close').addEventListener('click', closeCustomPayloadModal);
document.querySelector('#custom-payload-close-btn').addEventListener('click', closeCustomPayloadModal);
customPayloadModal.addEventListener('click', (event) => {
  if (event.target === customPayloadModal) closeCustomPayloadModal();
});
customPayloadSubmit.addEventListener('click', async () => {
  let parsed;
  try {
    parsed = JSON.parse(customPayloadInput.value);
  } catch (error) {
    customPayloadResponse.textContent = `JSON parse error: ${error.message}`;
    return;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    customPayloadResponse.textContent = 'JSON body must be an object.';
    return;
  }

  const isHeartbeat = parsed.lessonid !== undefined && parsed.lessonid !== null;
  let endpoint = '/api/heartbeat';
  let useSaveEndpoint = false;
  
  if (!isHeartbeat) {
    const itemId = Number(parsed.itemid);
    if (!Number.isInteger(itemId) || itemId <= 0) {
      customPayloadResponse.textContent = 'itemid must be a positive number.';
      return;
    }
    
    // Check if this looks like a quiz solution payload
    if (parsed.recid && parsed.openid && parsed.courseid && parsed.ans) {
      endpoint = `/api/sync/save-solution/${encodeURIComponent(itemId)}`;
      useSaveEndpoint = true;
    } else {
      endpoint = `/api/sync/batch/${encodeURIComponent(itemId)}`;
    }
  }

  customPayloadSubmit.disabled = true;
  customPayloadSubmit.textContent = useSaveEndpoint ? 'กำลังบันทึกคำตอบ...' : 'กำลังยิง API...';
  customPayloadResponse.textContent = useSaveEndpoint ? 'กำลังส่งคำขอเพื่อบันทึก...' : 'กำลังส่งคำขอ…';
  try {
    const response = await apiFetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(parsed)
    });
    const raw = await response.text();
    let data;
    try { data = raw ? JSON.parse(raw) : null; } catch { data = raw; }
    
    if (useSaveEndpoint && response.ok && data?.saved) {
      // Success - show saved confirmation
      customPayloadResponse.textContent = `HTTP ${response.status}\nบันทึกคำตอบสำเร็จ!\n\n${typeof data === 'string' ? data : JSON.stringify(data, null, 4)}`;
      
      // Refresh course data to show the saved answers
      if (parsed.courseid && parsed.recid) {
        progressCache.delete(`${parsed.courseid}:${parsed.recid}`);
        await Promise.all([
          loadCourseProgress(parsed.courseid, parsed.recid),
          loadCourseItems(parsed.courseid, parsed.recid)
        ]);
      }
    } else {
      // Original behavior for non-save endpoints
      customPayloadResponse.textContent = `HTTP ${response.status}\n${typeof data === 'string' ? data : JSON.stringify(data, null, 4)}`;

      if (response.ok && parsed.courseid && parsed.recid) {
        progressCache.delete(`${parsed.courseid}:${parsed.recid}`);
        await Promise.all([
          loadCourseProgress(parsed.courseid, parsed.recid),
          loadCourseItems(parsed.courseid, parsed.recid)
        ]);
      }
    }
  } catch (error) {
    customPayloadResponse.textContent = error.message || 'ส่งคำขอไม่สำเร็จ';
  } finally {
    customPayloadSubmit.disabled = false;
    customPayloadSubmit.textContent = 'ส่ง Payload';
  }
});
previewModal.addEventListener('click', async (event) => {
  const copyButton = event.target.closest('.inspector-copy');
  if (!copyButton) return;
  const field = document.getElementById(copyButton.dataset.copyTarget);
  const text = field.value ?? field.textContent;
  try {
    await navigator.clipboard.writeText(text);
    copyButton.textContent = 'Copied';
  } catch {
    copyButton.textContent = 'Copy failed';
  }
});

async function inspectQuizPayload(button, course, itemData) {
  const itemId = String(itemData.itemid || itemData.item_id);
  previewReturnFocus = button;
  previewModalEndpoint.value = 'กำลังโหลดข้อมูล…';
  previewModalToken.value = token;
  previewModalContent.textContent = 'กำลังโหลดข้อมูล…';
  previewModal.querySelectorAll('.inspector-copy').forEach((copyButton) => { copyButton.textContent = 'Copy'; });
  previewModal.hidden = false;
  previewModal.setAttribute('aria-hidden', 'false');
  document.querySelector('#preview-modal-close').focus();

  try {
    const response = await apiFetch(`/api/sync/inspect/${encodeURIComponent(itemId)}`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'โหลดข้อมูลแบบทดสอบไม่สำเร็จ');

    previewModalEndpoint.value = data.endpointUrl || '';
    const quizData = data.quizData;
    const items = Array.isArray(quizData) ? quizData : [quizData?.quiz, quizData?.data?.quiz, quizData?.item?.quiz, quizData?.questions, quizData?.data]
      .find(Array.isArray);
    if (!items) throw new Error('ไม่พบโครงสร้างรายการคำถามใน API response');

    const recid = Number(course.recid);
    const numericItemId = Number(itemId);
    const courseId = Number(course.course_id ?? course.id ?? items[0]?.courseid);
    if (![recid, numericItemId, courseId].every(Number.isFinite)) {
      throw new Error('ไม่พบ recid, itemid หรือ courseid ที่เป็นตัวเลข');
    }
    const openid = String(course.open_id || course.openid || '');
    previewModalContent.textContent = `recid = ${recid}\nitemid = ${numericItemId}\n"openid": ${JSON.stringify(openid)},\n${JSON.stringify(items, null, 4)}`;
  } catch (error) {
    previewModalContent.textContent = error.message || 'โหลดข้อมูลไม่สำเร็จ';
  }
}

loginForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  loginMessage.hidden = true;
  loginButton.disabled = true;
  loginButton.querySelector('span:first-child').textContent = 'กำลังเข้าสู่ระบบ…';

  try {
    const response = await fetch('/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: loginForm.elements.username.value.trim(),
        password: loginForm.elements.password.value
      })
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'เข้าสู่ระบบไม่สำเร็จ กรุณาลองอีกครั้ง');
    loginForm.elements.password.value = '';
    activateSession(result);
  } catch (error) {
    loginMessage.textContent = error.message || 'เชื่อมต่อไม่สำเร็จ กรุณาลองอีกครั้ง';
    loginMessage.hidden = false;
  } finally {
    loginButton.disabled = false;
    loginButton.querySelector('span:first-child').textContent = 'เข้าสู่ระบบ';
  }
});

function logout() {
  if (batchRunning) requestStopAll();
  try { sessionStorage.removeItem(AUTH_KEY); } catch {}
  username = '';
  token = '';
  currentCourses = [];
  activeCourse = null;
  progressCache.clear();
  renderReviewQueue();
  renderResumeBanner();
  coursesScreen.hidden = true;
  courseScreen.hidden = true;
  activityScreen.hidden = true;
  loginScreen.hidden = false;
  loginMessage.hidden = true;
  history.replaceState({ view: 'login' }, '', window.location.pathname);
  loginForm.elements.username.focus();
}

document.querySelector('#logout-button').addEventListener('click', logout);
document.querySelector('#course-logout-button').addEventListener('click', logout);

document.querySelector('#course-back').addEventListener('click', () => {
  if (history.state?.view === 'course') history.back();
  else showView('courses');
});

window.addEventListener('popstate', () => {
  if (!token) return;
  if (history.state?.view === 'course') {
    const course = currentCourses.find((item) => String(item.course_id || item.id) === String(history.state.courseId));
    if (course) openCourse(course, false);
  } else showView('courses');
});

// === Account snapshots ===
let learnerFullName = '';
// year and term as the course response reports them.
let learnerProfile = {};

function loadSnapshots() {
  return readJson(localStorage, SNAPSHOTS_KEY, {});
}

// Stores how far the signed-in account is. lastError: undefined keeps the previous one.
async function refreshAccountSnapshot({ lastError } = {}) {
  const owner = username;
  const courses = currentCourses;
  if (!owner || !courses.length) return;
  await Promise.all(courses.filter((course) => course.recid).map((course) => fetchProgress(getCourseId(course), course.recid)
    .then((data) => {
      const percent = Number(data.learn_percent);
      if (Number.isFinite(percent)) course.percent = Math.max(0, Math.min(100, percent));
    })
    .catch(() => {})));
  if (username !== owner) return;
  const all = loadSnapshots();
  all[owner] = buildAccountSnapshot({ username: owner, fullName: learnerFullName, courses, lastError, previous: all[owner] });
  writeJson(localStorage, SNAPSHOTS_KEY, all);
  if (!accountsModal.hidden) renderAccountsOverview();
}

function recordAccountError(message) {
  if (!username) return;
  const all = loadSnapshots();
  const previous = all[username] || { username, fullName: '', completed: 0, total: 0, percent: 0 };
  all[username] = { ...previous, status: 'Error', lastError: message, loadError: true, updatedAt: Date.now() };
  writeJson(localStorage, SNAPSHOTS_KEY, all);
}

function removeAccountSnapshot(owner) {
  const all = loadSnapshots();
  delete all[owner];
  writeJson(localStorage, SNAPSHOTS_KEY, all);
}

let savedAccounts = [];
const SNAPSHOT_BADGE = { 'เสร็จ': 'done', 'ค้าง': 'pending', 'Error': 'error' };

function renderAccountsOverview() {
  const container = document.getElementById('accounts-overview');
  if (!savedAccounts.length) {
    container.textContent = 'ยังไม่มีบัญชีที่บันทึกไว้';
    return;
  }
  const snapshots = loadSnapshots();
  const table = document.createElement('table');
  const head = table.createTHead().insertRow();
  for (const title of ['ชื่อ / รหัสนักศึกษา', 'วิชาที่ทำแล้ว', 'เปอร์เซ็นต์รวม', 'สถานะล่าสุด', 'การทำงาน']) {
    const cell = document.createElement('th');
    cell.scope = 'col';
    cell.textContent = title;
    head.append(cell);
  }
  const body = table.createTBody();
  for (const account of savedAccounts) {
    const snapshot = snapshots[account.username];
    const row = body.insertRow();
    row.dataset.accountId = account.id;
    const name = row.insertCell();
    name.textContent = snapshot?.fullName || account.label || account.username;
    const id = document.createElement('small');
    id.textContent = account.username;
    name.append(id);
    row.insertCell().textContent = snapshot?.total ? `${snapshot.completed}/${snapshot.total}` : '—';
    row.insertCell().textContent = snapshot?.total ? `${snapshot.percent}%` : '—';
    const statusCell = row.insertCell();
    const badge = document.createElement('span');
    const status = snapshot?.status || 'ยังไม่เช็ก';
    badge.className = `status-badge ${SNAPSHOT_BADGE[status] || ''}`.trim();
    badge.textContent = status;
    statusCell.append(badge);
    const note = document.createElement('small');
    note.textContent = [snapshot?.lastError, snapshot?.updatedAt && new Date(snapshot.updatedAt).toLocaleString('th-TH')]
      .filter(Boolean).join(' · ');
    statusCell.append(note);
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'button button-quiet';
    button.dataset.switchRun = account.id;
    button.textContent = 'สลับบัญชี + รันต่อ';
    row.insertCell().append(button);
  }
  container.replaceChildren(table);
}

// Signs in to a saved account and ticks its unfinished courses. Starting the
// run stays with the user: submissions cannot be undone.
async function switchAndContinue(button) {
  const account = savedAccounts.find((entry) => String(entry.id) === button.dataset.switchRun);
  if (!account) return;
  showAccountsMessage('');
  button.disabled = true;
  try {
    if (batchRunning || runningItems > 0) throw new Error('มีงานกำลังทำอยู่ หยุดหรือรอให้เสร็จก่อนสลับบัญชี');
    if (account.username !== username || !currentCourses.length) {
      button.textContent = 'กำลังเข้าสู่ระบบ…';
      const response = await fetch(`/api/accounts/${encodeURIComponent(account.id)}/login`, { method: 'POST' });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || 'เข้าสู่ระบบไม่สำเร็จ');
      closeAccountsModal();
      await activateSession(result);
    } else {
      closeAccountsModal();
      showView('courses');
    }
    await Promise.allSettled(currentCourses.map((course) => course.progressPromise));
    const targets = currentCourses.filter((course) => courseBucket(course) === 'incomplete');
    selectedCourses.clear();
    targets.forEach((course) => selectedCourses.add(getCourseId(course)));
    document.getElementById('course-search').value = '';
    setCourseFilter(targets.length ? 'incomplete' : 'all');
    syncCourseSelection();
    showCoursesNotice(targets.length
      ? `เลือกวิชาที่ยังไม่เสร็จ ${targets.length} วิชาแล้ว กด "รันวิชาที่เลือก" เพื่อทำต่อ`
      : 'ไม่มีวิชาที่ลงทะเบียนแล้วและยังไม่เสร็จ');
  } catch (error) {
    showAccountsMessage(error.message || 'ดำเนินการไม่สำเร็จ');
    button.disabled = false;
    button.textContent = 'สลับบัญชี + รันต่อ';
  }
}

document.getElementById('accounts-overview').addEventListener('click', (event) => {
  const button = event.target.closest('[data-switch-run]');
  if (button) switchAndContinue(button);
});

// === Saved accounts dashboard ===
function closeAccountsModal() {
  accountsModal.hidden = true;
  accountsModal.setAttribute('aria-hidden', 'true');
  document.querySelector('#manage-accounts-open').focus();
}

function showAccountsMessage(message) {
  accountsMessage.textContent = message;
  accountsMessage.hidden = !message;
}

async function loadAccounts() {
  accountsList.textContent = 'กำลังโหลดบัญชี…';
  try {
    const response = await fetch(`/api/accounts?${new URLSearchParams({ activeUsername: username })}`);
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'โหลดบัญชีไม่สำเร็จ');
    renderSavedAccounts(data.accounts || []);
  } catch (error) {
    accountsList.textContent = '';
    showAccountsMessage(error.message || 'โหลดบัญชีไม่สำเร็จ');
  }
}

function renderSavedAccounts(accounts) {
  savedAccounts = accounts;
  renderAccountsOverview();
  accountsList.replaceChildren();
  if (!accounts.length) {
    accountsList.textContent = 'ยังไม่มีบัญชีที่บันทึกไว้';
    return;
  }
  for (const account of accounts) {
    const card = document.createElement('article');
    card.className = 'saved-account-card';
    card.dataset.accountId = account.id;
    const heading = document.createElement('div');
    heading.className = 'saved-account-heading';
    const label = document.createElement('strong');
    label.textContent = account.label || account.username;
    heading.append(label);
    if (account.active) {
      const badge = document.createElement('span');
      badge.className = 'saved-account-badge';
      badge.textContent = 'กำลังใช้งานอยู่';
      heading.append(badge);
    }
    const metadata = document.createElement('p');
    metadata.className = 'saved-account-meta';
    const lastActive = account.lastActiveAt ? new Date(account.lastActiveAt).toLocaleString('th-TH') : 'ยังไม่เคยเข้าใช้';
    metadata.textContent = `ผู้ใช้: ${account.username}\nรหัสผ่าน: ${account.maskedPassword || '••••••'}\nใช้ล่าสุด: ${lastActive}`;
    const actions = document.createElement('div');
    actions.className = 'saved-account-actions';
    const login = document.createElement('button');
    login.type = 'button';
    login.className = 'button button-primary';
    login.dataset.accountAction = 'login';
    login.textContent = 'เข้าใช้งานทันที';
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'button button-quiet';
    remove.dataset.accountAction = 'delete';
    remove.textContent = 'ลบ';
    remove.setAttribute('aria-label', `ลบ ${label.textContent}`);
    const error = document.createElement('p');
    error.className = 'saved-account-error';
    error.setAttribute('role', 'alert');
    error.hidden = true;
    actions.append(login, remove);
    card.append(heading, metadata, actions, error);
    accountsList.append(card);
  }
}

async function saveAccounts(payload, form) {
  const submitButton = form.querySelector('[type="submit"]');
  submitButton.disabled = true;
  showAccountsMessage('');
  try {
    const response = await fetch('/api/accounts/bulk', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...payload, activeUsername: username })
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'บันทึกบัญชีไม่สำเร็จ');
    form.reset();
    renderSavedAccounts(data.accounts || []);
    showAccountsMessage(`เพิ่มแล้ว ${data.added} บัญชี อัปเดต ${data.updated} บัญชี`);
  } catch (error) {
    showAccountsMessage(error.message || 'บันทึกบัญชีไม่สำเร็จ');
  } finally {
    submitButton.disabled = false;
  }
}

document.querySelector('#manage-accounts-open').addEventListener('click', () => {
  showAccountsMessage('');
  accountsModal.hidden = false;
  accountsModal.setAttribute('aria-hidden', 'false');
  document.querySelector('#accounts-modal-close').focus();
  loadAccounts();
});
document.querySelector('#accounts-modal-close').addEventListener('click', closeAccountsModal);
document.querySelector('#accounts-modal-close-btn').addEventListener('click', closeAccountsModal);
accountsModal.addEventListener('click', (event) => {
  if (event.target === accountsModal) closeAccountsModal();
});
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !accountsModal.hidden) closeAccountsModal();
});
accountSingleForm.addEventListener('submit', (event) => {
  event.preventDefault();
  saveAccounts({
    label: accountSingleForm.elements.label.value,
    username: accountSingleForm.elements.username.value,
    password: accountSingleForm.elements.password.value
  }, accountSingleForm);
});
accountBulkForm.addEventListener('submit', (event) => {
  event.preventDefault();
  saveAccounts({ bulkText: document.querySelector('#accounts-bulk-input').value }, accountBulkForm);
});

accountsList.addEventListener('click', async (event) => {
  const button = event.target.closest('[data-account-action]');
  if (!button) return;
  const card = button.closest('.saved-account-card');
  const accountUrl = `/api/accounts/${encodeURIComponent(card.dataset.accountId)}`;
  const label = button.textContent;
  const error = card.querySelector('.saved-account-error');
  error.hidden = true;
  if (button.dataset.accountAction === 'delete'
    && !window.confirm(`ลบบัญชี ${card.querySelector('strong').textContent} ออกจากรายการที่บันทึกไว้?`)) return;
  button.disabled = true;
  try {
    if (button.dataset.accountAction === 'delete') {
      const response = await fetch(accountUrl, { method: 'DELETE' });
      if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        throw new Error(data.error || 'ลบบัญชีไม่สำเร็จ');
      }
      const removed = savedAccounts.find((entry) => String(entry.id) === card.dataset.accountId);
      if (removed) removeAccountSnapshot(removed.username);
      await loadAccounts();
      return;
    }
    // Running items send with the signed-in token, so it must not change under them.
    if (batchRunning || runningItems > 0) throw new Error('มีงานกำลังทำอยู่ หยุดหรือรอให้เสร็จก่อนสลับบัญชี');
    button.textContent = 'กำลังเข้าสู่ระบบ…';
    const response = await fetch(`${accountUrl}/login`, { method: 'POST' });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'เข้าสู่ระบบไม่สำเร็จ');
    closeAccountsModal();
    activateSession(result);
  } catch (requestError) {
    error.textContent = requestError.message || 'ดำเนินการไม่สำเร็จ';
    error.hidden = false;
  } finally {
    button.disabled = false;
    button.textContent = label;
  }
});

function activateSession(result) {
  if (!result?.username || !result?.token) throw new Error('รูปแบบข้อมูลเข้าสู่ระบบไม่ถูกต้อง');
  username = result.username;
  token = result.token;
  currentCourses = [];
  activeCourse = null;
  selectedCourses.clear();
  progressCache.clear();
  liveActivityMonitor.resetCourses();
  try { sessionStorage.setItem(AUTH_KEY, JSON.stringify({ username, token })); } catch {}
  history.replaceState({ view: 'courses' }, '', '#courses');
  adaptivePace.reset();
  requestGuard.reset();
  renderSessionBanner();
  learnerFullName = '';
  learnerProfile = {};
  renderReviewQueue();
  showView('courses');
  return loadCourses();
}

// === Course selection ===
const selectedCourses = new Set();

function getCourseId(course) {
  return String(course?.course_id ?? course?.id ?? '');
}

function getCourseLabel(course) {
  return course.subject_th || course.name_th || course.name || course.module_code || course.code || `วิชา ${getCourseId(course)}`;
}

function syncCourseSelection() {
  document.querySelectorAll('.course-checkbox').forEach((checkbox) => {
    checkbox.checked = selectedCourses.has(checkbox.dataset.courseId);
  });
  document.getElementById('selected-courses-count').textContent = selectedCourses.size;
}

let courseFilter = 'all';

function isCourseVisible(course) {
  return courseMatchesFilter(course, document.getElementById('course-search').value, courseFilter);
}

function applyCourseFilter() {
  const cards = [...coursesContent.querySelectorAll('.course-card')];
  let shown = 0;
  cards.forEach((card) => {
    const course = currentCourses.find((candidate) => getCourseId(candidate) === card.dataset.courseId);
    card.hidden = Boolean(course) && !isCourseVisible(course);
    if (!card.hidden) shown++;
  });
  document.querySelectorAll('#course-filter button').forEach((button) => {
    const bucket = button.dataset.courseFilter;
    button.querySelector('span').textContent = bucket === 'all'
      ? currentCourses.length
      : currentCourses.filter((course) => courseBucket(course) === bucket).length;
  });
  document.getElementById('course-match-count').textContent = cards.length ? `แสดง ${shown} จาก ${cards.length} วิชา` : '';
  document.getElementById('course-empty').hidden = !cards.length || shown > 0;
}

function setCourseFilter(filter) {
  courseFilter = filter;
  document.querySelectorAll('#course-filter button').forEach((button) => {
    button.setAttribute('aria-pressed', String(button.dataset.courseFilter === filter));
  });
  applyCourseFilter();
}

document.getElementById('course-search').addEventListener('input', applyCourseFilter);
document.getElementById('course-filter').addEventListener('click', (event) => {
  const button = event.target.closest('[data-course-filter]');
  if (button) setCourseFilter(button.dataset.courseFilter);
});

// Only the registered courses currently shown; earlier ticks stay.
function selectAllCourses() {
  currentCourses.forEach((course) => {
    if (getCourseId(course) && course.recid && isCourseVisible(course)) selectedCourses.add(getCourseId(course));
  });
  syncCourseSelection();
}

function clearCourseSelection() {
  selectedCourses.clear();
  syncCourseSelection();
}

function runSelectedCourses() {
  if (!selectedCourses.size) {
    showCoursesNotice('ยังไม่ได้เลือกวิชา ติ๊กเลือกอย่างน้อย 1 วิชาก่อน');
    return;
  }
  return runParallelCourses([...selectedCourses]);
}

// Clips stop at this share of their length.
function getVideoTargetPercent() {
  return Number(document.getElementById('video-target-percent').value) || 100;
}

function renderLearnerGreeting(fullName) {
  learnerGreeting.textContent = `สวัสดี คุณ${fullName || username}`;
}

async function registerCourseForUser(course) {
  const openId = String(course.open_id || course.openid || '').trim();
  if (!openId) throw new Error('ไม่พบ open_id ของรายวิชา');
  const response = await pacedFetch(`/api/courses/${encodeURIComponent(getCourseId(course))}/register`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ open_id: openId })
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || 'ลงทะเบียนไม่สำเร็จ');
  if (!data?.recid) throw new Error(data?.message || 'ลงทะเบียนสำเร็จแต่ไม่พบ recid ในผลตอบกลับ');
  course.recid = data.recid;
}

// === Progress card (.png) ===
const HTML2CANVAS_URL = 'https://cdnjs.cloudflare.com/ajax/libs/html2canvas/1.4.1/html2canvas.min.js';
const HTML2CANVAS_HASH = 'sha384-ZZ1pncU3bQe8y31yfZdMFdSpttDoPmOZg2wguVK9almUodir1PghgT0eY7Mrty8H';
const DEFAULT_AVATAR = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96" viewBox="0 0 96 96"><rect width="96" height="96" fill="#cfd8e3"/><circle cx="48" cy="38" r="18" fill="#fff"/><path d="M14 96c2-24 18-34 34-34s32 10 34 34z" fill="#fff"/></svg>');
const shotModal = document.getElementById('shot-modal');
let html2canvasPromise = null;
let shotReturnFocus = null;

// Loaded on first use; a failed load is retried next time.
function loadHtml2canvas() {
  if (window.html2canvas) return Promise.resolve(window.html2canvas);
  html2canvasPromise ||= new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = HTML2CANVAS_URL;
    script.integrity = HTML2CANVAS_HASH;
    script.crossOrigin = 'anonymous';
    script.onload = () => resolve(window.html2canvas);
    script.onerror = () => {
      html2canvasPromise = null;
      script.remove();
      reject(new Error('โหลดตัวสร้างรูปไม่สำเร็จ ตรวจสอบอินเทอร์เน็ตแล้วลองใหม่'));
    };
    document.head.append(script);
  });
  return html2canvasPromise;
}

// True once the picture is really there; decode() also settles for broken ones.
async function imageReady(image) {
  await image.decode().catch(() => {});
  return image.complete && image.naturalWidth > 0;
}

// The photo cropped to a square, or null. html2canvas has no object-fit, so this
// does what object-fit: cover; object-position: center 20% would.
async function loadAvatar(userId) {
  try {
    const response = await fetch(`/api/proxy-avatar/${encodeURIComponent(userId)}`);
    if (!response.ok) return null;
    const url = URL.createObjectURL(await response.blob());
    try {
      const photo = new Image();
      photo.src = url;
      if (!await imageReady(photo)) return null;
      const side = Math.min(photo.naturalWidth, photo.naturalHeight);
      const canvas = document.createElement('canvas');
      canvas.width = side;
      canvas.height = side;
      canvas.getContext('2d').drawImage(photo, (photo.naturalWidth - side) / 2, (photo.naturalHeight - side) * 0.2, side, side, 0, 0, side, side);
      return canvas.toDataURL('image/png');
    } finally {
      URL.revokeObjectURL(url);
    }
  } catch {
    return null;
  }
}

async function downloadProgressCard(course, button) {
  if (requestGuard.expired()) return renderSessionBanner();
  const label = button.textContent;
  button.disabled = true;
  button.textContent = 'กำลังสร้างรูป…';
  try {
    const courseId = getCourseId(course);
    progressCache.delete(`${courseId}:${course.recid}`);
    const [progress, html2canvas, avatar] = await Promise.all([
      fetchProgress(courseId, course.recid),
      loadHtml2canvas(),
      loadAvatar(username)
    ]);
    const data = progressCardData(course, progress, learnerProfile);
    const card = document.getElementById('progress-shot');
    card.querySelectorAll('[data-shot]').forEach((field) => { field.textContent = data[field.dataset.shot]; });
    const photo = card.querySelector('.shot-avatar');
    photo.src = avatar || DEFAULT_AVATAR;
    if (!await imageReady(photo)) photo.src = DEFAULT_AVATAR;
    await Promise.all(['400', '500', '600', '700'].map((weight) => document.fonts.load(`${weight} 16px Prompt`, 'ก0')));
    await Promise.all([...card.querySelectorAll('img')].map(imageReady));
    const canvas = await html2canvas(card, { scale: 3, useCORS: true, backgroundColor: '#eef1f5', logging: false });
    showProgressCard(canvas.toDataURL('image/png'), progressCardFileName(data.code, courseId), button);
  } catch (error) {
    showCoursesNotice(`${getCourseLabel(course)}: ${error.message || 'สร้างรูปไม่สำเร็จ'}`);
  } finally {
    button.disabled = false;
    button.textContent = label;
  }
}

// Downloads at once, and keeps a preview for browsers that block downloads.
function showProgressCard(url, fileName, returnFocus) {
  const link = document.getElementById('shot-save');
  link.href = url;
  link.download = fileName;
  document.getElementById('shot-preview').src = url;
  shotReturnFocus = returnFocus;
  shotModal.hidden = false;
  shotModal.setAttribute('aria-hidden', 'false');
  link.click();
  document.getElementById('shot-close').focus();
}

function closeShotModal() {
  shotModal.hidden = true;
  shotModal.setAttribute('aria-hidden', 'true');
  shotReturnFocus?.focus();
}

document.getElementById('shot-close').addEventListener('click', closeShotModal);
shotModal.addEventListener('click', (event) => {
  if (event.target === shotModal) closeShotModal();
});
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !shotModal.hidden) closeShotModal();
});

function showState(message, { error = false, retry = false } = {}) {
  const box = document.createElement('div');
  box.className = `state-box${error ? ' state-error' : ''}`;
  const text = document.createElement('p');
  text.textContent = message;
  box.append(text);
  if (retry) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'button button-quiet';
    button.textContent = 'ลองอีกครั้ง';
    button.addEventListener('click', loadCourses);
    box.append(button);
  }
  coursesContent.replaceChildren(box);
}

function courseEntries(data) {
  if (Array.isArray(data)) return data;
  if (data && typeof data === 'object') {
    for (const value of Object.values(data)) {
      if (Array.isArray(value)) return value;
    }
    return [data];
  }
  return [];
}

function renderCourses(data) {
  const courses = courseEntries(data);
  currentCourses = courses;
  if (!courses.length) {
    showState('ไม่พบรายวิชาในภาคเรียนนี้');
    return;
  }

  const list = document.createElement('div');
  list.className = 'course-list';
  courses.forEach((course, index) => {
    const card = document.createElement('article');
    card.className = 'course-card';
    card.dataset.courseId = getCourseId(course);
    const value = (...keys) => keys.map((key) => course?.[key]).find((item) => item != null && item !== '');
    const hero = document.createElement('div');
    hero.className = 'course-hero';
    const courseId = value('course_id', 'id');
    const recid = value('recid');
    const action = document.createElement(courseId && recid ? 'a' : 'button');
    action.className = 'course-action';
    action.textContent = recid || !courseId ? 'เข้าทำ' : 'ลงทะเบียน';
    if (courseId && recid) {
      action.href = `#course/${encodeURIComponent(courseId)}`;
      action.addEventListener('click', (event) => {
        event.preventDefault();
        openCourse(course);
      });
    } else if (courseId) {
      action.addEventListener('click', async () => {
        action.disabled = true;
        action.textContent = 'กำลังลงทะเบียน…';
        try {
          await registerCourseForUser(course);
          renderCourses(currentCourses);
        } catch (error) {
          action.disabled = false;
          action.textContent = 'ลองลงทะเบียนอีกครั้ง';
          action.title = error.message;
          showCoursesNotice(`${getCourseLabel(course)}: ${error.message}`);
        }
      });
    } else {
      action.disabled = true;
    }
    action.setAttribute('aria-label', `${action.textContent} ${value('subject_th', 'name_th', 'name') || 'รายวิชา'}`);
    hero.append(action);
    if (courseId && recid) {
      const download = document.createElement('button');
      download.type = 'button';
      download.className = 'course-download';
      download.textContent = 'ดาวน์โหลดรูป';
      download.addEventListener('click', () => downloadProgressCard(course, download));
      hero.append(download);
    }

    const checkboxLabel = document.createElement('label');
    checkboxLabel.className = 'course-checkbox-wrapper';
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.className = 'course-checkbox';
    checkbox.dataset.courseId = getCourseId(course);
    checkbox.setAttribute('aria-label', `เลือก ${getCourseLabel(course)}`);
    checkbox.addEventListener('change', () => {
      if (checkbox.checked) selectedCourses.add(checkbox.dataset.courseId);
      else selectedCourses.delete(checkbox.dataset.courseId);
      syncCourseSelection();
    });
    checkboxLabel.append(checkbox, document.createTextNode('เลือกวิชานี้'));

    const details = document.createElement('div');
    details.className = 'course-details';
    const code = document.createElement('h2');
    code.className = 'course-code';
    code.textContent = value('module_code', 'code', 'course_code') || `วิชาที่ ${String(index + 1).padStart(2, '0')}`;
    details.append(code);

    const addLine = (icon, text, className = '') => {
      if (!text) return;
      const line = document.createElement('p');
      line.className = `course-line ${className}`.trim();
      const symbol = document.createElement('span');
      symbol.className = 'course-line-icon';
      symbol.setAttribute('aria-hidden', 'true');
      symbol.textContent = icon;
      const content = document.createElement('span');
      content.textContent = text;
      line.append(symbol, content);
      details.append(line);
    };
    addLine('▤', value('subject_th', 'name_th', 'name'), 'course-title-th');
    addLine('▤', value('subject_en', 'name_en'), 'course-title-en');

    const start = value('start_date_th', 'start_date_en', 'start_date');
    const end = value('end_date_th', 'end_date_en', 'end_date');
    if (start || end) {
      const dates = document.createElement('p');
      dates.className = 'course-dates';
      dates.textContent = `▦  ${start || '—'}  ถึง  ${end || '—'}`;
      details.append(dates);
    }
    const progress = document.createElement('div');
    progress.className = 'course-progress';
    const progressHeading = document.createElement('div');
    progressHeading.className = 'course-progress-heading';
    const progressLabel = document.createElement('span');
    progressLabel.textContent = 'ความคืบหน้า';
    const progressValue = document.createElement('strong');
    progressValue.textContent = recid ? 'กำลังโหลด…' : 'ยังไม่มีข้อมูล';
    progressHeading.append(progressLabel, progressValue);
    const progressTrack = document.createElement('div');
    progressTrack.className = 'progress-track';
    progressTrack.setAttribute('role', 'progressbar');
    progressTrack.setAttribute('aria-label', `ความคืบหน้า ${value('subject_th', 'name_th', 'name') || 'รายวิชา'}`);
    progressTrack.setAttribute('aria-valuemin', '0');
    progressTrack.setAttribute('aria-valuemax', '100');
    const progressBar = document.createElement('span');
    progressBar.className = 'progress-bar';
    progressTrack.append(progressBar);
    progress.append(progressHeading, progressTrack);
    details.append(progress);
    card.append(checkboxLabel, hero, details);
    list.append(card);
    if (courseId && recid) {
      course.progressPromise = loadProgress(course, progressValue, progressTrack, progressBar)
        .then((percent) => {
          course.percent = percent;
          applyCourseFilter();
        });
    }
  });
  coursesContent.replaceChildren(list);
  syncCourseSelection();
  applyCourseFilter();
}

async function loadProgress(course, value, track, bar) {
  const { courseId, recid } = course;
  try {
    const progressData = await fetchProgress(courseId, recid);
    const percent = Number(progressData.learn_percent);
    if (!Number.isFinite(percent)) throw new Error('ไม่พบข้อมูลเปอร์เซ็นต์');
    const display = Math.max(0, Math.min(100, percent));
    value.textContent = `${Math.round(display)}%`;
    bar.style.width = `${display}%`;
    track.setAttribute('aria-valuenow', String(Math.round(display)));

    // Load course items to check for incomplete quiz scores
    try {
      const itemsData = await fetchCourseItems(courseId, recid);
      const items = itemEntries(itemsData);
      if (items && items.length) {
        course.items = items;
      }
    } catch (error) {
      console.warn(`Failed to load items for course ${courseId}:`, error);
      // If item loading fails, continue without items
      // This is acceptable - we'll just not check quiz scores
    }

    return display;
  } catch {
    value.textContent = 'โหลดไม่สำเร็จ';
    track.hidden = true;
  }
}

async function fetchProgress(courseId, recid) {
  const key = `${courseId}:${recid}`;
  if (!progressCache.has(key)) {
    const query = new URLSearchParams({ recid });
    const request = pacedFetch(`/api/courses/${encodeURIComponent(courseId)}/progress?${query}`, {
      headers: { Authorization: `Bearer ${token}` }
    }).then(async (response) => {
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'โหลดความก้าวหน้าไม่สำเร็จ');
      return data;
    });
    progressCache.set(key, request);
  }
  try {
    return await progressCache.get(key);
  } catch (error) {
    progressCache.delete(key);
    throw error;
  }
}

function formatMetric(value) {
  const number = value == null || value === '' ? NaN : Number(value);
  return Number.isFinite(number) ? number.toLocaleString('th-TH', { maximumFractionDigits: 1 }) : '—';
}

function makeProgressCard({ title, icon, count, countLabel, percent, percentLabel }) {
  const card = document.createElement('article');
  card.className = 'progress-card';
  const heading = document.createElement('h3');
  heading.className = 'progress-card-heading';
  const symbol = document.createElement('span');
  symbol.setAttribute('aria-hidden', 'true');
  symbol.textContent = icon;
  heading.append(symbol, document.createTextNode(title));

  const metrics = document.createElement('div');
  metrics.className = 'progress-card-metrics';
  const countMetric = document.createElement('div');
  countMetric.className = 'progress-metric';
  const countValue = document.createElement('strong');
  countValue.textContent = count;
  const countText = document.createElement('span');
  countText.textContent = countLabel;
  countMetric.append(countValue, countText);
  const divider = document.createElement('span');
  divider.className = 'progress-divider';
  divider.setAttribute('aria-hidden', 'true');
  const percentMetric = document.createElement('div');
  percentMetric.className = 'progress-metric progress-metric-percent';
  const percentValue = document.createElement('strong');
  const percentNumber = percent == null || percent === '' ? NaN : Number(percent);
  const normalizedPercent = Number.isFinite(percentNumber) ? Math.max(0, Math.min(100, percentNumber)) : null;
  percentValue.textContent = normalizedPercent == null ? '—' : `${formatMetric(normalizedPercent)}%`;
  const percentText = document.createElement('span');
  percentText.textContent = percentLabel;
  percentMetric.append(percentValue, percentText);
  metrics.append(countMetric, divider, percentMetric);

  const track = document.createElement('div');
  track.className = 'stats-progress-track';
  if (normalizedPercent != null) {
    track.setAttribute('role', 'progressbar');
    track.setAttribute('aria-label', `${title} ${percentLabel}`);
    track.setAttribute('aria-valuemin', '0');
    track.setAttribute('aria-valuemax', '100');
    track.setAttribute('aria-valuenow', String(normalizedPercent));
    const bar = document.createElement('span');
    bar.style.width = `${normalizedPercent}%`;
    track.append(bar);
  } else {
    track.hidden = true;
  }
  card.append(heading, metrics, track);
  return card;
}

async function loadCourseProgress(courseId, recid) {
  const container = document.querySelector('#course-progress-stats');
  container.replaceChildren();
  const loading = document.createElement('p');
  loading.className = 'progress-loading';
  loading.textContent = 'กำลังโหลดความก้าวหน้า…';
  container.append(loading);
  try {
    const data = await fetchProgress(courseId, recid);
    const topicCount = `${formatMetric(data.topic_success)} / ${formatMetric(data.topic_total)}`;
    const scoreCount = `${formatMetric(data.score_student)} / ${formatMetric(data.score_total)}`;
    container.replaceChildren(
      makeProgressCard({ title: 'หัวข้อการเรียน', icon: '▮', count: topicCount, countLabel: 'จำนวนที่สำเร็จ / ทั้งหมด', percent: data.learn_percent, percentLabel: 'ความก้าวหน้า' }),
      makeProgressCard({ title: 'คะแนน', icon: '▥', count: scoreCount, countLabel: 'คะแนนที่ได้ / คะแนนเต็ม', percent: data.score_percent, percentLabel: 'คิดเป็น' })
    );
  } catch (error) {
    const message = document.createElement('p');
    message.className = 'progress-error';
    message.textContent = error.message || 'โหลดความก้าวหน้าไม่สำเร็จ';
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.className = 'button button-quiet';
    retry.textContent = 'ลองอีกครั้ง';
    retry.addEventListener('click', () => loadCourseProgress(courseId, recid));
    container.replaceChildren(message, retry);
  }
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// === Video classification and badge helpers (self-contained) ===

// Helper: check if a single lesson is upstream-complete
function isLessonUpstreamComplete(lesson) {
  if (!lesson || typeof lesson !== 'object') return false;
  const percent = Number(lesson.percent ?? lesson.view_percent);
  const isRead = lesson.is_read === 'Y' || lesson.is_read === true;
  const viewSuccess = lesson.view_success === 'Y' || lesson.view_success === true;
  const itemComplete = lesson.item_complete === 'Y' || lesson.item_complete === true;
  const progress = Number(lesson.progress);
  return (Number.isFinite(percent) && percent >= 100) || isRead || viewSuccess || itemComplete || (Number.isFinite(progress) && progress >= 100);
}

// Helper: count only upstream-complete lessons from an array
function countUpstreamCompleteLessons(lessons) {
  if (!Array.isArray(lessons)) return 0;
  return lessons.filter(isLessonUpstreamComplete).length;
}

// Helper: format standardized green completion badge
// Returns null if not yet complete (unloaded/incomplete counts).
// Single item: (100%). Multi-part: (completed/total) — never a bare badge.
function formatCompletionBadge(isVideo, completed, total) {
  const hasValidCounts = Number.isFinite(completed) && Number.isFinite(total) && total > 0;
  if (!hasValidCounts || completed < total) return null;
  if (total === 1) return isVideo ? '✓ ดูครบแล้ว (100%)' : '✓ อ่านแล้ว (100%)';
  return isVideo ? `✓ ดูครบแล้ว (${completed}/${total})` : `✓ อ่านแล้ว (${completed}/${total})`;
}

// Helper: format pending action label for incomplete rows
function formatIncompleteLessonLabel(isVideo, completed, total) {
  const hasValidCounts = Number.isFinite(completed) && Number.isFinite(total) && total > 0;
  if (hasValidCounts) {
    return isVideo ? `ดูคลิป (${completed}/${total})` : `อ่านเนื้อหา (${completed}/${total})`;
  }
  return isVideo ? 'ดูคลิป' : 'อ่านเนื้อหา';
}

// Helper: return only incomplete lessons with their original 1-based indexes
function incompleteLessonEntries(lessons) {
  if (!Array.isArray(lessons)) return [];
  return lessons
    .map((lesson, idx) => ({ lesson, idx: idx + 1 }))
    .filter((entry) => !isLessonUpstreamComplete(entry.lesson));
}

function isVideoLink(lessonLink) {
  if (!lessonLink) return false;
  if (typeof lessonLink === 'object') {
    if (Number(lessonLink.duration || 0) > 0) return true;
    if (String(lessonLink.type || '').toLowerCase() === 'video') return true;
    const isVideoFlag = String(lessonLink.is_video ?? '').toLowerCase();
    if (isVideoFlag === 'y' || isVideoFlag === 'true' || lessonLink.is_video === true) return true;
    const link = lessonLink.lesson_link || lessonLink.href || lessonLink.url || '';
    if (link && isVideoLink(String(link))) return true;
    const titleText = String(lessonLink.title || lessonLink.name || lessonLink.lesson_title || '');
    return /คลิป|วิดีโอ|vdo|video|youtube|youtu\.be|\.mp4|\.webm|\.m3u8|stream|vimeo/i.test(titleText);
  }
  const url = String(lessonLink).toLowerCase();
  return /youtube\.com|youtu\.be/.test(url) ||
    /\.(mp4|webm|ogg|m3u8|mpd|flv|avi|mov)(\?|#|$)/i.test(url) ||
    /stream/i.test(url) ||
    /video|vdo|vimeo|คลิป|วิดีโอ/i.test(url);
}

// Robust video detection for a rendered course row. True when ANY holds:
//  1. Action button says ดูคลิป/ดูทั้งหมด/กำลังดู/ดูครบแล้ว (not อ่านแล้ว/เริ่มทำ/คะแนน),
//     carries the unit-item-video class, or dataset marks it as video.
//  2. Any loaded sub-lesson or the item metadata indicates video
//     (duration > 0, type === 'video', is_video flag, video lesson_link).
//  3. Title/URL matches คลิป|วิดีโอ|VDO|video|youtube|.mp4|.webm|.m3u8.
//  4. Button text includes "ดูคลิป" or "คลิป (" (generic video indicator)
//  5. Lessons have full_time > 0 or duration > 0 (generic video indicator)
// Quiz rows (row.isQuiz / item_type 'Q') are never videos.
function isVideoItem(row) {
  if (!row || typeof row !== 'object') return false;
  if (row.isQuiz === true) return false;
  const itemData = row.itemData && typeof row.itemData === 'object' ? row.itemData : null;
  if (itemData && String(itemData.item_type || '').toUpperCase() === 'Q') return false;

  // 1. Loaded sub-lessons are authoritative: a non-empty lessons array decides
  //    outright (stale button text/class and title words must not re-route
  //    duration-0 reading items like เนื้อหา (2) into the Phase 2 video queue).
  //    Only strong item metadata (duration/type/is_video) may still qualify.
  if (Array.isArray(row.lessons) && row.lessons.length > 0) {
    if (row.lessons.some((lesson) => isVideoLink(lesson))) return true;
    if (itemData) {
      const videoFlag = String(itemData.is_video ?? '').toLowerCase();
      if (Number(itemData.duration || 0) > 0
        || String(itemData.type || '').toLowerCase() === 'video'
        || videoFlag === 'y' || videoFlag === 'true' || itemData.is_video === true) return true;
    }
    return false;
  }
  // Explicitly loaded-but-empty lessons: no video evidence -> Phase 1.
  if (Array.isArray(row.lessons)) return false;

  // 2. Lessons not loaded yet (null/undefined): fall back to item metadata.
  if (itemData && isVideoLink(itemData)) return true;
  if (isVideoLink(row)) return true; // row-as-item: duration/type/title fields on the row itself

  // 3. Action button signals (FALLBACK: only when lessons are not loaded)
  const button = row.actionButton ||
    (typeof row.querySelector === 'function' ? row.querySelector('.unit-item-action') : null);
  if (button) {
    const text = String(button.textContent || '').trim();
    const isDocOrQuizLabel = /อ่านแล้ว|เสร็จสิ้น|ได้\s*\d+\s*คะแนน/.test(text);
    if (!isDocOrQuizLabel && /ดูคลิป|ดูทั้งหมด|กำลังดู|ดูครบแล้ว/.test(text)) return true;
    if (button.classList && typeof button.classList.contains === 'function'
      && button.classList.contains('unit-item-video')) return true;
    const ds = button.dataset || {};
    if (String(ds.type || '').toLowerCase() === 'video' || ds.video === 'true' || ds.isVideo === 'true') return true;
    if (button.href && isVideoLink(String(button.href))) return true;

    // 4. NEW: Button text includes "ดูคลิป" or "คลิป (" (generic video indicator)
    if (text.includes('ดูคลิป') || text.includes('คลิป (')) return true;
  }

  // 3. Rendered title text (Thai titles mentioning clips/videos)
  if (typeof row.querySelector === 'function') {
    try {
      const titleText = String(row.querySelector('.unit-item-title')?.textContent || '');
      if (/คลิป|วิดีโอ|vdo|video/i.test(titleText)) return true;
    } catch { /* title probe is best-effort */ }
  }

  // 5. NEW: Lessons have full_time > 0 or duration > 0 (generic video indicator)
  if (Array.isArray(row.lessons) && row.lessons.length > 0) {
    for (const lesson of row.lessons) {
      const duration = Number(lesson.duration || 0);
      const fullTime = Number(lesson.full_time || 0);
      if (duration > 0 || fullTime > 0) return true;
    }
  }

  return false;
}

// Item-level completion as reported by e-ed. Lesson rows for documents and clip
// groups often carry no per-lesson flags, so the item's own fields count too;
// an explicit complete_lesson < count_lesson always means unfinished.
function isItemUpstreamComplete(itemData, lessons) {
  if (Array.isArray(lessons) && lessons.length && countUpstreamCompleteLessons(lessons) === lessons.length) return true;
  const total = Number(itemData?.count_lesson);
  const done = Number(itemData?.complete_lesson ?? NaN);
  if (total > 0 && Number.isFinite(done)) return done >= total;
  return isLessonUpstreamComplete(itemData);
}

// Completed items persistence is not kept client-side: e-ed is the source of truth.

let syncConfigPromise = null;

// One config request per page load; a failed request is retried on next use.
function loadSyncConfig() {
  syncConfigPromise ||= apiFetch('/api/sync/config', { headers: { Authorization: `Bearer ${token}` } })
    .then((response) => {
      if (!response.ok) throw new Error(`โหลดการตั้งค่าซิงค์ไม่สำเร็จ (${response.status})`);
      return response.json();
    })
    .catch((error) => {
      syncConfigPromise = null;
      throw error;
    });
  return syncConfigPromise;
}

// Submits the answers saved on the server for this quiz; no AI involved.
// Returns null when nothing is saved, otherwise the finished job's result.
async function submitSavedAnswers(btn, { itemId, recid, openid, courseId }) {
  const factor = adaptivePace.factor();
  const delayMs = factor > 1 ? Math.min(900000, Math.round(85000 * factor)) : undefined;
  const response = await globalQuizRateGate.sendQuizAnswer(() => pacedFetch(`/api/sync/record/${itemId}`, {
    method: 'POST',
    headers: quizHeaders(),
    body: JSON.stringify({ recid, openid, courseid: courseId, delayMs })
  }));
  const started = await response.json();
  if (!response.ok) throw httpError(started.error || `ส่งคำตอบไม่สำเร็จ (${response.status})`, response.status);
  if (started.found === false) return null;
  return pollSyncJob(started.jobId, btn);
}

// The server waits out the review time, then submits in the background.
async function pollSyncJob(jobId, btn) {
  const deadline = Date.now() + 20 * 60 * 1000;
  btn.textContent = 'กำลังทบทวน...';
  while (Date.now() < deadline) {
    await delay(2000);
    const response = await apiFetch(`/api/sync/job/${encodeURIComponent(jobId)}`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    const job = await response.json().catch(() => ({}));
    if (!response.ok) throw httpError(job.error || `ตรวจสอบสถานะการส่งคำตอบไม่สำเร็จ (${response.status})`, response.status);
    if (job.status === 'error') {
      requestGuard.note(job.httpStatus || 502, job.error);
      throw httpError(job.error || 'ส่งคำตอบไม่สำเร็จ', job.httpStatus || 502);
    }
    if (job.status === 'done') {
      adaptivePace.record(200);
      return job.result;
    }
    btn.textContent = job.remainingSeconds > 0
      ? `กำลังทบทวน... (${job.remainingSeconds}s)`
      : 'กำลังส่งคำตอบ...';
  }
  throw httpError('หมดเวลารอการส่งคำตอบ', 408);
}

// Answers this browser kept from before a server reset, if it has any.
async function restoreAnswersFromBrowser({ itemId, recid, courseId }) {
  const local = getQuizSolutionFromLocalStorage(itemId);
  if (!Array.isArray(local?.ansJson) || !local.ansJson.length) return false;
  return saveQuizSolution({ itemId, recid, courseId, ans: local.ansJson });
}

async function saveQuizSolution({ itemId, recid, courseId, ans }) {
  const response = await apiFetch(`/api/sync/save-solution/${itemId}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ recid, courseid: courseId, ans })
  });
  return response.ok;
}

function showSavedAnswerResult(btn, result, itemData) {
  const entry = [result.data, result.data?.data, result.data?.result, result.data?.data?.[0]]
    .find((candidate) => candidate?.score != null);
  const score = entry ? Number(entry.score) : NaN;
  const fullScore = Number(entry?.full_score ?? itemData.item_score);
  const complete = result.complete || (fullScore > 0 && score >= fullScore);
  btn.classList.toggle('is-complete', complete);
  if (!Number.isFinite(score)) btn.textContent = complete ? '✓ เสร็จแล้ว' : 'ส่งคำตอบแล้ว';
  else if (complete) btn.textContent = `✓ เสร็จแล้ว · ได้ ${formatMetric(score)} คะแนน`;
  else btn.textContent = `ได้ ${formatMetric(score)}${fullScore > 0 ? `/${formatMetric(fullScore)}` : ''} คะแนน · ลองใหม่`;
  return complete;
}

async function processItemSync(btn, course, itemData, itemsPayload) {
  const courseId = Number(course.course_id || course.id);
  const itemId = Number(itemData.itemid || itemData.item_id);
  const recid = String(course.recid || itemsPayload?.recid || '');
  const openid = String(
    course.openid ||
    course.open_id ||
    itemsPayload?.openid ||
    itemsPayload?.open_id ||
    itemData.openid ||
    itemData.open_id ||
    ''
  );

  const originalLabel = btn.textContent;
  btn.disabled = true;
  btn.textContent = 'กำลังโหลด...';
  btn.title = '';

  try {
    const target = { itemId, recid, openid, courseId };
    let saved = await submitSavedAnswers(btn, target);
    if (!saved && await restoreAnswersFromBrowser(target)) saved = await submitSavedAnswers(btn, target);
    if (saved) {
      const complete = showSavedAnswerResult(btn, saved, itemData);
      btn.disabled = false;
      progressCache.delete(`${courseId}:${recid}`);
      if (!batchRunning && window.location.hash === `#course/${courseId}`) loadCourseProgress(courseId, recid);
      return complete || { needsReview: true, reason: `ส่งแล้วแต่ยังไม่ได้คะแนนเต็ม: ${btn.textContent}` };
    }

    // Nothing saved for this quiz: answer with the AI solver when it is on,
    // otherwise with the first choice of each question.
    const configData = await loadSyncConfig();
    const aiEnabled = configData.aiEnabled === true;
    if (!aiEnabled) btn.onLessonProgress?.('ไม่มีคำตอบที่บันทึกไว้ ส่งด้วยตัวเลือกแรกของแต่ละข้อ');
    const enableFallback = configData.enableFallback === true;

    const itemRes = await apiFetch(`/api/sync/quiz/${itemId}?${new URLSearchParams({ recid, itemid: itemId, openid, courseid: courseId })}`, {
      headers: { 'Authorization': `Bearer ${token}` }
    });
    const itemJson = await itemRes.json();
    if (!itemRes.ok) throw httpError(itemJson.error || `โหลดรายการไม่สำเร็จ (${itemRes.status})`, itemRes.status);

    const entries =
      (Array.isArray(itemJson) && itemJson) ||
      itemJson?.quiz ||
      itemJson?.data?.quiz ||
      itemJson?.item?.quiz ||
      itemJson?.questions ||
      itemJson?.data ||
      [];

    if (!Array.isArray(entries) || !entries.length) {
      throw new Error('ไม่พบข้อมูลรายการ');
    }

    // Step 2: AI answers from the backend; without them every question keeps its default.
    let answerMap = {};
    if (aiEnabled) {
      btn.textContent = 'กำลังขอคำตอบจาก AI...';
      const solveRes = await apiFetch(`/api/sync/solve/${itemId}`, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${token}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ recid, openid, courseid: courseId })
      });

      if (solveRes.ok) {
        const solveData = await solveRes.json();
        answerMap = solveData.answerMap || {};
      } else {
        const errData = await solveRes.json().catch(() => ({}));
        throw httpError(errData.error || 'ไม่สามารถขอคำตอบจาก AI ได้', solveRes.status);
      }
    }

    const extractScore = (obj) => {
      if (!obj || typeof obj !== 'object') return { score: null, itemScore: null };
      const scoreKeys = ['score', 'point', 'points', 'total_score', 'sum_score', 'user_score', 'get_score'];
      const itemScoreKeys = ['item_score'];
      let score = null;
      let itemScore = null;

      for (const k of scoreKeys) {
        if (obj[k] != null && obj[k] !== '' && Number.isFinite(Number(obj[k]))) {
          score = Number(obj[k]);
          break;
        }
      }
      for (const k of itemScoreKeys) {
        if (obj[k] != null && obj[k] !== '' && Number.isFinite(Number(obj[k]))) {
          itemScore = Number(obj[k]);
          break;
        }
      }
      return { score, itemScore };
    };

    // A question listed twice is answered and submitted once.
    const seenIds = new Set();
    const stateList = entries.filter((entry) => {
      const id = entry.question_id || entry.quizid || entry.id;
      if (!id) return true;
      const repeated = seenIds.has(String(id));
      seenIds.add(String(id));
      return !repeated;
    }).map((entry) => {
      const items = entry.choice || entry.choices || entry.option || entry.options || entry.ans || [];
      const keys = [...new Set(
        items
          .map((c) => c.choice_id ?? c.id ?? c.no ?? c.value)
          .filter((v) => v != null && v !== '')
          .map(String)
      )];
      const quizid = String(entry.question_id || entry.quizid || entry.id);
      const isMulti = /^(?:c|checkbox|multi|multiple)$/i.test(String(entry.quiz_type || entry.type || '')) ||
                      entry.is_multiple === true ||
                      entry.multiple === true ||
                      Number(entry.max_ans || 1) > 1 ||
                      (Array.isArray(answerMap[quizid]) && answerMap[quizid].length > 1);
      const aiAnsRaw = answerMap[quizid];
      let initialAns = [];
      if (Array.isArray(aiAnsRaw)) {
        initialAns = aiAnsRaw.map(String);
      } else if (aiAnsRaw != null && aiAnsRaw !== '') {
        initialAns = [String(aiAnsRaw)];
      } else {
        initialAns = keys.length ? [keys[0]] : ['1'];
      }
      if (!isMulti && initialAns.length > 1) {
        initialAns = [initialAns[0]];
      }
      return {
        quizid,
        quiz_type: entry.quiz_type || (isMulti ? 'C' : 'M'),
        is_multi: Boolean(isMulti),
        ans: initialAns,
        _keys: keys.length ? keys : ['1', '2', '3', '4'],
        _locked: false
      };
    });

    const pushState = async () => {
      const payload = {
        recid,
        itemid: itemId,
        openid,
        courseid: courseId,
        ans: stateList.map(({ quizid, quiz_type, is_multi, ans }) => ({
          quizid,
          quiz_type,
          ans: is_multi ? ans : (ans[0] ?? '')
        })),
        is_learn: true,
        // Server waits this long between opening the quiz and answering.
        delayMs: Math.min(900000, paced(stateList.length * Math.max(baseReviewPace(), stateList.length > 20 ? 5.5 : 0) * 1000))
      };

      if (btn.isCancelled?.()) throw cancelledError();
      const res = await globalQuizRateGate.sendQuizAnswer(() => pacedFetch(`/api/sync/batch/${itemId}`, {
        method: 'POST',
        headers: quizHeaders(),
        body: JSON.stringify(payload)
      }));

      let data = await res.json();
      if (!res.ok) throw httpError(data.error || `ส่งคำตอบไม่สำเร็จ (${res.status})`, res.status);
      // The score only exists once the background job has finished.
      if (data.jobId) data = await pollSyncJob(data.jobId, btn);

      const candidates = [data, data?.data, data?.result, Array.isArray(data?.data) ? data.data[0] : null];
      let val = 0;
      let maxVal = stateList.length;
      let scored = false;

      for (const c of candidates) {
        const found = extractScore(c);
        if (found.score !== null) {
          val = found.score;
          scored = true;
          if (found.itemScore !== null && found.itemScore > 0) maxVal = found.itemScore;
          break;
        }
      }
      return { val, maxVal, scored };
    };

    // Step 5: Submit the chosen answers
    btn.textContent = 'กำลังส่งคำตอบ...';
    let initial = await pushState();
    let score = Number(initial.val);
    const itemScore = Number(initial.maxVal > 0 ? initial.maxVal : stateList.length);
    btn.textContent = `กำลังซิงก์ (${score}/${itemScore})...`;

    const fallbackEvents = [];
    // Step 6: Hill-Climbing (Score-Guided Refinement)
    // Without a score there is nothing to learn from another submission.
    if (enableFallback && initial.scored && Number(score) < Number(itemScore)) {
      let bestScore = score;
      let bestAnswers = stateList.map((node) => [...node.ans]);

      const getCandidates = (node) => {
        const keys = node._keys;
        const current = node.ans;
        const candidates = [];

        if (!node.is_multi) {
          for (const key of keys) {
            if (!current.includes(key)) candidates.push([key]);
          }
        } else {
          for (const key of keys) {
            if (current.length !== 1 || current[0] !== key) candidates.push([key]);
          }
          for (let i = 0; i < keys.length; i++) {
            for (let j = i + 1; j < keys.length; j++) {
              const pair = [keys[i], keys[j]];
              if (JSON.stringify(pair.sort()) !== JSON.stringify([...current].sort())) {
                candidates.push(pair);
              }
            }
          }
          for (const key of keys) {
            if (!current.includes(key)) candidates.push([...current, key]);
            if (current.includes(key) && current.length > 1) {
              candidates.push(current.filter((k) => k !== key));
            }
          }
        }
        return candidates;
      };

      for (let qIndex = 0; qIndex < stateList.length; qIndex++) {
        if (Number(bestScore) >= Number(itemScore)) break;
        const node = stateList[qIndex];
        if (node._locked) continue;

        const candidates = getCandidates(node);
        for (const cand of candidates) {
          if (Number(bestScore) >= Number(itemScore)) break;

          node.ans = cand;
          btn.textContent = `กำลังซิงก์ (${bestScore}/${itemScore})...`;
          const next = await pushState();
          const newScore = Number(next.val);

          if (newScore > bestScore) {
            fallbackEvents.push({
              quizid: node.quizid,
              status: 'hill-climbing improved',
              ai_answer: JSON.stringify(bestAnswers[qIndex]),
              corrected_answer: JSON.stringify(cand),
              score_before: bestScore,
              score_after: newScore
            });
            bestScore = newScore;
            bestAnswers[qIndex] = [...cand];
            stateList.forEach((n, idx) => { n.ans = [...bestAnswers[idx]]; });
            if (bestScore >= Number(itemScore)) break;
          } else {
            node.ans = [...bestAnswers[qIndex]];
          }
        }
        node._locked = true;
      }
      score = bestScore;
    }

    if (fallbackEvents.length) {
      await apiFetch(`/api/sync/fallback-log/${itemId}`, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${token}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ events: fallbackEvents })
      }).catch((error) => console.warn('Could not log fallback details:', error));
    }

    const syncComplete = Number(score) >= Number(itemScore);
    if (syncComplete) {
      const ans = stateList.map((node) => ({
        quizid: node.quizid,
        quiz_type: node.quiz_type,
        ans: node.is_multi ? node.ans : (node.ans[0] ?? '')
      }));
      backupQuizSolutionToLocalStorage(itemId, ans, courseId);
      await saveQuizSolution({ itemId, recid, courseId, ans });
    }
    btn.disabled = false;
    btn.classList.toggle('is-complete', syncComplete);
    btn.textContent = syncComplete
      ? `✓ เสร็จแล้ว · ได้ ${formatMetric(score)} คะแนน`
      : `ได้ ${formatMetric(score)}/${formatMetric(itemScore)} คะแนน · ลองใหม่`;
    progressCache.delete(`${courseId}:${recid}`);
    return syncComplete || { needsReview: true, reason: `ส่งแล้วแต่ยังไม่ได้คะแนนเต็ม: ${btn.textContent}` };
  } catch (err) {
    btn.disabled = false;
    if (err.cancelled) {
      btn.textContent = originalLabel;
      return { cancelled: true };
    }
    console.error('Sync error:', err);
    btn.lastError = err;
    btn.textContent = 'ส่งไม่สำเร็จ · ลองใหม่';
    btn.title = err.message || '';
    return err.status === 403 ? { needsReview: true, status: 403 } : false;
  }
}

function openCourse(course, push = true) {
  activeCourse = course;
  const courseId = course.course_id || course.id;
  const recid = course.recid;
  const state = { view: 'course', courseId: String(courseId) };
  if (push) history.pushState(state, '', `#course/${encodeURIComponent(courseId)}`);
  else history.replaceState(state, '', `#course/${encodeURIComponent(courseId)}`);
  showView('courses');
  if (!batchRunning) courseBatchStatus.hidden = true;
  document.querySelector('#course-title').textContent = course.subject_th || course.name_th || course.name || 'เนื้อหารายวิชา';
  document.querySelector('#course-code-heading').textContent = course.module_code || course.code || '';
  loadCourseProgress(courseId, recid);
  loadCourseItems(courseId, recid);
}

async function postLessonCompletion(itemId, recid, lesson) {
  const lessonid = Number(lesson.lessonid || lesson.id || '');
  const duration = Number(lesson.duration || 0);
  if (!lessonid || !Number.isFinite(duration) || duration < 0) throw new Error('ข้อมูลบทเรียนไม่ครบ');

  const response = await pacedFetch(`/api/sync/lesson/${itemId}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ lessonid, recid, duration })
  });
  const data = await response.json();
  if (!response.ok) throw httpError(data.error || 'อัปเดตความคืบหน้าไม่สำเร็จ', response.status);
}

// === Lesson pacing ===
// The lesson page beats {lessonid,itemid,recid,position} while playing and
// e-ed credits view_time from real elapsed seconds between beats. Documents
// (duration=0) complete with one bare beat.
const LESSON_STEP_SECONDS = 20;

function httpError(message, status) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function cancelledError() {
  const error = new Error('หยุดตามคำขอ');
  error.cancelled = true;
  return error;
}

// Resolves after ms, or within half a second of isCancelled() turning true.
function cancellableDelay(ms, isCancelled = () => false) {
  return new Promise((resolve) => {
    const endAt = Date.now() + ms;
    const timer = setInterval(() => {
      if (Date.now() < endAt && !isCancelled()) return;
      clearInterval(timer);
      resolve();
    }, Math.min(500, ms));
  });
}

async function postLessonHeartbeatStep(itemId, { skipGlobalQueue = false, ...payload }) {
  const maxRetries = 5;
  for (let attempt = 0; ; attempt++) {
    // Documents skip the pacer that spaces video beats across all courses.
    if (!skipGlobalQueue) await globalStepQueue.acquire();
    let response;
    let data;
    try {
      response = await pacedFetch(`/api/sync/lesson/${encodeURIComponent(itemId)}/step`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      data = await response.json().catch(() => ({}));
    } finally {
      if (!skipGlobalQueue) globalStepQueue.release();
    }
    if (response.ok && data?.success !== false) return data;
    if (response.status !== 429 || attempt >= maxRetries) {
      throw httpError(data?.error || data?.message || 'อัปเดตความคืบหน้าไม่สำเร็จ', response.status);
    }
    const waitMs = retryAfterMs(response, 5000 * 2 ** attempt, 15000);
    liveActivityMonitor.logActivity('warning', '', '', `e-ed ตอบ 429 (ส่งถี่เกินไป) รอ ${Math.round(waitMs / 1000)} วินาทีแล้วลองใหม่`);
    await delay(waitMs);
  }
}

function retryAfterMs(response, fallbackMs, maxMs) {
  const header = response.headers.get('Retry-After');
  const seconds = header == null ? NaN : Number(header);
  return Math.min(Number.isFinite(seconds) ? seconds * 1000 : fallbackMs, maxMs);
}

function zeroProgressError(rawResult) {
  const error = new Error('e-ed ยังบันทึกบทเรียนไม่สำเร็จ');
  error.zeroProgress = true;
  error.rawResult = rawResult;
  return error;
}

async function completeOneLesson(btn, itemId, recid, lesson, lessonIndex, totalLessons, targetPercent = 100) {
  const lessonid = Number(lesson.lessonid || lesson.id || '');
  const duration = Math.floor(Number(lesson.duration || 0));
  if (!lessonid || !Number.isFinite(duration) || duration < 0) throw new Error('ข้อมูลบทเรียนไม่ครบ');
  const label = totalLessons > 1 ? `คลิป ${lessonIndex}/${totalLessons}` : 'คลิป';
  const waitThenCheckStop = async (ms) => {
    await delay(ms);
    if (btn.isCancelled?.()) throw cancelledError();
  };

  // Document: 3-5s dwell + one real beat bypassing GlobalStepQueue
  if (duration === 0) {
    await waitThenCheckStop(3000 + Math.floor(Math.random() * 2000));
    const result = await postLessonHeartbeatStep(itemId, { lessonid, recid, skipGlobalQueue: true, targetPercent });
    // Only e-ed's own confirmation counts as finished.
    if (Number(result?.percent) >= targetPercent || result?.is_read === 'Y' || result?.view_success === 'Y' || result?.item_complete === 'Y') return result;
    throw zeroProgressError(result);
  }

  let credited = Number(lesson.view_time) || 0;
  let percent = Number.isFinite(Number(lesson.percent)) && lesson.percent != null
    ? Number(lesson.percent)
    : Math.min(100, Math.floor((credited / duration) * 100));
  if (percent >= targetPercent) return { percent: Math.min(100, percent), view_time: credited, lessonid };

  let lastResponse = null;
  let stalledBeats = 0;
  // Enough beats for the whole clip at the shortest step, plus slack.
  const maxBeats = Math.max(80, Math.ceil(duration / LESSON_STEP_SECONDS) + 60);
  // The server credits from the previous beat's position, so the next one is
  // counted locally instead of derived from the lagging view_time.
  let localPosition = credited;

  const applyResponse = (response, sentPosition) => {
    lastResponse = response;
    const previousCredited = credited;
    if (response?.seeked === true && response.resume_position != null && Number.isFinite(Number(response.resume_position))) {
      credited = Number(response.resume_position);
      localPosition = credited;
    } else if (response?.view_time != null && Number.isFinite(Number(response.view_time))) {
      credited = Number(response.view_time);
    } else {
      credited = sentPosition;
    }
    stalledBeats = credited > previousCredited ? 0 : stalledBeats + 1;
    percent = response?.percent != null && Number.isFinite(Number(response.percent))
      ? Number(response.percent)
      : Math.min(100, Math.floor((credited / duration) * 100));
    btn.textContent = `${label} (${percent}%)...`;
    btn.onLessonProgress?.(`${label} ดูแล้ว ${percent}% จากเป้าหมาย ${targetPercent}%`);
  };

  // The first beat reports the full duration, which lifts the server's
  // previous-position cap so the paced beats below earn the full 1x rate.
  applyResponse(
    await postLessonHeartbeatStep(itemId, { lessonid, recid, position: duration, duration, ended: true, targetPercent }),
    duration
  );

  for (let beat = 1; beat < maxBeats && percent < targetPercent && stalledBeats <= 20; beat++) {
    // 20-30s per beat, shortened so the last one lands exactly on duration.
    const step = Math.min(Math.floor(Math.random() * 11) + 20, Math.max(0, duration - localPosition));
    await waitThenCheckStop(step * 1000);
    localPosition = Math.min(duration, localPosition + step);
    const isEnd = localPosition >= duration;
    applyResponse(
      await postLessonHeartbeatStep(itemId, {
        lessonid, recid, position: localPosition,
        ...(isEnd ? { duration, ended: true } : {}),
        targetPercent
      }),
      localPosition
    );
  }

  if (percent < targetPercent) throw zeroProgressError(lastResponse);
  return lastResponse;
}

// Find preceding incomplete content rows before currentRow, in page order.
// Default scope is the same unit (used before any video); {allUnits:true}
// widens it to the whole course, with {documentsOnly:true} limiting other
// units to documents so their videos are never started unexpectedly.
function findPrecedingIncompleteContentRows(currentRow, { allUnits = false, documentsOnly = false } = {}) {
  const unitList = currentRow?.closest('.unit-item-list');
  const scope = allUnits ? currentRow?.closest('.unit-list') : unitList;
  if (!scope) return [];
  const rows = [...scope.querySelectorAll('.unit-item')];
  return rows.slice(0, rows.indexOf(currentRow)).filter((row) => {
    if (row.isQuiz || typeof row.executeAction !== 'function' || isRowDone(row)) return false;
    // Rows the staggered scheduler owns are started by it alone.
    if (row.scheduled) return false;
    if (!documentsOnly || unitList.contains(row)) return true;
    return Array.isArray(row.lessons) && row.lessons.length > 0
      && row.lessons.every((lesson) => Number(lesson.duration || 0) === 0);
  });
}

function isLessonAtTarget(lesson, targetPercent) {
  return isLessonUpstreamComplete(lesson)
    || (Number(lesson?.duration || 0) > 0 && lesson.percent != null && Number(lesson.percent) >= targetPercent);
}

// A row a batch run has nothing left to do on: complete on e-ed, or clips
// already watched up to the chosen target.
function isRowDone(row) {
  if (isRowCompleted(row)) return true;
  const target = getVideoTargetPercent();
  return !row.isQuiz && Array.isArray(row.lessons) && row.lessons.length > 0
    && row.lessons.every((lesson) => isLessonAtTarget(lesson, target));
}

// Some documents and clip groups never carry completion fields on their lessons.
function hasCompletionFields(lesson) {
  return ['percent', 'view_percent', 'is_read', 'view_success', 'item_complete', 'progress']
    .some((field) => lesson?.[field] != null);
}

function refreshOpenCourse(courseId, recid) {
  if (batchRunning || courseScreen.hidden || getCourseId(activeCourse) !== String(courseId)) return;
  loadCourseProgress(courseId, recid);
  // Re-rendering would detach the buttons of items that are still running.
  if (runningItems <= 1) loadCourseItems(courseId, recid);
}

async function processLessonSequence(row, course, itemData) {
  const btn = row.actionButton;
  const lessons = row.lessons;
  const courseId = getCourseId(course);
  const itemId = Number(itemData.itemid || itemData.item_id);
  const recid = String(course.recid || '');
  const targetPercent = getVideoTargetPercent();
  const originalLabel = btn.textContent;
  btn.disabled = true;
  btn.title = '';

  const runPreceding = async (rows) => {
    for (const preceding of rows) {
      if (btn.isCancelled?.()) throw cancelledError();
      btn.textContent = 'กำลังทำเนื้อหาก่อนหน้า...';
      await runRow(preceding, course, { isCancelled: btn.isCancelled });
      await delay(500);
    }
  };

  const runSequence = async (entries) => {
    for (const { lesson, idx } of entries) {
      if (btn.isCancelled?.()) throw cancelledError();
      if (isLessonAtTarget(lesson, targetPercent)) continue;
      btn.textContent = lessons.length > 1
        ? `กำลังดำเนินการ (${idx}/${lessons.length})...`
        : isVideoLink(lesson) ? 'กำลังอัปเดตความคืบหน้า...' : 'กำลังเริ่มทำ...';
      await completeOneLesson(btn, itemId, recid, lesson, idx, lessons.length, targetPercent);
    }
  };

  // Re-read the lessons from e-ed and repeat whatever it still shows as unfinished.
  const unfinishedOnServer = async () => {
    const fresh = await fetchItemLessons(itemId, recid);
    if (fresh.length) row.lessons = fresh;
    return fresh
      .map((lesson, i) => ({ lesson, idx: i + 1 }))
      .filter(({ lesson }) => hasCompletionFields(lesson) && !isLessonAtTarget(lesson, targetPercent));
  };
  const runAndVerify = async () => {
    await runSequence(lessons.map((lesson, i) => ({ lesson, idx: i + 1 })));
    let unfinished = await unfinishedOnServer();
    if (!unfinished.length) return;
    btn.textContent = 'กำลังยืนยันความคืบหน้า...';
    await runSequence(unfinished);
    unfinished = await unfinishedOnServer();
    if (unfinished.length) throw zeroProgressError(unfinished[0].lesson);
  };

  try {
    // e-ed opens a clip only after the content before it, so do that first.
    if (lessons.some((lesson) => Number(lesson.duration || 0) > 0)) {
      await runPreceding(findPrecedingIncompleteContentRows(row));
    }
    try {
      await runAndVerify();
    } catch (error) {
      const needsPreceding = error.zeroProgress || (error.status === 403 && /บทก่อนหน้า|60%/.test(error.message));
      const preceding = needsPreceding
        ? findPrecedingIncompleteContentRows(row, { allUnits: true, documentsOnly: true })
        : [];
      if (!preceding.length) throw error;
      await runPreceding(preceding);
      await runAndVerify();
    }
    row.upstreamComplete = row.lessons.every((lesson) => isLessonUpstreamComplete(lesson) || !hasCompletionFields(lesson));
    setLessonLabel(row);
    btn.disabled = false;
    progressCache.delete(`${courseId}:${recid}`);
    refreshOpenCourse(courseId, recid);
    return true;
  } catch (error) {
    btn.disabled = false;
    if (error.cancelled) {
      btn.textContent = originalLabel;
      return { cancelled: true };
    }
    console.error('Lesson completion error:', error);
    btn.lastError = error;
    btn.title = error.message || '';
    if (error.status === 403) {
      btn.textContent = 'e-ed ให้รอก่อน · ลองใหม่';
      return { needsReview: true, status: 403 };
    }
    btn.textContent = error.status === 401 || error.status === 419 ? 'เซสชันหมดอายุ เข้าสู่ระบบใหม่' : 'ลองใหม่';
    return false;
  }
}

// A finished document takes one instant beat per page, so a click can re-send it.
async function resendDocuments(row, course, itemData) {
  const btn = row.actionButton;
  const itemId = itemData.itemid || itemData.item_id;
  const badge = btn.textContent;
  const documents = row.lessons?.length ? row.lessons : [{ lessonid: itemId, duration: 0 }];
  btn.disabled = true;
  btn.title = '';
  btn.textContent = 'กำลังส่งความคืบหน้า...';
  try {
    for (const lesson of documents) await postLessonCompletion(itemId, course.recid, lesson);
    btn.textContent = badge;
    return true;
  } catch (error) {
    btn.lastError = error;
    btn.textContent = 'ลองใหม่';
    btn.title = error.message || '';
    return false;
  } finally {
    btn.disabled = false;
  }
}

// Button text, colour and completed badge for a row whose lessons are loaded.
function setLessonLabel(row) {
  const btn = row.actionButton;
  const lessons = row.lessons;
  const isVideo = lessons.some((lesson) => isVideoLink(lesson));
  const videoCount = lessons.filter((lesson) => isVideoLink(lesson)).length;
  const total = lessons.length || 1;
  btn.className = `unit-item-action ${isVideo ? 'unit-item-video' : 'unit-item-sync'}`;
  btn.classList.toggle('is-complete', row.upstreamComplete);
  if (row.upstreamComplete) btn.textContent = formatCompletionBadge(isVideo, total, total);
  else if (isVideo && lessons.every((lesson) => isLessonAtTarget(lesson, 60))) btn.textContent = 'ดูผ่านเกณฑ์ 60% แล้ว';
  else if (lessons.length > 1) {
    btn.textContent = videoCount === lessons.length
      ? `ดูทั้งหมด (${lessons.length} คลิป)`
      : videoCount ? `ดูคลิป (${lessons.length})` : `เริ่มทำ (${lessons.length} รายการ)`;
  } else btn.textContent = isVideo ? 'ดูคลิป' : 'เริ่มทำ';
  btn.setAttribute('aria-label', `${btn.textContent}: ${row.querySelector('.unit-item-title').textContent}`);
}

function isRowCompleted(row, button = row.actionButton) {
  if (!button) return false;
  if (row.upstreamComplete === true) return true;
  // A quiz counts once it has full marks; "3/5" can still be improved.
  if (row.isQuiz) return button.classList.contains('is-complete') && !/\d\/\d/.test(button.textContent);
  
  // Guard against false green badges: multi-part items with NaN counts or unloaded lessons
  const text = button.textContent.trim();
  
  // Never treat NaN/NaN badges as complete
  if (text.includes('NaN/NaN') || text.includes('(NaN/')) return false;
  
  // Multi-part items with parenthesized titles (e.g., "เนื้อหา (2)") are NOT complete 
  // until lessons are loaded and verified
  if (row.itemData && typeof row.itemData.title === 'string') {
    const parenthesizedMatch = row.itemData.title.match(/\(\d+\)\s*$/);
    if (parenthesizedMatch) {
      // For multi-part items, require loaded AND verified lessons
      if (!Array.isArray(row.lessons) || row.lessons.length === 0) return false;
      const allLessonsComplete = row.lessons.every((lesson) => {
        const percent = Number(lesson.percent);
        const isRead = lesson.is_read === 'Y' || lesson.is_read === true;
        const viewSuccess = lesson.view_success === 'Y' || lesson.view_success === true;
        const itemComplete = lesson.item_complete === 'Y' || lesson.item_complete === true;
        const progress = Number(lesson.progress);
        return (percent >= 100) || isRead || viewSuccess || itemComplete || (progress >= 100);
      });
      return allLessonsComplete;
    }
  }
  
  // Upstream truth wins over button text: check all completion signals
  if (Array.isArray(row.lessons) && row.lessons.length > 0) {
    const allLessonsComplete = row.lessons.every((lesson) => {
      const percent = Number(lesson.percent);
      const isRead = lesson.is_read === 'Y' || lesson.is_read === true;
      const viewSuccess = lesson.view_success === 'Y' || lesson.view_success === true;
      const itemComplete = lesson.item_complete === 'Y' || lesson.item_complete === true;
      const progress = Number(lesson.progress);
      
      // Any upstream completion signal means this lesson is done
      return (percent >= 100) || isRead || viewSuccess || itemComplete || (progress >= 100);
    });
    if (allLessonsComplete) return true;
  }
  
  // Live pacing labels like "คลิป 1/2 (60%)..." are never complete.
  const pctMatch = text.match(/\(\s*(\d+(?:\.\d+)?)\s*%\s*\)/);
  if (pctMatch && Number(pctMatch[1]) < 100) return false;
  if (/ได้\s*\d+\s*คะแนน/.test(text)) return true;
  if (/ดูคลิป|เริ่มทำ|ลองใหม่/.test(text)) return false;
  return /เสร็จสิ้น|ดูแล้ว|สำเร็จ/.test(text);
}

// === Stop, skip and run controls ===
stopAllCourseButton.addEventListener('click', () => {
  batchAbortRequested = true;
  stopAllCourseButton.disabled = true;
  activityStopButton.disabled = true;
  courseBatchStatus.textContent = 'กำลังหยุด…';
});

function requestStopAll() {
  allCoursesAbortRequested = true;
  batchAbortRequested = true;
  [stopAllCoursesButton, stopAllCourseButton, activityStopButton, skipCurrentCourseButton].forEach((button) => { button.disabled = true; });
  (allCoursesBatchStatus.classList.contains('global-batch-banner') ? allCoursesBatchStatus : courseBatchStatus).textContent = 'กำลังหยุด…';
}
stopAllCoursesButton.addEventListener('click', requestStopAll);
activityStopButton.addEventListener('click', requestStopAll);

skipCurrentCourseButton.addEventListener('click', () => {
  if (!currentBatchCard || wasBatchCourseSkipped(currentBatchCard)) return;
  const label = getCourseLabel(currentBatchCard);
  requestSkipCurrentCourse();
  skipCurrentCourseButton.disabled = true;
  allCoursesBatchStatus.textContent = `กำลังข้ามวิชา ${label}…`;
  liveActivityMonitor.logActivity('warning', getCourseId(currentBatchCard), '', 'ข้ามวิชานี้ตามคำขอ');
});

window.addEventListener('beforeunload', (event) => {
  // Runs live in this tab: closing it stops them.
  if (batchRunning) event.preventDefault();
});

function setRunButtonsDisabled(disabled) {
  [runAllCoursesButton, runParallelCoursesButton, runSelectedButton, runAllCourseButton]
    .forEach((button) => { button.disabled = disabled; });
}

function beginBatch() {
  batchRunning = true;
  batchAbortRequested = false;
  allCoursesAbortRequested = false;
  resetBatchSkipState();
  setRunButtonsDisabled(true);
  liveActivityMonitor.resetCourses();
  activityStopButton.disabled = false;
  activityStopButton.hidden = false;
  renderReviewQueue();
}

function endBatch() {
  batchRunning = false;
  batchAbortRequested = false;
  allCoursesAbortRequested = false;
  resetBatchSkipState();
  clearRecoveryQueue();
  setRunButtonsDisabled(false);
  activityStopButton.hidden = true;
  renderReviewQueue();
}

// While several courses run, the message and controls float over every view.
function floatBatchControls(skippable) {
  document.body.classList.add('batch-running');
  allCoursesBatchStatus.classList.add('global-batch-banner');
  stopAllCoursesButton.classList.add('global-batch-stop');
  skipCurrentCourseButton.classList.add('global-batch-skip');
  document.body.append(allCoursesBatchStatus, skipCurrentCourseButton, stopAllCoursesButton);
  allCoursesBatchStatus.hidden = false;
  stopAllCoursesButton.hidden = false;
  stopAllCoursesButton.disabled = false;
  skipCurrentCourseButton.hidden = !skippable;
  skipCurrentCourseButton.disabled = false;
}

function dockBatchControls() {
  document.body.classList.remove('batch-running');
  allCoursesBatchStatus.classList.remove('global-batch-banner');
  stopAllCoursesButton.classList.remove('global-batch-stop');
  skipCurrentCourseButton.classList.remove('global-batch-skip');
  document.querySelector('#logout-button').before(skipCurrentCourseButton, stopAllCoursesButton);
  document.querySelector('#course-selection-controls').before(allCoursesBatchStatus);
  stopAllCoursesButton.hidden = true;
  skipCurrentCourseButton.hidden = true;
}

function showCoursesNotice(message) {
  allCoursesBatchStatus.textContent = message;
  allCoursesBatchStatus.hidden = false;
}

// Registered courses below 100% OR with incomplete quiz scores. Registering is left to the user; it cannot be undone here.
async function findIncompleteCourses(courses) {
  // Wait for all progress promises to resolve (this loads items)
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

// Shared start, finish and reporting for every run over several courses.
async function runCourseBatch(courses, { skippable, run, mode = 'sequential', resume = null }) {
  if (batchRunning) return;
  if (requestGuard.expired()) return renderSessionBanner();
  const owner = username;
  setRunButtonsDisabled(true);
  const { incompleteCourses, unregisteredCount } = await findIncompleteCourses(courses);
  if (requestGuard.expired()) return setRunButtonsDisabled(false);
  const unregisteredNote = unregisteredCount ? ` ข้าม ${unregisteredCount} วิชาที่ยังไม่ได้ลงทะเบียน` : '';
  if (!incompleteCourses.length) {
    setRunButtonsDisabled(false);
    if (resume) {
      saveRunQueue(owner, null);
      renderResumeBanner();
    }
    showCoursesNotice(`ไม่มีวิชาที่ต้องทำ ทำครบ 100% แล้ว (รวมทั้งคะแนนแบบทดสอบ)${unregisteredNote}`);
    return;
  }
  // English and >60-item courses go last.
  const { standardCourses, deferredCourses } = partitionBatchCourses(incompleteCourses);
  const orderedCourses = [...standardCourses, ...deferredCourses];
  beginBatch();
  floatBatchControls(skippable);
  // A resumed run keeps its original total; courses finished meanwhile count as done.
  const runIds = orderedCourses.map(getCourseId);
  const queued = resume
    ? { ...resume, completedIds: resume.courseIds.filter((id) => !runIds.includes(id)), updatedAt: Date.now() }
    : createRunQueue({ username: owner, mode, videoTarget: getVideoTargetPercent(), courseIds: runIds });
  saveRunQueue(owner, queued);
  activeRunOwner = owner;
  renderResumeBanner();
  renderReviewQueue();
  orderedCourses.forEach((course) => liveActivityMonitor.updateCourseActivity(getCourseId(course), {
    courseName: getCourseLabel(course), status: 'รอคิว'
  }));
  showView('activity');
  const outcomes = new Map(); // course -> 'done' | 'skipped' | reason text
  let summary;
  let lastError = '';
  try {
    await run(orderedCourses, outcomes);
    const results = [...outcomes.values()];
    const doneCount = results.filter((outcome) => outcome === 'done').length;
    const problems = [...outcomes].filter(([, outcome]) => outcome !== 'done')
      .map(([course, outcome]) => `${getCourseLabel(course)}: ${outcome === 'skipped' ? 'ข้ามวิชานี้' : outcome}`);
    const failed = [...outcomes].filter(([, outcome]) => outcome !== 'done' && outcome !== 'skipped');
    if (failed.length) lastError = `${getCourseLabel(failed[0][0])}: ${failed[0][1]}`;
    // Cleared only when nothing is left; otherwise it can be resumed.
    outcomes.forEach((outcome, course) => { if (outcome === 'done') noteRunCourseDone(course); });
    const state = loadRunQueue(owner);
    if (state && !allCoursesAbortRequested && !remainingRunIds(state).length) saveRunQueue(owner, null);
    else if (state) saveRunQueue(owner, { ...state, failedCount: failed.length, updatedAt: Date.now() });
    summary = [
      `${requestGuard.expired() ? 'เซสชันหมดอายุ (401) หยุดคิวชั่วคราว' : allCoursesAbortRequested ? 'หยุดตามคำขอแล้ว' : 'ทำงานเสร็จสิ้น'} สำเร็จ ${doneCount}/${orderedCourses.length} วิชา${unregisteredNote}`,
      ...problems
    ].join('\n');
  } catch (error) {
    console.error('Batch error:', error);
    summary = `หยุดทำงานเพราะเกิดข้อผิดพลาด: ${error.message}`;
    lastError = error.message;
  } finally {
    activeRunOwner = '';
    for (const course of orderedCourses) {
      const outcome = outcomes.get(course);
      setCourseStatus(course, outcome === 'done' ? 'เสร็จสิ้น' : outcome ? 'ข้าม/ผิดพลาด' : 'หยุดแล้ว');
    }
    endBatch();
    dockBatchControls();
  }
  showCoursesNotice(summary);
  liveActivityMonitor.logActivity('info', '', '', summary);
  renderResumeBanner();
  renderReviewQueue();
  renderSessionBanner();
  if (requestGuard.expired() || !token || username !== owner) return;
  progressCache.clear();
  await refreshAccountSnapshot({ lastError });
  if (!courseScreen.hidden && activeCourse) refreshOpenCourse(getCourseId(activeCourse), activeCourse.recid);
  await loadCourses();
}

function setCourseStatus(course, status) {
  liveActivityMonitor.updateCourseActivity(getCourseId(course), { status });
}

// A whole course failed, for example because its items did not load.
function reportCourseError(course, reason) {
  const { errorCount } = liveActivityMonitor.getCourseStatus(getCourseId(course));
  liveActivityMonitor.updateCourseActivity(getCourseId(course), { errorCount: errorCount + 1 });
  liveActivityMonitor.logActivity('error', getCourseId(course), '', reason);
}

function describeFailures(result) {
  return result.failedCount ? `มี ${result.failedCount} รายการไม่สำเร็จ` : 'done';
}

// === รันทุกวิชาตามลำดับ ===
// Phase 1 does documents and quizzes course by course. Phase 2 watches the
// clips of up to 8 courses at once; the step queue keeps their beats spaced.
async function runAllCoursesInOrder(orderedCourses, outcomes) {
  const rowsByCourse = new Map();
  const failures = new Map(orderedCourses.map((course) => [course, 0]));
  const retryQueue = [];
  const cancelledFor = (course) => () => isBatchCourseCancelled(course, allCoursesAbortRequested);
  const deferredNote = (course) => (isDeferredBatchCourse(course) ? 'กำลังทำชุดวิชาภาษาอังกฤษ / >60 ข้อ (ลำดับท้ายสุด): ' : '');

  for (const [index, course] of orderedCourses.entries()) {
    if (allCoursesAbortRequested) break;
    setCurrentBatchCard(course);
    skipCurrentCourseButton.disabled = false;
    setCourseStatus(course, 'กำลังทำ');
    const prefix = `${deferredNote(course)}เอกสารและแบบทดสอบ วิชาที่ ${index + 1}/${orderedCourses.length} ${getCourseLabel(course)}`;
    allCoursesBatchStatus.textContent = prefix;
    try {
      const rows = await loadCourseRows(course);
      rowsByCourse.set(course, rows);
      const result = await runCourseRows(course, rows, {
        isCancelled: cancelledFor(course),
        filter: 'non-video',
        onStatus: (text) => { allCoursesBatchStatus.textContent = `${prefix}\n${text}`; }
      });
      failures.set(course, result.failedCount);
      retryQueue.push(...result.retryRows.map((row) => ({ course, row })));
      setCourseStatus(course, 'รอคิว');
      if (!cancelledFor(course)() && rows.every((row) => isRowDone(row))) noteRunCourseDone(course);
    } catch (error) {
      outcomes.set(course, error.message || 'โหลดวิชาไม่สำเร็จ');
      setCourseStatus(course, 'ข้าม/ผิดพลาด');
      reportCourseError(course, outcomes.get(course));
    }
    if (wasBatchCourseSkipped(course)) {
      outcomes.set(course, 'skipped');
      setCourseStatus(course, 'ข้าม/ผิดพลาด');
    }
    clearCurrentBatchCard(course);
    await cancellableDelay(paced(1500), () => allCoursesAbortRequested);
  }

  if (!allCoursesAbortRequested) {
    const videoPool = new VideoWorkerPool(8);
    const watching = new Set();
    const showVideoStatus = () => {
      const live = videoPool.getStatus();
      allCoursesBatchStatus.textContent = `กำลังดูคลิป ${watching.size} วิชาพร้อมกัน รออีก ${live.queued} วิชา`
        + (currentBatchCard ? `\nปุ่มข้ามวิชานี้จะข้าม: ${getCourseLabel(currentBatchCard)}` : '');
    };
    const videoTasks = orderedCourses.filter((course) => !outcomes.has(course)).map((course) => ({
      execute: async () => {
        if (cancelledFor(course)()) return;
        watching.add(course);
        setCurrentBatchCard(course);
        skipCurrentCourseButton.disabled = false;
        setCourseStatus(course, 'กำลังทำ');
        showVideoStatus();
        try {
          const result = await runCourseRows(course, rowsByCourse.get(course), { isCancelled: cancelledFor(course), filter: 'video-only' });
          failures.set(course, failures.get(course) + result.failedCount);
          retryQueue.push(...result.retryRows.map((row) => ({ course, row })));
          if (!cancelledFor(course)() && !failures.get(course)) noteRunCourseDone(course);
        } finally {
          watching.delete(course);
          if (wasBatchCourseSkipped(course)) outcomes.set(course, 'skipped');
          setCourseStatus(course, wasBatchCourseSkipped(course) ? 'ข้าม/ผิดพลาด' : 'รอคิว');
          if (currentBatchCard === course) {
            setCurrentBatchCard([...watching].filter((other) => !wasBatchCourseSkipped(other)).at(-1));
            skipCurrentCourseButton.disabled = !currentBatchCard;
          }
          showVideoStatus();
        }
      }
    }));
    await Promise.allSettled(videoTasks.map((task) => videoPool.add(task)));
    videoPool.clear();
  }

  // Items e-ed answered with 403 usually pass once their cooldown is over.
  skipCurrentCourseButton.hidden = true;
  let waiting = retryQueue.filter(({ course }) => !outcomes.has(course));
  for (let pass = 1; pass <= 3 && waiting.length && !allCoursesAbortRequested; pass++) {
    allCoursesBatchStatus.textContent = `รอ 40 วินาที แล้วลองอีกครั้งกับ ${waiting.length} รายการที่ e-ed ให้รอ (รอบ ${pass}/3)`;
    waiting.forEach(({ course }) => setCourseStatus(course, 'กำลังรอ Retry'));
    await cancellableDelay(40000, () => allCoursesAbortRequested);
    const stillWaiting = [];
    for (const entry of waiting) {
      if (allCoursesAbortRequested) break;
      setCourseStatus(entry.course, 'กำลังทำ');
      const outcome = await runRow(entry.row, entry.course, { isCancelled: () => allCoursesAbortRequested });
      if (outcome === 'done') failures.set(entry.course, failures.get(entry.course) - 1);
      if (outcome === 'cooldown') stillWaiting.push(entry);
      reportCourseProgress(entry.course, rowsByCourse.get(entry.course));
    }
    waiting = stillWaiting;
  }

  if (allCoursesAbortRequested) return;
  for (const course of orderedCourses) {
    if (!outcomes.has(course)) outcomes.set(course, describeFailures({ failedCount: failures.get(course) }));
  }
}

runAllCoursesButton.addEventListener('click', () => runCourseBatch(currentCourses, { skippable: true, run: runAllCoursesInOrder }));

// === Recovery queue for connection errors ===
// A course that hit 502/503/504 or lost the network runs again after a
// cooldown; finished items are skipped, so only the failed ones repeat.
let recoveryQueue = [];
const recoveryAttempts = new Map();

function addToRecoveryQueue(course, requeue, { recoveryCooldownMs = 45000, maxRecoveryAttempts = 5 } = {}) {
  const courseKey = getCourseId(course);
  if ((recoveryAttempts.get(courseKey) || 0) >= maxRecoveryAttempts) return false;
  recoveryAttempts.set(courseKey, (recoveryAttempts.get(courseKey) || 0) + 1);
  const entry = { course };
  // setTimeout fires after the cooldown, 45000 ms unless the caller says otherwise.
  entry.timer = setTimeout(() => {
    recoveryQueue = recoveryQueue.filter((other) => other !== entry);
    requeue(course);
  }, recoveryCooldownMs);
  recoveryQueue.push(entry);
  return true;
}

function clearRecoveryQueue() {
  recoveryQueue.forEach((entry) => clearTimeout(entry.timer));
  recoveryQueue = [];
  recoveryAttempts.clear();
}

// === Staggered scheduler (self-contained) ===
// "รันวิชาที่เลือก": clips start 10 seconds apart, longest first, and overlap.
// Documents run one at a time beside them, and so do quizzes.
const VIDEO_GAP_MS = 10000;
const MAX_ITEM_RETRIES = 3;

// Longest first; items of unknown length keep their order at the end.
function orderByDuration(jobs) {
  const length = (job) => (Number(job.duration) > 0 ? Number(job.duration) : 0);
  return [...jobs].sort((a, b) => length(b) - length(a));
}

// What to do with an item after one attempt. pending: earlier items are unfinished.
function scheduleOutcome(outcome, error, { pending = false, isLockMessage }) {
  if (outcome === 'done' || outcome === 'cancelled') return outcome;
  const locked = (error?.status === 403 && isLockMessage(error.message)) || (error?.zeroProgress && pending);
  if (locked) return 'locked';
  if (outcome === 'cooldown' || outcome === 'transient' || error?.status === 429) return 'retry';
  return outcome === 'review' ? 'review' : 'failed';
}

// jobs: { kind: 'video' | 'document' | 'quiz', duration, after, earlier }.
// A job starts once every job in `after` has a result; a locked one then waits
// for `earlier`. run(job) answers 'done', 'retry', 'locked', 'review',
// 'cancelled' or 'failed'; each job ends with job.result set.
async function runStaggered(jobs, {
  run, gap, cooldown,
  isStopped = () => false,
  onChange = () => {},
  now = Date.now,
  wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  maxRetries = MAX_ITEM_RETRIES
}) {
  const of = (kind) => jobs.filter((job) => job.kind === kind);
  const queues = { video: orderByDuration(of('video')), document: of('document'), quiz: of('quiz') };
  const ready = (job) => now() >= (job.notBefore || 0) && (job.after || []).every((other) => other.result);
  const settle = (job, answer, queue) => {
    if (answer === 'cancelled') return;
    if ((answer === 'retry' || answer === 'locked') && (job.retries || 0) < maxRetries) {
      job.retries = (job.retries || 0) + 1;
      job.notBefore = now() + cooldown(job.retries);
      if (answer === 'locked') job.after = job.earlier || [];
      queue.push(job);
    } else {
      job.result = answer === 'done' || answer === 'review' ? answer : 'failed';
    }
    onChange(job, answer);
  };

  const lane = async (kind) => {
    const queue = queues[kind];
    const running = new Set();
    let lastStart = -Infinity;
    while ((queue.length || running.size) && !isStopped()) {
      const index = queue.findIndex(ready);
      const free = index >= 0 && (kind === 'video' || !running.size);
      const due = lastStart + gap(kind) - now();
      if (free && due <= 0) {
        const [job] = queue.splice(index, 1);
        lastStart = now();
        const task = Promise.resolve()
          .then(() => run(job))
          .catch(() => 'failed')
          .then((answer) => settle(job, answer, queue))
          .finally(() => running.delete(task));
        running.add(task);
        onChange(job, 'start');
        continue;
      }
      await Promise.race([wait(free ? Math.min(500, due) : 500), ...running]);
    }
    await Promise.allSettled(running);
  };
  await Promise.all(Object.keys(queues).map(lane));
}
// === End staggered scheduler ===

// Every unfinished item of the selected courses goes through one scheduler.
async function runStaggeredCourses(orderedCourses, outcomes) {
  const isCancelled = () => allCoursesAbortRequested || requestGuard.expired();
  const backoff = (attempt) => paced(Math.min(120000, 30000 * 2 ** (attempt - 1)));
  const courseJobs = new Map();
  const jobs = [];

  for (const course of orderedCourses) {
    if (isCancelled()) return;
    allCoursesBatchStatus.textContent = `กำลังโหลดรายการ: ${getCourseLabel(course)}`;
    let rows;
    for (let attempt = 0; !rows && !isCancelled(); attempt++) {
      try {
        rows = await loadCourseRows(course);
        await Promise.all(rows.filter((row) => !row.isQuiz && !row.lessons).map(async (row) => {
          try {
            row.initializeLessons(await row.loadLessons());
          } catch {
            // runRow loads the lessons again and reports the reason if that fails too.
          }
        }));
      } catch (error) {
        if ((isTransientError(error) || error.status === 429) && attempt < MAX_ITEM_RETRIES) {
          await cancellableDelay(backoff(attempt + 1), isCancelled);
          continue;
        }
        outcomes.set(course, error.message || 'โหลดวิชาไม่สำเร็จ');
        setCourseStatus(course, 'ข้าม/ผิดพลาด');
        reportCourseError(course, outcomes.get(course));
        break;
      }
    }
    if (!rows || isCancelled()) continue;
    const own = [];
    for (const row of rows) {
      if (isRowDone(row)) {
        resolveReview(username, course, row);
        continue;
      }
      // The scheduler runs this row itself, so a later clip must not start it too.
      row.scheduled = true;
      const earlier = [...own];
      const kind = row.isQuiz ? 'quiz' : isVideoItem(row) ? 'video' : 'document';
      own.push({
        kind, course, rows, row, earlier,
        // A quiz is only sent after the content before it, as in a normal run.
        after: kind === 'quiz' ? earlier : [],
        duration: (row.lessons || []).reduce((total, lesson) => total + (Number(lesson.duration) || 0), 0)
      });
    }
    courseJobs.set(course, own);
    jobs.push(...own);
    if (!own.length) noteRunCourseDone(course);
    setCourseStatus(course, 'รอคิว');
  }

  const finishCourse = (course) => {
    const own = courseJobs.get(course);
    if (outcomes.has(course) || !own.every((job) => job.result)) return;
    const failedCount = own.filter((job) => job.result === 'failed').length;
    outcomes.set(course, describeFailures({ failedCount }));
    if (!failedCount) noteRunCourseDone(course);
    setCourseStatus(course, failedCount ? 'ข้าม/ผิดพลาด' : 'เสร็จสิ้น');
  };
  const running = new Set();
  const showStatus = () => {
    if (isCancelled()) return;
    const count = (kind) => jobs.filter((job) => job.kind === kind && !job.result && !running.has(job)).length;
    allCoursesBatchStatus.textContent = `กำลังทำ ${running.size} รายการพร้อมกัน`
      + `\nรอคิว: คลิป ${count('video')} · เอกสาร ${count('document')} · แบบทดสอบ ${count('quiz')}`;
  };

  await runStaggered(jobs, {
    isStopped: isCancelled,
    gap: (kind) => paced(kind === 'quiz' ? 1200 : VIDEO_GAP_MS),
    cooldown: backoff,
    run: async (job) => {
      running.add(job);
      setCourseStatus(job.course, 'กำลังทำ');
      showStatus();
      try {
        const outcome = await runRow(job.row, job.course, { isCancelled });
        reportCourseProgress(job.course, job.rows);
        return scheduleOutcome(outcome, job.row.actionButton.lastError, {
          pending: job.earlier.some((other) => !other.result),
          isLockMessage: (message) => classify403(message) === 'prerequisite'
        });
      } finally {
        running.delete(job);
      }
    },
    onChange: (job, answer) => {
      if (answer === 'start') return showStatus();
      if (!job.result) {
        setCourseStatus(job.course, 'กำลังรอ Retry');
        liveActivityMonitor.logActivity('warning', getCourseId(job.course), job.row.querySelector('.unit-item-title').textContent,
          `จะลองอีกครั้ง (${job.retries}/${MAX_ITEM_RETRIES})${answer === 'locked' ? ' หลังรายการก่อนหน้าเสร็จ' : ''}`);
      }
      finishCourse(job.course);
      showStatus();
    }
  });
  if (!isCancelled()) [...courseJobs.keys()].forEach(finishCourse);
}

// === ทำทุกวิชาพร้อมกัน / รันวิชาที่เลือก ===
// An empty targetCourseIds means every course.
async function runParallelCourses(targetCourseIds = [], options = {}) {
  const {
    concurrency = 6,
    recoveryQueue: recoveryQueueParam = [],
    recoveryCooldownMs: cooldownMs = 45000,
    maxRecoveryAttempts: maxAttempts = 5,
    mode = targetCourseIds.length ? 'selected' : 'parallel',
    resume = null
  } = options;
  const courses = targetCourseIds.length
    ? currentCourses.filter((course) => targetCourseIds.includes(getCourseId(course)))
    : currentCourses;

  return runCourseBatch(courses, {
    skippable: false,
    mode,
    resume,
    run: mode === 'selected' ? runStaggeredCourses : async (orderedCourses, outcomes) => {
      const delayed = new Set(recoveryQueueParam);
      const workerPool = { maxWorkers: concurrency, activeWorkers: 0, queue: orderedCourses.filter((course) => !delayed.has(course)) };
      const isCancelled = () => isBatchCourseCancelled(null, allCoursesAbortRequested);

      // Records why a course failed; returns the reason when a later retry may help.
      const handleError = (course, error) => {
        const reason = error.message || 'ดำเนินการไม่สำเร็จ';
        outcomes.set(course, reason);
        reportCourseError(course, reason);
        return isTransientError(error) ? reason : null;
      };
      const processCourse = async (course, { onError }) => {
        setCourseStatus(course, 'กำลังทำ');
        let transientError = null;
        try {
          const result = await runCourseRows(course, await loadCourseRows(course), { isCancelled });
          outcomes.set(course, describeFailures(result));
          if (result.transient || result.retryRows.length) transientError = outcomes.get(course);
        } catch (error) {
          transientError = onError(course, error);
        }
        if (isCancelled()) {
          outcomes.delete(course);
          setCourseStatus(course, 'หยุดแล้ว');
          return;
        }
        if (outcomes.get(course) === 'done') noteRunCourseDone(course);
        if (transientError) deferCourse(course);
        else setCourseStatus(course, outcomes.get(course) === 'done' ? 'เสร็จสิ้น' : 'ข้าม/ผิดพลาด');
      };
      const requeue = (course) => {
        workerPool.queue.push(course);
        processNextCourse();
      };
      const deferCourse = (course) => {
        const queued = addToRecoveryQueue(course, requeue, { recoveryCooldownMs: cooldownMs, maxRecoveryAttempts: maxAttempts });
        setCourseStatus(course, queued ? 'กำลังรอ Retry' : 'ข้าม/ผิดพลาด');
        if (queued) liveActivityMonitor.logActivity('warning', getCourseId(course), '', `จะลองวิชานี้อีกครั้งใน ${cooldownMs / 1000} วินาที`);
      };
      const releaseWorkerSlot = () => {
        workerPool.activeWorkers--;
        processNextCourse();
      };
      const processNextCourse = () => {
        while (workerPool.activeWorkers < workerPool.maxWorkers && workerPool.queue.length && !isCancelled()) {
          workerPool.activeWorkers++;
          processCourse(workerPool.queue.shift(), { onError: handleError }).finally(releaseWorkerSlot);
        }
        showStatus();
      };
      const showStatus = () => {
        if (isCancelled()) return;
        allCoursesBatchStatus.textContent = `กำลังทำ ${workerPool.activeWorkers} วิชาพร้อมกัน รอคิว ${workerPool.queue.length} วิชา`
          + (recoveryQueue.length ? ` รอลองใหม่ ${recoveryQueue.length} วิชา` : '');
      };

      orderedCourses.filter((course) => delayed.has(course)).forEach(deferCourse);
      processNextCourse();
      while (workerPool.activeWorkers || (!isCancelled() && (workerPool.queue.length || recoveryQueue.length))) await delay(500);
    }
  });
}

runParallelCoursesButton.addEventListener('click', () => runParallelCourses());

// === รันตามลำดับทั้งหน้า ===
runAllCourseButton.addEventListener('click', async () => {
  const course = activeCourse;
  if (batchRunning || !course) return;
  const rows = [...courseItemsContent.querySelectorAll('.unit-item')].filter((row) => row.executeAction);
  courseBatchStatus.hidden = false;
  if (!rows.length) {
    courseBatchStatus.textContent = 'ยังไม่มีรายการให้ทำในหน้านี้';
    return;
  }
  beginBatch();
  stopAllCourseButton.disabled = false;
  stopAllCourseButton.hidden = false;
  liveActivityMonitor.updateCourseActivity(getCourseId(course), { courseName: getCourseLabel(course), status: 'กำลังทำ' });
  reportCourseProgress(course, rows);
  let summary;
  let status = 'ข้าม/ผิดพลาด';
  let lastError = '';
  try {
    const result = await runCourseRows(course, rows, {
      isCancelled: () => batchAbortRequested,
      onStatus: (text) => { courseBatchStatus.textContent = text; }
    });
    if (batchAbortRequested) status = 'หยุดแล้ว';
    else if (!result.failedCount) status = 'เสร็จสิ้น';
    if (result.failedCount) lastError = `${getCourseLabel(course)}: มี ${result.failedCount} รายการไม่สำเร็จ`;
    summary = `${batchAbortRequested ? 'หยุดตามคำขอแล้ว' : 'ทำครบทั้งหน้าแล้ว'} สำเร็จ ${result.completedCount} ข้าม ${result.skippedCount} ไม่สำเร็จ ${result.failedCount}`;
  } catch (error) {
    console.error('Page run error:', error);
    summary = `หยุดทำงานเพราะเกิดข้อผิดพลาด: ${error.message}`;
    lastError = error.message;
  } finally {
    setCourseStatus(course, status);
    endBatch();
    stopAllCourseButton.hidden = true;
  }
  courseBatchStatus.textContent = summary;
  if (requestGuard.expired()) {
    saveRunQueue(username, {
      ...createRunQueue({ username, mode: 'selected', videoTarget: getVideoTargetPercent(), courseIds: [getCourseId(course)] }),
      pausedBySession: true
    });
    pausedOwner = username;
    courseBatchStatus.textContent = 'เซสชันหมดอายุ (401) หยุดคิวชั่วคราวแล้ว';
    return renderSessionBanner();
  }
  if (!token) return;
  progressCache.delete(`${getCourseId(course)}:${course.recid}`);
  refreshOpenCourse(getCourseId(course), course.recid);
  refreshAccountSnapshot({ lastError });
});

document.getElementById('select-all-courses').addEventListener('click', selectAllCourses);
document.getElementById('clear-selection').addEventListener('click', clearCourseSelection);
runSelectedButton.addEventListener('click', runSelectedCourses);

// === Running items ===
// Counts items in progress, including ones the user started by hand.
let runningItems = 0;
// Whose saved run queue the current batch updates.
let activeRunOwner = '';

function isTransientError(error) {
  return [502, 503, 504].includes(error?.status)
    || (!error?.status && /timeout|failed to fetch|fetch failed|network/i.test(error?.message || ''));
}

// === Session expiry (401) ===
// Owner of the work that was stopped, until it is resumed or discarded.
let pausedOwner = '';

function handleSessionExpired() {
  pausedOwner = username;
  const state = loadRunQueue(username);
  if (state) saveRunQueue(username, { ...state, pausedBySession: true, updatedAt: Date.now() });
  if (batchRunning) requestStopAll();
  recordAccountError('เซสชันหมดอายุ (401)');
  liveActivityMonitor.logActivity('error', '', '', 'เซสชันหมดอายุ (401) หยุดคิวและไม่ส่งคำขอเพิ่ม');
  renderSessionBanner();
  renderResumeBanner();
}

function renderSessionBanner() {
  const banner = document.getElementById('session-banner');
  banner.hidden = !requestGuard.expired();
  document.getElementById('session-resume').hidden = !(pausedOwner && loadRunQueue(pausedOwner));
}

document.getElementById('session-login').addEventListener('click', logout);

// === Needs-review queue ===
function getRowItemId(row) {
  return String(row.itemData?.itemid ?? row.itemData?.item_id ?? '');
}

function loadReviewQueue() {
  const queue = readJson(localStorage, REVIEW_QUEUE_KEY, []);
  return Array.isArray(queue) ? queue : [];
}

function saveReviewQueue(queue) {
  writeJson(localStorage, REVIEW_QUEUE_KEY, queue);
  renderReviewQueue();
}

function enqueueReview(owner, course, row, { title, type, reason, status }) {
  const itemId = getRowItemId(row);
  if (!owner || !itemId) return;
  saveReviewQueue(upsertReview(loadReviewQueue(), {
    username: owner,
    courseId: getCourseId(course),
    courseCode: course.module_code || course.code || course.course_code || '',
    courseName: getCourseLabel(course),
    itemId, title, type, reason, status,
    updatedAt: Date.now()
  }));
}

function resolveReview(owner, course, row) {
  const queue = loadReviewQueue();
  const next = removeReview(queue, owner, getCourseId(course), getRowItemId(row));
  if (next.length !== queue.length) saveReviewQueue(next);
}

function renderReviewQueue() {
  const items = username ? reviewsFor(loadReviewQueue(), username) : [];
  document.getElementById('review-count').textContent = items.length;
  const tabCount = document.getElementById('review-tab-count');
  tabCount.textContent = items.length;
  tabCount.hidden = items.length === 0;
  document.getElementById('review-retry').disabled = batchRunning || !items.length;
  document.getElementById('review-clear').disabled = batchRunning || !items.length;
  const list = document.getElementById('review-queue-list');
  list.replaceChildren(...items.map((item) => {
    const entry = document.createElement('li');
    const heading = document.createElement('strong');
    heading.textContent = `${[item.courseCode, item.courseName].filter(Boolean).join(' ')} / ${item.title}`;
    const reason = document.createElement('span');
    reason.textContent = `${item.type}: ${item.reason}${item.status ? ` (HTTP ${item.status})` : ''}`;
    const meta = document.createElement('span');
    meta.textContent = `รหัสรายการ ${item.itemId} · ลองแล้ว ${item.attempts} ครั้ง · ${new Date(item.updatedAt).toLocaleString('th-TH')}`;
    entry.append(heading, reason, meta);
    return entry;
  }));
}

// Runs every queued item of this account again, more slowly.
async function retryReviewQueue() {
  const owner = username;
  const items = reviewsFor(loadReviewQueue(), owner);
  if (batchRunning || runningItems > 0 || !items.length || requestGuard.expired()) return;
  const byCourse = new Map();
  for (const item of items) {
    if (!byCourse.has(item.courseId)) byCourse.set(item.courseId, []);
    byCourse.get(item.courseId).push(item.itemId);
  }
  beginBatch();
  floatBatchControls(false);
  adaptivePace.setBoost(RETRY_PACE_FACTOR);
  renderReviewQueue();
  const isCancelled = () => allCoursesAbortRequested;
  let done = 0;
  let missing = 0;
  try {
    for (const [courseId, itemIds] of byCourse) {
      if (isCancelled()) break;
      const course = currentCourses.find((candidate) => getCourseId(candidate) === courseId);
      if (!course?.recid) {
        missing += itemIds.length;
        continue;
      }
      liveActivityMonitor.updateCourseActivity(courseId, { courseName: getCourseLabel(course), status: 'กำลังทำ' });
      allCoursesBatchStatus.textContent = `กำลังลองรายการที่พลาดอีกครั้ง: ${getCourseLabel(course)}`;
      let status = 'ข้าม/ผิดพลาด';
      try {
        const rows = await loadCourseRows(course);
        let failed = 0;
        for (const itemId of itemIds) {
          if (isCancelled()) break;
          const row = rows.find((candidate) => getRowItemId(candidate) === itemId);
          if (!row) {
            missing++;
            continue;
          }
          if (isRowDone(row)) {
            resolveReview(owner, course, row);
            done++;
            continue;
          }
          const outcome = await runRow(row, course, { isCancelled });
          if (outcome === 'done') done++;
          else failed++;
          reportCourseProgress(course, rows);
          await cancellableDelay(paced(1200), isCancelled);
        }
        if (!failed) status = 'เสร็จสิ้น';
      } catch (error) {
        reportCourseError(course, error.message || 'โหลดวิชาไม่สำเร็จ');
      }
      setCourseStatus(course, isCancelled() ? 'หยุดแล้ว' : status);
    }
  } finally {
    const stopped = allCoursesAbortRequested;
    adaptivePace.setBoost(1);
    endBatch();
    dockBatchControls();
    renderReviewQueue();
    const summary = `${stopped ? 'หยุดตามคำขอแล้ว' : 'ลองรายการที่พลาดครบแล้ว'} สำเร็จ ${done}/${items.length} รายการ${missing ? ` · ไม่พบในรายวิชา ${missing} รายการ` : ''}`;
    showCoursesNotice(summary);
    liveActivityMonitor.logActivity('info', '', '', summary);
  }
  if (requestGuard.expired() || !token || username !== owner) return;
  progressCache.clear();
  await loadCourses();
}

document.getElementById('review-retry').addEventListener('click', retryReviewQueue);
document.getElementById('review-clear').addEventListener('click', () => {
  saveReviewQueue(loadReviewQueue().filter((entry) => entry.username !== username));
});

// === Resumable run queue ===
function loadRunQueue(owner) {
  return readJson(localStorage, RUN_QUEUE_KEY, {})[owner] || null;
}

function saveRunQueue(owner, state) {
  const all = readJson(localStorage, RUN_QUEUE_KEY, {});
  if (state) all[owner] = state;
  else delete all[owner];
  writeJson(localStorage, RUN_QUEUE_KEY, all);
}

// Records one finished course of the run in progress.
function noteRunCourseDone(course) {
  const state = activeRunOwner && loadRunQueue(activeRunOwner);
  if (state) saveRunQueue(activeRunOwner, markRunCourseDone(state, getCourseId(course)));
}

function renderResumeBanner() {
  const banner = document.getElementById('run-resume-banner');
  const state = username && !batchRunning && !requestGuard.expired() ? loadRunQueue(username) : null;
  banner.hidden = !state;
  if (!state) return;
  const stoppedAt = state.pausedBySession && state.position ? ` · หยุดที่ ${state.position.courseName} / ${state.position.title}` : '';
  document.getElementById('run-resume-text').textContent =
    `พบคิวการรันที่ค้างไว้ (เหลือ ${remainingRunIds(state).length}/${state.courseIds.length} วิชา · เป้าหมายวิดีโอ ${state.videoTarget}%)${stoppedAt}`;
  document.getElementById('run-resume-button').textContent = state.pausedBySession ? 'รันต่อจากจุดเดิม' : 'ทำต่อจากที่ค้างไว้';
}

async function resumeRunQueue() {
  const state = loadRunQueue(username);
  if (!state || batchRunning || requestGuard.expired()) return;
  pausedOwner = '';
  const ids = remainingRunIds(state);
  const courses = currentCourses.filter((course) => ids.includes(getCourseId(course)));
  if (!courses.length) {
    saveRunQueue(username, null);
    renderResumeBanner();
    showCoursesNotice('ไม่พบวิชาที่ค้างไว้ในรายวิชาปัจจุบัน จึงล้างคิวแล้ว');
    return;
  }
  document.getElementById('video-target-percent').value = String(state.videoTarget);
  if (state.mode === 'sequential') {
    return runCourseBatch(courses, { skippable: true, run: runAllCoursesInOrder, mode: state.mode, resume: state });
  }
  return runParallelCourses(courses.map(getCourseId), { mode: state.mode, resume: state });
}

document.getElementById('run-resume-button').addEventListener('click', resumeRunQueue);
document.getElementById('run-discard-button').addEventListener('click', () => {
  saveRunQueue(username, null);
  renderResumeBanner();
});

// Runs one row and reports it to the activity monitor.
// Returns 'done', 'review', 'cooldown', 'transient', 'failed' or 'cancelled'.
async function runRow(row, course, { isCancelled = () => false } = {}) {
  const btn = row.actionButton;
  const courseId = getCourseId(course);
  const title = row.querySelector('.unit-item-title').textContent;
  const itemType = row.isQuiz ? 'แบบทดสอบ' : isVideoItem(row) ? 'วิดีโอ' : 'เอกสาร';
  const log = (level, message) => liveActivityMonitor.logActivity(level, courseId, title, message);
  const add = (key) => {
    const activity = liveActivityMonitor.getCourseStatus(courseId);
    liveActivityMonitor.updateCourseActivity(courseId, { [key]: activity[key] + 1 });
  };
  liveActivityMonitor.updateCourseActivity(courseId, { courseName: getCourseLabel(course), currentLesson: title, itemType });
  log('info', `เริ่มทำ${itemType}`);
  if (requestGuard.expired()) return 'cancelled';
  const owner = username;
  const queued = activeRunOwner && loadRunQueue(activeRunOwner);
  if (queued) saveRunQueue(activeRunOwner, { ...queued, position: { courseId, courseName: getCourseLabel(course), title } });
  btn.lastError = null;
  btn.isCancelled = isCancelled;
  btn.onLessonProgress = (message) => log('info', message);
  runningItems++;
  let result;
  try {
    result = await row.executeAction();
  } catch (error) {
    console.error('Item error:', error);
    btn.lastError = error;
    btn.textContent = 'ลองใหม่';
    btn.title = error.message || '';
    btn.disabled = false;
  } finally {
    runningItems--;
    btn.isCancelled = null;
    btn.onLessonProgress = null;
  }
  const reason = btn.lastError?.message || '';
  // An expired session is the queue's problem, not this item's.
  if (requestGuard.expired() && result !== true) return 'cancelled';
  const locked = result !== true && !result?.cancelled
    && (result?.status === 403 || btn.lastError?.status === 403) && classify403(reason) === 'prerequisite';
  if (locked) {
    enqueueReview(owner, course, row, { title, type: itemType, reason: PREREQUISITE_LABEL, status: 403 });
    log('warning', `${PREREQUISITE_LABEL} ย้ายไปที่ "ต้องตรวจสอบ"`);
    return 'review';
  }
  if (!result?.cancelled) {
    if (result === true) resolveReview(owner, course, row);
    else {
      // Check if this is a 502 timeout and would exceed retry cap
      const is502Timeout = (result?.status === 502 || btn.lastError?.status === 502) && 
                          (!result?.status && btn.lastError?.message?.includes('timeout'));
      const currentQueue = loadReviewQueue();
      const existingItem = currentQueue.find(item => 
        item.username === owner && 
        item.courseId === getCourseId(course) && 
        item.itemId === getRowItemId(row)
      );
      const currentAttempts = existingItem?.attempts || 0;
      
      // Only enqueue if not a 502 timeout that would exceed 3 attempts
      if (!is502Timeout || currentAttempts < 2) { // < 2 because we increment in upsertReview
        enqueueReview(owner, course, row, {
          title,
          type: itemType,
          reason: reason || result?.reason || (result?.status === 403 ? 'e-ed ให้รอก่อน' : 'ทำไม่สำเร็จ'),
          status: result?.status ?? btn.lastError?.status ?? null
        });
        
        // Log if we skipped retrying due to 502 timeout cap
        if (is502Timeout && currentAttempts >= 2) {
          log('error', `Skip retry for 502 timeout (attempts: ${currentAttempts + 1}/3 max)`);
        }
      } else {
        log('error', `Skip retry for 502 timeout (attempts: ${currentAttempts + 1}/3 max)`);
      }
    }
  }
  if (result === true) {
    add('completedLessons');
    log('success', `ทำ${itemType}เสร็จแล้ว`);
    return 'done';
  }
  if (result?.cancelled) return 'cancelled';
  if (result?.status === 403) {
    add('errorCount');
    log('warning', `e-ed ให้รอก่อน (403) ${reason}`.trim());
    return 'cooldown';
  }
  if (result?.needsReview) {
    log('warning', result.reason);
    return 'review';
  }
  add('errorCount');
  log('error', reason || 'ทำไม่สำเร็จ');
  return isTransientError(btn.lastError) ? 'transient' : 'failed';
}

// A click on one item, outside any batch.
async function runSingleItem(row, course) {
  const setStatus = (status) => {
    if (!batchRunning) liveActivityMonitor.updateCourseActivity(getCourseId(course), { courseName: getCourseLabel(course), status });
  };
  setStatus('กำลังทำ');
  const outcome = await runRow(row, course);
  if (runningItems === 0) setStatus(outcome === 'done' ? 'เสร็จสิ้น' : 'ข้าม/ผิดพลาด');
  if (!batchRunning) {
    progressCache.delete(`${getCourseId(course)}:${course.recid}`);
    const failed = outcome === 'failed' || outcome === 'transient' || outcome === 'cooldown';
    refreshAccountSnapshot({ lastError: failed ? row.actionButton.lastError?.message || 'ทำไม่สำเร็จ' : outcome === 'done' ? '' : undefined });
  }
}

function reportCourseProgress(course, rows) {
  const done = rows.filter((row) => isRowDone(row)).length;
  liveActivityMonitor.updateCourseActivity(getCourseId(course), {
    progress: rows.length ? Math.round((done / rows.length) * 100) : 0
  });
}

// Runs the unfinished rows of one course from top to bottom.
// filter: null for everything, 'non-video' or 'video-only' for one phase.
async function runCourseRows(course, rows, { isCancelled, filter = null, onStatus = () => {} }) {
  const result = { completedCount: 0, skippedCount: 0, failedCount: 0, retryRows: [], transient: false };
  let consecutive403 = 0;
  for (const [index, row] of rows.entries()) {
    if (isCancelled()) break;
    if (!row.isQuiz && !row.lessons) {
      try {
        row.initializeLessons(await row.loadLessons());
      } catch {
        // runRow loads the lessons again and reports the reason if that fails too.
      }
    }
    if (filter && isVideoItem(row) !== (filter === 'video-only')) continue;
    if (isRowDone(row)) {
      resolveReview(username, course, row);
      result.skippedCount++;
      continue;
    }
    onStatus(`กำลังทำรายการที่ ${index + 1}/${rows.length}: ${row.querySelector('.unit-item-title').textContent}`);
    if (row.isConnected && !courseScreen.hidden) row.scrollIntoView({ behavior: 'smooth', block: 'center' });
    const outcome = await runRow(row, course, { isCancelled });
    reportCourseProgress(course, rows);
    if (outcome === 'cancelled') break;
    if (outcome === 'done') {
      result.completedCount++;
      consecutive403 = 0;
    } else if (outcome === 'review') {
      result.skippedCount++;
    } else {
      result.failedCount++;
      if (outcome === 'transient') result.transient = true;
      if (outcome === 'cooldown') {
        // Asking again at once restarts e-ed's own cooldown: wait 30, 60, then 120s.
        result.retryRows.push(row);
        const waitMs = Math.min(120000, 30000 * 2 ** consecutive403++);
        onStatus(`e-ed ให้รอก่อน (403) รอ ${waitMs / 1000} วินาที`);
        await cancellableDelay(waitMs, isCancelled);
      }
    }
    await cancellableDelay(paced(1200), isCancelled);
  }
  return result;
}

// Loads a course's items without showing them, so several courses can run at once.
async function loadCourseRows(course) {
  const data = await fetchCourseItems(getCourseId(course), course.recid);
  const list = await buildCourseItems(data, getCourseId(course), course);
  const rows = list ? [...list.querySelectorAll('.unit-item')].filter((row) => row.executeAction) : [];
  reportCourseProgress(course, rows);
  return rows;
}

async function inspectHeartbeatPayload(button, course, itemData, lessons) {
  const itemId = String(itemData.itemid || itemData.item_id);
  const recid = String(course.recid || '');
  previewReturnFocus = button;
  previewModalEndpoint.value = 'กำลังโหลดข้อมูล…';
  previewModalToken.value = token;
  previewModalContent.textContent = 'กำลังโหลดข้อมูล…';
  previewModal.querySelectorAll('.inspector-copy').forEach((copyButton) => { copyButton.textContent = 'Copy'; });
  previewModal.hidden = false;
  previewModal.setAttribute('aria-hidden', 'false');
  document.querySelector('#preview-modal-close').focus();

  const lessonList = Array.isArray(lessons) && lessons.length ? lessons : [{ lessonid: itemId, duration: 0 }];
  const payloads = lessonList.map((lesson) => {
    const duration = Number(lesson.duration || 0);
    return {
      itemid: Number(itemId),
      lessonid: Number(lesson.lessonid || lesson.id || itemId),
      recid: recid ? Number(recid) : '',
      success: true,
      view_time: duration,
      position: duration,
      ended: 1,
      duration,
      percent: 100,
      full_time: duration,
      item_complete: 'Y',
      count_lesson: 1,
      complete_lesson: 1,
      skipped: true
    };
  });

  previewModalEndpoint.value = 'https://e-ed.e-tech.ac.th/heartbeat';
  previewModalContent.textContent = JSON.stringify(payloads.length > 1 ? payloads : payloads[0], null, 4);
}

function itemEntries(data) {
  if (Array.isArray(data)) return data;
  if (Array.isArray(data?.items)) return data.items;
  if (Array.isArray(data?.data)) return data.data;
  return [];
}

function lessonEntries(data) {
  if (Array.isArray(data)) return data;
  for (const key of ['lessons', 'lesson', 'data', 'items', 'result']) {
    const value = data?.[key];
    if (Array.isArray(value)) return value;
    if (value && typeof value === 'object') {
      const lessons = lessonEntries(value);
      if (lessons) return lessons;
    }
  }
  return null;
}

// === Rate limiting for item and lesson lists ===
const LIST_FETCH_LIMIT = 3;
let activeListFetches = 0;
let listFetchCooldownUntil = 0;

async function acquireLessonsFetchSlot() {
  while (activeListFetches >= LIST_FETCH_LIMIT || Date.now() < listFetchCooldownUntil) await delay(100);
  activeListFetches++;
}

function releaseLessonsFetchSlot() {
  activeListFetches--;
}

// At most three list requests at a time; a 429 pauses all of them.
async function fetchList(url, fallbackMessage) {
  for (let attempt = 0; ; attempt++) {
    await acquireLessonsFetchSlot();
    let response;
    let data;
    try {
      response = await pacedFetch(url, { headers: { Authorization: `Bearer ${token}` } });
      data = await response.json().catch(() => ({}));
      if (response.status === 429) listFetchCooldownUntil = Date.now() + retryAfterMs(response, 3000 * 2 ** attempt, 15000);
    } finally {
      releaseLessonsFetchSlot();
    }
    if (response.ok) return data;
    if (response.status !== 429 || attempt >= 3) throw httpError(data.error || fallbackMessage, response.status);
    liveActivityMonitor.logActivity('warning', '', '', 'e-ed ตอบ 429 (ส่งถี่เกินไป) ขณะโหลดรายการ กำลังรอแล้วลองใหม่');
  }
}

async function fetchItemLessons(itemId, recid) {
  const data = await fetchList(`/api/item/${encodeURIComponent(itemId)}/lessons?${new URLSearchParams({ recid })}`, 'โหลดรายการบทเรียนไม่สำเร็จ');
  const lessons = lessonEntries(data);
  if (!lessons) throw new Error('รูปแบบรายการบทเรียนไม่ถูกต้อง');
  return lessons;
}

function fetchCourseItems(courseId, recid) {
  return fetchList(`/api/courses/${encodeURIComponent(courseId)}/items?${new URLSearchParams({ recid })}`, 'โหลดเนื้อหารายวิชาไม่สำเร็จ');
}

// Builds the unit list for a course; null when the course has no content.
async function buildCourseItems(data, courseId, course) {
  const units = itemEntries(data);
  const courseContext = course || currentCourses.find((item) => String(item.course_id || item.id) === String(courseId));
  if (!units.length) return null;

  const recid = String(courseContext?.recid || '');
  const lessonCache = new Map();

  const fetchTasks = [];
  units.forEach((unit) => {
    const items = Array.isArray(unit.child) ? unit.child : Array.isArray(unit.children) ? unit.children : [];
    items.forEach((item) => {
      if (item && typeof item === 'object') {
        const itemId = item.itemid || item.item_id;
        const quizType = String(item.item_type || '').toUpperCase() === 'Q';
        if (!quizType && itemId && courseId) {
          fetchTasks.push(fetchItemLessons(itemId, recid)
            .then((lessons) => lessonCache.set(String(itemId), lessons))
            .catch(() => lessonCache.set(String(itemId), null)));
        }
      }
    });
  });
  await Promise.all(fetchTasks);

  const list = document.createElement('div');
  list.className = 'unit-list';
  for (const [unitIndex, unit] of units.entries()) {
    const card = document.createElement('article');
    card.className = 'unit-card';
    const heading = document.createElement('h2');
    heading.className = 'unit-heading';
    heading.textContent = unit.title || unit.name || `หน่วยที่ ${unitIndex + 1}`;
    card.append(heading);

    const items = Array.isArray(unit.child) ? unit.child : Array.isArray(unit.children) ? unit.children : [];
    const itemList = document.createElement('ul');
    itemList.className = 'unit-item-list';
    for (const item of items) {
      const row = document.createElement('li');
      row.className = 'unit-item';
      const icon = document.createElement('span');
      icon.className = 'unit-item-icon';
      icon.setAttribute('aria-hidden', 'true');
      const type = String(item.item_type || item.lesson_type || '').toLowerCase();
      icon.textContent = type === 'q' ? '?' : type.includes('video') || type === 'v' ? '▶' : '▤';
      const title = document.createElement('span');
      title.className = 'unit-item-title';
      title.textContent = typeof item === 'string' ? item : item.title || item.name || 'ไม่ตั้งชื่อ';
      const actions = document.createElement('div');
      actions.className = 'unit-item-actions';
      row.append(icon, title, actions);
      const itemData = item && typeof item === 'object' ? item : {};
      row.itemData = itemData;
      const itemId = itemData.itemid || itemData.item_id;
      const quizType = String(itemData.item_type || '').toUpperCase() === 'Q';
      row.isQuiz = quizType;
      const unavailable = itemData.can_view === 'N' || itemData.can_view === false;
      const canOpen = itemId && courseId && !unavailable;
      const action = document.createElement(canOpen ? 'a' : 'button');
      action.className = 'unit-item-action';
      action.textContent = unavailable ? 'ล็อก' : canOpen ? 'เปิด' : 'ไม่พร้อม';
      action.setAttribute('aria-label', `${canOpen ? 'เปิด' : 'รายการนี้ยังเปิดไม่ได้'}: ${title.textContent}`);
      if (canOpen) {
        const courseUrl = `https://e-ed.e-tech.ac.th/subject/${encodeURIComponent(courseId)}`;
        const itemUrl = quizType
          ? `${courseUrl}/${String(itemData.type_quiz).toUpperCase() === 'FINAL' ? 'test-final' : 'quiz'}/${encodeURIComponent(itemId)}`
          : `${courseUrl}/topic/${encodeURIComponent(itemId)}/lesson`;
        action.href = itemUrl;
        action.target = '_blank';
        action.rel = 'noopener noreferrer';
      } else {
        action.disabled = true;
      }
      if (quizType) {
        if (itemId && courseContext) {
          const alreadySynced = itemData.view_success === 'Y' || itemData.view_success === true;
          const score = Number(itemData.stu_score);
          const itemScore = Number(itemData.item_score);
          const hasFullScore = alreadySynced && itemScore > 0 && Number.isFinite(score) && score >= itemScore;
          
          const syncBtn = document.createElement('button');
          syncBtn.type = 'button';
          syncBtn.className = 'unit-item-action unit-item-sync';
          
          if (hasFullScore) {
            syncBtn.textContent = `✓ เสร็จแล้ว · ได้ ${formatMetric(score)} คะแนน`;
            syncBtn.classList.add('is-complete');
          } else if (alreadySynced && itemScore > 0) {
            syncBtn.textContent = `✓ เสร็จแล้ว · ได้ ${formatMetric(score)}/${formatMetric(itemScore)} คะแนน`;
            syncBtn.classList.add('is-complete');
          } else {
            syncBtn.textContent = `ได้ ${formatMetric(itemData.stu_score)} คะแนน · เริ่มทำ`;
          }
          
          syncBtn.setAttribute('aria-label', alreadySynced
            ? `ได้ ${formatMetric(itemData.stu_score)} คะแนน เริ่มทำอีกครั้ง: ${title.textContent}`
            : `เริ่มทำรายการ: ${title.textContent}`);
          row.actionButton = syncBtn;
          row.executeAction = () => processItemSync(syncBtn, courseContext, itemData, data);
          syncBtn.addEventListener('click', () => runSingleItem(row, courseContext));
          const inspectBtn = document.createElement('button');
          inspectBtn.type = 'button';
          inspectBtn.className = 'unit-item-action unit-item-inspect';
          inspectBtn.textContent = 'ดู Body';
          inspectBtn.setAttribute('aria-label', `ดู API payload: ${title.textContent}`);
          inspectBtn.addEventListener('click', () => inspectQuizPayload(inspectBtn, courseContext, itemData));
          actions.append(syncBtn, inspectBtn);
        }
      } else {
        if (!courseContext || !itemId) continue;
        const inspectBtn = document.createElement('button');
        inspectBtn.type = 'button';
        inspectBtn.className = 'unit-item-action unit-item-inspect';
        inspectBtn.textContent = 'ดู Body';
        inspectBtn.setAttribute('aria-label', `ดู API payload: ${title.textContent}`);
        inspectBtn.addEventListener('click', () => inspectHeartbeatPayload(inspectBtn, courseContext, itemData, row.lessons || []));

        const actionBtn = document.createElement('button');
        actionBtn.type = 'button';
        row.actionButton = actionBtn;
        row.loadLessons = () => fetchItemLessons(itemId, recid);
        row.initializeLessons = (loadedLessons) => {
          row.upstreamComplete = isItemUpstreamComplete(itemData, loadedLessons);
          row.lessons = loadedLessons.length || row.upstreamComplete ? loadedLessons : [{ lessonid: itemId, duration: 0 }];
          setLessonLabel(row);
        };
        row.executeAction = async () => {
          if (!row.lessons) row.initializeLessons(await row.loadLessons());
          if (!row.upstreamComplete) return processLessonSequence(row, courseContext, itemData);
          return isVideoItem(row) || resendDocuments(row, courseContext, itemData);
        };
        const lessons = lessonCache.get(String(itemId));
        if (lessons) {
          row.initializeLessons(lessons);
          actionBtn.disabled = !canOpen;
        } else {
          actionBtn.className = 'unit-item-action unit-item-sync';
          actionBtn.textContent = 'โหลดไม่สำเร็จ · ลองใหม่';
        }
        actionBtn.addEventListener('click', () => {
          if (row.upstreamComplete && isVideoItem(row)) return;
          runSingleItem(row, courseContext);
        });
        actions.append(actionBtn, inspectBtn);
      }
      itemList.append(row);
    }
    if (!items.length) {
      const empty = document.createElement('li');
      empty.className = 'unit-item unit-item-empty';
      empty.textContent = 'ยังไม่มีรายการในหน่วยนี้';
      itemList.append(empty);
    }
    card.append(itemList);
    list.append(card);
  }
  return list;
}

function showItemsState(message, { error = false, retry = false, course } = {}) {
  const box = document.createElement('div');
  box.className = `state-box${error ? ' state-error' : ''}`;
  const text = document.createElement('p');
  text.textContent = message;
  box.append(text);
  if (retry) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'button button-quiet';
    button.textContent = 'ลองอีกครั้ง';
    button.addEventListener('click', () => loadCourseItems(course.course_id || course.id, course.recid));
    box.append(button);
  }
  courseItemsContent.replaceChildren(box);
}

async function loadCourseItems(courseId, recid) {
  showItemsState('กำลังโหลดเนื้อหารายวิชา…');
  if (!courseId || !recid) {
    showItemsState('ไม่พบข้อมูลรายวิชาสำหรับโหลดเนื้อหา');
    return;
  }
  const course = currentCourses.find((item) => String(item.course_id || item.id) === String(courseId));
  // The user may open another course while this one loads.
  const isCurrent = () => !activeCourse || getCourseId(activeCourse) === String(courseId);
  try {
    const list = await buildCourseItems(await fetchCourseItems(courseId, recid), courseId, course);
    if (!isCurrent()) return;
    if (list) courseItemsContent.replaceChildren(list);
    else showItemsState('ยังไม่มีเนื้อหาในรายวิชานี้');
  } catch (error) {
    if (!isCurrent()) return;
    showItemsState(error.message || 'โหลดเนื้อหารายวิชาไม่สำเร็จ', { error: true, retry: Boolean(course), course });
  }
}

async function loadCourses() {
  showState('กำลังโหลดรายวิชา…');
  try {
    const params = new URLSearchParams({ username, token });
    const response = await apiFetch(`/api/courses?${params}`);
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'โหลดรายวิชาไม่สำเร็จ');
    renderCourses(data);
    learnerFullName = data?.student?.full_name || '';
    learnerProfile = {
      year: data?.student?.year || data?.year || '',
      term: data?.student?.term || data?.term || ''
    };
    renderLearnerGreeting(data?.student?.full_name);
    renderResumeBanner();
    renderReviewQueue();
    refreshAccountSnapshot();
  } catch (error) {
    recordAccountError(error.message || 'โหลดรายวิชาไม่สำเร็จ');
    showState(error.message || 'เชื่อมต่อไม่สำเร็จ กรุณาลองอีกครั้ง', { error: true, retry: true });
  }
}

if (username && token) {
  loginScreen.hidden = true;
  coursesScreen.hidden = false;
  loadCourses().then(() => {
    const courseId = window.location.hash.match(/^#course\/(\d+)$/)?.[1];
    const course = currentCourses.find((item) => String(item.course_id || item.id) === courseId);
    if (course) openCourse(course, false);
  });
}