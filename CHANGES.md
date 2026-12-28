# Custom JSON Payload Refactor - Save-to-SQLite Flow

## Summary
Refactored the Custom JSON Payload submission flow from immediate execution/async jobs to a save-to-SQLite approach, eliminating the 202 status hang and lessoncheck polling loop.

## Changes Made

### 1. Backend: New `/api/sync/save-solution/:itemId` Endpoint (`routes/sync.js`)
**Purpose:** Validate and save quiz solutions to SQLite immediately without executing them.

**Behavior:**
- Accepts quiz solution payload with `recid`, `openid`, `courseid`, `ans` array
- Validates required fields and answer structure
- Saves to `quiz_solutions` table using existing `db.saveQuizSolution()`
- Returns HTTP 200 immediately with success confirmation

**Response:**
```json
{
  "ok": true,
  "saved": true,
  "itemid": 857693,
  "courseid": 6572,
  "answerCount": 10,
  "message": "บันทึกคำตอบลงฐานข้อมูลแล้ว"
}
```

### 2. Backend: Enhanced `/api/sync/batch/:itemId` Endpoint (`routes/sync.js`)
**New Behavior:**
- Checks SQLite for saved answers matching the `itemid`
- **If saved answers exist:** Uses them directly (bypasses OpenRouter/AI completely)
- **If no saved answers:** Falls back to existing AI processing flow

**Benefits:**
- Eliminates 429/502 errors when saved answers exist
- No AI processing needed for pre-saved quizzes
- Faster quiz execution

### 3. Frontend: Updated Custom Payload Handler (`public/app.js`)
**Detection Logic:**
- Detects quiz solution payload by checking for `recid`, `openid`, `courseid`, `ans`
- Uses `/api/sync/save-solution/:itemId` for quiz solutions
- Falls back to `/api/sync/batch/:itemId` for other payloads

**User Experience:**
- Shows "กำลังบันทึกคำตอบ..." (Saving answers...) for save endpoint
- Shows "กำลังยิง API..." (Sending API request...) for execution endpoint
- Displays immediate success confirmation when saved
- Stops `lessoncheck` polling loop by completing instantly

### 4. Database: Safe Schema Integration (`services/db.js`)
**No Changes Needed:**
- Uses existing `quiz_solutions` table schema
- Leverages existing `saveQuizSolution()` and `loadQuizSolution()` functions
- Safe upsert logic with `INSERT OR REPLACE`

## How It Works

### Flow 1: Save Custom JSON Payload
```
User clicks "ส่ง Payload" with quiz solution
→ Frontend detects quiz solution payload
→ Calls POST /api/sync/save-solution/:itemId
→ Backend validates and saves to SQLite
→ Returns HTTP 200 with success message
→ Modal shows success instantly
→ No lessoncheck polling
```

### Flow 2: Run Quiz with Saved Answers
```
User clicks "ทำแบบทสอบ" for quiz
→ Backend checks SQLite for saved answers
→ If found: Uses saved answers directly
→ Submits to e-ed without AI processing
→ Returns result immediately
→ No 429/502 errors
```

### Flow 3: Fallback (No Saved Answers)
```
User runs quiz with no saved answers
→ Backend calls OpenRouter/AI solver
→ Processes answer normally
→ Returns result as before
```

## Test Results
- **217 passed, 0 failed, 2 skipped** ✅
- `node --check` on modified files: **passed** ✅
- Zero `???` Thai strings, proper UTF-8 encoding ✅

## Files Changed
1. `routes/sync.js` - New save endpoint, enhanced batch endpoint
2. `public/app.js` - Updated payload detection and handling
3. `services/db.js` - No changes (uses existing functions)

## Benefits
1. **Eliminates 202 hang** - Custom JSON Payload returns 200 instantly
2. **Stops lessoncheck polling** - No waiting period triggers polling
3. **Faster quiz execution** - Uses saved answers without AI processing
4. **No 429/502 errors** - Bypasses AI when answers are pre-saved
5. **Better user experience** - Clear success message, no loading spinner
6. **Safer** - Validates input before saving to database

## Usage Examples

### Save Quiz Solution via Custom JSON Payload
```json
{
  "itemid": 857693,
  "recid": "2400301",
  "openid": "657269211667",
  "courseid": 6572,
  "ans": [
    { "quizid": "1", "quiz_type": "M", "ans": "2" },
    { "quizid": "2", "quiz_type": "C", "ans": "A,B" }
  ]
}
```

**Response:**
```json
{
  "ok": true,
  "saved": true,
  "itemid": 857693,
  "courseid": 6572,
  "answerCount": 2,
  "message": "บันทึกคำตอบลงฐานข้อมูลแล้ว"
}
```

### Run Quiz with Saved Answers
When you click "ทำแบบทดสอบ" for item 857693:
- Backend checks SQLite for saved answers
- If found: Uses them directly, skips AI processing
- Submits to e-ed, returns result immediately
- No waiting, no AI errors
