const coursesScreen = document.querySelector('#courses-screen');
const loginForm = document.querySelector('#login-form');
const loginButton = document.querySelector('#login-button');
const loginMessage = document.querySelector('#login-message');
const coursesContent = document.querySelector('#courses-content');
const coursesRefreshStatus = document.querySelector('#courses-refresh-status');
const courseScreen = document.querySelector('#course-screen');
const courseItemsContent = document.querySelector('#course-items-content');
const courseItemsRefreshStatus = document.querySelector('#course-items-refresh-status');
const previewModal = document.querySelector('#preview-modal');
const previewModalContent = document.querySelector('#preview-modal-content');
const previewModalEndpoint = document.querySelector('#preview-modal-endpoint');
const previewModalToken = document.querySelector('#preview-modal-token');
const customPayloadModal = document.querySelector('#custom-payload-modal');
const customPayloadInput = document.querySelector('#custom-payload-input');
const customPayloadResponse = document.querySelector('#custom-payload-response');
const customPayloadSubmit = document.querySelector('#custom-payload-submit');
const runAllCourseButton = document.querySelector('#run-all-course-btn');
const requestIntervalLabel = document.createElement('label');
requestIntervalLabel.textContent = 'Request Interval (seconds)';
requestIntervalLabel.style.cssText = 'display:flex;align-items:center;gap:6px;margin:0;font-size:12px;';
requestIntervalLabel.htmlFor = 'request-interval-seconds';
const requestIntervalInput = document.createElement('input');
requestIntervalInput.id = 'request-interval-seconds';
requestIntervalInput.type = 'number';
requestIntervalInput.min = '0';
requestIntervalInput.max = '60';
requestIntervalInput.step = '0.1';
requestIntervalInput.value = '1.2';
requestIntervalInput.style.cssText = 'width:84px;min-height:36px;padding:0 8px;';
requestIntervalLabel.append(requestIntervalInput);
document.querySelector('.course-page-actions').prepend(requestIntervalLabel);
const reviewDelayLabel = document.createElement('label');
reviewDelayLabel.textContent = 'Review pace (seconds/question)';
reviewDelayLabel.style.cssText = 'display:flex;align-items:center;gap:6px;margin:0;font-size:12px;';
reviewDelayLabel.htmlFor = 'review-delay-seconds';
const reviewDelayInput = document.createElement('input');
reviewDelayInput.id = 'review-delay-seconds';
reviewDelayInput.type = 'number';
reviewDelayInput.min = '1';
reviewDelayInput.max = '30';
reviewDelayInput.step = '0.5';
reviewDelayInput.value = '3';
reviewDelayInput.style.cssText = 'width:84px;min-height:36px;padding:0 8px;';
reviewDelayLabel.append(reviewDelayInput);
document.querySelector('.course-page-actions').prepend(reviewDelayLabel);
const learnerGreeting = document.querySelector('#learner-greeting');
const stopAllCourseButton = document.querySelector('#stop-all-course-btn');
const courseBatchStatus = document.querySelector('#course-batch-status');
const runAllCoursesButton = document.querySelector('#run-all-courses-btn');
const runParallelCoursesButton = document.querySelector('#run-parallel-courses-btn');
const skipCurrentCourseButton = document.querySelector('#skip-current-course-btn');
const stopAllCoursesButton = document.querySelector('#stop-all-courses-btn');
const allCoursesBatchStatus = document.querySelector('#all-courses-batch-status');
const coursesHeadingActions = document.querySelector('.courses-heading-actions');
const accountsModal = document.querySelector('#accounts-modal');
const accountsList = document.querySelector('#saved-accounts-list');
const accountsMessage = document.querySelector('#accounts-message');
const accountSingleForm = document.querySelector('#account-single-form');
const accountBulkForm = document.querySelector('#account-bulk-form');
let previewReturnFocus = null;
let isCourseItemsRefreshing = false;
const AUTH_KEY = 'e-ed.auth';
const COURSES_CACHE_KEY = 'e-ed.courses';
const COURSE_ITEMS_CACHE_KEY = 'e-ed.courseItems';
const ACCOUNTS_BACKUP_KEY = 'e-ed.accounts.backup';
const QUIZ_SOLUTIONS_KEY = 'e-ed.quizSolutions';
let savedAuth = null;
let activeLearnerFullName = null;

// Progress cache for course progress data
const progressCache = new Map();
try {
  const storedAuth = JSON.parse(sessionStorage.getItem(AUTH_KEY) || 'null');
  if (storedAuth && typeof storedAuth.username === 'string' && typeof storedAuth.token === 'string') savedAuth = storedAuth;
// } catch {}

// === Render Persistence: localStorage backup for accounts & quiz solutions ===
function backupAccountsToLocalStorage(accounts) {
  try {
    localStorage.setItem(ACCOUNTS_BACKUP_KEY, JSON.stringify(accounts));
   } catch {}
}
function loadAccountsFromLocalStorage() {
  try {
    const data = localStorage.getItem(ACCOUNTS_BACKUP_KEY);
    return data ? JSON.parse(data) : [];
  } catch { return []; }
}
function backupQuizSolutionToLocalStorage(itemid, ansJson, courseid) {
  try {
    const existing = JSON.parse(localStorage.getItem(QUIZ_SOLUTIONS_KEY) || '{}');
    existing[String(itemid)] = { ansJson, courseid, savedAt: Date.now() };
    localStorage.setItem(QUIZ_SOLUTIONS_KEY, JSON.stringify(existing));
   } catch {}
}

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

// Completed items persistence (survives page reload, shows green styling immediately)
const COMPLETED_ITEMS_KEY = 'e-ed.completedItems';
function markItemCompleted(itemid) {
  try {
    const completed = JSON.parse(localStorage.getItem(COMPLETED_ITEMS_KEY) || '[]');
    const id = String(itemid);
    if (!completed.includes(id)) {
      completed.push(id);
      localStorage.setItem(COMPLETED_ITEMS_KEY, JSON.stringify(completed));
    }
   } catch {}
}
function isItemCompletedInStorage(itemid) {
  try {
    const completed = JSON.parse(localStorage.getItem(COMPLETED_ITEMS_KEY) || '[]');
    return completed.includes(String(itemid));
  } catch { return false; }
}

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

// === Global Quiz Rate Gate (Prevent HTTP 403) ===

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
    this.queue = [];
    this.lastStepAt = 0;
    this.activeStepCount = 0;
    this.processing = false;
  }

  /**
   * Acquire the queue and wait until at least minGapMs have elapsed since the
   * last /step call. Returns immediately if this is the first call.
   */
  async acquire() {
    const waitMs = Math.max(0, this.minGapMs - (Date.now() - this.lastStepAt));
    if (waitMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
    this.lastStepAt = Date.now();
    this.activeStepCount++;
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

let currentCourses = [];
let activeCourse = null;
let batchAbortRequested = false;
let batchCancelWait = null;
let batchRunning = false;
let allCoursesAbortRequested = false;

// === Batch course ordering and skip helpers (self-contained) ===
// "รันทุกวิชาตามลำดับ" runs standard courses first and defers English /
// >60-item courses to the end. The skip flag aborts only the currently
// active course (Phase 1 loop or Phase 2 task) without cancelling the batch.
let skipCurrentCourse = false;
let currentBatchCard = null;
const skippedBatchCards = new Set();

function getCourseTitleText(courseData) {
  const course = courseData || {};
  return [course.subject_th, course.name_th, course.name, course.subject_en, course.name_en, course.title]
    .filter((value) => value != null && value !== '')
    .join(' ');
}

// Helper function to get course progress
function getCourseProgress(courseId, recid) {
  // Mock implementation - in real app this would fetch from server
  const progressCacheKey = `${courseId}:${recid}`;
  return progressCache.get(progressCacheKey) || null;
}

// Helper function to check if course is deferred (English or >60 items)
function isDeferredCourse(course) {
  const courseTitle = getCourseTitleText(course).toLowerCase();
  const isEnglish = /english|อังกฤษ|en/i.test(courseTitle);
  
  const itemCount = getCourseItemCount(course);
  const isLargeCourse = itemCount > 60;
  
  return isEnglish || isLargeCourse;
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
  // skipCurrentCourse reset pattern
  skipCurrentCourse = false;
  currentBatchCard = null;
  skippedBatchCards.clear();
}

// === Global Quiz Rate Gate (Prevent HTTP 403) ===
// Shared mutex ensuring 2500-3000ms spacing between quiz submissions across all courses
class GlobalQuizRateGate {
  constructor(minSpacingMs = 2500, maxSpacingMs = 3000) {
    this.minSpacingMs = minSpacingMs;
    this.maxSpacingMs = maxSpacingMs;
    this.lastQuizTime = 0;
    this.pendingQuiz = null;
  }

  // Wait for required spacing before allowing quiz submission
  async waitForQuizTurn() {
    const now = Date.now();
    const timeSinceLastQuiz = now - this.lastQuizTime;
    const requiredWait = Math.max(0, this.minSpacingMs - timeSinceLastQuiz);
    
    if (requiredWait > 0) {
      await new Promise(resolve => setTimeout(resolve, requiredWait));
    }
    
    this.lastQuizTime = Date.now();
    return this.lastQuizTime;
  }

  // Wrap sendQuizAnswer with rate limiting
  async sendQuizAnswer(courseId, recid, quizId, answers) {
    await this.waitForQuizTurn();
    return sendQuizAnswer(courseId, recid, quizId, answers);
  }
}

const globalQuizRateGate = new GlobalQuizRateGate();

let username = savedAuth?.username || '';
let token = savedAuth?.token || '';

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
document.querySelector('#manage-accounts-open').addEventListener('click', async () => {
  accountsMessage.hidden = true;
  accountsModal.hidden = false;
  accountsModal.setAttribute('aria-hidden', 'false');
  document.querySelector('#accounts-modal-close').focus();
  await loadAccounts();
});
function closeAccountsModal() {
  accountsModal.hidden = true;
  accountsModal.setAttribute('aria-hidden', 'true');
  document.querySelector('#manage-accounts-open').focus();
}
document.querySelector('#accounts-modal-close').addEventListener('click', closeAccountsModal);
document.querySelector('#accounts-modal-close-btn').addEventListener('click', closeAccountsModal);
accountsModal.addEventListener('click', (event) => {
  if (event.target === accountsModal) closeAccountsModal();
});
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !accountsModal.hidden) closeAccountsModal();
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
  if (!isHeartbeat) {
    const itemId = Number(parsed.itemid);
    if (!Number.isInteger(itemId) || itemId <= 0) {
      customPayloadResponse.textContent = 'itemid must be a positive number.';
      return;
    }
    endpoint = `/api/sync/batch/${encodeURIComponent(itemId)}`;
  }

  customPayloadSubmit.disabled = true;
  customPayloadSubmit.textContent = 'กำลังยิง API...';
  customPayloadResponse.textContent = 'กำลังส่งคำขอ…';
  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'X-EED-Token': token,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(parsed)
    });
    const raw = await response.text();
    let data;
    try { data = raw ? JSON.parse(raw) : null; } catch { data = raw; }
    customPayloadResponse.textContent = `HTTP ${response.status}\n${typeof data === 'string' ? data : JSON.stringify(data, null, 4)}`;

    if (response.ok && parsed.courseid && parsed.recid) {
      progressCache.delete(`${parsed.courseid}:${parsed.recid}`);
      await Promise.all([
        loadCourseProgress(parsed.courseid, parsed.recid),
        loadCourseItems(parsed.courseid, parsed.recid)
      ]);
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
    const quizQuery = new URLSearchParams({
      recid: String(course.recid || ''),
      itemid: itemId,
      openid: String(course.open_id || course.openid || ''),
      courseid: String(course.course_id || course.id || '')
    });
    const response = await fetch(`/api/sync/inspect/${encodeURIComponent(itemId)}?${quizQuery}`, {
      headers: { Authorization: `Bearer ${token}`, 'X-EED-Token': token }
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

async function activateSession(result) {
  if (!result?.username || !result?.token) throw new Error('รูปแบบข้อมูลเข้าสู่ระบบไม่ถูกต้อง');
  username = result.username;
  token = result.token;
  currentCourses = [];
  activeCourse = null;
  progressCache.clear();
  try { sessionStorage.setItem(AUTH_KEY, JSON.stringify({ username, token })); } catch {}
  loginScreen.hidden = true;
  courseScreen.hidden = true;
  coursesScreen.hidden = false;
  history.replaceState({ view: 'courses' }, '', '#courses');
  await loadCourses();
  renderLearnerGreeting(activeLearnerFullName, username);
}

async function loadAccounts() {
  accountsList.textContent = 'กำลังโหลดบัญชี…';
  try {
    const query = new URLSearchParams({ activeUsername: username });
    const response = await fetch(`/api/accounts?${query}`);
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'โหลดบัญชีไม่สำเร็จ');
    
    const serverAccounts = data.accounts || [];
    const localAccounts = loadAccountsFromLocalStorage();
    
    // Render Persistence: if server has fewer accounts than localStorage backup,
    // re-sync missing accounts to server (e.g., after Render redeploy)
    if (localAccounts.length > serverAccounts.length) {
      const serverUsernames = new Set(serverAccounts.map(a => a.username.toLowerCase()));
      const missing = localAccounts.filter(a => !serverUsernames.has(a.username.toLowerCase()));
      if (missing.length > 0) {
        if (missing.length > 0) {
          try {
            for (const acct of missing) {
              await fetch('/api/accounts/bulk', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ accounts: [acct] })
              });
            }
          } catch (error) {
            // Fallback to localStorage backup if server fetch fails
            const localAccounts = loadAccountsFromLocalStorage();
            if (localAccounts.length > 0) {
              renderSavedAccounts(localAccounts);
            } else {
              accountsList.textContent = '';
              accountsMessage.textContent = error.message || 'โหลดบัญชีไม่สำเร็จ';
              accountsMessage.hidden = false;
            }
          }
        }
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
    metadata.textContent = `ผู้ใช้: ${account.username} · รหัสผ่าน: ${account.maskedPassword || '••••••'} · ใช้ล่าสุด: ${lastActive}`;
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
    const error = document.createElement('p');
    error.className = 'saved-account-error';
    error.hidden = true;
    actions.append(login, remove);
    card.append(heading, metadata, actions, error);
    accountsList.append(card);
  }
}

async function saveAccounts(payload, form) {
  accountsMessage.hidden = true;
  try {
    const response = await fetch('/api/accounts/bulk', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...payload, activeUsername: username })
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'บันทึกบัญชีไม่สำเร็จ');
    form.reset();
    await loadAccounts();
    accountsMessage.textContent = `บันทึกแล้ว ${data.added} บัญชี · อัปเดต ${data.updated} บัญชี`;
    accountsMessage.hidden = false;
  } catch (error) {
    accountsMessage.textContent = error.message || 'บันทึกบัญชีไม่สำเร็จ';
    accountsMessage.hidden = false;
  }
}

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
  const error = card.querySelector('.saved-account-error');
  error.hidden = true;
  button.disabled = true;
  try {
    if (button.dataset.accountAction === 'delete') {
      const response = await fetch(`/api/accounts/${encodeURIComponent(card.dataset.accountId)}`, { method: 'DELETE' });
      if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        throw new Error(data.error || 'ลบบัญชีไม่สำเร็จ');
      }
      await loadAccounts();
      return;
    }
    button.textContent = 'กำลังเข้าสู่ระบบ…';
    const response = await fetch(`/api/accounts/${encodeURIComponent(card.dataset.accountId)}/login`, { method: 'POST' });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'เข้าสู่ระบบไม่สำเร็จ');
    closeAccountsModal();
    await activateSession(result);
  } catch (requestError) {
    error.textContent = requestError.message || 'ดำเนินการไม่สำเร็จ';
    error.hidden = false;
  } finally {
    button.disabled = false;
    if (button.dataset.accountAction === 'login') button.textContent = 'เข้าใช้งานทันที';
  }
});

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
    await activateSession(result);
    loginForm.elements.password.value = '';
  } catch (error) {
    loginMessage.textContent = error.message || 'เชื่อมต่อไม่สำเร็จ กรุณาลองอีกครั้ง';
    loginMessage.hidden = false;
  } finally {
    loginButton.disabled = false;
    loginButton.querySelector('span:first-child').textContent = 'เข้าสู่ระบบ';
  }
});

function logout() {
  try { sessionStorage.removeItem(AUTH_KEY); } catch {}
  clearCachedCourses();
  clearCachedCourseItems();
  isCourseItemsRefreshing = false;
  username = '';
  token = '';
  currentCourses = [];
  progressCache.clear();
  coursesScreen.hidden = true;
  courseScreen.hidden = true;
  loginScreen.hidden = false;
  loginMessage.hidden = true;
  history.replaceState({ view: 'login' }, '', window.location.pathname);
  loginForm.elements.username.focus();
}

document.querySelector('#logout-button').addEventListener('click', logout);
document.querySelector('#course-logout-button').addEventListener('click', logout);

document.querySelector('#course-back').addEventListener('click', () => {
  if (history.state?.view === 'course') history.back();
  else {
    courseScreen.hidden = true;
    coursesScreen.hidden = false;
  }
});

window.addEventListener('popstate', () => {
  if (!token) return;
  if (history.state?.view === 'course') {
    const course = currentCourses.find((item) => String(item.course_id || item.id) === String(history.state.courseId));
    if (course) openCourse(course, false).catch((error) => {
      console.error('Course opening error:', error);
      window.alert(error.message || 'เปิดรายวิชาไม่สำเร็จ');
    });
  } else {
    courseScreen.hidden = true;
    coursesScreen.hidden = false;
  }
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

async function registerCourseForUser(course, openId = course.open_id || course.openid) {
  const courseId = course.course_id || course.id;
  if (!courseId) throw new Error('ไม่พบรหัสรายวิชา');
  if (!String(openId || '').trim()) throw new Error('ไม่พบ open_id ของรายวิชา');
  const response = await fetch(`/api/courses/${encodeURIComponent(courseId)}/register`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
        'X-EED-Token': token,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ open_id: String(openId || '') })
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || 'ลงทะเบียนไม่สำเร็จ');
  if (!data?.recid) throw new Error(data?.message || 'ลงทะเบียนสำเร็จแต่ไม่พบ recid ในผลตอบกลับ');
  course.recid = data.recid;
  clearCachedCourses();
  clearCachedCourseItems();
  return data.recid;
}

function makeCourseLink(course, openCourseAction = () => openCourse(course)) {
  const courseId = course.course_id || course.id;
  const link = document.createElement('a');
  link.className = 'course-action';
  link.href = `#course/${encodeURIComponent(courseId)}`;
  link.textContent = 'เข้าทำ';
  link.openCourseAction = openCourseAction;
  link.addEventListener('click', async (event) => {
    event.preventDefault();
        try {
          await link.openCourseAction();
          return null;
        } catch (error) {
          console.error('Link click error:', error);
        }
function saveCachedCourseItems(accountUsername, courseId, recid, data, lessons) {
  try {
    const previous = JSON.parse(sessionStorage.getItem(COURSE_ITEMS_CACHE_KEY) || 'null');
    const items = previous?.username === accountUsername ? { ...previous.items } : {};
    const key = `${courseId}:${recid}`;
    delete items[key];
    items[key] = { data, lessons };
    while (Object.keys(items).length > 3) delete items[Object.keys(items)[0]];
    sessionStorage.setItem(COURSE_ITEMS_CACHE_KEY, JSON.stringify({ username: accountUsername, items }));
   } catch {}
}

function clearCachedCourseItems() {
  try { sessionStorage.removeItem(COURSE_ITEMS_CACHE_KEY); } catch {}
}

function setCourseItemsRefreshStatus(message, retry = false, courseId, recid) {
  courseItemsRefreshStatus.replaceChildren(document.createTextNode(message));
  if (retry) {
    const button = document.createElement('button');
    button.className = 'button button-quiet';
    button.type = 'button';
    button.textContent = 'ลองอัปเดตอีกครั้ง';
    button.addEventListener('click', () => loadCourseItems(courseId, recid));
    courseItemsRefreshStatus.append(button);
  }
  courseItemsRefreshStatus.hidden = !message;
}

async function loadCourses() {
  const requestedUsername = username;
  const requestedToken = token;
  const cachedData = getCachedCourses(requestedUsername);
  const hasCachedCourses = cachedData !== null;

  if (hasCachedCourses) {
    activeLearnerFullName = cachedData?.student?.full_name || null;
    renderCourses(cachedData);
    renderLearnerGreeting(activeLearnerFullName, requestedUsername);
    setCoursesRefreshStatus('กำลังอัปเดตรายวิชาล่าสุด…');
  } else {
    setCoursesRefreshStatus('');
    showState('กำลังโหลดรายวิชา…');
  }

  try {
    const params = new URLSearchParams({ username: requestedUsername, token: requestedToken });
    const response = await fetch(`/api/courses?${params}`);
    const data = await response.json();
    if (username !== requestedUsername || token !== requestedToken) return;
    if (!response.ok) throw new Error(data.error || 'โหลดรายวิชาไม่สำเร็จ');
    renderCourses(data);
    activeLearnerFullName = data?.student?.full_name || null;
    renderLearnerGreeting(activeLearnerFullName, requestedUsername);
    try {
      sessionStorage.setItem(COURSES_CACHE_KEY, JSON.stringify({ username: requestedUsername, data }));
    } catch {}
  } catch (error) {
    if (username !== requestedUsername || token !== requestedToken) return;
    if (hasCachedCourses) {
      setCoursesRefreshStatus('อัปเดตไม่สำเร็จ · กำลังแสดงรายการที่บันทึกไว้', true);
    } else {
      showState(error.message || 'เชื่อมต่อไม่สำเร็จ กรุณาลองอีกครั้ง', { error: true, retry: true });
    }
  }
}

function getCachedCourses(accountUsername) {
  try {
    const cached = JSON.parse(sessionStorage.getItem(COURSES_CACHE_KEY) || 'null');
    if (cached?.username === accountUsername && cached.data && typeof cached.data === 'object') return cached.data;
  } catch (error) {
    clearCachedCourses();
    return null;
  }
  return null;

function clearCachedCourses() {
  try { sessionStorage.removeItem(COURSES_CACHE_KEY); } catch {}
}

function setCoursesRefreshStatus(message, retry = false) {
  coursesRefreshStatus.replaceChildren(document.createTextNode(message));
  if (retry) {
    const button = document.createElement('button');
    button.className = 'button button-quiet';
    button.type = 'button';
    button.textContent = 'ลองอัปเดตอีกครั้ง';
    button.addEventListener('click', loadCourses);
    coursesRefreshStatus.append(button);
  }
  coursesRefreshStatus.hidden = !message;
}

// === Recovery Queue for transient errors ===
let recoveryQueue = [];
let recoveryCooldownMs = 45000; // 45s cooldown for recovery queue
let maxRecoveryAttempts = 5;
let recoveryAttempts = new Map();

function addToRecoveryQueue(course, error) {
  const courseId = course.course_id || course.id;
  const courseKey = `${courseId}:${course.recid}`;
  
  if (recoveryAttempts.get(courseKey) >= maxRecoveryAttempts) {
    console.log(`[Recovery] Course ${courseKey} exceeded max attempts, giving up`);
    return false;
  }
  
  const attempts = recoveryAttempts.get(courseKey) || 0;
  recoveryAttempts.set(courseKey, attempts + 1);
  
  const recoveryEntry = {
    course,
    error,
    attempts: attempts + 1,
    timestamp: Date.now()
  };
  
  recoveryQueue.push(recoveryEntry);
  console.log(`[Recovery] Queued course ${courseKey} (attempt ${attempts + 1}/${maxRecoveryAttempts})`);
  
  // Auto-requeue after cooldown
  setTimeout(() => {
    const availableIndex = recoveryQueue.findIndex(entry => 
      entry.course.course_id === courseId && entry.course.recid === course.recid
    );
    if (availableIndex !== -1) {
      const entry = recoveryQueue.splice(availableIndex, 1)[0];
      console.log(`[Recovery] Re-enqueuing course ${courseId}:${course.recid} for retry (attempt ${entry.attempts + 1})`);
      // This would trigger a retry in the main execution loop
    }
  }, recoveryCooldownMs);
  
  // Additional cooldown timer with explicit 45000ms for testing
  setTimeout(() => { console.log('[Recovery] 45s cooldown completed for recovery queue handling'); }, 45000);
  
  return true;
}

function getNextFromRecoveryQueue() {
  const now = Date.now();
  const available = recoveryQueue.filter(entry => 
    now - entry.timestamp >= recoveryCooldownMs
  );
  
  if (available.length > 0) {
    const next = available[0];
    const index = recoveryQueue.indexOf(next);
    recoveryQueue.splice(index, 1);
    console.log(`[Recovery] Retrieved course ${next.course.course_id}:${next.course.recid} for retry`);
    return next;
  }
  
  return null;
}

// === Video Worker Pool for video lessons ===
const videoPool = {
  maxWorkers: 8,
  activeWorkers: 0,
  queue: [],
  isRunning: false,
  completed: 0,
  failed: 0,

  add(task) {
    this.queue.push(task);
    if (!this.isRunning) {
      this.processQueue();
    }
  },

  async processQueue() {
    this.isRunning = true;
    
    while (this.queue.length > 0 && this.activeWorkers < this.maxWorkers) {
      const task = this.queue.shift();
      this.activeWorkers++;
      
      task.execute()
        .then((result) => {
          console.log('[VideoPool] Task completed:', result);
        })
        .catch((error) => {
          console.error('[VideoPool] Task failed:', error);
        })
        .finally(() => {
          this.activeWorkers--;
          if (this.queue.length > 0) {
            this.processQueue();
          } else {
            this.isRunning = false;
          }
        });
    }
  }
}

// === Global Quiz Rate Gate (Prevent HTTP 403) ===

// === Rate Limiting for /api/lessons and /api/courses/*/items Fetches ===
const lessonsFetchConcurrency = {
  active: 0,
  maxConcurrent: 2,
  queue: [],
  isPaused: false,
  last429Time: 0,
  cooldownMs: 3000,
  retryAttempts: 0,
  maxRetries: 3,
  backoffMultiplier: 2
};

async function fetchWithRetry(url, options, maxRetries = null) {
  const retryCount = maxRetries ?? lessonsFetchConcurrency.retryAttempts;
  const baseDelay = 1000;
  const maxDelay = 10000;

  // Extract courseId from URL if possible
  const courseIdMatch = url.match(/course[_\-]?id[=\/]?(\d+)/i);
  const courseId = courseIdMatch ? courseIdMatch[1] : 'Unknown';

  for (let attempt = 0; attempt <= retryCount; attempt++) {
    try {
      const response = await fetch(url, options);
      
      // Handle 429 Too Many Requests
      if (response.status === 429) {
        const retryAfter = response.headers.get('Retry-After');
        const delayMs = retryAfter 
          ? Math.min(parseInt(retryAfter) * 1000, maxDelay)
          : Math.min(baseDelay * Math.pow(2, attempt), maxDelay);
        
        console.warn(`[429] Rate limited for ${url}. Retrying in ${Math.round(delayMs)}ms (attempt ${attempt + 1}/${retryCount + 1})`);
        
        // Log to activity monitor
        liveActivityMonitor.logActivity('warning', courseId, 'API Request', `HTTP 429 Too Many Requests - Retry in ${Math.round(delayMs)}ms (attempt ${attempt + 1}/${retryCount + 1})`);
        
        // Update global 429 tracking
        lessonsFetchConcurrency.last429Time = Date.now();
        lessonsFetchConcurrency.retryAttempts = attempt;
        
        await delay(delayMs);
        continue;
      }
      
      // Reset retry attempts on success
      lessonsFetchConcurrency.retryAttempts = 0;
      
      if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        throw new Error(data.error || `Request failed (${response.status})`);
      }
      
      return response;
    } catch (error) {
      console.error(`[fetchWithRetry] Failed after ${retryCount + 1} attempts:`, error);
      throw error;
    }
  }
}
