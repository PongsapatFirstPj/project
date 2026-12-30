const crypto = require('node:crypto');
const http = require('node:http');
const https = require('node:https');
const db = require('./db');

const UPSTREAM_BASE = (process.env.UPSTREAM_BASE || 'https://e-ed.e-tech.ac.th').replace(/\/$/, '');
const USER_AGENT = process.env.USER_AGENT || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const YEAR = 2569;
const TERM = 2;
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || '';
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
const GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';
const OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY || '';
const OPENROUTER_MODEL = process.env.OPENROUTER_MODEL || '';
const OPENROUTER_MODELS = process.env.OPENROUTER_MODELS || OPENROUTER_MODEL;
const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions';
const OPENROUTER_MODELS_API_URL = 'https://openrouter.ai/api/v1/models';
// OpenRouter wins when both of its settings are present; otherwise Gemini.
const USE_OPENROUTER = Boolean(OPENROUTER_API_KEY && OPENROUTER_MODEL);
const AI_PROVIDER = USE_OPENROUTER ? 'OpenRouter' : 'Gemini';
const AI_MODEL = USE_OPENROUTER ? OPENROUTER_MODEL : GEMINI_MODEL;
const AI_KEY_CONFIGURED = Boolean(USE_OPENROUTER || GEMINI_API_KEY);
const ENABLE_AI_SOLVER = String(process.env.ENABLE_AI_SOLVER || 'false').trim().toLowerCase() === 'true';
const ENABLE_FALLBACK = String(process.env.ENABLE_FALLBACK ?? 'true').trim().toLowerCase() === 'true';
const QUIZ_PROBE_DELAY_MS = Math.max(0, Number(process.env.QUIZ_PROBE_DELAY_MS) || 700);

// Model cooldown state
const modelCooldowns = new Map();
const COOLDOWN_DURATION_MS = 5 * 60 * 1000; // 5 minutes

// Parse fallback model list into array (if comma-separated in env)
const OPENROUTER_MODEL_LIST = OPENROUTER_MODELS.split(',').map(m => m.trim()).filter(m => m);

// Dynamic free model discovery cache
let freeModelsCache = null;
let freeModelsCacheTime = 0;
const FREE_MODELS_CACHE_DURATION = 60 * 60 * 1000; // 1 hour

// Helper: Check if a model is on cooldown
function isModelOnCooldown(model) {
  const cooldown = modelCooldowns.get(model);
  if (!cooldown) return false;
  return Date.now() - cooldown < COOLDOWN_DURATION_MS;
}

// Helper: Put a model on cooldown
function putModelOnCooldown(model) {
  modelCooldowns.set(model, Date.now());
}

// Helper: Get effective model list (with auto-free discovery)
async function getEffectiveModelList() {
  if (OPENROUTER_MODELS === 'auto-free') {
    if (!freeModelsCache || Date.now() - freeModelsCacheTime > FREE_MODELS_CACHE_DURATION) {
      try {
        console.log('[OpenRouter] Fetching free models from API...');
        const response = await fetch(OPENROUTER_MODELS_API_URL);
        const data = await response.json();
        
        // Filter for free text/instruction models
        const freeModels = data.data
          .filter(model => 
            model.pricing?.prompt === '0' && 
            model.pricing?.completion === '0' &&
            model.id.includes('text') || model.id.includes('instruction')
          )
          .map(model => model.id)
          .filter(id => id !== 'openrouter/free'); // Exclude openrouter/free for now
        
        freeModelsCache = freeModels.length > 0 ? freeModels : [OPENROUTER_MODEL || 'openrouter/free'];
        freeModelsCacheTime = Date.now();
        console.log(`[OpenRouter] Found ${freeModelsCache.length} free models: ${freeModelsCache.join(', ')}`);
      } catch (error) {
        console.error(`[OpenRouter] Failed to fetch free models: ${error.message}`);
        // Fallback to single model
        freeModelsCache = [OPENROUTER_MODEL || 'openrouter/free'];
        freeModelsCacheTime = Date.now();
      }
    }
    return freeModelsCache;
  }
  
  if (!OPENROUTER_MODELS || OPENROUTER_MODELS.trim() === '') {
    return [OPENROUTER_MODEL];
  }
  
  return OPENROUTER_MODEL_LIST;
}

// Helper: Try next available model
async function tryNextModel(currentModelIndex, models, itemId, parts, lastError) {
  const triedModels = [];
  
  for (let i = currentModelIndex; i < models.length; i++) {
    const model = models[i];
    
    // Skip if on cooldown
    if (isModelOnCooldown(model)) {
      console.log(`[OpenRouter item ${itemId}] Skipping model ${model} (on cooldown)`);
      continue;
    }
    
    triedModels.push(model);
    
    // Try both reasoning attempts
    for (const reasoning of [{ effort: 'low' }, { enabled: false }]) {
      const startTime = Date.now();
      try {
        const response = await fetch(OPENROUTER_URL, {
          method: 'POST',
          headers: { Authorization: `Bearer ${OPENROUTER_API_KEY}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ model, messages: [{ role: 'user', content: parts }], temperature: 0.1, max_tokens: 4096, reasoning }),
          signal: AbortSignal.timeout(60000)
        });
        const elapsed = Date.now() - startTime;
        const raw = await response.text();
        let body = null;
        try { body = JSON.parse(raw); } catch { /* logged below */ }
        
        if (!response.ok || body?.error) {
          const upstream = response.ok ? Number(body.error.code) || 502 : response.status;
          const message = `OpenRouter ${upstream}: ${body?.error?.message || 'request failed'}`;
          console.error(`[OpenRouter item ${itemId}] ${message} (model: ${model}, elapsed: ${elapsed}ms)`);
          
          // Put on cooldown for 429 or timeout
          if (upstream === 429 || elapsed >= 59000) {
            putModelOnCooldown(model);
          }
          
          // If this is a timeout and we have more models to try, continue to next model
          if (elapsed >= 59000 && models.length > 1) {
            console.error(`[OpenRouter item ${itemId}] Timeout detected - model: ${model}, elapsed: ${elapsed}ms, trying next model...`);
            continue; // Break out of reasoning loop, continue with next model
          }
          
          // The page reads 401 as a lost e-ed login and 403 as a locked quiz.
          if ([401, 402, 403].includes(upstream)) {
            throw new UpstreamError(502, message);
          }
          
          continue; // Try next reasoning attempt
        }
        
        const choice = body?.choices?.[0];
        const text = choice?.message?.content;
        const answers = choice?.finish_reason === 'length' ? null : readAnswers(text);
        if (answers) {
          console.log(`[OpenRouter item ${itemId}] Successfully got answers from model: ${model}`);
          return { answers, triedModels, model };
        }
        
        const problem = replyProblem(text, choice?.finish_reason);
        logBadReply('OpenRouter', itemId, response.status, choice?.finish_reason, body ? text : raw);
      } catch (error) {
        const elapsed = Date.now() - startTime;
        console.error(`[OpenRouter item ${itemId}] Model ${model} failed: ${error.message} (elapsed: ${elapsed}ms)`);
        
        // Put on cooldown for timeout
        if (elapsed >= 59000) {
          putModelOnCooldown(model);
        }
        
        // If this is a timeout and we have more models to try, continue to next model
        if (elapsed >= 59000 && models.length > 1) {
          console.error(`[OpenRouter item ${itemId}] Timeout detected - model: ${model}, elapsed: ${elapsed}ms, trying next model...`);
          continue; // Break out of reasoning loop, continue with next model
        }
        
        // If this is a timeout and we have no more models, throw
        if (elapsed >= 59000 && models.length === 1) {
          throw new UpstreamError(502, `OpenRouter timeout: model ${model} exceeded 60s`);
        }
      }
    }
  }
  
  // If we get here, all models failed
  if (lastError) {
    throw lastError;
  }
  throw new UpstreamError(502, `อ่านคำตอบจาก AI ไม่ได้ (ลองแล้ว ${triedModels.length} โมเดลแล้ว: ${triedModels.join(', ')})`);
}

class UpstreamError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'UpstreamError';
    this.status = status;
  }
}

async function request(url, options = {}, { max429Retries = 0 } = {}) {
  try {
    let response;
    for (let retry = 0; ; retry++) {
      const token = options.headers?.Authorization?.match(/^Bearer\s+(.+)$/i)?.[1];
      const sessionHeaders = token ? await getWebSessionHeaders(token) : {
        'User-Agent': USER_AGENT,
        Referer: `${UPSTREAM_BASE}/`
      };
      response = await fetch(url, {
        ...options,
        headers: { ...sessionHeaders, ...options.headers }
      });
      if (response.status !== 429 || retry >= max429Retries) break;
      const retryAfter = Number(response.headers.get('Retry-After'));
      const seconds = Number.isFinite(retryAfter) && retryAfter >= 0 ? Math.min(retryAfter, 15) : 5;
      await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
    }
    const raw = await response.text();
    let body;
    try {
      body = raw ? JSON.parse(raw) : null;
    } catch {
      body = raw;
    }

    if (!response.ok) {
      const message = body && typeof body === 'object'
        ? body.error || body.message || `e-ed ตอบกลับด้วยสถานะ ${response.status}`
        : typeof body === 'string' && body.trim()
          ? body.slice(0, 300)
          : `e-ed ตอบกลับด้วยสถานะ ${response.status}`;
      throw new UpstreamError(response.status, message);
    }
    return body;
  } catch (error) {
    if (error instanceof UpstreamError) throw error;
    throw new UpstreamError(502, 'ติดต่อระบบ e-ed ไม่สำเร็จ กรุณาลองอีกครั้ง');
  }
}

async function fetchImageAsBase64(url) {
  try {
    const upstream = new URL(UPSTREAM_BASE);
    const imageUrl = new URL(url, upstream);
    const allowedHost = imageUrl.hostname === upstream.hostname || imageUrl.hostname.endsWith('.e-tech.ac.th');
    if (!['http:', 'https:'].includes(imageUrl.protocol) || !allowedHost || imageUrl.username || imageUrl.password) {
      throw new Error('image URL is not allowed');
    }
    const response = await fetch(imageUrl, {
      headers: { 'User-Agent': USER_AGENT, Accept: 'image/*' },
      redirect: 'error',
      signal: AbortSignal.timeout(10000)
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const mimeType = (response.headers.get('content-type') || '').split(';')[0].toLowerCase();
    if (!mimeType.startsWith('image/')) throw new Error('response is not an image');
    if (Number(response.headers.get('content-length') || 0) > 8 * 1024 * 1024) throw new Error('image exceeds 8 MB');
    const image = Buffer.from(await response.arrayBuffer());
    if (image.length > 8 * 1024 * 1024) throw new Error('image exceeds 8 MB');
    return { inlineData: { mimeType: mimeType === 'image/jpg' ? 'image/jpeg' : mimeType, data: image.toString('base64') } };
  } catch (err) {
    console.warn(`[AI image] Skipped ${url}: ${err.message}`);
    return null;
  }
}

function extractImageUrls(value, field = '') {
  const urls = [];
  const add = (url) => {
    const cleaned = String(url || '').trim().replace(/&amp;/gi, '&');
    if (cleaned && !urls.includes(cleaned)) urls.push(cleaned);
  };
  if (Array.isArray(value)) {
    value.forEach((entry) => urls.push(...extractImageUrls(entry, field)));
  } else if (value && typeof value === 'object') {
    Object.entries(value).forEach(([key, entry]) => urls.push(...extractImageUrls(entry, field ? `${field}_${key}` : key)));
  } else if (typeof value === 'string') {
    const imgRegex = /<img\b[^>]*\b(?:src|data-src)\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))[^>]*>/gi;
    const urlRegex = /https?:\/\/[^\s<>"']+?\.(?:jpe?g|png|gif|webp|bmp|svg)(?:[?#][^\s<>"']*)?/gi;
    let match;
    while ((match = imgRegex.exec(value)) !== null) add(match[1] || match[2] || match[3]);
    while ((match = urlRegex.exec(value)) !== null) add(match[0]);
    if (/(?:image|img|picture|photo|thumbnail|src)/i.test(field) && /^\s*(?:https?:\/\/|\/)/i.test(value)) add(value);
  }
  return [...new Set(urls)];
}

const AVATAR_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
const AVATAR_MAX_BYTES = 3 * 1024 * 1024;

// The student's photo, or null when e-ed has none to give.
// The endpoint is public, so no token or cookie is sent.
async function getAvatar(userId) {
  const url = `${UPSTREAM_BASE}/api/avatar/${encodeURIComponent(userId)}?width=50`;
  try {
    const response = await fetch(url, {
      headers: { 'User-Agent': USER_AGENT, Accept: 'image/*' },
      redirect: 'manual',
      signal: AbortSignal.timeout(8000)
    });
    const type = response.headers.get('content-type') || '';
    console.log(`[Avatar] userId=${userId} url=${url} status=${response.status} content-type=${type || '-'}`);
    if (!response.ok || !AVATAR_TYPES.includes(type.split(';')[0].trim().toLowerCase())) return null;
    const body = Buffer.from(await response.arrayBuffer());
    return body.length && body.length <= AVATAR_MAX_BYTES ? { type, body } : null;
  } catch (error) {
    console.log(`[Avatar] userId=${userId} url=${url} failed: ${error.message}`);
    return null;
  }
}

async function login(username, password) {
  const body = await request(`${UPSTREAM_BASE}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ password, username, app_type: 'web' })
  });

  if (!body || typeof body !== 'object' || !body.username || !body.token) {
    console.error('Unexpected e-ed login response:', body);
    throw new UpstreamError(502, 'unexpected login response format');
  }
  return { username: body.username, token: body.token };
}

function getCourses(idCode, token) {
  const query = new URLSearchParams({ year: YEAR, term: TERM, id_code: idCode });
  return request(`${UPSTREAM_BASE}/api/courses?${query}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' }
  });
}

function registerCourse(courseId, openId, token) {
  return request(`${UPSTREAM_BASE}/api/course/${encodeURIComponent(courseId)}/register`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json'
    },
    body: JSON.stringify({ open_id: String(openId), courseid: Number(courseId) })
  });
}

function getProgressPercent(courseId, recid, token) {
  const query = new URLSearchParams({ recid });
  return request(`${UPSTREAM_BASE}/api/me/progress-percent/${encodeURIComponent(courseId)}?${query}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' }
  });
}

function getCourseItems(courseId, recid, token) {
  const query = new URLSearchParams({ recid });
  return request(`${UPSTREAM_BASE}/api/course/${encodeURIComponent(courseId)}/v2Items?${query}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' }
  });
}

function quizReferer(courseid, itemId) {
  return courseid == null || courseid === ''
    ? `${UPSTREAM_BASE}/`
    : `${UPSTREAM_BASE}/subject/${encodeURIComponent(courseid)}/quiz/${encodeURIComponent(itemId)}`;
}

// Browser quiz flow: each attempt carries an app-no/app-time header pair
// generated when the session opens (only-item -> quiz fetch) and reused
// verbatim on sendAnswer, so upstream can match the submission to the
// attempt start and measure dwell time.
function newQuizSession() {
  return { appNo: crypto.randomUUID(), appTime: Math.floor(Date.now() / 1000) };
}

function quizSessionHeaders(session) {
  return session ? { 'app-no': session.appNo, 'app-time': String(session.appTime) } : {};
}

function getOnlyItem(itemId, token, courseid, session) {
  return request(`${UPSTREAM_BASE}/api/only-item/${encodeURIComponent(itemId)}`, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json, text/plain, */*',
      Referer: quizReferer(courseid, itemId),
      ...quizSessionHeaders(session)
    }
  });
}

function getQuiz(itemId, token, { courseid, session } = {}) {
  // Browser parity: plain fetch, no query string.
  return request(`${UPSTREAM_BASE}/api/quiz/${encodeURIComponent(itemId)}`, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json, text/plain, */*',
      Referer: quizReferer(courseid, itemId),
      ...quizSessionHeaders(session)
    }
  });
}

// Opens a quiz attempt exactly like the web UI: only-item, then quiz fetch,
// under one app-no/app-time pair that sendQuizAnswer must reuse.
async function beginQuizSession(itemId, token, { courseid } = {}) {
  const session = newQuizSession();
  await getOnlyItem(itemId, token, courseid, session);
  await getQuiz(itemId, token, { courseid, session });
  return session;
}

function getItemLessons(itemId, recid, token) {
  const query = new URLSearchParams({ recid });
  return request(`${UPSTREAM_BASE}/api/item/${encodeURIComponent(itemId)}/lessons?${query}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' }
  });
}

function sendHeartbeat(payload, token) {
  return postHeartbeat(payload, token);
}

function parseTargetPercent(payload) {
  const targetPercent = payload?.targetPercent;
  if (targetPercent != null && Number.isFinite(Number(targetPercent))) {
    const parsed = Number(targetPercent);
    if (parsed === 60 || parsed === 100) {
      return parsed;
    }
  }
  return 100; // Default to 100%
}

// Browser-exact lesson heartbeat (upstream lesson page `setheartbeat`):
// the web UI posts ONLY {lessonid, itemid, recid} plus, for videos,
// `position` (player seconds) on every beat and {ended:1, position,
// duration} on the ended beat. view_time/percent/item_complete are
// computed SERVER-side from the real elapsed time between beats and the
// reported position — explicit view_time/percent/skipped fields, or
// position jumps ahead of elapsed playback, earn no credit (verified
// live against item 624717: rapid-fire ended jumps stayed at percent 0,
// while 1x-paced beats credited view_time second-for-second).
function buildLessonHeartbeatPayload({ lessonid, itemid, recid, position, duration, ended, targetPercent } = {}) {
  const payload = {
    lessonid: Number(lessonid),
    itemid: String(itemid),
    recid: Number(recid),
    targetPercent
  };
  if (position != null && Number.isFinite(Number(position)) && Number(position) >= 0) {
    payload.position = Math.floor(Number(position));
  }
  if (ended) {
    payload.ended = 1;
    if (duration != null && Number.isFinite(Number(duration)) && Number(duration) > 0) {
      payload.duration = Math.floor(Number(duration));
    }
  }
  return payload;
}

function sendLessonHeartbeat(beat, token) {
  return postHeartbeat(buildLessonHeartbeatPayload(beat), token);
}

function getQuizAnswerEndpoint(itemId) {
  return `${UPSTREAM_BASE}/api/quiz/v2/${encodeURIComponent(itemId)}/sendAnswer`;
}

const webSessionCache = new Map();
const WEB_SESSION_TTL_MS = 15 * 60 * 1000;

async function getWebSessionHeaders(token) {
  let session = webSessionCache.get(token);
  if (!session || session.expiresAt <= Date.now()) {
    const handshakeHeaders = {
      'User-Agent': USER_AGENT,
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
      Origin: UPSTREAM_BASE,
      Referer: `${UPSTREAM_BASE}/`,
      'X-Requested-With': 'XMLHttpRequest'
    };
    let response = await fetch(`${UPSTREAM_BASE}/sanctum/csrf-cookie`, { headers: handshakeHeaders });
    let setCookies = response.headers.getSetCookie();
    if (!setCookies.length) {
      response = await fetch(`${UPSTREAM_BASE}/`, { headers: handshakeHeaders });
      setCookies = response.headers.getSetCookie();
    }

    const cookies = new Map();
    for (const setCookie of setCookies) {
      const pair = setCookie.split(';', 1)[0];
      const separator = pair.indexOf('=');
      if (separator > 0) cookies.set(pair.slice(0, separator).trim(), pair.slice(separator + 1).trim());
    }
    const cookieHeader = [...cookies].map(([name, value]) => `${name}=${value}`).join('; ');
    if (!cookieHeader) {
      console.warn(`[WebSession] Sanctum handshake returned no cookies (last HTTP ${response.status}) — upstream may be challenging/throttling this egress IP; web routes (e.g. /heartbeat) will likely fail with 419`);
    }
    let xsrfToken = cookies.get('XSRF-TOKEN') || '';
    try { xsrfToken = decodeURIComponent(xsrfToken); } catch {}
    session = { cookieHeader, xsrfToken, expiresAt: Date.now() + WEB_SESSION_TTL_MS };
    webSessionCache.set(token, session);
  }

  return {
    'User-Agent': USER_AGENT,
    Accept: 'application/json, text/plain, */*',
    'X-Requested-With': 'XMLHttpRequest',
    Authorization: `Bearer ${token}`,
    Origin: UPSTREAM_BASE,
    Referer: `${UPSTREAM_BASE}/`,
    ...(session.cookieHeader ? { Cookie: session.cookieHeader } : {}),
    // Send ONLY X-XSRF-TOKEN (browser/axios parity). Laravel's
    // VerifyCsrfToken reads X-CSRF-TOKEN raw (plaintext session token
    // expected) with precedence over X-XSRF-TOKEN (which it decrypts);
    // sending the encrypted cookie value as X-CSRF-TOKEN therefore
    // always mismatches -> HTTP 419 on web routes like /heartbeat,
    // while /api/* (no CSRF middleware) kept succeeding.
    ...(session.xsrfToken ? { 'X-XSRF-TOKEN': session.xsrfToken } : {})
  };
}

async function postHeartbeat(payload, token) {
  try {
    let headers = await getWebSessionHeaders(token);
    let csrfRetried = false;
    let rateLimitRetries = 0;
    while (true) {
      const response = await fetch(`${UPSTREAM_BASE}/api/heartbeat`, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const raw = await response.text();

      if (!response.ok) console.error(`[Heartbeat] HTTP ${response.status}: ${raw.slice(0, 300)}`);
      if (response.status === 419 && !csrfRetried) {
        csrfRetried = true;
        webSessionCache.delete(token);
        headers = await getWebSessionHeaders(token);
        continue;
      }

      if (response.status === 429 && rateLimitRetries < 2) {
        rateLimitRetries++;
        const retryAfter = Number(response.headers.get('Retry-After'));
        const waitMs = (Number.isFinite(retryAfter) && retryAfter >= 0 ? Math.min(retryAfter, 15) : 5) * 1000;
        await new Promise((resolve) => setTimeout(resolve, waitMs));
        continue;
      }

      let bodyParsed;
      try { bodyParsed = raw ? JSON.parse(raw) : null; } catch { bodyParsed = raw; }
      if (!response.ok) {
        // Laravel error bodies carry text in `message` (quiz pacing 403s use
        // `error`); preserve whichever upstream sent instead of a bare status.
        const upstreamText = bodyParsed && typeof bodyParsed === 'object'
          ? (bodyParsed.error || bodyParsed.message)
          : null;
        const message = upstreamText
          ? String(upstreamText)
          : `e-ed ตอบกลับด้วยสถานะ ${response.status}`;
        throw new UpstreamError(response.status, message);
      }
      return bodyParsed;
    }
  } catch (error) {
    if (error instanceof UpstreamError) throw error;
    console.error('[Heartbeat] Request failed:', error.message);
    throw new UpstreamError(502, 'ติดต่อระบบ e-ed ไม่สำเร็จ กรุณาลองอีกครั้ง');
  }
}


// Browser pacing: the upstream lesson page beats while playing and the
// server credits view_time from real elapsed time between beats, so
// position must advance in 1x lockstep with the beat interval. Once the
// server reports >=60% the web UI lifts its seek lock and the player
// ends with {ended:1, position:duration, duration}; if that beat is
// clamped (percent < 100), pacing continues from the server-credited
// view_time until percent reaches 100. Docs (duration=0) are a single
// bare beat. Step size/delay are env-tunable for tests.
function heartbeatStepSeconds() {
  const raw = Number(process.env.HEARTBEAT_STEP_SECONDS);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 20;
}

function heartbeatStepDelayMs() {
  const raw = Number(process.env.HEARTBEAT_STEP_DELAY_MS);
  if (Number.isFinite(raw) && raw >= 0) return raw;
  return heartbeatStepSeconds() * 1000;
}

const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Planned beats from a credited resume point: positions advance by
// random 20-30s steps ALL the way to the full duration (never stopping
// at a partial step), with exact remainder clamping on the final beat.
function buildHeartbeatSteps(duration, options = {}) {
  const videoDuration = Math.floor(Number(duration) || 0);
  if (videoDuration === 0) return [{ ended: 0 }];
  const fixedStep = options.stepSeconds != null && Number.isFinite(Number(options.stepSeconds)) && Number(options.stepSeconds) > 0
    ? Math.max(1, Math.floor(Number(options.stepSeconds)))
    : null;
  const start = Math.max(0, Math.min(videoDuration, Math.floor(Number(options.initialViewTime) || 0)));
  const steps = [{ position: start, ended: 0 }];
  let position = start;
  while (position < videoDuration) {
    const rawStep = fixedStep ?? (Math.floor(Math.random() * 11) + 20);
    const remaining = videoDuration - position;
    const actualStep = Math.min(rawStep, remaining);
    position = Math.min(videoDuration, position + actualStep);
    steps.push({ position, ended: position >= videoDuration ? 1 : 0 });
  }
  // Ensure final ended beat at exact duration
  if (steps[steps.length - 1].position !== videoDuration || steps[steps.length - 1].ended !== 1) {
    steps.push({ position: videoDuration, ended: 1 });
  }
  return steps.filter((step, index) => index === 0 || step.ended === 1 || step.position > steps[index - 1].position);
}

function creditedFromResponse(response, fallbackPosition) {
  if (!response || typeof response !== 'object') return null;
  // Server clamps seeked beats to a resume_position (the web UI seeks
  // the player back there); continue pacing from that credited point.
  if (response.seeked === true && response.resume_position != null && Number.isFinite(Number(response.resume_position))) {
    return Number(response.resume_position);
  }
  if (response.view_time != null && response.view_time !== '' && Number.isFinite(Number(response.view_time))) {
    return Number(response.view_time);
  }
  return fallbackPosition != null && Number.isFinite(Number(fallbackPosition)) ? Number(fallbackPosition) : null;
}

async function completeLesson(lessonId, itemId, recid, duration, token, options = {}) {
  const videoDuration = Math.floor(Number(duration) || 0);
  const targetPercent = parseTargetPercent(options);

  // Document lesson: the browser sends one bare beat and the server
  // instantly credits percent=100 (verified live for item 649769).
  if (videoDuration === 0) {
    return sendLessonHeartbeat({ lessonid: lessonId, itemid: itemId, recid, targetPercent }, token);
  }

  // Calculate stop threshold based on targetPercent
  const stopThreshold = Math.ceil(videoDuration * (targetPercent / 100));

  const stepSeconds = Math.max(1, Math.floor(Number(options.stepSeconds) || heartbeatStepSeconds()));
  // Explicit fixed step only when caller asks for one; otherwise random 20-30s per beat.
  const fixedStep = options.stepSeconds != null && Number.isFinite(Number(options.stepSeconds)) && Number(options.stepSeconds) > 0
    ? Math.max(1, Math.floor(Number(options.stepSeconds)))
    : null;
  // Wait override hierarchy: explicit options.delayMs, then env
  // HEARTBEAT_STEP_DELAY_MS (tests set 0 for speed), else actualStep*1000
  // in the loop below so the real wait matches the clamped step.
  const envDelayRaw = process.env.HEARTBEAT_STEP_DELAY_MS;
  const envDelayMs = envDelayRaw != null && envDelayRaw !== '' && Number.isFinite(Number(envDelayRaw))
    ? Number(envDelayRaw)
    : null;
  const delayOverrideMs = options.delayMs != null && Number.isFinite(Number(options.delayMs))
    ? Number(options.delayMs)
    : envDelayMs;

  // Resume from the server-credited view_time when known (the browser
  // resumes YouTube playback at view_time); caller hint is the fallback.
  let credited = Number.isFinite(Number(options.initialViewTime)) ? Number(options.initialViewTime) : 0;
  try {
    const lessons = await getItemLessons(itemId, recid, token);
    const current = Array.isArray(lessons)
      ? lessons.find((lesson) => Number(lesson.lessonid) === Number(lessonId))
      : null;
    if (current && current.view_time != null && Number.isFinite(Number(current.view_time))) {
      credited = Number(current.view_time);
    }
  } catch { /* resume is best-effort; pacing adapts from beat responses */ }
  if (!Number.isFinite(credited) || credited < 0) credited = 0;

  let lastResponse = null;
  let percent = Math.min(100, Math.floor((credited / videoDuration) * 100));
  let stalledBeats = 0;
  // Generous beat budget: the loop must be able to drive view_time all
  // the way to the full duration (e.g. 382s), never bail out early.
  // Uses stepSeconds (20) as min-step estimate; random 20-30s steps may need fewer beats.
  const maxBeats = Math.max(80, Math.ceil(videoDuration / stepSeconds) + 60);
  // LOCAL position counter. The server credits a beat based on the
  // PREVIOUS beat's position, so deriving the next position from the
  // (lagging) credited view_time repeats the same position every other
  // beat and halves the credit rate — the old loop stalled out below
  // 100%. Advancing a local counter by one step per beat keeps credit
  // flowing at the full 1x lockstep rate until position == duration.
  let localPosition = credited;

  const applyResponse = (response, sentPosition) => {
    lastResponse = response;
    const previousCredited = credited;
    const nextCredited = creditedFromResponse(response, sentPosition);
    if (nextCredited != null) credited = nextCredited;
    // Server clamped/seeked us back: resume pacing from its resume point.
    if (response && response.seeked === true && response.resume_position != null
      && Number.isFinite(Number(response.resume_position))) {
      localPosition = Number(response.resume_position);
    }
    stalledBeats = credited > previousCredited ? 0 : stalledBeats + 1;
    percent = response && response.percent != null && Number.isFinite(Number(response.percent))
      ? Number(response.percent)
      : Math.min(100, Math.floor((credited / videoDuration) * 100));
  };

  // Attempt 1 — direct full-duration shot (also primes the server's
  // previous-position cap at `duration`). On upstream variants that
  // accept it, this alone returns percent=100; otherwise fall through
  // to the pacing loop below.
  applyResponse(await sendLessonHeartbeat({
    lessonid: lessonId, itemid: itemId, recid,
    position: videoDuration, duration: videoDuration, ended: 1, targetPercent
  }, token), videoDuration);

  let beats = 1;
  while (percent < targetPercent && beats < maxBeats) {
    if (stalledBeats > 20) break;
    // Random 20-30s step per beat with exact remainder clamping.
    // rawStep is 20..30 inclusive; actualStep clamps to remaining so
    // final beat lands exactly on duration (e.g., 12s when 12s remain).
    const rawStep = fixedStep ?? (Math.floor(Math.random() * 11) + 20);
    const remaining = Math.max(0, videoDuration - localPosition);
    const actualStep = Math.min(rawStep, remaining);
    // Match real-time wait to actualStep (final beat waits ~12s, not 25s).
    // Explicit options.delayMs / env HEARTBEAT_STEP_DELAY_MS override (tests).
    const waitMs = delayOverrideMs != null ? delayOverrideMs : actualStep * 1000;
    if (waitMs > 0) await sleepMs(waitMs);
    localPosition = Math.min(videoDuration, localPosition + actualStep);
    const isEnd = localPosition >= videoDuration;
    applyResponse(await sendLessonHeartbeat({
      lessonid: lessonId, itemid: itemId, recid, position: localPosition,
      duration: isEnd ? videoDuration : undefined, ended: isEnd ? 1 : 0, targetPercent
    }, token), localPosition);
    beats++;
  }

  if (percent < targetPercent) {
    throw new UpstreamError(502, `e-ed ยังบันทึกบทเรียนไม่สำเร็จ (percent=${percent}, target=${targetPercent}%)`);
  }
  return lastResponse;
}

function upstreamRequest(url, options = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const isHttps = parsed.protocol === 'https:';
    const reqOptions = {
      hostname: parsed.hostname,
      port: parsed.port || (isHttps ? 443 : 80),
      path: parsed.pathname + parsed.search,
      method: options.method || 'GET',
      headers: { 'User-Agent': USER_AGENT, ...options.headers }
    };
    const req = (isHttps ? https : http).request(reqOptions, (res) => {
      let raw = '';
      res.on('data', (chunk) => { raw += chunk; });
      res.on('end', () => {
        let body;
        try { body = raw ? JSON.parse(raw) : null; } catch { body = raw; }
        const ok = res.statusCode >= 200 && res.statusCode < 300;
        if (!ok) {
          const upstreamText = body && typeof body === 'object'
            ? (body.error || body.message)
            : null;
          const message = upstreamText
            ? String(upstreamText)
            : `e-ed ตอบกลับด้วยสถานะ ${res.statusCode}`;
          reject(new UpstreamError(res.statusCode, message));
          return;
        }
        resolve(body);
      });
    });
    req.on('error', () => reject(new UpstreamError(502, 'ติดต่อระบบ e-ed ไม่สำเร็จ กรุณาลองอีกครั้ง')));
    if (options.body) req.write(options.body);
    req.end();
  });
}

async function sendQuizAnswer(itemId, payload, token, session) {
  return request(`${UPSTREAM_BASE}/api/quiz/v2/${encodeURIComponent(itemId)}/sendAnswer`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/plain, */*',
      Referer: quizReferer(payload.courseid, itemId),
      ...quizSessionHeaders(session)
    },
    body: JSON.stringify(payload)
  }, { max429Retries: 2 });
}

function setLearnProgress(itemId, recid, elapsedSeconds, token) {
  return request(`${UPSTREAM_BASE}/api/setLearnProgress`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/plain, */*'
    },
    body: JSON.stringify({
      itemid: Number(itemId),
      recid: Number(recid),
      view_time: Math.round(Number(elapsedSeconds) || 0),
      percent: 100
    })
  });
}

async function callGemini(parts, itemId) {
  if (!GEMINI_API_KEY) throw new Error('No AI key configured: set OPENROUTER_API_KEY and OPENROUTER_MODEL, or GEMINI_API_KEY');
  const url = `${GEMINI_BASE_URL}/models/${GEMINI_MODEL}:generateContent?key=${GEMINI_API_KEY}`;
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ parts }],
      generationConfig: {
        responseMimeType: 'application/json',
        responseSchema: {
          type: 'ARRAY',
          items: {
            type: 'OBJECT',
            properties: {
              question_id: { type: 'STRING' },
              choice_ids: {
                type: 'ARRAY',
                items: { type: 'STRING' }
              }
            },
            required: ['question_id', 'choice_ids']
          }
        },
        temperature: 0.1,
        topK: 1,
        topP: 0.8,
        maxOutputTokens: 4096
      }
    })
  });
  const raw = await response.text();
  let body;
  try { body = JSON.parse(raw); } catch { body = raw; }
  if (!response.ok) {
    const message = body && typeof body === 'object' && body.error
      ? body.error.message || body.error
      : `Gemini API error: ${response.status}`;
    console.error(`[Gemini item ${itemId}] HTTP ${response.status}: ${message}`);
    throw new UpstreamError(response.status, message);
  }
  const candidate = body?.candidates?.[0];
  if (candidate?.finishReason === 'MAX_TOKENS') {
    throw new UpstreamError(502, 'Gemini ตัดคำตอบเพราะเกินขีดจำกัด output token');
  }
  const text = candidate?.content?.parts?.map((part) => part.text || '').join('') || '';
  const answers = readAnswers(text);
  if (!answers) {
    logBadReply('Gemini', itemId, response.status, candidate?.finishReason, text);
    throw new UpstreamError(502, replyProblem(text, candidate?.finishReason));
  }
  return answers;
}

// The array of answers inside a model's reply, or null when there is none to read.
function readAnswers(text) {
  const body = String(text || '').replace(/<think>[\s\S]*?<\/think>/gi, '').replace(/```(?:json)?/gi, '');
  // From the first opening bracket to the last closing one: drops any prose around it.
  const start = body.search(/[[{]/);
  const end = Math.max(body.lastIndexOf(']'), body.lastIndexOf('}'));
  if (start < 0 || end < start) return null;
  try {
    const value = JSON.parse(body.slice(start, end + 1));
    if (Array.isArray(value)) return value;
    if (value?.question_id != null) return [value];
    return Object.values(value).find(Array.isArray) || null;
  } catch {
    return null;
  }
}

// What came back, for the log: both ends of the text, never the whole of a long one.
function logBadReply(provider, itemId, status, finishReason, content) {
  const text = String(content ?? '');
  const shown = text.length > 600 ? `${text.slice(0, 400)} …[${text.length - 600} chars]… ${text.slice(-200)}` : text;
  console.error(`[${provider} item ${itemId}] Unusable reply: HTTP ${status}, finish_reason=${finishReason}, content=${JSON.stringify(shown)}`);
}

function replyProblem(content, finishReason) {
  if (finishReason === 'length') return 'คำตอบจาก AI ถูกตัดเพราะยาวเกินขีดจำกัด';
  if (!String(content || '').trim()) return 'AI ไม่ได้ส่งคำตอบกลับมา';
  return 'อ่านคำตอบจาก AI ไม่ได้ (ไม่ใช่ JSON ที่สมบูรณ์)';
}

// The same request as callGemini, in the OpenAI-compatible format.
async function callOpenRouter(parts, itemId) {
  const content = parts.map((part) => (part.inlineData
    ? { type: 'image_url', image_url: { url: `data:${part.inlineData.mimeType};base64,${part.inlineData.data}` } }
    : { type: 'text', text: part.text }));
  content.push({ type: 'text', text: '\n\nReply with a JSON array only, one object per question: [{"question_id":"...","choice_ids":["..."]}]' });

  let lastError;
  
  // Get effective model list (with auto-free discovery)
  const models = await getEffectiveModelList();
  console.log(`[OpenRouter item ${itemId}] Using model list: ${models.join(', ')}`);
  
  // Try each model in the fallback list
  for (let i = 0; i < models.length; i++) {
    const model = models[i];
    
    // Skip if on cooldown
    if (isModelOnCooldown(model)) {
      console.log(`[OpenRouter item ${itemId}] Skipping model ${model} (on cooldown)`);
      continue;
    }
    
    // Try both reasoning attempts
    for (const reasoning of [{ effort: 'low' }, { enabled: false }]) {
      const startTime = Date.now();
      try {
        const response = await fetch(OPENROUTER_URL, {
          method: 'POST',
          headers: { Authorization: `Bearer ${OPENROUTER_API_KEY}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ model, messages: [{ role: 'user', content }], temperature: 0.1, max_tokens: 4096, reasoning }),
          signal: AbortSignal.timeout(60000)
        });
        const elapsed = Date.now() - startTime;
        const raw = await response.text();
        let body = null;
        try { body = JSON.parse(raw); } catch { /* logged below */ }
        
        if (!response.ok || body?.error) {
          const upstream = response.ok ? Number(body.error.code) || 502 : response.status;
          const message = `OpenRouter ${upstream}: ${body?.error?.message || 'request failed'}`;
          console.error(`[OpenRouter item ${itemId}] ${message} (model: ${model}, elapsed: ${elapsed}ms)`);
          
          // Put on cooldown for 429 or timeout
          if (upstream === 429 || elapsed >= 59000) {
            putModelOnCooldown(model);
          }
          
          // If this is a timeout and we have more models to try, continue to next model
          if (elapsed >= 59000 && models.length > 1) {
            console.error(`[OpenRouter item ${itemId}] Timeout detected - model: ${model}, elapsed: ${elapsed}ms, trying next model...`);
            break; // Break out of reasoning loop, continue with next model
          }
          
          // The page reads 401 as a lost e-ed login and 403 as a locked quiz.
          if ([401, 402, 403].includes(upstream)) {
            throw new UpstreamError(502, message);
          }
          
          lastError = new UpstreamError(upstream, message);
          continue; // Try next reasoning attempt
        }
        
        const choice = body?.choices?.[0];
        const text = choice?.message?.content;
        const answers = choice?.finish_reason === 'length' ? null : readAnswers(text);
        if (answers) {
          console.log(`[OpenRouter item ${itemId}] Successfully got answers from model: ${model}`);
          return answers;
        }
        
        const problem = replyProblem(text, choice?.finish_reason);
        // A reply that is not the expected JSON at all is shown as it arrived.
        logBadReply('OpenRouter', itemId, response.status, choice?.finish_reason, body ? text : raw);
        
        // If this is a timeout and we have more models to try, continue to next model
        if (elapsed >= 59000 && models.length > 1) {
          console.error(`[OpenRouter item ${itemId}] Timeout detected - model: ${model}, elapsed: ${elapsed}ms, trying next model...`);
          break; // Break out of reasoning loop, continue with next model
        }
      } catch (error) {
        const elapsed = Date.now() - startTime;
        console.error(`[OpenRouter item ${itemId}] Model ${model} failed: ${error.message} (elapsed: ${elapsed}ms)`);
        
        // Put on cooldown for timeout
        if (elapsed >= 59000) {
          putModelOnCooldown(model);
        }
        
        // If this is a timeout and we have more models to try, continue to next model
        if (elapsed >= 59000 && models.length > 1) {
          console.error(`[OpenRouter item ${itemId}] Timeout detected - model: ${model}, elapsed: ${elapsed}ms, trying next model...`);
          break; // Break out of reasoning loop, continue with next model
        }
        
        // If this is a timeout and we have no more models, throw
        if (elapsed >= 59000 && models.length === 1) {
          throw new UpstreamError(502, `OpenRouter timeout: model ${model} exceeded 60s`);
        }
      }
    }
  }
  
  // If we get here, all models failed
  // Throw the Thai fallback error listing all tried models
  throw new UpstreamError(502, `อ่านคำตอบจาก AI ไม่ได้ (ลองแล้ว ${models.length} โมเดลแล้ว: ${models.join(', ')})`);
}

// Keeps the first item for each key, in the original order.
function uniqueBy(list, key) {
  const seen = new Set();
  return list.filter((item) => !seen.has(key(item)) && seen.add(key(item)));
}

function extractQuizQuestions(quizData) {
  const entries =
    (Array.isArray(quizData) && quizData) ||
    quizData?.quiz ||
    quizData?.data?.quiz ||
    quizData?.item?.quiz ||
    quizData?.questions ||
    quizData?.data ||
    [];
  if (!Array.isArray(entries) || !entries.length) {
    throw new UpstreamError(400, 'ไม่พบข้อมูลคำถามในแบบทดสอบ');
  }
  return entries.map((entry, index) => {
    if (!entry || typeof entry !== 'object') entry = {};
    const items = entry.choice || entry.choices || entry.option || entry.options || entry.ans || [];
    const choices = items.map((c) => {
      const choice = c && typeof c === 'object' ? c : { text: c };
      const text = String(choice.text ?? choice.content ?? choice.label ?? choice.value ?? '');
      return {
        choice_id: String(choice.choice_id ?? choice.id ?? choice.no ?? choice.value ?? ''),
        text,
        imageUrls: extractImageUrls(choice)
      };
    });
    const questionText = String(entry.question ?? entry.question_text ?? entry.text ?? entry.title ?? `คำถามที่ ${index + 1}`);
    const questionFields = Object.fromEntries(Object.entries(entry).filter(([key]) => !/^(choice|choices|option|options|ans)$/i.test(key)));
    const rawScore = Number(entry.score ?? entry.points ?? entry.quiz_score ?? entry.point ?? entry.max_score ?? 1);
    const hasDecimalScore = Number.isFinite(rawScore) && !Number.isInteger(rawScore) && rawScore > 0;
    const isMulti = /^(?:c|checkbox|multi|multiple)$/i.test(String(entry.quiz_type || entry.type || '')) ||
                    entry.is_multiple === true ||
                    entry.multiple === true ||
                    Number(entry.max_ans || 1) > 1 ||
                    hasDecimalScore;
    return {
      question_id: String(entry.question_id ?? entry.quizid ?? entry.id ?? `q${index}`),
      question_text: questionText,
      choices,
      imageUrls: extractImageUrls(questionFields),
      quiz_type: String(entry.quiz_type || (isMulti ? 'C' : 'M')),
      is_multi: Boolean(isMulti)
    };
  });
}

function textForGemini(value) {
  return String(value || '')
    .replace(/<img\b[^>]*>/gi, ' [image] ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

async function solveQuizWithGemini(questions, itemId) {
  const parts = [{ text: 'Answer each question using its text and attached images. For single-select questions, select an array with 1 choice_ids string. For multi-select / checkbox questions, select an array of all valid choice_ids strings. Return only JSON matching the requested schema.' }];
  const attachedImages = [];
  const appendImages = async (urls, label) => {
    for (let index = 0; index < urls.length; index++) {
      const imagePart = await fetchImageAsBase64(urls[index]);
      if (imagePart) {
        parts.push({ text: `${label} image ${index + 1}:` }, imagePart);
        attachedImages.push({ label, url: urls[index] });
      }
    }
  };

  for (const question of questions) {
    parts.push({ text: `\n\nQuestion ID: ${question.question_id} (Type: ${question.is_multi ? 'Multi-select checkbox' : 'Single-select'})\nQuestion: ${textForGemini(question.question_text)}\nChoices:` });
    await appendImages(question.imageUrls, `Question ${question.question_id}`);
    for (const choice of question.choices) {
      parts.push({ text: `\n${choice.choice_id}: ${textForGemini(choice.text)}` });
      await appendImages(choice.imageUrls, `Question ${question.question_id}, choice ${choice.choice_id}`);
    }
  }

  console.log(`[${AI_PROVIDER} item ${itemId}] Questions and choices sent:`);
  console.log(JSON.stringify(questions.map((question) => ({
    question_id: question.question_id,
    question_text: question.question_text,
    question_text_sent: textForGemini(question.question_text),
    question_images: question.imageUrls,
    is_multi: question.is_multi,
    choices: question.choices.map(({ choice_id, text, imageUrls }) => ({
      choice_id,
      text,
      text_sent: textForGemini(text),
      image_urls: imageUrls
    }))
  })), null, 2));
  console.log(`[${AI_PROVIDER} item ${itemId}] Images attached: ${JSON.stringify(attachedImages)}`);

  try {
    const replied = await (USE_OPENROUTER ? callOpenRouter : callGemini)(parts, itemId);
    // Some replies list every question twice; the first answer for each one counts.
    const answers = uniqueBy(replied, (answer) => String(answer?.question_id));
    const invalid = answers.length !== questions.length || answers.some((answer) => {
      const question = questions.find((item) => item.question_id === String(answer?.question_id));
      let ids = answer?.choice_ids || answer?.choice_id;
      if (!Array.isArray(ids)) ids = ids != null ? [String(ids)] : [];
      return !question || ids.some((id) => !question.choices.some((choice) => choice.choice_id === String(id)));
    });
    if (invalid) {
      logBadReply(AI_PROVIDER, itemId, 200, 'stop', JSON.stringify(replied));
      throw new UpstreamError(502, `คำตอบจาก AI ไม่ครบทุกข้อหรือมีตัวเลือกที่ไม่มีอยู่จริง (${answers.length}/${questions.length} ข้อ)`);
    }
    console.log(`[${AI_PROVIDER} item ${itemId}] AI predictions:`);
    console.log(JSON.stringify(answers, null, 2));
    return answers;
  } catch (error) {
    // Cross-provider fallback: if OpenRouter fails and Gemini is configured, try Gemini
    if (USE_OPENROUTER && error.status === 502 && GEMINI_API_KEY && ENABLE_FALLBACK) {
      console.log(`[OpenRouter item ${itemId}] All OpenRouter models failed, falling back to Gemini`);
      return await callGemini(parts, itemId);
    }
    throw error;
  }
}

async function getQuizWithAnswers(itemId, token, session, quizData) {
  if (!ENABLE_AI_SOLVER) throw new UpstreamError(403, 'ระบบตอบแบบทดสอบด้วย AI ปิดใช้งานอยู่');
  quizData ||= await getQuiz(itemId, token, session);
  const questions = uniqueBy(extractQuizQuestions(quizData), (question) => question.question_id);

  // Check SQLite for saved answers first
  const courseid = session?.courseid;
  const savedAnswers = getQuizAnswers(itemId, courseid);
  if (savedAnswers && savedAnswers.length === questions.length) {
    console.log(`[${AI_PROVIDER} item ${itemId}] Using saved answers from SQLite (courseid: ${courseid})`);
    const answerMap = {};
    savedAnswers.forEach((a) => {
      const qId = String(a.question_id);
      let ids = a.choice_ids || a.choice_id;
      if (!Array.isArray(ids)) {
        ids = ids != null ? [String(ids)] : [];
      } else {
        ids = ids.map(String);
      }
      answerMap[qId] = ids;
    });
    return { answerMap, questions };
  }

  // No saved answers - use AI solver
  const answers = await solveQuizWithGemini(questions, itemId);
  const answerMap = {};
  answers.forEach((a) => {
    const qId = String(a.question_id);
    let ids = a.choice_ids || a.choice_id;
    if (!Array.isArray(ids)) {
      ids = ids != null ? [String(ids)] : [];
    } else {
      ids = ids.map(String);
    }
    answerMap[qId] = ids;
  });
  return { answerMap, questions };
}

function kvFindCachedId(promptText, candidates) {
  // In the SQLite model, we don't store cached pairs. Return null.
  return null;
}

function kvSaveCachedPair(promptText, optionText) {
  // In the SQLite model, we don't store cached pairs. No-op.
}

// Fetch answers from quiz_solutions table
function getQuizAnswers(itemId, courseid) {
  const solution = db.loadQuizSolution(itemId, courseid);
  if (!solution) return null;
  return solution.ansJson;
}

module.exports = { getAvatar, login, getCourses, registerCourse, getProgressPercent, getCourseItems, getQuiz, getOnlyItem, beginQuizSession, getQuizAnswerEndpoint, getItemLessons, completeLesson, buildHeartbeatSteps, buildLessonHeartbeatPayload, sendLessonHeartbeat, sendHeartbeat, sendQuizAnswer, setLearnProgress, getQuizWithAnswers, kvFindCachedId, kvSaveCachedPair, getQuizAnswers, parseTargetPercent, AI_PROVIDER, AI_MODEL, AI_KEY_CONFIGURED, ENABLE_AI_SOLVER, ENABLE_FALLBACK, QUIZ_PROBE_DELAY_MS };
