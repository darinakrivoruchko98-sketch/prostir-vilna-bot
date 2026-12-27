const assert = require('assert');
const { parseScheduleNoteSections, buildScheduleNoteText } = require('../src/sheets/schedule');

function testScheduleNoteFormatting() {
  const note = 'Зареєстровано: 1\n\n1. Іван — 380123456789\n\nРезерв: 1\n\n1. Петро — 380987654321\n\nEVENT_ID:test-event';
  const sections = parseScheduleNoteSections(note);
  assert.strictEqual(sections.registered.length, 1);
  assert.strictEqual(sections.reserve.length, 1);
  const overrideNote = buildScheduleNoteText({
    registered: [{ name: 'Олена', phone: '380501112233', ageOverride: true }],
    registrationsCount: 1
  });
  assert.match(overrideNote, /\[ВІКОВИЙ ВИНЯТОК\] Олена/);
  assert.equal(parseScheduleNoteSections(overrideNote).registered[0].ageOverride, true);
  const noIdEntry = parseScheduleNoteSections(
    'Зареєстровано: 1\n\n1. [ВІКОВИЙ ВИНЯТОК] Ніна | 380686562295 | 28.10.1961'
  ).registered[0];
  assert.equal(noIdEntry.phone, '380686562295');
  assert.equal(noIdEntry.userId, '');
  const rebuilt = buildScheduleNoteText({ registered: sections.registered, reserve: sections.reserve, registrationsCount: 1, eventId: 'test-event' });
  assert.ok(rebuilt.includes('Зареєстровано: 1'));
  assert.doesNotMatch(rebuilt, /Резерв:/);
  assert.doesNotMatch(rebuilt, /Відписались:/);
  assert.ok(rebuilt.includes('EVENT_ID:test-event'));
  console.log('registration-sheet.test.js: ok');
}

testScheduleNoteFormatting();
