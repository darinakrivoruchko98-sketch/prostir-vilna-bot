const { findEventByButtonText } = require('../events/parser');

function buildLikelyEditedEventMap(previousEvents, currentEvents) {
    const currentById = new Map((currentEvents || []).filter((event) => event && event.id).map((event) => [event.id, event]));
    const result = new Map();
    for (const event of previousEvents || []) {
        if (event && event.id && currentById.has(event.id)) {
            result.set(event.id, currentById.get(event.id));
        }
    }
    return result;
}

function resolveCurrentEventForReminderRegistration(registration, eventsById) {
    if (!registration || !registration.eventId) return null;
    return eventsById.get(String(registration.eventId)) || null;
}

function resolveEventSelection(text, buttonMap, events) {
    if (!text) return null;
    const candidates = Array.isArray(events) ? events : [];
    if (buttonMap && Object.keys(buttonMap).length > 0) {
        const eventId = Object.prototype.hasOwnProperty.call(buttonMap, text) ? buttonMap[text] : null;
        if (!eventId) return null;
        const matches = candidates.filter((event) => event && event.id === eventId);
        return matches.length === 1 ? matches[0] : null;
    }
    return findEventByButtonText(text, candidates);
}

function addEventButtonMapping(buttonMap, text, eventId) {
    if (Object.prototype.hasOwnProperty.call(buttonMap, text) && buttonMap[text] !== eventId) {
        buttonMap[text] = null;
        return;
    }
    buttonMap[text] = eventId;
}

module.exports = {
    buildLikelyEditedEventMap,
    resolveCurrentEventForReminderRegistration,
    resolveEventSelection,
    addEventButtonMapping,
};
