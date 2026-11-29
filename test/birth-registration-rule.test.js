const test = require('node:test');
const assert = require('node:assert/strict');
const {
    parseBirthYear,
    isBirthYearReserveOnly,
    isBirthYearEligibleForMainList
} = require('../src/utils/birth-registration-rule');

test('birth registration rule uses the exact birth year', () => {
    assert.equal(parseBirthYear('31.12.1976'), 1976);
    assert.equal(parseBirthYear('01.01.1977'), 1977);
    assert.equal(parseBirthYear('01.01.1975'), 1975);
    assert.equal(parseBirthYear('01.01.1985'), 1985);
    assert.equal(parseBirthYear('01.01.1970'), 1970);
    assert.equal(isBirthYearReserveOnly('1976'), true);
    assert.equal(isBirthYearReserveOnly('1977'), false);
    assert.equal(isBirthYearEligibleForMainList('1977'), true);
    assert.equal(isBirthYearEligibleForMainList('1976'), false);
});

test('birth registration rule rejects invalid or missing birth data', () => {
    assert.equal(parseBirthYear('31.02.1977'), null);
    assert.equal(isBirthYearEligibleForMainList(''), false);
});
