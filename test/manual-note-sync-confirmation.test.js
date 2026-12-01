const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const source = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');

function extract(start, end) {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from);
  assert.ok(from !== -1 && to !== -1, `missing ${start}`);
  return source.slice(from, to);
}

function createHarness() {
  const calls = [];
  const promotions = [];
  const event = { id: 'e1', name: 'Захід', date: new Date(Date.now() + 86400000) };
  let sections = { registered: [{ name: 'Іра', phone: '+380501112233' }], reserve: [] };
  const ctx = {
    SPREADSHEET_ID: 'x',
    sheetsClient: {},
    userEventRegistrations: {},
    userEventReserveRegistrations: {},
    buildScheduleEventNoteIndex: async () => new Map([['key', 'note']]),
    getAllEvents: () => [event],
    getEventIdentityKey: () => 'key',
    parseScheduleNoteSections: () => sections,
    normalizeRegistrantPhone: (p) => String(p || '').replace(/\D/g, ''),
    normalizeRegistrantName: (name) => String(name || '').toLowerCase().trim(),
    normalizeRegistrantUserId: (id) => String(id || '').replace(/\D/g, ''),
    resolveChatIdByPhone: async () => '555',
    recordFeedbackCandidate: () => {},
    saveReminderStateToDisk: () => {},
    sendManualRegistrationConfirmation: async (...a) => { calls.push(['send', a]); },
    scheduleSheetUtils: {
      promoteManualReserveRegistrantToRegistration: async (...args) => {
        promotions.push(args);
        sections = { ...sections, reserve: [] };
        return { status: 'promoted' };
      }
    },
    logger: { warn() {} },
    setSections: (next) => { sections = next; },
    console: { log() {} }
  };
  const code = extract('async function syncManualRegistrationsFromScheduleNotes(', 'async function notifyRegistrantAboutRegistration(')
    + '\nreturn syncManualRegistrationsFromScheduleNotes;';
  const sync = new Function(...Object.keys(ctx), code)(...Object.values(ctx));
  return { sync, calls, promotions, ctx };
}

test('existing registered note restores state without sending a promotion message', async () => {
  const h = createHarness();
  await h.sync();
  await h.sync({ forceRefresh: true });
  assert.deepEqual(h.calls, []);
  const regs = h.ctx.userEventRegistrations['555'];
  assert.equal(regs.length, 1);
  assert.equal(regs[0].eventId, 'e1');
  assert.equal(regs[0].manualRegistrationConfirmed, true);
  assert.equal(regs[0].manualRegistrationSheetStatus, 'registered');
});

test('adding a marked copy to registered triggers sheet cleanup and one confirmation', async () => {
  const h = createHarness();
  const person = { name: 'Іра', phone: '+380501112233' };

  h.ctx.setSections({ registered: [], reserve: [person] });
  await h.sync();
  assert.equal(h.calls.length, 0);
  assert.equal(h.ctx.userEventRegistrations['555'][0].manualRegistrationSheetStatus, 'reserve');

  h.ctx.setSections({ registered: [{ ...person, ageOverride: true }], reserve: [person] });
  await h.sync();
  await h.sync({ forceRefresh: true });

  assert.equal(h.promotions.length, 1);
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0][0], 'send');
  assert.equal(h.calls[0][1][0], '555');
  assert.equal(h.ctx.userEventRegistrations['555'][0].manualRegistrationSheetStatus, 'registered');
  assert.equal(h.ctx.userEventRegistrations['555'][0].manualPromotionNotificationPending, false);
});

test('a persisted reserve without an active reminder record is notified after manual promotion', async () => {
  const h = createHarness();
  h.ctx.userEventReserveRegistrations['555'] = [{
    eventId: 'e1',
    registrantName: 'Іра',
    registrantPhone: '+380501112233'
  }];

  await h.sync();

  assert.equal(h.calls.length, 1);
  assert.equal(h.ctx.userEventRegistrations['555'][0].manualRegistrationSheetStatus, 'registered');
  assert.equal(h.ctx.userEventReserveRegistrations['555'], undefined);
});

test('an automatic promotion does not trigger a second sheet update or notification', async () => {
  const h = createHarness();
  const person = { name: 'Іра', phone: '+380501112233' };

  h.ctx.setSections({ registered: [], reserve: [person] });
  await h.sync();
  h.ctx.userEventReserveRegistrations['555'] = [{
    eventId: 'e1',
    registrantName: person.name,
    registrantPhone: person.phone
  }];

  h.ctx.setSections({ registered: [person], reserve: [] });
  h.ctx.userEventReserveRegistrations['555'] = [];
  await h.sync();

  assert.equal(h.promotions.length, 0);
  assert.equal(h.calls.length, 0);
  assert.equal(h.ctx.userEventRegistrations['555'][0].manualRegistrationSheetStatus, 'registered');
});

test('manual promotions are handled before automatic FIFO promotion uses remaining seats', () => {
  const loader = extract('async function loadEventsFromSheetOnce() {', '/* ===== SAVE TO SHEET ===== */');
  const manualSyncIndex = loader.indexOf('await syncManualRegistrationsFromScheduleNotes(');
  const automaticPromotionIndex = loader.indexOf('await promoteReserveRegistrantsForAvailableSeats(event, availableSeats)');

  assert.ok(manualSyncIndex >= 0);
  assert.ok(automaticPromotionIndex > manualSyncIndex);
});
