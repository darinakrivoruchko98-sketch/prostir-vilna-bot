function parseBirthYear(value) {
    const text = String(value || '').trim();

    const dmy = text.match(/^(\d{2})\.(\d{2})\.(\d{4})$/);
    if (dmy) {
        const day = Number(dmy[1]);
        const month = Number(dmy[2]);
        const year = Number(dmy[3]);
        if (!Number.isInteger(year) || year < 1900 || year > 2100) return null;
        const date = new Date(year, month - 1, day);
        if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) return null;
        return year;
    }

    const ymd = text.match(/^(\d{4})[-/.](\d{2})[-/.](\d{2})$/);
    if (ymd) {
        const year = Number(ymd[1]);
        const month = Number(ymd[2]);
        const day = Number(ymd[3]);
        if (!Number.isInteger(year) || year < 1900 || year > 2100) return null;
        const date = new Date(year, month - 1, day);
        if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) return null;
        return year;
    }

    const yearOnly = text.match(/^(\d{4})$/);
    if (yearOnly) {
        const year = Number(yearOnly[1]);
        return Number.isInteger(year) && year >= 1900 && year <= 2100 ? year : null;
    }

    return null;
}

function isBirthYearReserveOnly(value) {
    const birthYear = parseBirthYear(value);
    return birthYear !== null && birthYear <= 1976;
}

function isBirthYearEligibleForMainList(value) {
    const birthYear = parseBirthYear(value);
    return birthYear !== null && birthYear >= 1977;
}

module.exports = {
    parseBirthYear,
    isBirthYearReserveOnly,
    isBirthYearEligibleForMainList
};
