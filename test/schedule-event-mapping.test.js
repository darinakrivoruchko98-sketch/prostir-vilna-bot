const test = require('node:test');
const assert = require('node:assert/strict');
const {
    buildLikelyEditedEventMap,
    resolveCurrentEventForReminderRegistration,
    resolveEventSelection,
    addEventButtonMapping,
} = require('../src/utils/schedule-event-mapping');

function event(id, day, row, name = 'Yoga', year = 2027) {
    return { id, name, date: new Date(year, 0, day, 18, 0), scheduleSheetName: 'Розклад', scheduleRowNumber: row };
}

test('row reorder matches by ID, never by previous row', () => {
    const before = [event('a', 1, 1), event('b', 2, 2)];
    const after = [event('b', 2, 1), event('a', 1, 2)];
    const result = buildLikelyEditedEventMap(before, after);
    assert.equal(result.get('a'), after[1]);
    assert.equal(result.get('b'), after[0]);
});

test('changed or missing ID never maps to an unrelated event in the same row', () => {
    const previous = [event('a', 1, 1)];
    const current = [event('b', 2, 1)];
    assert.equal(buildLikelyEditedEventMap(previous, current).has('a'), false);
    assert.equal(resolveCurrentEventForReminderRegistration(
        { eventId: 'a', eventName: 'Yoga', eventDate: previous[0].date },
        new Map([['b', current[0]]])
    ), null);
});

test('buttons select only their mapped current ID, not another day', () => {
    const first = event('a', 1, 1);
    const second = event('b', 2, 2);
    const map = { 'Yoga | 01.01 | 18:00 | 1': 'a', 'Yoga | 02.01 | 18:00 | 1': 'b' };
    assert.equal(resolveEventSelection('Yoga | 02.01 | 18:00 | 1', map, [first, second]), second);
    assert.equal(resolveEventSelection('Yoga | 18:00', map, [first, second]), null);
    assert.equal(resolveEventSelection('Yoga | 01.01 | 18:00 | 1', map, [second]), null);
    assert.equal(resolveEventSelection('Yoga | 01.01 | 18:00 | 1', { 'Yoga | 01.01 | 18:00 | 1': 'wrong' }, [first, second]), null);
});

test('truncated event button text resolves only when its mapped prefix is unique', () => {
    const first = event('a', 1, 1, '🤍Свідома Я. Стосунки. Заняття п’яте');
    const second = event('b', 2, 2, 'Співоче коло Гармонія голосів');
    const firstLabel = `${first.name} | 02.12.2026 | 14:00 | 💺 5 місць`;
    const secondLabel = `${second.name} | 02.12.2026 | 12:00 | 💺 16 місць`;
    const map = { [firstLabel]: first.id, [secondLabel]: second.id };

    assert.equal(resolveEventSelection(`${first.name.slice(0, 20)}…`, map, [first, second]), first);
    assert.equal(resolveEventSelection('🤍Свідома Я.', map, [first, second]), null);

    const similar = event('c', 3, 3, `${first.name.slice(0, 20)} інша подія`);
    const ambiguousMap = {
        [firstLabel]: first.id,
        [`${similar.name} | 03.12.2026 | 14:00 | 💺 5 місць`]: similar.id
    };
    assert.equal(resolveEventSelection(`${first.name.slice(0, 20)}…`, ambiguousMap, [first, similar]), null);
});

test('legacy buttons require an unambiguous date and time', () => {
    const first = event('a', 1, 1);
    const second = event('b', 2, 2);
    assert.equal(resolveEventSelection('Yoga | 01.01 | 18:00', null, [first, second]), first);
    assert.equal(resolveEventSelection('Yoga | 18:00', null, [first, second]), null);
    assert.equal(resolveEventSelection('Yoga | 01.01 | 18:00', null, [first, event('c', 1, 3, 'Yoga', 2028)]), null);
});

test('duplicate button text is rejected instead of selecting the last event', () => {
    const map = {};
    const first = event('a', 1, 1);
    const second = event('b', 1, 2, 'Yoga', 2028);
    addEventButtonMapping(map, 'Yoga | 01.01 | 18:00', first.id);
    addEventButtonMapping(map, 'Yoga | 01.01 | 18:00', second.id);
    assert.equal(resolveEventSelection('Yoga | 01.01 | 18:00', map, [first, second]), null);
});
