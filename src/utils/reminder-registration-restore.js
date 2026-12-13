function normalizeName(value) {
    return String(value || '').toLowerCase().replace(/\s+/g, ' ').trim();
}

function normalizePhone(value) {
    let phone = String(value || '').replace(/\D+/g, '');
    if (/^0\d{9}$/.test(phone)) {
        phone = `38${phone}`;
    }
    return phone;
}

function findRegisteredEventsFromPersonalRows(rows, profile, events, now = new Date()) {
    const name = normalizeName(profile && profile.name);
    const phone = normalizePhone(profile && profile.phone);
    if ((!name && !phone) || !Array.isArray(rows) || !Array.isArray(events)) {
        return [];
    }

    const matched = [];
    const seenEventIds = new Set();

    for (const row of rows) {
        if (!Array.isArray(row) || row.length < 5) continue;
        const rowName = normalizeName(row[1]);
        const rowPhone = normalizePhone(row[2]);
        const rowEventName = normalizeName(row[3]);

        const identityMatches = Boolean(
            (phone && rowPhone && phone === rowPhone)
            || (name && rowName && name === rowName)
        );

        if (!identityMatches) continue;

        for (const event of events) {
            if (!event || !event.id || !event.date || event.date <= now) continue;
            if (seenEventIds.has(event.id)) continue;
            if (rowEventName !== normalizeName(event.name)) continue;
            matched.push(event);
            seenEventIds.add(event.id);
        }
    }

    return matched;
}

module.exports = {
    findRegisteredEventsFromPersonalRows,
};
