const test = require('node:test');
const assert = require('node:assert/strict');
const { findRegisteredEventsFromPersonalRows } = require('../src/utils/reminder-registration-restore');

test('restores future event registrations from personal-sheet rows by phone', () => {
    const now = new Date('2026-12-13T10:00:00.000Z');
    const events = [
        { id: 'event-1', name: '  Йога  ', date: new Date('2026-12-14T10:00:00.000Z') },
        { id: 'event-old', name: 'Минуле', date: new Date('2026-12-12T10:00:00.000Z') }
    ];
    const rows = [
        ['Дата', 'ПІБ', 'Телефон', 'Назва заходу', 'Дата заходу'],
        ['13.12.2026', 'Інша Людина', '0501112233', 'Йога', '14.12.2026'],
        ['13.12.2026', 'Інша Людина', '0501112233', 'Минуле', '12.12.2026']
    ];

    const matched = findRegisteredEventsFromPersonalRows(
        rows,
        { name: 'Марія', phone: '+380501112233' },
        events,
        now
    );

    assert.deepEqual(matched.map((event) => event.id), ['event-1']);
});

test('falls back to name when personal-sheet profile has no phone', () => {
    const now = new Date('2026-12-13T10:00:00.000Z');
    const events = [
        { id: 'event-1', name: 'Йога', date: new Date('2026-12-14T10:00:00.000Z') }
    ];
    const rows = [
        ['Дата', 'ПІБ', 'Телефон', 'Назва заходу', 'Дата заходу'],
        ['13.12.2026', 'Марія Іваненко', '', 'Йога', '14.12.2026']
    ];

    const matched = findRegisteredEventsFromPersonalRows(
        rows,
        { name: 'марія   іваненко', phone: '' },
        events,
        now
    );

    assert.deepEqual(matched.map((event) => event.id), ['event-1']);
});
