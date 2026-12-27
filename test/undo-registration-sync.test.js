const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { withCache, invalidateCache } = require('../src/sheets/cache');

const source = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');

function extract(start, end) {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from);
  assert.ok(from !== -1 && to !== -1, `missing ${start}`);
  return source.slice(from, to);
}

test('afisha "❌ Відмінити реєстрацію" button reaches the real unregister handler instead of the generic state reset', () => {
  const generic = extract('const isAfishaUndoButton', 'clearPendingRegistrationSelection(user);');
  assert.match(generic, /text === '❌ Відмінити реєстрацію'/);
  assert.match(generic, /isRegistrationCancelText\(text\) && !isAfishaUndoButton/);
  assert.match(source, /if \(text === '❌ Відмінити реєстрацію'\) \{\s*const result = await cancelAfishaRegistrationButton\(/);
});

test('register → undo → note entry removed → repeated sync does not restore the registration', async () => {
  const state = { note: 'Іра | 380501112233', noteReads: 0, remaining: 5, registrations: 1 };
  let restoreCalls = 0;
  const event = { id: 'e1', name: 'Захід', date: new Date(Date.now() + 86400000), registrations: 1 };
  const ctx = {
    SPREADSHEET_ID: 'x',
    SCHEDULE_SHEET_CANDIDATES: ['s'],
    sheetsClient: {
      spreadsheets: {
        values: {
          get: async () => ({ data: { values: [[String(state.remaining), String(state.registrations)]] } }),
          update: async (request) => {
            const row = request.requestBody.values[0];
            state.remaining = Number(row[0]);
            state.registrations = Number(row[1]);
          }
        },
        batchUpdate: async (request) => {
          const [counts, registered, canceled] = request.requestBody.requests;
          state.remaining = counts.updateCells.rows[0].values[0].userEnteredValue.numberValue;
          state.registrations = counts.updateCells.rows[0].values[1].userEnteredValue.numberValue;
          state.note = registered.repeatCell.cell.note;
          state.canceledCount = canceled.repeatCell.cell.userEnteredValue.numberValue;
          state.canceledNote = canceled.repeatCell.cell.note;
        }
      }
    },
    withCache, invalidateCache,
    buildScheduleEventNoteIndexUncached: async () => { state.noteReads += 1; return new Map([['key', state.note]]); },
    userEventRegistrations: {},
    userEventReserveRegistrations: {},
    getAllEvents: () => [event],
    getEventIdentityKey: () => 'key',
    parseScheduleNoteSections: (note) => ({
      registered: note && !note.includes('Зареєстровано: 0') ? [{ name: 'Іра', phone: '380501112233' }] : [],
      reserve: [],
      canceled: []
    }),
    buildCanceledNoteFromList: (entries = []) => (
      `Відписались: ${entries.length}\n\n${entries.map((item) => `${item.name} | ${item.phone}`).join('\n')}`
    ),
    normalizeRegistrantPhone: (p) => String(p || '').replace(/\D/g, ''),
    normalizeRegistrantName: (name) => String(name || '').toLowerCase().trim(),
    normalizeRegistrantUserId: (id) => String(id || '').replace(/\D/g, ''),
    resolveChatIdByPhone: async () => '555',
    recordFeedbackCandidate: () => {},
    saveReminderStateToDisk: () => {},
    sendManualRegistrationConfirmation: async () => {},
    scheduleSheetUtils: { promoteManualReserveRegistrantToRegistration: async () => ({ status: 'promoted' }) },
    logger: { warn() {} },
    findScheduleRowByEvent: async () => ({ scheduleSheet: 's', rowIndex: 0 }),
    getScheduleCellNote: async () => state.note,
    updateScheduleRegistrationNote: async () => {
      if (state.noteReadFails) throw new Error('Sheets temporarily unavailable');
      return { note: 'Зареєстровано: 0\n\nСписок порожній', sheetId: 1 };
    },
    getSheetIdByTitle: async () => 1,
    restoreScheduleRegistrationState: async () => { restoreCalls += 1; },
    console: { log() {}, error() {}, warn() {} }
  };
  const code = [
    extract('async function buildScheduleEventNoteIndex(', 'async function buildScheduleEventNoteIndexUncached()'),
    extract('async function syncManualRegistrationsFromScheduleNotes(', 'async function notifyRegistrantAboutRegistration('),
    extract('async function decrementSheetRegistrationUnlocked(', 'async function decrementSheetRegistration('),
    'return { sync: syncManualRegistrationsFromScheduleNotes, decrement: decrementSheetRegistrationUnlocked };'
  ].join('\n');
  const { sync, decrement } = new Function(...Object.keys(ctx), code)(...Object.values(ctx));

  invalidateCache('schedule-note-index');
  await sync();
  assert.equal(ctx.userEventRegistrations['555'].length, 1);

  // «Відмінити»: запис прибирається з пам'яті та з нотатки E.
  delete ctx.userEventRegistrations['555'];
  await decrement(event, { name: 'Іра', phone: '380501112233' });
  assert.equal(state.note, 'Зареєстровано: 0\n\nСписок порожній');
  assert.equal(state.remaining, 6);
  assert.equal(state.registrations, 0);
  assert.equal(state.canceledCount, 1);
  assert.match(state.canceledNote, /Іра/);

  await sync();
  await sync({ forceRefresh: true });
  assert.equal(ctx.userEventRegistrations['555'], undefined);
  assert.equal(state.note, 'Зареєстровано: 0\n\nСписок порожній');

  state.noteReadFails = true;
  await assert.rejects(decrement(event, { name: 'Іра', phone: '380501112233' }), /Sheets temporarily unavailable/);
  assert.equal(restoreCalls, 0);
  assert.equal(state.note, 'Зареєстровано: 0\n\nСписок порожній');
});

test('a failed note read rejects the registration-note write instead of replacing the note with an empty list', async () => {
  const writes = [];
  const context = {
    SPREADSHEET_ID: 'schedule-sheet',
    sheetsClient: { spreadsheets: { batchUpdate: async (request) => writes.push(request) } },
    console: { log() {}, warn() {} },
    getSheetIdByTitle: async () => 10,
    getScheduleCellNote: async () => { throw new Error('Sheets temporarily unavailable'); },
    parseScheduleNoteSections: () => ({ registered: [], reserve: [] }),
    findSingleRegistrantIndex: () => -1,
    normalizeRegistrantUserId: (value) => String(value || ''),
    normalizeRegistrantName: (value) => String(value || ''),
    normalizeRegistrantPhone: (value) => String(value || ''),
    isSameRegistrant: () => false,
    buildRegistrantsNoteFromList: () => 'empty note',
    extractScheduleNoteEventId: () => '',
    logger: { info() {}, warn() {} },
    retryRequest: (operation) => operation()
  };
  const updateNoteSource = extract(
    'async function updateScheduleRegistrationNote(',
    'function getLocalDateKey('
  );
  const updateNote = new Function(
    'context',
    `const { ${Object.keys(context).join(', ')} } = context;\n${updateNoteSource}\nreturn updateScheduleRegistrationNote;`
  )(context);

  await assert.rejects(
    updateNote({
      scheduleSheet: 'Розклад',
      rowIndex: 2,
      registrationsCount: 1,
      fallbackRegistrant: { name: 'Учасниця', phone: '380501112233' },
      eventId: 'event-1',
      deferWrite: true
    }),
    /Sheets temporarily unavailable/
  );
  assert.deepEqual(writes, []);
});

test('server cancellation retries after a rejected batch without changing counts twice', async () => {
  const state = { remaining: 0, registrations: 1, registered: 'Alice', canceled: 'Earlier', count: 1 };
  let fail = true;
  const context = {
    SPREADSHEET_ID: 'sheet',
    sheetsClient: { spreadsheets: {
      values: { get: async () => ({ data: { values: [[state.remaining, state.registrations]] } }) },
      batchUpdate: async ({ requestBody }) => {
        if (fail) throw new Error('Sheets rejected the batch');
        const [counts, registered, canceled] = requestBody.requests;
        state.remaining = counts.updateCells.rows[0].values[0].userEnteredValue.numberValue;
        state.registrations = counts.updateCells.rows[0].values[1].userEnteredValue.numberValue;
        state.registered = registered.repeatCell.cell.note;
        state.canceled = canceled.repeatCell.cell.note;
        state.count = canceled.repeatCell.cell.userEnteredValue.numberValue;
      }
    } },
    findScheduleRowByEvent: async () => ({ scheduleSheet: 's', rowIndex: 0 }),
    getScheduleCellNote: async () => state.canceled,
    parseScheduleNoteSections: () => ({ canceled: [{ name: 'Earlier', phone: '111', userId: '1' }] }),
    normalizeRegistrantName: (value) => value,
    normalizeRegistrantPhone: (value) => value,
    normalizeRegistrantUserId: (value) => value,
    buildCanceledNoteFromList: (entries) => entries.map((entry) => entry.name).join(', '),
    updateScheduleRegistrationNote: async () => ({ note: 'empty', sheetId: 7 }),
    invalidateCache() {},
    console: { error() {} }
  };
  const decrement = new Function(
    ...Object.keys(context),
    `${extract('async function decrementSheetRegistrationUnlocked(', 'async function decrementSheetRegistration(')}; return decrementSheetRegistrationUnlocked;`
  )(...Object.values(context));
  const event = { id: 'event-1', seats: 1 };
  const profile = { name: 'Alice', phone: '222', userId: '2' };

  await assert.rejects(decrement(event, profile), /Sheets rejected the batch/);
  assert.deepEqual(state, { remaining: 0, registrations: 1, registered: 'Alice', canceled: 'Earlier', count: 1 });
  fail = false;
  await decrement(event, profile);
  assert.deepEqual(state, { remaining: 1, registrations: 0, registered: 'empty', canceled: 'Earlier, Alice', count: 2 });
});

test('a failed registration-note read never rolls schedule counts back from a stale snapshot', async () => {
  let batchWrites = 0;
  let restoreCalls = 0;
  const event = { id: 'event-1', name: 'Захід', registrations: 4 };
  const context = {
    SPREADSHEET_ID: 'schedule-sheet',
    sheetsClient: {
      spreadsheets: {
        values: { get: async () => ({ data: { values: [['2', '4']] } }) },
        batchUpdate: async () => { batchWrites += 1; }
      }
    },
    findScheduleRowByEvent: async () => ({ scheduleSheet: 'Розклад', rowIndex: 2 }),
    updateScheduleRegistrationNote: async () => { throw new Error('Sheets temporarily unavailable'); },
    restoreScheduleRegistrationState: async () => { restoreCalls += 1; },
    console: { log() {}, error() {} }
  };
  const incrementSource = extract(
    'async function incrementSheetRegistrationUnlocked(',
    'async function incrementSheetRegistration('
  );
  const increment = new Function(
    'context',
    `const { ${Object.keys(context).join(', ')} } = context;\n${incrementSource}\nreturn incrementSheetRegistrationUnlocked;`
  )(context);

  await assert.rejects(
    increment(event, { name: 'Учасниця', phone: '380501112233' }),
    /Sheets temporarily unavailable/
  );
  assert.equal(batchWrites, 0);
  assert.equal(restoreCalls, 0);
  assert.equal(event.registrations, 4);
});
