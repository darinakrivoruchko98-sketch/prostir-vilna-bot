const test = require('node:test');
const assert = require('node:assert/strict');
const state = require('../src/state');
const config = require('../src/config');
const registrationSheet = require('../src/sheets/registration');

function withMockedSheets(run, rows = [['ts', 'Alice', '380123', 'Event One', '11 серпня | 18:00 2026']]) {
    const originalSheetsClient = state.sheetsClient;
    const originalSpreadsheetId = config.PERSONAL_DATA_SPREADSHEET_ID;
    const originalRegistrationsSheet = config.REGISTRATIONS_SHEET_NAME;

    const batchUpdates = [];
    const valuesUpdates = [];
    const valuesAppends = [];

    state.sheetsClient = {
        spreadsheets: {
            get: async () => ({ data: { sheets: [{ properties: { sheetId: 7, title: 'Зареєстровані' } }] } }),
            values: {
                get: async () => ({ data: { values: rows } }),
                append: async (args) => valuesAppends.push(args),
                update: async (args) => valuesUpdates.push(args)
            },
            batchUpdate: async (args) => batchUpdates.push(args)
        }
    };
    config.PERSONAL_DATA_SPREADSHEET_ID = 'personal-sheet-123';
    config.REGISTRATIONS_SHEET_NAME = 'Зареєстровані';

    return Promise.resolve(run({ batchUpdates, valuesUpdates, valuesAppends })).finally(() => {
        state.sheetsClient = originalSheetsClient;
        config.PERSONAL_DATA_SPREADSHEET_ID = originalSpreadsheetId;
        config.REGISTRATIONS_SHEET_NAME = originalRegistrationsSheet;
    });
}

test('removeRegistrationEntry removes only the matching event registration for the current user', () => {
    const registrations = [
        { eventId: 'event-1', registrantName: 'Alice', registrantPhone: '380123' },
        { eventId: 'event-1', registrantName: 'Bob', registrantPhone: '380456' },
        { eventId: 'event-2', registrantName: 'Alice', registrantPhone: '380123' }
    ];

    const result = registrationSheet.removeRegistrationEntry(registrations, 'event-1', { name: 'Alice', phone: '380123' });

    assert.equal(result.removed, true);
    assert.equal(result.entries.length, 2);
    assert.equal(result.entries[0].registrantName, 'Bob');
    assert.equal(result.entries[1].eventId, 'event-2');
});

test('removeEventRegistration removes the matching registration row from the registrations sheet', async () => {
    await withMockedSheets(async ({ batchUpdates }) => {
        const result = await registrationSheet.removeEventRegistration(
            { name: 'Alice', phone: '380123' },
            { id: 'Event_One_11.08.2026_18:00', name: 'Event One', date: new Date(2026, 7, 11, 18, 0) },
            { name: 'Alice', phone: '380123' }
        );

        assert.equal(result, true);
        assert.equal(batchUpdates.length, 1);
        assert.equal(batchUpdates[0].requestBody.requests[0].deleteDimension.range.dimension, 'ROWS');
    });
});

test('appendEventRegistration writes a single registration row for a new registration', async () => {
    await withMockedSheets(async ({ valuesAppends }) => {
        await registrationSheet.appendEventRegistration(
            { name: 'Alice', phone: '380123' },
            { id: 'event-1', name: 'Event One', date: new Date('2026-08-11T18:00:00Z') },
            { name: 'Alice', phone: '380123' }
        );

        assert.equal(valuesAppends.length, 1);
        assert.equal(valuesAppends[0].requestBody.values[0][3], 'Event One');
        assert.match(valuesAppends[0].requestBody.values[0][4], /2026$/);
    });
});

test('cancellation only deletes the same participant and event on the selected date', async () => {
        const rows = [
            ['ts', 'Alice', '380123', 'Event One', '11 серпня | 18:00 2026'],
            ['ts', 'Alice', '380123', 'Event One', '12 серпня | 18:00 2026'],
            ['ts', 'Alice', '380123', 'Event One', '11 серпня | 19:00 2026'],
            ['ts', 'Alice', '380123', 'Event One', '11 серпня | 18:00 2027'],
            ['ts', 'Alice', '380123', 'Event Two', '11 серпня | 18:00 2026'],
            ['ts', 'Alice', '380999', 'Event One', '11 серпня | 18:00 2026'],
            ['ts', 'Alice', '380123', 'Event One', '2026-08-11'],
            ['ts', 'Alice', '380123', 'Event One', '11 серпня | 18:00'],
        ];
        await withMockedSheets(async ({ batchUpdates }) => {
            const event = { id: 'Event_One_11.08.2026_18:00', name: 'Event One', date: new Date(2026, 7, 11, 18, 0) };
            assert.equal(await registrationSheet.removeEventRegistration({}, event, { name: 'Alice', phone: '380123' }), true);
            const requests = batchUpdates[0].requestBody.requests;
            assert.equal(requests.length, 1);
            assert.equal(requests[0].deleteDimension.range.startIndex, 0);
        }, rows);
});

test('cancellation refuses an incorrect event ID or missing event identity', async () => {
        await withMockedSheets(async ({ batchUpdates }) => {
            const event = { id: 'wrong', name: 'Event One', date: new Date(2026, 7, 11, 18, 0) };
            assert.equal(await registrationSheet.removeEventRegistration({}, event, { name: 'Alice', phone: '380123' }), false);
            assert.equal(await registrationSheet.removeEventRegistration({}, { ...event, id: '' }, { name: 'Alice' }), false);
            assert.equal(batchUpdates.length, 0);
        });
});

test('in-memory cancellation refuses missing or mismatched event IDs', () => {
        const entries = [{ eventId: 'event-1', registrantName: 'Alice' }, { registrantName: 'Alice' }];
        assert.deepEqual(registrationSheet.removeRegistrationEntry(entries, 'wrong', { name: 'Alice' }).entries, entries);
        assert.deepEqual(registrationSheet.removeRegistrationEntry(entries, '', { name: 'Alice' }).entries, entries);
});

test('cancellation refuses duplicate matching legacy rows', async () => {
    const row = ['ts', 'Alice', '380123', 'Event One', '11 серпня | 18:00 2026'];
    await withMockedSheets(async ({ batchUpdates }) => {
        const event = { id: 'Event_One_11.08.2026_18:00', name: 'Event One', date: new Date(2026, 7, 11, 18, 0) };
        assert.equal(await registrationSheet.removeEventRegistration({}, event, { name: 'Alice', phone: '380123' }), false);
        assert.equal(batchUpdates.length, 0);
    }, [row, row]);
});
