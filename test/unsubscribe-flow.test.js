const test = require('node:test');
const assert = require('node:assert/strict');
const state = require('../src/state');
const config = require('../src/config');
const { decrementSheetRegistration, incrementSheetRegistration } = require('../src/sheets/schedule');

test('unregistered participants are written to the G cell note instead of G cell value', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const serverSource = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
    const scheduleSource = fs.readFileSync(path.join(__dirname, '..', 'src/sheets/schedule.js'), 'utf8');

    assert.doesNotMatch(serverSource.slice(serverSource.indexOf('async function decrementSheetRegistrationUnlocked'), serverSource.indexOf('async function decrementSheetRegistration(')), /startColumnIndex:\s*6[\s\S]*?userEnteredValue:\s*\{\s*stringValue/);
    assert.doesNotMatch(scheduleSource.slice(scheduleSource.indexOf('async function decrementSheetRegistration('), scheduleSource.indexOf('async function removeRegistrantFromReserve')), /startColumnIndex:\s*6[\s\S]*?userEnteredValue:\s*\{\s*stringValue/);
    assert.match(serverSource, /cell:\s*\{\s*note:\s*nextCanceledNote\s*\}/);
    assert.match(scheduleSource, /cell:\s*\{\s*note:\s*canceledNote\s*\}/);
});

test('server cancellation updates D/E separately and verifies the written seat counts', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const serverSource = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
    const fn = serverSource.slice(
        serverSource.indexOf('async function decrementSheetRegistrationUnlocked'),
        serverSource.indexOf('async function decrementSheetRegistration(')
    );

    assert.match(fn, /spreadsheets\.values\.update/);
    assert.match(fn, /range:\s*`\$\{match\.scheduleSheet\}!D\$\{match\.rowIndex \+ 1\}:E\$\{match\.rowIndex \+ 1\}`/);
    assert.match(fn, /verifiedRemaining !== remainingSeats/);
    assert.match(fn, /verifiedRegistrations !== registrationsCount/);
});

test('decrementSheetRegistration removes a registrant from the schedule note and updates counts', async () => {
    const originalSheetsClient = state.sheetsClient;
    const originalSpreadsheetId = config.SPREADSHEET_ID;
    const updates = [];
    const batchUpdates = [];
    let remaining = 5;
    let registrations = 10;

    state.sheetsClient = {
        spreadsheets: {
            get: async (args) => {
                if (args && args.ranges && args.ranges[0] && args.ranges[0].includes('!E:')) {
                    return { data: { sheets: [{ data: [{ rowData: [{ values: [{ note: 'EVENT_ID:event-1' }] }] }] }] } };
                }
                if (args && args.ranges && args.ranges[0] && args.ranges[0].includes('!E1')) {
                    return { data: { sheets: [{ data: [{ rowData: [{ values: [{ note: 'Зареєстровано: 1\n\n1. Alice | 380123' }] }] }] }] } };
                }
                if (args && args.fields && args.fields.includes('sheets(properties(sheetId,title))')) {
                    return { data: { sheets: [{ properties: { sheetId: 7, title: 'Розклад' } }] } };
                }
                return { data: { values: [] } };
            },
            values: {
                get: async (args) => {
                    if (args && args.range === 'Розклад!A:E') {
                        return { data: { values: [['2026-08-11', '18:00', 'Test Event', '5', '10']] } };
                    }
                    if (args && args.range && args.range.includes('D1:E1')) {
                        return { data: { values: [[String(remaining), String(registrations)]] } };
                    }
                    return { data: { values: [] } };
                },
                update: async (args) => {
                    updates.push(args);
                    const row = args.requestBody.values[0];
                    remaining = Number(row[0]);
                    registrations = Number(row[1]);
                }
            },
            batchUpdate: async (args) => {
                batchUpdates.push(args);
            }
        }
    };
    config.SPREADSHEET_ID = 'spreadsheet-123';

    try {
        const result = await decrementSheetRegistration(
            { id: 'event-1', name: 'Test Event', date: new Date(2026, 7, 11, 18, 0) },
            { userId: '42', name: 'Alice', phone: '380123' }
        );

        assert.equal(result && result.status, 'ok');
        assert.equal(updates.length, 1);
        assert.equal(updates[0].requestBody.values[0][0], '6');
        assert.equal(updates[0].requestBody.values[0][1], '9');
        assert.equal(batchUpdates.length, 1);
    } finally {
        state.sheetsClient = originalSheetsClient;
        config.SPREADSHEET_ID = originalSpreadsheetId;
    }
});

test('buildScheduleNoteText uses the actual number of registered names instead of stale sheet counts', () => {
    const noteText = require('../src/sheets/schedule').buildScheduleNoteText({
        registered: [
            { name: 'Alice', phone: '380111111111' },
            { name: 'Bob', phone: '380222222222' }
        ],
        reserve: [],
        registrationsCount: 6,
        eventId: 'event-1'
    });

    assert.match(noteText, /Зареєстровано:\s*2/);
    assert.doesNotMatch(noteText, /Зареєстровано:\s*6/);
});

test('decrementSheetRegistration keeps the remaining registrants in the note when one person unsubscribes', async () => {
    const originalSheetsClient = state.sheetsClient;
    const originalSpreadsheetId = config.SPREADSHEET_ID;
    const updates = [];
    const batchUpdates = [];
    let remaining = 5;
    let registrations = 6;

    state.sheetsClient = {
        spreadsheets: {
            get: async (args) => {
                if (args && args.ranges && args.ranges[0] && args.ranges[0].includes('!E:')) {
                    return { data: { sheets: [{ data: [{ rowData: [{ values: [{ note: 'EVENT_ID:event-1' }] }] }] }] } };
                }
                if (args && args.ranges && args.ranges[0] && args.ranges[0].includes('!E1')) {
                    return { data: { sheets: [{ data: [{ rowData: [{ values: [{ note: 'Зареєстровано: 6\n\n1. Alice — 380111\n2. Bob — 380222\n3. Carol — 380333' }] }] }] }] } };
                }
                if (args && args.fields && args.fields.includes('sheets(properties(sheetId,title))')) {
                    return { data: { sheets: [{ properties: { sheetId: 7, title: 'Розклад' } }] } };
                }
                return { data: { values: [] } };
            },
            values: {
                get: async (args) => {
                    if (args && args.range === 'Розклад!A:E') {
                        return { data: { values: [['2026-08-11', '18:00', 'Test Event', '5', '6']] } };
                    }
                    if (args && args.range && args.range.includes('D1:E1')) {
                        return { data: { values: [[String(remaining), String(registrations)]] } };
                    }
                    return { data: { values: [] } };
                },
                update: async (args) => {
                    updates.push(args);
                    const row = args.requestBody.values[0];
                    remaining = Number(row[0]);
                    registrations = Number(row[1]);
                }
            },
            batchUpdate: async (args) => {
                batchUpdates.push(args);
            }
        }
    };
    config.SPREADSHEET_ID = 'spreadsheet-123';

    try {
        const result = await decrementSheetRegistration(
            { id: 'event-1', name: 'Test Event', date: new Date(2026, 7, 11, 18, 0) },
            { userId: '42', name: 'Alice', phone: '380111' }
        );

        assert.equal(result && result.status, 'ok');
        assert.equal(updates.length, 1);
        assert.equal(batchUpdates.length, 1);
        const note = batchUpdates[0].requestBody.requests[0].repeatCell.cell.note;
        assert.match(note, /Зареєстровано:\s*2/);
        assert.match(note, /Bob/);
        assert.match(note, /Carol/);
        assert.doesNotMatch(note, /Alice/);
    } finally {
        state.sheetsClient = originalSheetsClient;
        config.SPREADSHEET_ID = originalSpreadsheetId;
    }
});

test('incrementSheetRegistration updates the matching row when the event note has no ID marker', async () => {
    const originalSheetsClient = state.sheetsClient;
    const originalSpreadsheetId = config.SPREADSHEET_ID;
    const updates = [];

    state.sheetsClient = {
        spreadsheets: {
            get: async (args) => {
                if (args && args.ranges && args.ranges[0] && args.ranges[0].includes('!E:E')) {
                    return { data: { sheets: [{ data: [{ rowData: [] }] }] } };
                }
                if (args && args.ranges && args.ranges[0] && args.ranges[0].includes('!E3')) {
                    return { data: { sheets: [{ data: [{ rowData: [{ values: [{ note: '' }] }] }] }] } };
                }
                if (args && args.fields && args.fields.includes('sheets(properties(sheetId,title))')) {
                    return { data: { sheets: [{ properties: { sheetId: 7, title: 'Розклад' } }] } };
                }
                return { data: { sheets: [] } };
            },
            values: {
                get: async (args) => {
                    if (args && args.range === 'Розклад!A:E') {
                        return { data: { values: [
                            ['2026-10-03', '', '', '', ''],
                            ['', '18:00', 'Other Event', '0', '2'],
                            ['', '19:00', 'Target Event', '1', '3']
                        ] } };
                    }
                    if (args && args.range === 'Розклад!D3:E3') {
                        return { data: { values: [['1', '3']] } };
                    }
                    return { data: { values: [] } };
                },
                update: async (args) => updates.push(args)
            },
            batchUpdate: async () => {}
        }
    };
    config.SPREADSHEET_ID = 'spreadsheet-123';

    try {
        const result = await incrementSheetRegistration(
            { id: 'target-event', name: 'Target Event', date: new Date(2026, 9, 3, 19, 0), registrations: 3 },
            { userId: '42', name: 'Alice', phone: '380123' }
        );

        assert.equal(result, true);
        assert.equal(updates.length, 1);
        assert.equal(updates[0].range, 'Розклад!D3:E3');
        assert.deepEqual(updates[0].requestBody.values[0], [0, 4]);
    } finally {
        state.sheetsClient = originalSheetsClient;
        config.SPREADSHEET_ID = originalSpreadsheetId;
    }
});

test('incrementSheetRegistration refuses a conflicting event ID in the selected row', async () => {
    const originalSheetsClient = state.sheetsClient;
    const originalSpreadsheetId = config.SPREADSHEET_ID;
    const updates = [];
    state.sheetsClient = {
        spreadsheets: {
            get: async (args) => {
                if (args.fields && args.fields.includes('sheets(properties(sheetId,title))')) {
                    return { data: { sheets: [{ properties: { sheetId: 7, title: 'Розклад' } }] } };
                }
                return { data: { sheets: [{ data: [{ rowData: [{ values: [{ note: 'EVENT_ID:another-event' }] }] }] }] } };
            },
            values: {
                get: async (args) => args.range === 'Розклад!A:E'
                    ? { data: { values: [['2026-10-03', '19:00', 'Target Event', '1', '3']] } }
                    : { data: { values: [] } },
                update: async (args) => updates.push(args),
            },
            batchUpdate: async () => {},
        },
    };
    config.SPREADSHEET_ID = 'spreadsheet-123';
    try {
        const result = await incrementSheetRegistration(
            { id: 'target-event', name: 'Target Event', date: new Date('2026-10-03T19:00:00Z') },
            { userId: '42', name: 'Alice', phone: '380123' }
        );
        assert.equal(result, false);
        assert.equal(updates.length, 0);
    } finally {
        state.sheetsClient = originalSheetsClient;
        config.SPREADSHEET_ID = originalSpreadsheetId;
    }
});

test('unsubscribe confirmation flow includes handlers for self and friend unregistration', () => {
    const source = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'server.js'), 'utf8');

    assert.match(source, /if \(text === "✅ Так, відписатись" && user\.pendingUnregEventId\)\s*\{[\s\S]*?result = await unregisterFromEvent\(chatId, eventId\);/);
    assert.match(source, /if \(text === '✅ Так, відписати подругу' && user\.pendingFriendUnregKey\)\s*\{[\s\S]*?unregisterFriendFromReserve[\s\S]*?unregisterFriendFromEvent/);
    assert.match(source, /unregisterFromReserve\(chatId, eventId\)/);
});

test('unsubscribe event selection resolves numbered options even when Telegram returns a shortened label', () => {
    const source = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'server.js'), 'utf8');

    assert.match(source, /const eventLabel = Array\.from\(String\(reg\.eventName \|\| ''\)\)\.slice\(0, 28\)\.join\(''\)/);
    assert.match(source, /const selectedIndexMatch = String\(text \|\| ''\)\.trim\(\)\.match\(\/\^\(\\d\+\)\\\.\/\)/);
    assert.match(source, /user\.unregEntries \|\| \[\]\)\[Number\(selectedIndexMatch\[1\]\) - 1\]/);
    assert.match(source, /const sourceList = selectedMode === 'reserve'[\s\S]*?userEventReserveRegistrations\[chatId\]/);
});

test('reserve promotion does not increment registrations a second time after the sheet update', () => {
    const source = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'server.js'), 'utf8');
    const scheduleLoaderStart = source.indexOf('async function loadEventsFromSheet');
    const scheduleLoad = source.slice(scheduleLoaderStart, source.indexOf('/* ===== SAVE TO SHEET ===== */', scheduleLoaderStart));
    assert.notEqual(scheduleLoaderStart, -1);
    assert.doesNotMatch(scheduleLoad, /promoteReserveRegistrantsForAvailableSeats/);
});


test('unregistering one matching entry preserves other entries with the same name and phone', async () => {
    const source = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'server.js'), 'utf8');
    const start = source.indexOf('async function unregisterFromEventUnlocked(');
    const end = source.indexOf('async function unregisterFromReserveUnlocked(', start);
    assert.ok(start !== -1 && end !== -1);

    const registrations = [
        { eventId: 'event-1', eventName: 'Test Event', registrantName: 'Alice', registrantPhone: '380123' },
        { eventId: 'event-1', eventName: 'Test Event', registrantName: 'Alice', registrantPhone: '380123' }
    ];
    const context = {
        userEventRegistrations: { '42': registrations },
        events: [{ id: 'event-1', registrations: 2 }],
        users: {},
        resolveRegistrantProfile: async () => ({}),
        decrementSheetRegistrationUnlocked: async () => {},
        promoteReserveRegistrantsForAvailableSeatsUnlocked: async () => {},
        removeFeedbackCandidate() {},
        setAttendanceStatus() {},
        saveReminderStateToDisk() {},
        console: { log() {} }
    };
    const unregister = new Function(
        ...Object.keys(context),
        `${source.slice(start, end)}; return unregisterFromEventUnlocked;`
    )(...Object.values(context));

    const result = await unregister('42', 'event-1');

    assert.equal(result.status, 'ok');
    assert.equal(context.userEventRegistrations['42'].length, 1);
});
