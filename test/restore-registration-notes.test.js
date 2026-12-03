const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const source = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');

function createRestoreHarness({ note, readError } = {}) {
    const writes = [];
    const event = { id: 'event-1', name: 'Захід' };
    const context = {
        SPREADSHEET_ID: 'schedule-sheet',
        sheetsClient: {
            spreadsheets: {
                batchUpdate: async (request) => writes.push(request)
            }
        },
        userEventRegistrations: {
            1: [
                { eventId: event.id, userId: '1', registrantName: 'Іра', registrantPhone: '380501112233' },
                { eventId: event.id, userId: '2', registrantName: 'Олена', registrantPhone: '380501112244' }
            ]
        },
        friendEventRegistrations: {
            3: [
                { eventId: event.id, registrantName: 'Подруга', registrantPhone: '380501112255' }
            ]
        },
        events: [event],
        findScheduleRowByEvent: async () => ({ scheduleSheet: 'Розклад', rowIndex: 2 }),
        getSheetIdByTitle: async () => 10,
        getScheduleCellNote: async () => {
            if (readError) throw readError;
            return note || 'existing note';
        },
        parseScheduleNoteSections: () => ({
            registered: [{ name: 'Іра', phone: '380501112233', userId: '1' }, { name: 'Марія', phone: '380501112266' }],
            reserve: [{ name: 'Світлана', phone: '380501112277' }]
        }),
        normalizeRegistrantName: (value) => String(value || '').toLowerCase().trim(),
        normalizeRegistrantPhone: (value) => String(value || '').replace(/\D/g, ''),
        normalizeRegistrantUserId: (value) => String(value || '').replace(/\D/g, ''),
        isSameRegistrant: (item, name, phone, userId) => (
            (userId && item.userId && userId === item.userId)
            || (name && phone && name === String(item.name || '').toLowerCase().trim()
                && phone === String(item.phone || '').replace(/\D/g, ''))
        ),
        buildRegistrantsNoteFromList: (count, registered, eventId, reserve) => JSON.stringify({
            count,
            registered,
            eventId,
            reserve
        }),
        extractScheduleNoteEventId: () => 'event-1',
        console: { log() {}, error() {} }
    };

    const start = source.indexOf('async function restoreRegistrationNotesToSheet()');
    const end = source.indexOf('\nasync function initSheets()', start);
    assert.ok(start >= 0 && end > start, 'restoreRegistrationNotesToSheet must be found');

    const restore = new Function(
        ...Object.keys(context),
        `${source.slice(start, end)}\nreturn restoreRegistrationNotesToSheet;`
    )(...Object.values(context));

    return { restore, writes };
}

test('restoring notes merges reminder data without dropping existing registrants or reserves', async () => {
    const { restore, writes } = createRestoreHarness({ note: 'existing sheet note' });

    const result = await restore();

    assert.deepEqual(result, { restored: 1, failed: 0 });
    const savedNote = JSON.parse(writes[0].requestBody.requests[0].repeatCell.cell.note);
    assert.deepEqual(savedNote.registered.map((person) => person.name), ['Іра', 'Марія', 'Олена', 'Подруга']);
    assert.deepEqual(savedNote.reserve.map((person) => person.name), ['Світлана']);
    assert.equal(savedNote.eventId, 'event-1');
});

test('a failed schedule-note read does not overwrite the note from partial in-memory data', async () => {
    const { restore, writes } = createRestoreHarness({ readError: new Error('Sheets unavailable') });

    const result = await restore();

    assert.deepEqual(result, { restored: 0, failed: 1 });
    assert.deepEqual(writes, []);
});
