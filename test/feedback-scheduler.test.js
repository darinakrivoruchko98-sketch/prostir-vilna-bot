const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startSelfKeepAlive, stopSelfKeepAlive } = require('../src/utils/keep-alive');

const source = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');

test('feedback scheduler is not started inside initSheets', () => {
    const start = source.indexOf('async function initSheets()');
    const end = source.indexOf('function triggerDailyFeedbackCatchUp');
    assert.ok(start > 0 && end > start);
    assert.equal(source.slice(start, end).includes('checkAndSendDailyFeedbackRequests'), false);
    assert.match(source, /\nstartDailyFeedbackScheduler\(\);/);
});

test('self keep-alive pings /health and is disabled without url', async () => {
    assert.equal(startSelfKeepAlive({ baseUrl: '' }), null);
    const urls = [];
    const timer = startSelfKeepAlive({ baseUrl: 'https://x.onrender.com/', intervalMs: 5, fetchImpl: async (u) => { urls.push(u); } });
    await new Promise((r) => setTimeout(r, 30));
    clearInterval(timer);
    assert.equal(urls[0], 'https://x.onrender.com/health');
    stopSelfKeepAlive();
});

test('self keep-alive does not start a second timer', () => {
    const a = startSelfKeepAlive({ baseUrl: 'https://x.onrender.com', intervalMs: 1000, fetchImpl: async () => {} });
    const b = startSelfKeepAlive({ baseUrl: 'https://x.onrender.com', intervalMs: 1000, fetchImpl: async () => {} });
    assert.equal(a, b);
    stopSelfKeepAlive();
});

test('feedback check is guarded against overlap, saved per send, Kyiv timezone default', () => {
    assert.match(source, /dailyFeedbackCheckInFlight/);
    assert.match(source, /if \(dailyFeedbackTimer\)/);
    assert.match(source, /APP_TIME_ZONE = process\.env\.APP_TIME_ZONE \|\| 'Europe\/Kyiv'/);
    const fn = source.slice(source.indexOf('async function runDailyFeedbackCheck'));
    assert.ok(fn.indexOf('saveReminderStateToDisk()') < fn.indexOf('catch (error)'));
});

test('daily feedback is verified against today confirmed sheet registrations only', () => {
    const fn = source.slice(source.indexOf('async function runDailyFeedbackCheck'), source.indexOf('// Фільтрує заходи за номером дня'));
    assert.match(fn, /buildScheduleEventNoteIndex\(true\)/);
    assert.match(fn, /parseRegistrantsFromNote\(noteText\)/);
    assert.doesNotMatch(fn, /backfillFeedbackCandidatesForDate\(dateKey\)/);
    assert.match(fn, /eventDateKey !== dateKey/);
    assert.match(source, /Дякуємо, що відвідали сьогодні простір "Вільна"!/);
});

test('personal reminders are checked against confirmed or reserve sheet status', () => {
    assert.match(source, /async function getVerifiedReminderStatus/);
    assert.match(source, /registrationStatus !== 'confirmed'/);
    assert.match(source, /Ваші майбутні підтверджені заходи/);
    assert.match(source, /Ви перебуваєте в резерві, а не в підтверджених учасниках/);
    assert.match(source, /status === 'reserve'/);
});

test('all event registrations enforce the birth-year main/reserve rule', () => {
    assert.match(source, /isBirthYearEligibleForMainList\(registrantProfile\.birth\)/);
    assert.match(source, /Дякуємо за інтерес до заходів простору "Вільна"!/);
    assert.match(source, /Ви успішно зареєстровані на захід простору "Вільна"!/);
    assert.match(fs.readFileSync(path.join(__dirname, '..', 'src/sheets/schedule.js'), 'utf8'), /birthYear >= 1977/);
    assert.match(fs.readFileSync(path.join(__dirname, '..', 'src/sheets/init.js'), 'utf8'), /reconcileBirthYearRegistrationLists/);
    const alternateSelectionHandler = fs.readFileSync(path.join(__dirname, '..', 'src/handlers/event-selection.js'), 'utf8');
    assert.match(alternateSelectionHandler, /isBirthYearEligibleForMainList\(registrantProfile\.birth\)/);
});

test('attendance thank-you requires an explicit attended status', () => {
    assert.match(source, /dailyAttendanceStatusByDate/);
    assert.match(source, /getAttendanceStatus\(chatId, event\.date, event\.id\) !== 'attended'/);
    assert.match(source, /\/mark_attended/);
    assert.doesNotMatch(source.slice(source.indexOf('async function runDailyFeedbackCheck'), source.indexOf('// Фільтрує заходи за номером дня')), /chatIds\.length \=== 0[\s\S]*backfill/);
});

test('/health triggers idempotent feedback catch-up', () => {
    const h = source.slice(source.indexOf("app.get('/health'"));
    assert.ok(h.slice(0, 400).includes('triggerDailyFeedbackCatchUp()'));
    assert.match(source, /if \(currentStatus\) \{\s*continue;/);
});

test('keep-alive logs success and failure', async () => {
    const logs = [];
    const logger = { log: (m) => logs.push(m), warn: (m) => logs.push(m) };
    const t = startSelfKeepAlive({ baseUrl: 'https://x.onrender.com', intervalMs: 5, logger, fetchImpl: async () => ({ ok: true }) });
    await new Promise((r) => setTimeout(r, 30));
    stopSelfKeepAlive();
    assert.ok(t && logs.some((m) => m.includes('ping ok')));
    startSelfKeepAlive({ baseUrl: 'https://x.onrender.com', intervalMs: 5, logger, fetchImpl: async () => { throw new Error('boom'); } });
    await new Promise((r) => setTimeout(r, 30));
    stopSelfKeepAlive();
    assert.ok(logs.some((m) => m.includes('failed')));
});
