const state = require('../state');
const config = require('../config');
const { parseEventFromRow } = require('../events/parser');
const { normalizeTitle } = require('../utils/text');
const { formatSheetDate, formatSheetTime } = require('../utils/date');
const logger = require('../utils/logging');
const { invalidateCache } = require('./cache');
const { parseBirthYear, isBirthYearEligibleForMainList } = require('../utils/birth-registration-rule');

// Simple retry/backoff helper for Sheets calls
function sleep(ms) { return new Promise((res) => setTimeout(res, ms)); }
async function retryRequest(fn, opts = {}) {
    const attempts = Number.isInteger(opts.attempts) ? opts.attempts : 3;
    const base = Number.isFinite(opts.base) ? opts.base : 200;
    for (let attempt = 0; attempt < attempts; attempt++) {
        try {
            return await fn();
        } catch (err) {
            const msg = (err && err.message) ? String(err.message).toLowerCase() : '';
            // Non-retriable errors
            if (msg.includes('unable to parse range') || msg.includes('not found') || msg.includes('notFound')) {
                throw err;
            }
            // 429/quota: повтори лише множать навантаження — одразу віддаємо помилку наверх.
            const status = Number(err && (err.code || err.status || (err.response && err.response.status)));
            if (status === 429 || msg.includes('quota') || msg.includes('rate limit') || msg.includes('too many requests')) {
                throw err;
            }
            if (attempt === attempts - 1) {
                throw err;
            }
            const jitter = Math.floor(Math.random() * 100);
            const wait = base * Math.pow(2, attempt) + jitter;
            logger.warn('Sheets request failed, retrying', attempt + 1, 'wait', wait, 'ms', err && err.message ? err.message : err);
            await sleep(wait);
        }
    }
}

// Recent actions for undo (keyed by actor chatId)
const recentActions = new Map();
const registrationLocks = new Map();

async function withRegistrationLock(eventId, operation) {
    const key = String(eventId || '');
    const previous = registrationLocks.get(key) || Promise.resolve();
    let release;
    const current = new Promise((resolve) => { release = resolve; });
    registrationLocks.set(key, current);
    await previous;
    try {
        return await operation();
    } finally {
        release();
        if (registrationLocks.get(key) === current) registrationLocks.delete(key);
    }
}

function recordRecentAction(actorId, action) {
    if (!actorId) return;
    recentActions.set(String(actorId), { action, ts: Date.now() });
}

async function undoLastAction(actorId) {
    if (!actorId) return false;
    const entry = recentActions.get(String(actorId));
    if (!entry || !entry.action) return false;
    const a = entry.action;
    try {
        if (a.type === 'register') {
            // reverse registration: decrement counts and remove registrant from note
            const event = a.event;
            const registrant = a.registrant;
            if (!event) throw new Error('No event in action');
            // find row
            let match = await findScheduleRowByEventByNoteTag(event);
            if (!match) {
                // fallback search by title/time
                match = await (async function() {
                    for (const scheduleSheet of config.SCHEDULE_SHEET_CANDIDATES) {
                        try {
                            const resp = await retryRequest(() => state.sheetsClient.spreadsheets.values.get({
                                spreadsheetId: config.SPREADSHEET_ID,
                                range: `${scheduleSheet}!A:E`
                            }));
                            const rows = resp.data.values || [];
                            for (let i = 0; i < rows.length; i++) {
                                const parsedEvent = parseEventFromRow(rows[i], null).event;
                                if (!parsedEvent) continue;
                                const sameTitle = normalizeTitle(parsedEvent.name) === normalizeTitle(event.name);
                                const sameMinute = Math.abs(parsedEvent.date.getTime() - eventDate.getTime()) < 60 * 1000;
                                if (sameTitle && sameMinute) return { scheduleSheet, rowIndex: i };
                            }
                        } catch (e) { continue; }
                    }
                    return null;
                })();
            }
            if (!match) throw new Error('Row not found for undo');
            const scheduleSheet = match.scheduleSheet;
            const rowIndex = match.rowIndex;
            // read current D/E
            const resp = await retryRequest(() => state.sheetsClient.spreadsheets.values.get({
                spreadsheetId: config.SPREADSHEET_ID,
                range: `${scheduleSheet}!D${rowIndex + 1}:E${rowIndex + 1}`
            }));
            const vals = (resp.data && resp.data.values && resp.data.values[0]) || [];
            const currD = parseInt(vals[0] || '0', 10);
            const currE = parseInt(vals[1] || '0', 10);
            const newE = Math.max(0, currE - 1);
            const newD = currD + 1;
            if (newE !== currE || newD !== currD) {
                await retryRequest(() => state.sheetsClient.spreadsheets.values.update({
                    spreadsheetId: config.SPREADSHEET_ID,
                    range: `${scheduleSheet}!D${rowIndex + 1}:E${rowIndex + 1}`,
                    valueInputOption: 'USER_ENTERED',
                    requestBody: { values: [[String(newD), String(newE)]] }
                }));
            }
            // remove registrant from note
            await updateScheduleRegistrationNote({ scheduleSheet, rowIndex, registrationsCount: newE, removeRegistrant: registrant, eventId: event.id });
            recentActions.delete(String(actorId));
            return true;
        }
        if (a.type === 'unregister') {
            // reverse unregister: increment counts and re-add registrant
            const event = a.event;
            const registrant = a.registrant;
            if (!event) throw new Error('No event in action');
            let match = await findScheduleRowByEventByNoteTag(event);
            if (!match) {
                // fallback search
                match = await (async function() {
                    for (const scheduleSheet of config.SCHEDULE_SHEET_CANDIDATES) {
                        try {
                            const resp = await retryRequest(() => state.sheetsClient.spreadsheets.values.get({
                                spreadsheetId: config.SPREADSHEET_ID,
                                range: `${scheduleSheet}!A:E`
                            }));
                            const rows = resp.data.values || [];
                            for (let i = 0; i < rows.length; i++) {
                                const parsedEvent = parseEventFromRow(rows[i], null).event;
                                if (!parsedEvent) continue;
                                const sameTitle = normalizeTitle(parsedEvent.name) === normalizeTitle(event.name);
                                const sameMinute = Math.abs(parsedEvent.date.getTime() - event.date.getTime()) < 60 * 1000;
                                if (sameTitle && sameMinute) return { scheduleSheet, rowIndex: i };
                            }
                        } catch (e) { continue; }
                    }
                    return null;
                })();
            }
            if (!match) throw new Error('Row not found for undo');
            const scheduleSheet = match.scheduleSheet;
            const rowIndex = match.rowIndex;
            const resp = await retryRequest(() => state.sheetsClient.spreadsheets.values.get({
                spreadsheetId: config.SPREADSHEET_ID,
                range: `${scheduleSheet}!D${rowIndex + 1}:E${rowIndex + 1}`
            }));
            const vals = (resp.data && resp.data.values && resp.data.values[0]) || [];
            const currD = parseInt(vals[0] || '0', 10);
            const currE = parseInt(vals[1] || '0', 10);
            const newE = currE + 1;
            const newD = Math.max(0, currD - 1);
            if (newE !== currE || newD !== currD) {
                await retryRequest(() => state.sheetsClient.spreadsheets.values.update({
                    spreadsheetId: config.SPREADSHEET_ID,
                    range: `${scheduleSheet}!D${rowIndex + 1}:E${rowIndex + 1}`,
                    valueInputOption: 'USER_ENTERED',
                    requestBody: { values: [[String(newD), String(newE)]] }
                }));
            }
            await updateScheduleRegistrationNote({ scheduleSheet, rowIndex, registrationsCount: newE, fallbackRegistrant: registrant, eventId: event.id });
            recentActions.delete(String(actorId));
            return true;
        }
    } catch (err) {
        logger.error('Undo failed for actor', actorId, err && err.message ? err.message : err);
        return false;
    }
    return false;
}

function normalizeRegistrantName(value) {
    return String(value || '').toLowerCase().replace(/\s+/g, ' ').trim();
}

function normalizeRegistrantPhone(value) {
    return String(value || '').replace(/\D+/g, '');
}

function getCandidateBirthYear(candidate) {
    const candidateUserId = String(candidate && candidate.userId || '').trim();
    const candidatePhone = normalizeRegistrantPhone(candidate && candidate.phone);
    const candidateName = normalizeRegistrantName(candidate && candidate.name);
    const directBirthYear = parseBirthYear(candidate && candidate.birth);
    if (directBirthYear !== null) {
        return directBirthYear;
    }

    const profiles = [
        candidateUserId ? state.knownUsers[candidateUserId] : null,
        candidateUserId ? state.users[candidateUserId] : null,
        ...Object.values(state.knownUsers || {}).filter((profile) => {
            if (!profile) return false;
            const phone = normalizeRegistrantPhone(profile.phone);
            const name = normalizeRegistrantName(profile.name);
            return (candidatePhone && phone === candidatePhone)
                || (candidateName && name === candidateName);
        })
    ].filter(Boolean);

    for (const profile of profiles) {
        const birthYear = parseBirthYear(profile.birth);
        if (birthYear !== null) {
            return birthYear;
        }
    }

    return null;
}

function normalizeRegistrantUserId(value) {
    return String(value || '').replace(/\D/g, '');
}

function formatRegistrantLine(item, index) {
    if (item && item.raw) {
        return `${index + 1}. ${String(item.raw).trim()}`;
    }
    const name = item.name || `user ${item.userId}`;
    const phone = item.phone || 'без номера';
    const ageOverride = item.ageOverride === true ? '[ВІКОВИЙ ВИНЯТОК] ' : '';
    const userId = String(item.userId || '').trim();
    const birth = String(item.birth || '').trim();
    const identity = birth ? ` | ${userId} | ${birth}` : (userId ? ` | ${userId}` : '');
    return `${index + 1}. ${ageOverride}${name} | ${phone}${identity}`;
}

function registrantIdentityKey(item) {
    const userId = String((item && item.userId) || '').trim();
    const name = normalizeRegistrantName(item && item.name);
    const phone = normalizeRegistrantPhone(item && item.phone);

    if (userId) return `u:${userId}`;
    if (name && phone) return `np:${name}|${phone}`;
    if (phone) return `p:${phone}`;
    if (name) return `n:${name}`;
    return '';
}

function isServiceLikeRegistrant(item) {
    const name = String((item && item.name) || '').trim();
    return /^EVENT_ID\s*:/i.test(name);
}

// Знаходить індекс ЄДИНОГО запису, що точно відповідає ідентичності користувача.
// Якщо однозначно визначити запис неможливо, повертає -1, щоб ніколи не видалити чужий запис.
function findSingleRegistrantIndex(list, target) {
    const safeList = Array.isArray(list) ? list : [];
    const targetUserId = normalizeRegistrantUserId(target && target.userId);
    const targetName = normalizeRegistrantName(target && target.name);
    const targetPhone = normalizeRegistrantPhone(target && target.phone);

    if (targetUserId) {
        const matches = [];
        safeList.forEach((item, index) => {
            if (normalizeRegistrantUserId(item && item.userId) === targetUserId) matches.push(index);
        });
        if (matches.length === 1) return matches[0];
        if (matches.length > 1) return -1;
    }

    if (targetName && targetPhone) {
        const matches = [];
        safeList.forEach((item, index) => {
            if (normalizeRegistrantName(item && item.name) === targetName
                && normalizeRegistrantPhone(item && item.phone) === targetPhone) matches.push(index);
        });
        if (matches.length === 1) return matches[0];
        if (matches.length > 1) return -1;
    }

    if (targetPhone) {
        const matches = [];
        safeList.forEach((item, index) => {
            if (normalizeRegistrantPhone(item && item.phone) === targetPhone) matches.push(index);
        });
        if (matches.length === 1) return matches[0];
    }

    if (targetName) {
        const matches = [];
        safeList.forEach((item, index) => {
            if (normalizeRegistrantName(item && item.name) === targetName) matches.push(index);
        });
        if (matches.length === 1) return matches[0];
    }

    return -1;
}

function sanitizeAndDedupeRegistrants(list) {
    const result = [];
    const seen = new Set();

    for (const raw of Array.isArray(list) ? list : []) {
        const item = {
            userId: String((raw && raw.userId) || '').trim(),
            name: String((raw && raw.name) || '').trim(),
            phone: String((raw && raw.phone) || '').trim(),
            birth: String((raw && raw.birth) || '').trim(),
            raw: String((raw && raw.raw) || '').trim(),
            ageOverride: raw && raw.ageOverride === true
        };

        if (!(item.userId || item.name || item.phone || item.raw)) continue;
        if (isServiceLikeRegistrant(item)) continue;

        const key = registrantIdentityKey(item);
        if (key && seen.has(key)) continue;

        if (key) seen.add(key);
        result.push(item);
    }

    return result;
}

function parseScheduleNoteSections(noteText) {
    const sections = {
        registered: [],
        reserve: [],
        canceled: []
    };

    let currentSection = 'registered';
    const lines = String(noteText || '').split(/\r?\n/);

    for (const rawLine of lines) {
        const line = String(rawLine || '').trim();
        if (!line) continue;
        if (/^EVENT_ID\s*:/i.test(line)) continue;
        if (/^\d+\.\s*EVENT_ID\s*:/i.test(line)) continue;
        if (/^Зареєстровано\s*:/i.test(line)) {
            currentSection = 'registered';
            continue;
        }
        if (/^Резерв\s*:/i.test(line)) {
            currentSection = 'reserve';
            continue;
        }
        if (/^Відписались\s*:/i.test(line)) {
            currentSection = 'canceled';
            continue;
        }
        if (/^Список порожній$/i.test(line)) continue;

        const numberedLine = line.match(/^\s*\d+[.)-]?\s*(.*?)\s*$/);
        const cleanedLine = (numberedLine ? numberedLine[1] : line)
            .replace(/^[-*•]\s*/, '')
            .trim();
        if (!cleanedLine) continue;

        const fields = cleanedLine.split('|').map((field) => field.trim());
        let markedName = '';
        let rawPhone = '';
        let rawUserId = '';
        let birth = '';
        if (fields.length > 1) {
            [markedName, rawPhone] = fields;
            const thirdField = String(fields[2] || '').trim();
            const thirdFieldLooksLikeBirth = /^\d{1,2}[./-]\d{1,2}[./-]\d{4}$/.test(thirdField)
                || /^\d{4}$/.test(thirdField);
            if (fields.length > 3 || !thirdFieldLooksLikeBirth) {
                rawUserId = thirdField;
            }
            birth = fields.length > 3 ? String(fields[3] || '').trim() : (thirdFieldLooksLikeBirth ? thirdField : '');
        } else {
            const legacyMatch = cleanedLine.match(/^(.*?)\s+(?:—|–|-)\s+(.+?)\s*$/);
            if (legacyMatch) {
                [, markedName, rawPhone] = legacyMatch;
            } else {
                const phoneMatch = cleanedLine.match(/(\+?\d[\d\s()\-]{6,})$/);
                if (phoneMatch) {
                    rawPhone = String(phoneMatch[1] || '').trim();
                    markedName = cleanedLine.slice(0, cleanedLine.length - rawPhone.length)
                        .replace(/[,:;\-\s]+$/, '')
                        .trim();
                }
            }
        }

        markedName = String(markedName || '').trim();
        const ageOverride = /^\[ВІКОВИЙ ВИНЯТОК\]\s*/i.test(markedName);
        const rawName = markedName.replace(/^\[ВІКОВИЙ ВИНЯТОК\]\s*/i, '').trim();
        const userMatch = rawName.match(/^user\s+(\d+)$/i);
        const entry = {
            userId: rawUserId || (userMatch ? String(userMatch[1] || '').trim() : ''),
            name: userMatch ? '' : rawName,
            phone: /^без\s+номера$/i.test(rawPhone) ? '' : rawPhone,
            birth,
            ageOverride
        };
        if (!(entry.userId || entry.name || entry.phone)) {
            entry.raw = cleanedLine;
        }

        if (currentSection === 'reserve') {
            sections.reserve.push(entry);
        } else if (currentSection === 'canceled') {
            sections.canceled.push(entry);
        } else {
            sections.registered.push(entry);
        }
    }

    return sections;
}

function buildScheduleNoteText({ registered = [], reserve = [], canceled = [], registrationsCount = 0, eventId = '' } = {}) {
    const safeRegisteredCount = Number.isFinite(Number(registrationsCount)) ? Number(registrationsCount) : 0;
    const cleanRegistered = sanitizeAndDedupeRegistrants(registered);

    const registeredLines = cleanRegistered.map((item, index) => formatRegistrantLine(item, index));
    const effectiveRegisteredCount = registeredLines.length > 0 ? registeredLines.length : Math.max(safeRegisteredCount, 0);

    const parts = [];
    if (registeredLines.length === 0) {
        parts.push(`Зареєстровано: ${effectiveRegisteredCount}\n\nСписок порожній`);
    } else {
        parts.push(`Зареєстровано: ${effectiveRegisteredCount}\n\n${registeredLines.join('\n')}`);
    }

    const noteText = parts.join('\n\n').trim();
    return ensureScheduleNoteEventIdTag(noteText, eventId);
}

const SCHEDULE_NOTE_EVENT_ID_TAG = 'EVENT_ID:';

function extractScheduleNoteEventId(noteText) {
    if (!noteText) return '';
    const lines = String(noteText).split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    for (const line of lines) {
        const match = line.match(/^EVENT_ID\s*:\s*(.+)$/i);
        if (match) {
            return String(match[1] || '').trim();
        }
    }
    return '';
}

function removeScheduleNoteEventIdTag(noteText) {
    if (!noteText) return '';
    return String(noteText).split(/\r?\n/)
        .filter((line) => !/^EVENT_ID\s*:/i.test(String(line).trim()))
        .join('\n')
        .trim();
}

function ensureScheduleNoteEventIdTag(noteText, eventId) {
    const cleaned = removeScheduleNoteEventIdTag(noteText || '');
    if (!eventId) {
        return cleaned;
    }
    if (!cleaned) {
        return `${SCHEDULE_NOTE_EVENT_ID_TAG}${eventId}`;
    }
    return `${cleaned}\n\n${SCHEDULE_NOTE_EVENT_ID_TAG}${eventId}`;
}

const SHEET_METADATA_TTL_MS = 10 * 60 * 1000;
const sheetMetadataCache = new Map();

async function getSheetMetadata(spreadsheetId) {
    const cached = sheetMetadataCache.get(spreadsheetId);
    if (cached && cached.client === state.sheetsClient && cached.expiresAt > Date.now()) {
        return cached.sheets;
    }
    const meta = await retryRequest(() => state.sheetsClient.spreadsheets.get({
        spreadsheetId,
        fields: 'sheets(properties(sheetId,title))'
    }));
    const sheets = new Map();
    for (const sheetItem of ((meta.data && meta.data.sheets) || [])) {
        const props = sheetItem && sheetItem.properties;
        if (props && props.title) sheets.set(props.title, props.sheetId);
    }
    sheetMetadataCache.set(spreadsheetId, { sheets, client: state.sheetsClient, expiresAt: Date.now() + SHEET_METADATA_TTL_MS });
    return sheets;
}

async function getSheetIdByTitle(spreadsheetId, sheetTitle) {
    const sheets = await getSheetMetadata(spreadsheetId);
    return sheets.has(sheetTitle) ? sheets.get(sheetTitle) : null;
}

// Лише існуючі листи-кандидати; при невизначеності повертає всіх кандидатів.
async function getExistingScheduleSheets() {
    try {
        const sheets = await getSheetMetadata(config.SPREADSHEET_ID);
        const existing = config.SCHEDULE_SHEET_CANDIDATES.filter((title) => sheets.has(title));
        return existing.length > 0 ? existing : config.SCHEDULE_SHEET_CANDIDATES;
    } catch (error) {
        return config.SCHEDULE_SHEET_CANDIDATES;
    }
}

async function getScheduleCellNote(scheduleSheet, rowIndex, columnLetter = 'E') {
    const resp = await retryRequest(() => state.sheetsClient.spreadsheets.get({
        spreadsheetId: config.SPREADSHEET_ID,
        ranges: [`${scheduleSheet}!${columnLetter}${rowIndex + 1}`],
        includeGridData: true,
        fields: 'sheets.data.rowData.values.note'
    }));

    const sheets = (resp.data && resp.data.sheets) || [];
    const rowData = sheets[0] && sheets[0].data && sheets[0].data[0] && sheets[0].data[0].rowData;
    const cell = rowData && rowData[0] && rowData[0].values && rowData[0].values[0];
    return (cell && typeof cell.note === 'string') ? cell.note : '';
}

function parseReserveRegistrantsFromNote(noteText, { preserveDuplicates = false } = {}) {
    const text = String(noteText || '').trim();
    if (!text) return [];

    const reservists = [];
    const seen = new Set();
    const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);

    for (const line of lines) {
        if (/^резерв\s*:/i.test(line)) continue;
        if (/^зареєстровано\s*:/i.test(line)) continue;
        if (/^список\s+порожній$/i.test(line)) continue;
        if (/^EVENT_ID\s*:/i.test(line)) continue;
        if (/^\d+[.)-]?\s*EVENT_ID\s*:/i.test(line)) continue;

        const cleaned = line.replace(/^[-*•]\s*/, '').replace(/^\d+[.)-]?\s*/, '').trim();
        if (!cleaned) continue;
        if (/^EVENT_ID\s*:/i.test(cleaned)) continue;

        const parts = cleaned.split('|').map((part) => String(part || '').trim());
        const name = String(parts[0] || '').trim();
        const phone = String(parts[1] || '').trim();
        const third = String(parts[2] || '').trim();
        const thirdIsBirth = parts.length === 3 && /[./-]/.test(third) && parseBirthYear(third) !== null;
        const userId = thirdIsBirth ? '' : third;
        const birth = thirdIsBirth ? third : String(parts[3] || '').trim();

        if (!name && !phone && !userId) continue;

        const key = `${normalizeRegistrantName(name)}|${normalizeRegistrantPhone(phone)}|${normalizeRegistrantUserId(userId)}`;
        if (!preserveDuplicates && seen.has(key)) continue;
        seen.add(key);
        reservists.push({ name, phone, userId, birth });
    }

    return reservists;
}

async function getEffectiveReserveRegistrants(scheduleSheet, rowIndex, options = {}) {
    const reserveNote = await getScheduleCellNote(scheduleSheet, rowIndex, 'F');
    const reserveFromF = parseReserveRegistrantsFromNote(reserveNote, options);
    if (reserveFromF.length > 0) {
        return reserveFromF;
    }

    // Legacy fallback: резерв може бути збережений у нотатці реєстрацій (колонка E)
    const registrationNote = await getScheduleCellNote(scheduleSheet, rowIndex, 'E');
    return parseScheduleNoteSections(registrationNote).reserve;
}

function buildReserveNoteFromList(reserveCount, reservists, eventId = '') {
    const safeCount = Number.isFinite(reserveCount) ? reserveCount : reservists.length;
    const header = `Резерв: ${safeCount}`;
    const people = reservists.map((item, index) => {
        const name = String(item.name || '').trim() || 'Без імені';
        const phone = String(item.phone || '').trim();
        const userId = String(item.userId || '').trim();
        const birth = String(item.birth || '').trim();
        const identityTail = birth ? [phone, userId, birth].join(' | ')
            : (userId ? [phone, userId].join(' | ') : phone);
        return `${index + 1}. ${name}${identityTail ? ` | ${identityTail}` : ''}`;
    });

    const content = people.length === 0 ? header : `${header}\n\n${people.join('\n')}`;
    return ensureScheduleNoteEventIdTag(content, eventId);
}

function buildCanceledNoteFromList(canceledEntries = [], eventId = '') {
    const safeEntries = sanitizeAndDedupeRegistrants(canceledEntries);
    const people = safeEntries.map((item, index) => formatRegistrantLine(item, index));
    const content = people.length === 0
        ? `Відписались: 0\n\nСписок порожній`
        : `Відписались: ${safeEntries.length}\n\n${people.join('\n')}`;
    return ensureScheduleNoteEventIdTag(content, eventId);
}

async function updateSheetReserveCount(event) {
    if (!event || !state.sheetsClient || !config.SPREADSHEET_ID) {
        return;
    }

    const match = await findScheduleRowForEvent(event);
    if (!match) {
        return;
    }

    const reserveCount = Number.isFinite(event.reserveCount) ? Math.max(0, event.reserveCount) : 0;
    await retryRequest(() => state.sheetsClient.spreadsheets.values.update({
        spreadsheetId: config.SPREADSHEET_ID,
        range: `${match.scheduleSheet}!F${match.rowIndex + 1}:F${match.rowIndex + 1}`,
        valueInputOption: 'RAW',
        requestBody: {
            values: [[reserveCount]]
        }
    }));
}

async function updateScheduleReserveNote({ scheduleSheet, rowIndex, reserveCount, addRegistrant, removeRegistrant, eventId }) {
    if (!scheduleSheet || rowIndex < 0 || !config.SPREADSHEET_ID || !state.sheetsClient) {
        return;
    }

    const sheetId = await getSheetIdByTitle(config.SPREADSHEET_ID, scheduleSheet);
    if (sheetId === null || typeof sheetId === 'undefined') {
        return;
    }

    const existingNote = await getScheduleCellNote(scheduleSheet, rowIndex, 'F');
    let existingEventId = extractScheduleNoteEventId(existingNote) || eventId;
    let reservists = parseReserveRegistrantsFromNote(existingNote);

    if (reservists.length === 0) {
        const legacyRegistrationNote = await getScheduleCellNote(scheduleSheet, rowIndex, 'E');
        const legacyReservists = parseScheduleNoteSections(legacyRegistrationNote).reserve;
        if (legacyReservists.length > 0) {
            reservists = legacyReservists;
            if (!existingEventId) {
                existingEventId = extractScheduleNoteEventId(legacyRegistrationNote) || eventId;
            }
        }
    }

    if (removeRegistrant) {
        const removeNameKey = String(removeRegistrant.name || '').trim();
        const removePhoneKey = String(removeRegistrant.phone || '').trim();
        const removeUserIdKey = String(removeRegistrant.userId || '').trim();
        if (removeNameKey || removePhoneKey || removeUserIdKey) {
            const idx = findSingleRegistrantIndex(reservists, { name: removeNameKey, phone: removePhoneKey, userId: removeUserIdKey });
            if (idx !== -1) {
                reservists.splice(idx, 1);
            } else {
                logger.warn('[reserve-note] cannot uniquely identify reservist to remove; note left unchanged', {
                    name: removeNameKey, phone: removePhoneKey, userId: removeUserIdKey
                });
            }
        }
    }

    if (addRegistrant) {
        const candidateName = String(addRegistrant.name || '').trim();
        const candidatePhone = String(addRegistrant.phone || '').trim();
        const candidateUserId = String(addRegistrant.userId || '').trim();
        const candidateNameKey = normalizeRegistrantName(candidateName);
        const candidatePhoneKey = normalizeRegistrantPhone(candidatePhone);
        const candidateUserIdKey = normalizeRegistrantUserId(candidateUserId);

        const alreadyExists = reservists.some((item) => {
            const sameName = normalizeRegistrantName(item.name) === candidateNameKey;
            const samePhone = normalizeRegistrantPhone(item.phone) === candidatePhoneKey;
            const sameUserId = normalizeRegistrantUserId(item.userId) === candidateUserIdKey;

            return (candidateNameKey && candidatePhoneKey && sameName && samePhone)
                || (candidateUserIdKey && sameUserId);
        });

        if (!alreadyExists) {
            reservists.push({
                name: candidateName,
                phone: candidatePhone,
                userId: candidateUserId,
                birth: String(addRegistrant.birth || '').trim()
            });
        }
    }

    const noteText = buildReserveNoteFromList(reserveCount, reservists, existingEventId);

    await retryRequest(() => state.sheetsClient.spreadsheets.batchUpdate({
        spreadsheetId: config.SPREADSHEET_ID,
        requestBody: {
            requests: [
                {
                    repeatCell: {
                        range: {
                            sheetId,
                            startRowIndex: rowIndex,
                            endRowIndex: rowIndex + 1,
                            startColumnIndex: 5,
                            endColumnIndex: 6
                        },
                        cell: {
                            note: noteText
                        },
                        fields: 'note'
                    }
                }
            ]
        }
    }));
}

function parseRegistrantsFromNote(noteText) {
    const sections = parseScheduleNoteSections(noteText);
    return [...sections.registered, ...sections.reserve];
}

async function findScheduleRowByEventByNoteTag(event) {
    if (!event || !event.id || !state.sheetsClient || !config.SPREADSHEET_ID) return null;

    const matches = [];
    const eventDate = event.date instanceof Date ? event.date : new Date(event.date);
    const dateTimeSuffix = !Number.isNaN(eventDate.getTime())
        ? `_${formatSheetDate(eventDate)}_${formatSheetTime(eventDate)}`
        : '';
    for (const scheduleSheet of await getExistingScheduleSheets()) {
        try {
            const resp = await retryRequest(() => state.sheetsClient.spreadsheets.get({
                spreadsheetId: config.SPREADSHEET_ID,
                ranges: [`${scheduleSheet}!E:F`],
                includeGridData: true,
                fields: 'sheets(data(rowData(values(note))))'
            }));

            const noteRows = resp
                && resp.data
                && resp.data.sheets
                && resp.data.sheets[0]
                && resp.data.sheets[0].data
                && resp.data.sheets[0].data[0]
                && Array.isArray(resp.data.sheets[0].data[0].rowData)
                ? resp.data.sheets[0].data[0].rowData
                : [];

            for (const [rowIndex, rowDataRow] of noteRows.entries()) {
                const cells = rowDataRow && Array.isArray(rowDataRow.values) ? rowDataRow.values : [];
                const hasMatchingEventId = cells.some((cell) => {
                    const note = cell && typeof cell.note === 'string' ? cell.note : '';
                    const noteId = extractScheduleNoteEventId(note);
                    return noteId === event.id
                        || (dateTimeSuffix && noteId.endsWith(dateTimeSuffix));
                });
                if (hasMatchingEventId) {
                    matches.push({ scheduleSheet, rowIndex });
                }
            }
        } catch (e) {
            const msg = (e && e.message) ? String(e.message).toLowerCase() : '';
            if (msg.includes('unable to parse range') || msg.includes('not found')) {
                continue;
            }
            logger.error(`Error finding event row by note marker in sheet ${scheduleSheet}:`, e && e.message ? e.message : e);
        }
    }

    if (matches.length > 1) {
        logger.warn(`Schedule note event ID is not unique: ${event.id}`);
        return null;
    }
    return matches[0] || null;
}

async function findScheduleRowForEvent(event) {
    const byTag = await findScheduleRowByEventByNoteTag(event);
    if (byTag) return byTag;

    const hintSheet = String(event && event.scheduleSheetName || '').trim();
    const hintRowNumber = Number(event && event.scheduleRowNumber);
    if (hintSheet && Number.isInteger(hintRowNumber) && hintRowNumber >= 1) {
        try {
            const hintResponse = await retryRequest(() => state.sheetsClient.spreadsheets.values.get({
                spreadsheetId: config.SPREADSHEET_ID,
                range: `${hintSheet}!A${hintRowNumber}:E${hintRowNumber}`
            }));
            const hintRow = (hintResponse.data.values || [])[0] || [];
            const hintParsed = parseEventFromRow(hintRow, null).event;
            if (hintParsed
                && hintParsed.date instanceof Date
                && event.date instanceof Date
                && Math.abs(hintParsed.date.getTime() - event.date.getTime()) < 60 * 1000) {
                return { scheduleSheet: hintSheet, rowIndex: hintRowNumber - 1 };
            }
        } catch (hintError) {
            const hintMessage = hintError && hintError.message ? String(hintError.message).toLowerCase() : '';
            if (!hintMessage.includes('unable to parse range') && !hintMessage.includes('not found')) {
                logger.warn('Cannot validate schedule row hint', hintError && hintError.message ? hintError.message : hintError);
            }
        }
    }

    const matches = [];
    const sameMinuteMatches = [];
    const eventDate = event && event.date instanceof Date ? event.date : new Date(event && event.date);
    if (Number.isNaN(eventDate.getTime())) return null;
    const eventDateTimeSuffix = `_${formatSheetDate(eventDate)}_${formatSheetTime(eventDate)}`;

    for (const scheduleSheet of await getExistingScheduleSheets()) {
        try {
            const resp = await retryRequest(() => state.sheetsClient.spreadsheets.values.get({
                spreadsheetId: config.SPREADSHEET_ID,
                range: `${scheduleSheet}!A:E`
            }));
            const rows = resp.data.values || [];
            let dateContext = null;
            for (let i = 0; i < rows.length; i++) {
                const parsed = parseEventFromRow(rows[i], dateContext);
                dateContext = parsed.nextDateContext;
                const parsedEvent = parsed.event;
                if (!parsedEvent) continue;

                const sameTitle = normalizeTitle(parsedEvent.name) === normalizeTitle(event.name);
                const sameMinute = Math.abs(parsedEvent.date.getTime() - event.date.getTime()) < 60 * 1000;
                if (sameMinute) {
                    sameMinuteMatches.push({ scheduleSheet, rowIndex: i });
                }
                if (sameTitle && sameMinute) {
                    matches.push({ scheduleSheet, rowIndex: i });
                }
            }
        } catch (e) {
            const msg = (e && e.message) ? String(e.message).toLowerCase() : '';
            if (msg.includes('unable to parse range') || msg.includes('not found')) {
                continue;
            }
            logger.error(`Error finding schedule row in sheet ${scheduleSheet}:`, e && e.message ? e.message : e);
            return null;
        }
    }

    let match;
    if (matches.length === 1) {
        [match] = matches;
    } else if (matches.length === 0 && sameMinuteMatches.length === 1) {
        [match] = sameMinuteMatches;
    }

    if (!match) {
        logger.warn(`Cannot uniquely identify schedule row for event: ${event && event.id}`);
        return null;
    }
    const noteIds = await Promise.all(['E', 'F'].map((column) => (
        getScheduleCellNote(match.scheduleSheet, match.rowIndex, column)
            .then(extractScheduleNoteEventId)
    )));
    const conflictingNoteIds = noteIds.filter((noteId) => noteId && noteId !== event.id);
    if (conflictingNoteIds.some((noteId) => !noteId.endsWith(eventDateTimeSuffix))) {
        logger.warn(`Schedule row has a different event ID: ${event.id}`);
        return null;
    }
    return match;
}

async function isRegistrantAlreadyInEventNote(event, registrantProfile) {
    if (!event || !registrantProfile || !state.sheetsClient || !config.SPREADSHEET_ID) return false;

    const profileName = normalizeRegistrantName(registrantProfile.name);
    const profilePhone = normalizeRegistrantPhone(registrantProfile.phone);
    if (!profileName || !profilePhone) return false;

    for (const scheduleSheet of config.SCHEDULE_SHEET_CANDIDATES) {
        try {
            const resp = await retryRequest(() => state.sheetsClient.spreadsheets.values.get({
                spreadsheetId: config.SPREADSHEET_ID,
                range: `${scheduleSheet}!A:E`
            }));
            const rows = resp.data.values || [];
            for (let i = 0; i < rows.length; i++) {
                const parsedEvent = parseEventFromRow(rows[i], null).event;
                if (!parsedEvent) continue;

                const sameTitle = normalizeTitle(parsedEvent.name) === normalizeTitle(event.name);
                const sameMinute = Math.abs(parsedEvent.date.getTime() - event.date.getTime()) < 60 * 1000;
                if (!sameTitle || !sameMinute) continue;

                const noteText = await getScheduleCellNote(scheduleSheet, i);
                const registrants = parseRegistrantsFromNote(noteText);
                return registrants.some((item) => {
                    const itemName = normalizeRegistrantName(item.name);
                    const itemPhone = normalizeRegistrantPhone(item.phone);
                    return itemName === profileName && itemPhone === profilePhone;
                });
            }
        } catch (e) {
            const msg = (e && e.message) ? String(e.message).toLowerCase() : '';
            if (msg.includes('unable to parse range') || msg.includes('not found')) {
                continue;
            }
            return false;
        }
    }

    return false;
}

async function buildRegistrantsNote(registrationsCount, fallbackRegistrant, existingNote, eventId = '') {
    const sections = parseScheduleNoteSections(existingNote);
    const registrants = sections.registered.slice();
    if (fallbackRegistrant) {
        const fallbackUserId = String(fallbackRegistrant.userId || '').trim();
        const fallbackName = String(fallbackRegistrant.name || '').trim();
        const fallbackPhone = String(fallbackRegistrant.phone || '').trim();

        if (fallbackName || fallbackPhone || fallbackUserId) {
            registrants.push({
                userId: fallbackUserId,
                name: fallbackName,
                phone: fallbackPhone
            });
        }
    }

    return buildScheduleNoteText({
        registered: registrants,
        reserve: sections.reserve,
        registrationsCount,
        eventId: eventId || extractScheduleNoteEventId(existingNote)
    });
}

async function appendEventReservation(event, fallbackRegistrant) {
    if (!state.sheetsClient || !config.SPREADSHEET_ID) return { status: 'no-client' };

    const match = await findScheduleRowForEvent(event);
    if (!match) return { status: 'not-found' };

    const { scheduleSheet, rowIndex } = match;
    const resp = await retryRequest(() => state.sheetsClient.spreadsheets.values.get({
        spreadsheetId: config.SPREADSHEET_ID,
        range: `${scheduleSheet}!D${rowIndex + 1}:E${rowIndex + 1}`
    }));
    const vals = (resp.data && resp.data.values && resp.data.values[0]) || [];
    const currRegistrations = parseInt(vals[1] || '0', 10);
    const existingNote = await getScheduleCellNote(scheduleSheet, rowIndex);
    const sheetId = await getSheetIdByTitle(config.SPREADSHEET_ID, scheduleSheet);
    const sections = parseScheduleNoteSections(existingNote);

    const profile = {
        userId: String((fallbackRegistrant && fallbackRegistrant.userId) || '').trim(),
        name: String((fallbackRegistrant && fallbackRegistrant.name) || '').trim(),
        phone: String((fallbackRegistrant && fallbackRegistrant.phone) || '').trim(),
        birth: String((fallbackRegistrant && fallbackRegistrant.birth) || '').trim()
    };

    const profileName = normalizeRegistrantName(profile.name);
    const profilePhone = normalizeRegistrantPhone(profile.phone);
    const profileUserId = String(profile.userId || '').trim();

    const allEntries = [...sections.registered, ...sections.reserve];
    const alreadyExists = allEntries.some((item) => {
        const itemName = normalizeRegistrantName(item.name || '');
        const itemPhone = normalizeRegistrantPhone(item.phone || '');
        const itemUserId = String(item.userId || '').trim();
        return (profileUserId && itemUserId && profileUserId === itemUserId) ||
            (profileName && itemName && profileName === itemName && profilePhone && itemPhone && profilePhone === itemPhone);
    });

    if (alreadyExists) {
        return { status: 'already-registered' };
    }

    sections.reserve.push(profile);
    const noteText = buildScheduleNoteText({
        registered: sections.registered,
        reserve: sections.reserve,
        registrationsCount: currRegistrations,
        eventId: event.id
    });

    if (String(existingNote || '').trim() !== String(noteText || '').trim()) {
        await retryRequest(() => state.sheetsClient.spreadsheets.batchUpdate({
            spreadsheetId: config.SPREADSHEET_ID,
            requestBody: {
                requests: [{
                    repeatCell: {
                        range: {
                            sheetId,
                            startRowIndex: rowIndex,
                            endRowIndex: rowIndex + 1,
                            startColumnIndex: 4,
                            endColumnIndex: 5
                        },
                        cell: { note: noteText },
                        fields: 'note'
                    }
                }]
            }
        }));
    }

    return { status: 'ok' };
}

async function reconcileBirthYearRegistrationLists(event) {
    if (!event || !state.sheetsClient || !config.SPREADSHEET_ID) {
        return { movedToReserve: 0 };
    }
    if (!(event.date instanceof Date) || event.date <= new Date()) {
        return { movedToReserve: 0 };
    }

    const match = await findScheduleRowForEvent(event);
    if (!match) {
        return { movedToReserve: 0 };
    }

    const valuesResponse = await retryRequest(() => state.sheetsClient.spreadsheets.values.get({
        spreadsheetId: config.SPREADSHEET_ID,
        range: `${match.scheduleSheet}!D${match.rowIndex + 1}:F${match.rowIndex + 1}`
    }));
    const values = (valuesResponse.data && valuesResponse.data.values && valuesResponse.data.values[0]) || [];
    const remainingSeats = Math.max(0, parseInt(values[0] || '0', 10) || 0);
    const registrations = Math.max(0, parseInt(values[1] || '0', 10) || 0);

    const registeredNote = await getScheduleCellNote(match.scheduleSheet, match.rowIndex, 'E');
    const registeredSection = parseScheduleNoteSections(registeredNote);
    const reserveRegistrants = await getEffectiveReserveRegistrants(match.scheduleSheet, match.rowIndex);
    const seen = new Set();
    const mainUnique = [];
    const reserveUnique = reserveRegistrants.slice();
    const moved = [];

    for (const candidate of registeredSection.registered) {
        const userId = normalizeRegistrantUserId(candidate.userId);
        const phone = normalizeRegistrantPhone(candidate.phone);
        const name = normalizeRegistrantName(candidate.name);
        const key = userId ? `id:${userId}` : (phone ? `phone:${phone}` : `name:${name}`);
        if (!key || seen.has(key)) continue;
        seen.add(key);

        const birthYear = getCandidateBirthYear(candidate);
        if (birthYear !== null && birthYear <= 1976 && candidate.ageOverride !== true) {
            moved.push(candidate);
            if (!reserveUnique.some((item) => {
                const itemUserId = normalizeRegistrantUserId(item.userId);
                const itemPhone = normalizeRegistrantPhone(item.phone);
                const itemName = normalizeRegistrantName(item.name);
                return (userId && itemUserId === userId)
                    || (phone && itemPhone === phone)
                    || (name && itemName === name);
            })) {
                reserveUnique.push(candidate);
            }
        } else {
            mainUnique.push(candidate);
        }
    }

    if (moved.length === 0) {
        return { movedToReserve: 0 };
    }

    const nextRemaining = remainingSeats + moved.length;
    const nextRegistrations = Math.max(0, registrations - moved.length);
    const nextRegisteredNote = buildScheduleNoteText({
        registered: mainUnique,
        reserve: reserveUnique,
        registrationsCount: nextRegistrations,
        eventId: event.id
    });
    const nextReserveNote = buildReserveNoteFromList(reserveUnique.length, reserveUnique, event.id);
    const sheetId = await getSheetIdByTitle(config.SPREADSHEET_ID, match.scheduleSheet);
    if (sheetId === null || sheetId === undefined) {
        return { movedToReserve: 0 };
    }

    await retryRequest(() => state.sheetsClient.spreadsheets.batchUpdate({
        spreadsheetId: config.SPREADSHEET_ID,
        requestBody: {
            requests: [
                {
                    updateCells: {
                        range: {
                            sheetId,
                            startRowIndex: match.rowIndex,
                            endRowIndex: match.rowIndex + 1,
                            startColumnIndex: 3,
                            endColumnIndex: 6
                        },
                        rows: [{ values: [
                            { userEnteredValue: { numberValue: nextRemaining } },
                            { userEnteredValue: { numberValue: nextRegistrations } },
                            { userEnteredValue: { numberValue: reserveUnique.length } }
                        ] }],
                        fields: 'userEnteredValue'
                    }
                },
                {
                    repeatCell: {
                        range: {
                            sheetId,
                            startRowIndex: match.rowIndex,
                            endRowIndex: match.rowIndex + 1,
                            startColumnIndex: 4,
                            endColumnIndex: 5
                        },
                        cell: { note: nextRegisteredNote },
                        fields: 'note'
                    }
                },
                {
                    repeatCell: {
                        range: {
                            sheetId,
                            startRowIndex: match.rowIndex,
                            endRowIndex: match.rowIndex + 1,
                            startColumnIndex: 5,
                            endColumnIndex: 6
                        },
                        cell: { note: nextReserveNote },
                        fields: 'note'
                    }
                }
            ]
        }
    }));

    event.registrations = nextRegistrations;
    event.reserveCount = reserveUnique.length;
    invalidateCache('schedule');
    return { movedToReserve: moved.length };
}

async function promoteReserveRegistrantsIfNeeded(event) {
    if (!event || !state.sheetsClient || !config.SPREADSHEET_ID) {
        logger.warn('[reserve-promotion] skipped: Sheets client is not initialised in shared state',
            JSON.stringify({ event: event && event.id, hasClient: Boolean(state.sheetsClient), hasSpreadsheetId: Boolean(config.SPREADSHEET_ID) }));
        return { promoted: 0, reserveLeft: 0 };
    }

    return withRegistrationLock(event.id, async () => {
        const match = await findScheduleRowForEvent(event);
        if (!match) {
            logger.warn('[reserve-promotion] no schedule row match', event.id, event.name);
            return { promoted: 0, reserveLeft: 0 };
        }

        const response = await retryRequest(() => state.sheetsClient.spreadsheets.values.get({
            spreadsheetId: config.SPREADSHEET_ID,
            range: `${match.scheduleSheet}!D${match.rowIndex + 1}:E${match.rowIndex + 1}`
        }));
        const values = (response.data && response.data.values && response.data.values[0]) || [];
        const currentRemainingSeats = Math.max(0, parseInt(values[0] || '0', 10) || 0);
        logger.info('[reserve-promotion] match', event.id, `${match.scheduleSheet}!row${match.rowIndex + 1}`, 'D=', currentRemainingSeats);

        let promotedCount = 0;
        while (promotedCount < currentRemainingSeats) {
            const result = await promoteFirstReserveRegistrantToRegistrationUnlocked(event);
            if (!result || !result.promoted) break;
            promotedCount += 1;
        }

        logger.info('[reserve-promotion] result', event.id, 'D=', currentRemainingSeats, 'promoted=', promotedCount, 'reserveLeft=', Math.max(0, Number(event.reserveCount) || 0));
        return { promoted: promotedCount, reserveLeft: Math.max(0, Number(event.reserveCount) || 0) };
    });
}

async function updateScheduleRegistrationNote({ scheduleSheet, rowIndex, registrationsCount, fallbackRegistrant, eventId, removeRegistrant }) {
    if (!state.sheetsClient || !config.SPREADSHEET_ID) return;
    const sheetId = await getSheetIdByTitle(config.SPREADSHEET_ID, scheduleSheet);
    if (sheetId === null || sheetId === undefined) return;

    const existingNote = await getScheduleCellNote(scheduleSheet, rowIndex);
    let noteText = '';
    if (removeRegistrant) {
        const sections = parseScheduleNoteSections(existingNote);
        const registrantIndex = findSingleRegistrantIndex(sections.registered, removeRegistrant);
        if (registrantIndex === -1) {
            logger.warn('Cannot uniquely identify registrant in schedule note; leaving it unchanged');
            return;
        }
        const filtered = sections.registered.filter((_, index) => index !== registrantIndex);
        if (!Array.isArray(sections.canceled)) sections.canceled = [];
        const removedRegistrant = sections.registered[registrantIndex];
        const removedCanceledKey = [
            String(removedRegistrant && removedRegistrant.name || '').trim(),
            String(removedRegistrant && removedRegistrant.phone || '').trim(),
            String(removedRegistrant && removedRegistrant.userId || '').trim()
        ].join('|');
        const alreadyCanceled = sections.canceled.some((item) => [
            String(item && item.name || '').trim(),
            String(item && item.phone || '').trim(),
            String(item && item.userId || '').trim()
        ].join('|') === removedCanceledKey);
        if (!alreadyCanceled) sections.canceled.push(removedRegistrant);

        const safeCount = Number.isFinite(Number(registrationsCount)) ? Number(registrationsCount) : 0;
        const displayCount = filtered.length > 0 ? filtered.length : Math.max(safeCount, 0);
        noteText = buildScheduleNoteText({
            registered: filtered,
            reserve: sections.reserve,
            canceled: sections.canceled,
            registrationsCount: displayCount,
            eventId: eventId || extractScheduleNoteEventId(existingNote)
        });
    } else {
        const sections = parseScheduleNoteSections(existingNote);
        const fallbackToAdd = fallbackRegistrant ? {
            userId: String(fallbackRegistrant.userId || '').trim(),
            name: String(fallbackRegistrant.name || '').trim(),
            phone: String(fallbackRegistrant.phone || '').trim()
        } : null;

        if (fallbackToAdd && (fallbackToAdd.name || fallbackToAdd.phone || fallbackToAdd.userId)) {
            sections.registered.push(fallbackToAdd);
        }

        noteText = buildScheduleNoteText({
            registered: sections.registered,
            reserve: sections.reserve,
            registrationsCount,
            eventId
        });
    }

    if (String(existingNote || '').trim() === String(noteText || '').trim()) {
        logger.info('No change to schedule note, skipping batchUpdate', scheduleSheet, rowIndex);
        return;
    }

    await retryRequest(() => state.sheetsClient.spreadsheets.batchUpdate({
        spreadsheetId: config.SPREADSHEET_ID,
        requestBody: {
            requests: [{
                repeatCell: {
                    range: {
                        sheetId,
                        startRowIndex: rowIndex,
                        endRowIndex: rowIndex + 1,
                        startColumnIndex: 4,
                        endColumnIndex: 5
                    },
                    cell: {
                        note: noteText
                    },
                    fields: 'note'
                }
            }]
        }
    }));
    invalidateCache('schedule');
}

async function appendEventToSheet(date, time, title, capacity) {
    if (!state.sheetsClient || !config.SPREADSHEET_ID) return;
    for (const scheduleSheet of config.SCHEDULE_SHEET_CANDIDATES) {
        try {
            await retryRequest(() => state.sheetsClient.spreadsheets.values.append({
                spreadsheetId: config.SPREADSHEET_ID,
                range: `${scheduleSheet}!A:D`,
                valueInputOption: "USER_ENTERED",
                requestBody: {
                    values: [[date, time, title, capacity]]
                }
            }));
            console.log(`   ✅ Захід записано у Sheets (${scheduleSheet})`);
            return;
        } catch (e) {
            const msg = (e && e.message) ? String(e.message).toLowerCase() : '';
            if (msg.includes('unable to parse range') || msg.includes('not found')) {
                continue;
            }
            console.error('   ❌ Помилка запису у Sheets:', e.message);
            return;
        }
    }
    console.error(`   ❌ Не знайдено аркуш для запису розкладу (${config.SCHEDULE_SHEET_CANDIDATES.join(', ')})`);
}

async function getScheduleEventSeatState(event) {
    if (!state.sheetsClient || !config.SPREADSHEET_ID || !event) {
        return null;
    }

    for (const scheduleSheet of config.SCHEDULE_SHEET_CANDIDATES) {
        try {
            const resp = await retryRequest(() => state.sheetsClient.spreadsheets.values.get({
                spreadsheetId: config.SPREADSHEET_ID,
                range: `${scheduleSheet}!A:E`
            }));
            const rows = resp.data.values || [];
            for (let i = 0; i < rows.length; i++) {
                const parsed = parseEventFromRow(rows[i], null).event;
                if (!parsed) continue;

                const sameTitle = normalizeTitle(parsed.name) === normalizeTitle(event.name || '');
                const sameMinute = Math.abs(parsed.date.getTime() - (event.date ? event.date.getTime() : 0)) < 60 * 1000;
                if (sameTitle && sameMinute) {
                    const row = rows[i] || [];
                    // Колонка D = ЗАЛИШОК місць, E = кількість реєстрацій; місткість = D + E
                    const remaining = parseInt(row[3] || row[0] || '0', 10);
                    const currReg = parseInt(row[4] || row[1] || '0', 10);
                    const seatsLeft = Math.max(0, remaining);
                    return { seatsLeft, capacity: remaining + currReg, registrations: currReg, sheet: scheduleSheet, rowIndex: i };
                }
            }
        } catch (error) {
            const msg = (error && error.message) ? String(error.message).toLowerCase() : '';
            if (msg.includes('unable to parse range') || msg.includes('not found')) {
                continue;
            }
        }
    }

    return null;
}

async function incrementSheetRegistrationUnlocked(event, fallbackRegistrant) {
    if (!state.sheetsClient || !config.SPREADSHEET_ID || !event) return false;

    const match = await findScheduleRowForEvent(event);
    if (!match) {
        logger.warn(`Не вдалося знайти рядок у розкладі для реєстрації: ${event.name}`);
        return false;
    }

    const { scheduleSheet, rowIndex } = match;
    try {
        const resp = await retryRequest(() => state.sheetsClient.spreadsheets.values.get({
            spreadsheetId: config.SPREADSHEET_ID,
            range: `${scheduleSheet}!D${rowIndex + 1}:E${rowIndex + 1}`
        }));
        const row = (resp.data.values || [])[0] || [];
        const currReg = parseInt(row[1] || '0', 10);
        const currCap = parseInt(row[0] || '0', 10);
        const newReg = currReg + 1;
        const newCap = Math.max(0, currCap - 1);
        const range = `${scheduleSheet}!D${rowIndex + 1}:E${rowIndex + 1}`;
        logger.info(`Updating registration counts: eventId=${event.id}, sheet=${scheduleSheet}, row=${rowIndex + 1}`, `seats ${currCap}->${newCap}`, `registrations ${currReg}->${newReg}`);
        await retryRequest(() => state.sheetsClient.spreadsheets.values.update({
            spreadsheetId: config.SPREADSHEET_ID,
            range,
            valueInputOption: 'USER_ENTERED',
            requestBody: { values: [[newCap, newReg]] }
        }));
        invalidateCache('schedule');

        try {
            await updateScheduleRegistrationNote({
                scheduleSheet,
                rowIndex,
                registrationsCount: newReg,
                fallbackRegistrant,
                eventId: event.id
            });
        } catch (noteErr) {
            logger.error('Failed to update registration note', noteErr && noteErr.message ? noteErr.message : noteErr);
        }

        event.registrations = newReg;
        try {
            recordRecentAction((fallbackRegistrant && fallbackRegistrant.userId) || '', {
                type: 'register', event, registrant: { name: fallbackRegistrant && fallbackRegistrant.name, phone: fallbackRegistrant && fallbackRegistrant.phone }
            });
        } catch (recErr) { logger.warn('Failed to record recent action', recErr && recErr.message ? recErr.message : recErr); }
        return true;
    } catch (error) {
        logger.error('Error incrementing registration count', error && error.message ? error.message : error);
        return false;
    }
}

async function decrementSheetRegistration(event, registrantProfile) {
    if (!state.sheetsClient || !config.SPREADSHEET_ID || !event) {
        return false;
    }

    const match = await findScheduleRowForEvent(event);
    if (!match) {
        logger.warn(`Не вдалося знайти рядок у розкладі для відписки: ${event.name}`);
        return false;
    }

    try {
        const resp = await retryRequest(() => state.sheetsClient.spreadsheets.values.get({
            spreadsheetId: config.SPREADSHEET_ID,
            range: `${match.scheduleSheet}!D${match.rowIndex + 1}:E${match.rowIndex + 1}`
        }));
        const row = (resp.data.values || [])[0] || [];
        // Колонка D = ЗАЛИШОК місць — при відписці збільшується на 1
        const currentRemaining = parseInt(row[0] || '0', 10);
        const currentRegistrations = parseInt(row[1] || '0', 10);
        const nextRegistrations = Math.max(0, currentRegistrations - 1);
        const nextRemaining = currentRemaining + 1;

        const existingNote = await getScheduleCellNote(match.scheduleSheet, match.rowIndex);
        const sections = parseScheduleNoteSections(existingNote);
        const registrantIndex = findSingleRegistrantIndex(sections.registered, registrantProfile);
        if (registrantIndex === -1) {
            logger.warn('Cannot uniquely identify registrant to remove; registration counts left unchanged', {
                eventId: event.id,
                name: registrantProfile && registrantProfile.name,
                phone: registrantProfile && registrantProfile.phone,
                userId: registrantProfile && registrantProfile.userId
            });
            return { status: 'not-found' };
        }
        const filteredRegistered = sections.registered.filter((_, index) => index !== registrantIndex);
        const removedRegistrant = sections.registered[registrantIndex];
        if (!Array.isArray(sections.canceled)) sections.canceled = [];
        const canceledIdentity = [
            String(removedRegistrant && removedRegistrant.name || '').trim(),
            String(removedRegistrant && removedRegistrant.phone || '').trim(),
            String(removedRegistrant && removedRegistrant.userId || '').trim()
        ].join('|');
        const alreadyInRegisteredCanceled = sections.canceled.some((item) => [
            String(item && item.name || '').trim(),
            String(item && item.phone || '').trim(),
            String(item && item.userId || '').trim()
        ].join('|') === canceledIdentity);
        if (!alreadyInRegisteredCanceled) sections.canceled.push(removedRegistrant);

        const noteText = buildScheduleNoteText({
            registered: filteredRegistered,
            reserve: sections.reserve,
            canceled: sections.canceled,
            registrationsCount: nextRegistrations,
            eventId: event.id
        });

        const existingCanceledNote = await getScheduleCellNote(match.scheduleSheet, match.rowIndex, 'G');
        const canceledSections = parseScheduleNoteSections(existingCanceledNote);
        const canceledEntries = Array.isArray(canceledSections.canceled) ? canceledSections.canceled.slice() : [];
        const canceledNoteIdentity = [
            String(removedRegistrant && removedRegistrant.name || '').trim(),
            String(removedRegistrant && removedRegistrant.phone || '').trim(),
            String(removedRegistrant && removedRegistrant.userId || '').trim()
        ].join('|');
        const alreadyInCanceledNote = canceledEntries.some((item) => [
            String(item && item.name || '').trim(),
            String(item && item.phone || '').trim(),
            String(item && item.userId || '').trim()
        ].join('|') === canceledNoteIdentity);
        if (!alreadyInCanceledNote) canceledEntries.push(removedRegistrant);
        const canceledNote = buildCanceledNoteFromList(canceledEntries, event.id);
        const sheetId = await getSheetIdByTitle(config.SPREADSHEET_ID, match.scheduleSheet);
        if (sheetId === null || sheetId === undefined) {
            throw new Error('Не вдалося знайти лист розкладу для скасування реєстрації');
        }
        await retryRequest(() => state.sheetsClient.spreadsheets.batchUpdate({
            spreadsheetId: config.SPREADSHEET_ID,
            requestBody: {
                requests: [
                    {
                        updateCells: {
                            range: {
                                sheetId,
                                startRowIndex: match.rowIndex,
                                endRowIndex: match.rowIndex + 1,
                                startColumnIndex: 3,
                                endColumnIndex: 5
                            },
                            rows: [{ values: [
                                { userEnteredValue: { numberValue: nextRemaining } },
                                { userEnteredValue: { numberValue: nextRegistrations } }
                            ] }],
                            fields: 'userEnteredValue'
                        }
                    },
                    {
                        repeatCell: {
                            range: {
                                sheetId,
                                startRowIndex: match.rowIndex,
                                endRowIndex: match.rowIndex + 1,
                                startColumnIndex: 4,
                                endColumnIndex: 5
                            },
                            cell: { note: noteText },
                            fields: 'note'
                        }
                    },
                    {
                        repeatCell: {
                            range: {
                                sheetId,
                                startRowIndex: match.rowIndex,
                                endRowIndex: match.rowIndex + 1,
                                startColumnIndex: 6,
                                endColumnIndex: 7
                            },
                            cell: { userEnteredValue: { numberValue: canceledEntries.length }, note: canceledNote },
                            fields: 'userEnteredValue,note'
                        }
                    }
                ]
            }
        }));

        invalidateCache('schedule');
        event.registrations = nextRegistrations;
        return { status: 'ok' };
    } catch (error) {
        logger.error('Failed to decrement registration count for event', event && event.id, error && error.message ? error.message : error);
        return { status: 'failed' };
    }
}

async function removeRegistrantFromReserve(event, registrantProfile) {
    if (!event || !registrantProfile || !state.sheetsClient || !config.SPREADSHEET_ID) {
        return false;
    }

    const match = await findScheduleRowForEvent(event);
    if (!match) {
        return false;
    }


    const reservists = await getEffectiveReserveRegistrants(match.scheduleSheet, match.rowIndex);
    const targetName = String(registrantProfile.name || '').trim();
    const targetPhone = String(registrantProfile.phone || '').trim();
    const targetUserId = String(registrantProfile.userId || registrantProfile.chatId || '').trim();

    const targetIdx = findSingleRegistrantIndex(reservists, { name: targetName, phone: targetPhone, userId: targetUserId });
    if (targetIdx === -1) {
        return false;
    }
    const remaining = reservists.slice(0, targetIdx).concat(reservists.slice(targetIdx + 1));

    if (remaining.length === reservists.length) {
        return false;
    }

    event.reserveCount = remaining.length;
    await updateSheetReserveCount(event);
    await updateScheduleReserveNote({
        scheduleSheet: match.scheduleSheet,
        rowIndex: match.rowIndex,
        reserveCount: event.reserveCount,
        removeRegistrant: {
            name: registrantProfile.name,
            phone: registrantProfile.phone,
            userId: registrantProfile.userId || registrantProfile.chatId
        },
        eventId: event.id
    });

    return true;
}

async function getReserveRegistrantsForEvent(event) {
    if (!event || !state.sheetsClient || !config.SPREADSHEET_ID) {
        return { status: 'no-client', registrants: [] };
    }

    const match = await findScheduleRowForEvent(event);
    if (!match) {
        return { status: 'not-found', registrants: [] };
    }

    return {
        status: 'ok',
        registrants: await getEffectiveReserveRegistrants(match.scheduleSheet, match.rowIndex)
    };
}

async function promoteFirstReserveRegistrantToRegistrationUnlocked(event, options = {}) {
    if (!event || !state.sheetsClient || !config.SPREADSHEET_ID) {
        return false;
    }

    // Рядок уже знайдено викликачем — не шукаємо повторно. D/E/нотатки нижче читаються свіжими.
    const hint = options && options.match;
    const match = hint && hint.scheduleSheet && Number.isInteger(hint.rowIndex) && hint.rowIndex >= 0
        ? hint
        : await findScheduleRowForEvent(event);
    if (!match) {
        return false;
    }

    const valuesResponse = await retryRequest(() => state.sheetsClient.spreadsheets.values.get({
        spreadsheetId: config.SPREADSHEET_ID,
        range: `${match.scheduleSheet}!D${match.rowIndex + 1}:E${match.rowIndex + 1}`
    }));
    const values = (valuesResponse.data && valuesResponse.data.values && valuesResponse.data.values[0]) || [];
    const currentRemainingSeats = Math.max(0, parseInt(values[0] || '0', 10) || 0);
    if (currentRemainingSeats <= 0) return false;

    const registeredNote = await getScheduleCellNote(match.scheduleSheet, match.rowIndex, 'E');
    const registeredSection = parseScheduleNoteSections(registeredNote);
    if (sanitizeAndDedupeRegistrants(registeredSection.registered).length !== registeredSection.registered.length) {
        throw new Error('Cannot safely rewrite registration note with duplicate or invalid entries');
    }
    const reservists = await getEffectiveReserveRegistrants(match.scheduleSheet, match.rowIndex, { preserveDuplicates: true });
    logger.info('[reserve-promotion] D=', currentRemainingSeats, 'reserve list=', reservists.map((r) => `${r.name}|${r.userId}`).join(', ') || '(empty)');
    if (reservists.length === 0) {
        return false;
    }
    const duplicateReserve = reservists.some((candidate, index) => reservists.slice(0, index).some((other) => {
        const candidateId = normalizeRegistrantUserId(candidate.userId);
        const otherId = normalizeRegistrantUserId(other.userId);
        if (candidateId && otherId && candidateId === otherId) return true;
        const name = normalizeRegistrantName(candidate.name);
        const phone = normalizeRegistrantPhone(candidate.phone);
        return Boolean(name && phone && name === normalizeRegistrantName(other.name)
            && phone === normalizeRegistrantPhone(other.phone));
    }));
    if (duplicateReserve) {
        throw new Error('Cannot safely promote from a reserve note with duplicate entries');
    }

    const isAlreadyRegistered = (candidate) => registeredSection.registered.some((registered) => {
        const candidateUserId = normalizeRegistrantUserId(candidate.userId);
        const registeredUserId = normalizeRegistrantUserId(registered.userId);
        if (candidateUserId && registeredUserId && candidateUserId === registeredUserId) return true;

        const candidateName = normalizeRegistrantName(candidate.name);
        const candidatePhone = normalizeRegistrantPhone(candidate.phone);
        return Boolean(candidateName && candidatePhone
            && candidateName === normalizeRegistrantName(registered.name)
            && candidatePhone === normalizeRegistrantPhone(registered.phone));
    });
    const promotedIndex = reservists.findIndex((candidate) => {
        if (isAlreadyRegistered(candidate)) {
            return false;
        }
        const birthYear = getCandidateBirthYear(candidate);
        return birthYear !== null && birthYear >= 1977;
    });
    if (promotedIndex === -1) return false;

    const promoted = reservists[promotedIndex];
    const remainingReserve = reservists.filter((candidate, index) => index !== promotedIndex);
    const currentRegistrations = Math.max(0, parseInt(values[1] || '0', 10) || 0);
    const nextRemainingSeats = currentRemainingSeats - 1;
    const nextRegistrations = currentRegistrations + 1;
    const nextRegisteredNote = buildScheduleNoteText({
        registered: [...registeredSection.registered, promoted],
        registrationsCount: nextRegistrations,
        eventId: event.id
    });
    const nextReserveNote = buildReserveNoteFromList(remainingReserve.length, remainingReserve, event.id);
    const sheetId = await getSheetIdByTitle(config.SPREADSHEET_ID, match.scheduleSheet);
    if (sheetId === null || sheetId === undefined) {
        throw new Error(`Cannot find sheet id for ${match.scheduleSheet}`);
    }

    await retryRequest(() => state.sheetsClient.spreadsheets.batchUpdate({
        spreadsheetId: config.SPREADSHEET_ID,
        requestBody: {
            requests: [
                {
                    updateCells: {
                        range: {
                            sheetId,
                            startRowIndex: match.rowIndex,
                            endRowIndex: match.rowIndex + 1,
                            startColumnIndex: 3,
                            endColumnIndex: 5
                        },
                        rows: [{ values: [
                            { userEnteredValue: { numberValue: nextRemainingSeats } },
                            { userEnteredValue: { numberValue: nextRegistrations } }
                        ] }],
                        fields: 'userEnteredValue'
                    }
                },
                {
                    repeatCell: {
                        range: {
                            sheetId,
                            startRowIndex: match.rowIndex,
                            endRowIndex: match.rowIndex + 1,
                            startColumnIndex: 4,
                            endColumnIndex: 5
                        },
                        cell: { note: nextRegisteredNote },
                        fields: 'note'
                    }
                },
                {
                    updateCells: {
                        range: {
                            sheetId,
                            startRowIndex: match.rowIndex,
                            endRowIndex: match.rowIndex + 1,
                            startColumnIndex: 5,
                            endColumnIndex: 6
                        },
                        rows: [{ values: [{ userEnteredValue: { numberValue: remainingReserve.length } }] }],
                        fields: 'userEnteredValue'
                    }
                },
                {
                    repeatCell: {
                        range: {
                            sheetId,
                            startRowIndex: match.rowIndex,
                            endRowIndex: match.rowIndex + 1,
                            startColumnIndex: 5,
                            endColumnIndex: 6
                        },
                        cell: { note: nextReserveNote },
                        fields: 'note'
                    }
                }
            ]
        }
    }));
    invalidateCache('schedule');

    event.registrations = nextRegistrations;
    event.reserveCount = remainingReserve.length;
    event.seats = currentRemainingSeats + currentRegistrations;

    if (options.notify !== false && state.bot && typeof state.bot.sendMessage === 'function') {
        const userId = String(promoted.userId || '').trim();
        if (userId) {
            try {
                await state.bot.sendMessage(userId, 'Вітаємо!\n\nВи успішно зареєстровані на захід простору "Вільна"!\n\nЧекаємо на вас! До зустрічі!');
            } catch (notifyError) {
                logger.warn('Failed to notify promoted reserve user', userId, notifyError && notifyError.message ? notifyError.message : notifyError);
            }
        }
    }

    // Повертаємо саме того реєстранта, якого реально видалено з резерву в таблиці,
    // щоб виклик у server.js не робив другий незалежний запит і не міг розсинхронізуватися
    // з тим, кого фактично перенесено (гонка при паралельних відписках).
    return { promoted };
}

async function promoteFirstReserveRegistrantToRegistration(event, options = {}) {
    return withRegistrationLock(event && event.id, () => promoteFirstReserveRegistrantToRegistrationUnlocked(event, options));
}

async function promoteManualReserveRegistrantToRegistrationUnlocked(event, registrant, options = {}) {
    if (!event || !registrant || !state.sheetsClient || !config.SPREADSHEET_ID) {
        return { status: 'no-client' };
    }

    const match = await findScheduleRowForEvent(event);
    if (!match) {
        return { status: 'not-found' };
    }

    const valuesResponse = await retryRequest(() => state.sheetsClient.spreadsheets.values.get({
        spreadsheetId: config.SPREADSHEET_ID,
        range: `${match.scheduleSheet}!D${match.rowIndex + 1}:F${match.rowIndex + 1}`
    }));
    const values = (valuesResponse.data && valuesResponse.data.values && valuesResponse.data.values[0]) || [];
    const remainingSeats = Math.max(0, parseInt(values[0] || '0', 10) || 0);
    if (remainingSeats <= 0) {
        return { status: 'no-seats' };
    }

    const registeredNote = await getScheduleCellNote(match.scheduleSheet, match.rowIndex, 'E');
    const registeredSections = parseScheduleNoteSections(registeredNote);
    const areSameRegistrants = (left, right) => {
        const leftUserId = normalizeRegistrantUserId(left && left.userId);
        const rightUserId = normalizeRegistrantUserId(right && right.userId);
        if (leftUserId && rightUserId) return leftUserId === rightUserId;

        const leftName = normalizeRegistrantName(left && left.name);
        const rightName = normalizeRegistrantName(right && right.name);
        const leftPhone = normalizeRegistrantPhone(left && left.phone);
        const rightPhone = normalizeRegistrantPhone(right && right.phone);
        if (leftName && leftPhone && rightName && rightPhone) {
            return leftName === rightName && leftPhone === rightPhone;
        }
        if (leftPhone && rightPhone) return leftPhone === rightPhone;
        return Boolean(leftName && rightName && leftName === rightName);
    };
    const isSameRegistrant = (candidate) => areSameRegistrants(candidate, registrant);

    const isAlreadyRegistered = registeredSections.registered.some(isSameRegistrant);
    if (options.allowUnregistered && isAlreadyRegistered) {
        return { status: 'already-registered' };
    }
    if (!options.allowUnregistered && !isAlreadyRegistered) {
        return { status: 'not-registered' };
    }

    const reserveNote = await getScheduleCellNote(match.scheduleSheet, match.rowIndex, 'F');
    const reserveFromF = parseReserveRegistrantsFromNote(reserveNote);
    const reserveCandidates = reserveFromF.slice();
    for (const candidate of registeredSections.reserve) {
        if (!reserveCandidates.some((reserveEntry) => areSameRegistrants(reserveEntry, candidate))) {
            reserveCandidates.push(candidate);
        }
    }
    if (!reserveCandidates.some(isSameRegistrant)) {
        return { status: 'not-in-reserve' };
    }

    const remainingReserve = reserveCandidates.filter((candidate) => !isSameRegistrant(candidate));
    const registeredCount = Math.max(0, parseInt(values[1] || '0', 10) || 0);
    const nextRemainingSeats = remainingSeats - 1;
    const nextRegistrations = registeredCount + 1;
    const nextRegisteredNote = buildScheduleNoteText({
        registered: isAlreadyRegistered
            ? registeredSections.registered
            : [...registeredSections.registered, registrant],
        reserve: remainingReserve,
        registrationsCount: nextRegistrations,
        eventId: event.id
    });
    const nextReserveNote = buildReserveNoteFromList(remainingReserve.length, remainingReserve, event.id);
    const sheetId = await getSheetIdByTitle(config.SPREADSHEET_ID, match.scheduleSheet);
    if (sheetId === null || sheetId === undefined) {
        throw new Error(`Cannot find sheet id for ${match.scheduleSheet}`);
    }

    await retryRequest(() => state.sheetsClient.spreadsheets.batchUpdate({
        spreadsheetId: config.SPREADSHEET_ID,
        requestBody: {
            requests: [
                {
                    updateCells: {
                        range: {
                            sheetId,
                            startRowIndex: match.rowIndex,
                            endRowIndex: match.rowIndex + 1,
                            startColumnIndex: 3,
                            endColumnIndex: 6
                        },
                        rows: [{ values: [
                            { userEnteredValue: { numberValue: nextRemainingSeats } },
                            { userEnteredValue: { numberValue: nextRegistrations } },
                            { userEnteredValue: { numberValue: remainingReserve.length } }
                        ] }],
                        fields: 'userEnteredValue'
                    }
                },
                {
                    repeatCell: {
                        range: {
                            sheetId,
                            startRowIndex: match.rowIndex,
                            endRowIndex: match.rowIndex + 1,
                            startColumnIndex: 4,
                            endColumnIndex: 5
                        },
                        cell: { note: nextRegisteredNote },
                        fields: 'note'
                    }
                },
                {
                    repeatCell: {
                        range: {
                            sheetId,
                            startRowIndex: match.rowIndex,
                            endRowIndex: match.rowIndex + 1,
                            startColumnIndex: 5,
                            endColumnIndex: 6
                        },
                        cell: { note: nextReserveNote },
                        fields: 'note'
                    }
                }
            ]
        }
    }));
    invalidateCache('schedule');
    invalidateCache('schedule-note-index');

    event.registrations = nextRegistrations;
    event.reserveCount = remainingReserve.length;
    event.seats = remainingSeats + registeredCount;
    return { status: 'promoted', promoted: registrant };
}

async function promoteManualReserveRegistrantToRegistration(event, registrant) {
    return withRegistrationLock(event && event.id, () => (
        promoteManualReserveRegistrantToRegistrationUnlocked(event, registrant)
    ));
}

async function promoteReserveRegistrantToRegistration(event, registrant) {
    const result = await withRegistrationLock(event && event.id, () => (
        promoteManualReserveRegistrantToRegistrationUnlocked(event, registrant, { allowUnregistered: true })
    ));

    if (result.status === 'promoted' && state.bot && typeof state.bot.sendMessage === 'function') {
        const userId = String(result.promoted && result.promoted.userId || '').trim();
        if (userId) {
            try {
                await state.bot.sendMessage(userId, 'Вітаємо!\n\nВи успішно зареєстровані на захід простору "Вільна"!\n\nЧекаємо на вас! До зустрічі!');
            } catch (notifyError) {
                logger.warn('Failed to notify manually promoted reserve user', userId, notifyError && notifyError.message ? notifyError.message : notifyError);
            }
        }
    }

    return result;
}

async function incrementSheetRegistration(event, fallbackRegistrant) {
    return withRegistrationLock(event && event.id, () => incrementSheetRegistrationUnlocked(event, fallbackRegistrant));
}

module.exports = {
    appendEventToSheet,
    appendEventReservation,
    buildScheduleNoteText,
    decrementSheetRegistration,
    extractScheduleNoteEventId,
    findScheduleRowForEvent,
    getReserveRegistrantsForEvent,
    incrementSheetRegistration,
    isRegistrantAlreadyInEventNote,
    parseScheduleNoteSections,
    promoteManualReserveRegistrantToRegistration,
    promoteReserveRegistrantToRegistration,
    promoteFirstReserveRegistrantToRegistration,
    promoteReserveRegistrantsIfNeeded,
    reconcileBirthYearRegistrationLists,
    removeRegistrantFromReserve,
    undoLastSheetsAction: undoLastAction
};
