const test = require('node:test');
const assert = require('node:assert/strict');
const { parseEventFromRow } = require('../src/events/parser');

test('parseEventFromRow preserves sheet-local date and time in Europe/Kyiv', () => {
    const originalTimezone = process.env.TZ;
    process.env.TZ = 'Europe/Kyiv';

    try {
        const event = parseEventFromRow(['2026-12-02', '12:00', 'Kyiv Test', '1', '0'], null).event;

        assert.ok(event);
        assert.equal(event.date.getFullYear(), 2026);
        assert.equal(event.date.getMonth(), 11);
        assert.equal(event.date.getDate(), 2);
        assert.equal(event.date.getHours(), 12);
        assert.equal(event.date.getMinutes(), 0);
        assert.equal(event.id, 'Kyiv_Test_02.12.2026_12:00');
    } finally {
        if (originalTimezone === undefined) {
            delete process.env.TZ;
        } else {
            process.env.TZ = originalTimezone;
        }
    }
});
