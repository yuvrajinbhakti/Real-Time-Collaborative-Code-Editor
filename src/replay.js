/**
 * Turning a recording back into what was on the screen.
 *
 * CommonJS, and under src/, for the same reason as Actions.js: the browser
 * plays a recording with this, and the server's tests play the recordings the
 * server makes with the very same code, so "what was recorded can be played"
 * is checked rather than hoped.
 *
 * Nothing here guesses. An edit that does not fit the text it is applied to
 * means the recording is broken from there on, and the playback stops at that
 * point instead of showing a document that never existed.
 */

const { LANGUAGES } = require('./languages');

/** An insert at least this long is pointed out, whether or not a browser called it a paste. */
const BULK_CHARS = 50;

/** How close in time a paste report has to be to an insert to be about the same thing. */
const NEAR_MS = 3000;

/** How often the text is kept while replaying, so going backwards does not start from the beginning. */
const KEEP_EVERY = 200;

/** The kinds of marker that are a reason to look closer, as against things that simply happened. */
const FLAGGED = ['paste', 'bulk', 'away'];

const SURROGATE = /[\uD800-\uDFFF]/;
const isHigh = (unit) => unit >= 0xd800 && unit <= 0xdbff;
const isLow = (unit) => unit >= 0xdc00 && unit <= 0xdfff;

/**
 * Where in `text`, from `from` up to `to`, a character two units long
 * starts; added to `into`, in order.
 */
function widesIn(text, from = 0, to = text.length, into = []) {
    for (let i = from; i < to; i++) {
        // And the unit after it is its other half, which starts nothing.
        if (isHigh(text.charCodeAt(i)) && isLow(text.charCodeAt(i + 1))) into.push(i++);
    }
    return into;
}

/** How many of `wide`, which is in order, come before `index`. */
function widesBefore(wide, index) {
    let low = 0;
    let high = wide.length;
    while (low < high) {
        const middle = (low + high) >> 1;
        if (wide[middle] < index) low = middle + 1;
        else high = middle;
    }
    return low;
}

/**
 * Where character number `position` starts in `text`, counted the way a
 * string is indexed. Edits count whole characters, so an emoji is one; a
 * string counts it as two. Null when the text is not that long.
 *
 * `wide` is where the characters a string counts as two start, in order, or
 * null for a text that can have none, and then the two counts are the same.
 * Nearly every recording is like that. One that is not used to be walked from
 * the top of the file, a character at a time, for each of thirty thousand
 * edits: a single emoji anywhere in the candidate's code made the recording
 * a hundred times slower to open, with the interviewer's page frozen for the
 * seconds it took. Each such character before the one asked for puts it a
 * unit further on, so knowing where they are is knowing the answer, and they
 * are found by halving.
 */
function indexAt(text, position, wide) {
    let before = 0;
    if (wide) {
        // The k-th of them starts at character wide[k] - k, which only goes up.
        let high = wide.length;
        while (before < high) {
            const middle = (before + high) >> 1;
            if (wide[middle] - middle < position) before = middle + 1;
            else high = middle;
        }
    }
    return position + before <= text.length ? position + before : null;
}

/**
 * Keep `wide` true of a text in which `removed` units at `from` have just
 * been replaced by `added`: `text` is the text afterwards.
 *
 * Costs what was added and how many wide characters come after it, and not
 * the length of the text.
 */
function rewide(wide, text, from, removed, added) {
    // Either side of the change can have become one with what it now sits
    // beside, so the unit before it is looked at again along with what is new.
    const first = Math.max(0, from - 1);
    const fresh = widesIn(text, first, from + added);
    const keep = widesBefore(wide, first);
    const after = widesBefore(wide, from + removed);
    if (fresh.length === after - keep) {
        // As many as there were, which for ordinary typing is none: the ones
        // after the change move along where they are, and nothing is rebuilt.
        for (let i = 0; i < fresh.length; i++) wide[keep + i] = fresh[i];
        for (let i = after; i < wide.length; i++) wide[i] += added - removed;
        return;
    }
    const moved = wide.splice(after);
    wide.length = keep;
    for (const start of fresh) wide.push(start);
    for (const start of moved) wide.push(start + added - removed);
}

const changesText = (event) => event.kind === 'insert' || event.kind === 'delete' || event.kind === 'snapshot';

/**
 * The text after one event that changes it, and the part of it the event
 * touched, or null if the event does not fit the text.
 *
 * `wide` is as for `indexAt`, and is brought up to date with the text.
 *
 * @returns {{text: string, from: number, to: number} | null}
 */
function step(text, event, wide) {
    if (event.kind === 'snapshot') {
        if (typeof event.text !== 'string') return null;
        if (wide) {
            wide.length = 0;
            widesIn(event.text, 0, event.text.length, wide);
        }
        return { text: event.text, from: 0, to: 0 };
    }
    if (!Number.isInteger(event.position) || event.position < 0) return null;
    const from = indexAt(text, event.position, wide);
    if (from === null) return null;

    if (event.kind === 'insert') {
        if (typeof event.text !== 'string') return null;
        const next = text.slice(0, from) + event.text + text.slice(from);
        if (wide) rewide(wide, next, from, 0, event.text.length);
        return { text: next, from, to: from + event.text.length };
    }
    if (!Number.isInteger(event.length) || event.length < 0) return null;
    const end = indexAt(text, event.position + event.length, wide);
    if (end === null) return null;
    const next = text.slice(0, from) + text.slice(end);
    if (wide) rewide(wide, next, from, end - from, 0);
    return { text: next, from, to: from };
}

/**
 * A recording, ready to be asked what the text was at any point in it.
 *
 * @param {{base: string, events: object[]}} recording
 * @returns {{fits: number, frameAt: (count: number) => {count: number, text: string, touched: {from: number, to: number}|null}}}
 *   `fits` is how many events can be played before one does not fit: all of
 *   them, for a recording that is whole.
 */
function replayOf(recording) {
    const { events } = recording;
    // Whether every character anywhere in it is one unit of a string.
    const plain =
        !SURROGATE.test(recording.base) &&
        !events.some((event) => typeof event.text === 'string' && SURROGATE.test(event.text));
    /** Where the wide characters of a text are, for a recording that can have any. */
    const widesOf = (text) => (plain ? null : widesIn(text));
    // kept[k] is the frame after k * KEEP_EVERY events.
    const kept = [{ count: 0, text: recording.base, touched: null }];
    let fits = events.length;
    let text = recording.base;
    let touched = null;
    const wide = widesOf(text);
    for (let i = 0; i < events.length; i++) {
        if (changesText(events[i])) {
            const next = step(text, events[i], wide);
            if (!next) {
                fits = i;
                break;
            }
            text = next.text;
            touched = { from: next.from, to: next.to };
        }
        if ((i + 1) % KEEP_EVERY === 0) kept.push({ count: i + 1, text, touched });
    }

    let last = kept[0];
    // Where the wide characters of `last` are. Found again for a kept frame
    // when one is gone back to, which is once for each time somebody drags
    // the slider and not once for each edit.
    let lastWide = widesOf(last.text);

    /** The text after the first `count` events, and what the last edit among them touched. */
    function frameAt(count) {
        const upTo = Math.max(0, Math.min(count, fits));
        const nearest = kept[Math.floor(upTo / KEEP_EVERY)];
        // Playing forwards carries on from the last frame. Anything else
        // starts from the nearest frame that was kept.
        const frame = last.count > upTo || last.count < nearest.count ? nearest : last;
        if (frame !== last) lastWide = widesOf(frame.text);
        let { text: now, touched: changed } = frame;
        for (let i = frame.count; i < upTo; i++) {
            if (!changesText(events[i])) continue;
            const next = step(now, events[i], lastWide);
            now = next.text;
            changed = { from: next.from, to: next.to };
        }
        last = { count: upTo, text: now, touched: changed };
        return last;
    }

    return { fits, frameAt };
}

/** How many of `events`, which are in the order they happened, had happened by `at`. */
function countBy(events, at) {
    let low = 0;
    let high = events.length;
    while (low < high) {
        const middle = (low + high) >> 1;
        if (events[middle].at <= at) low = middle + 1;
        else high = middle;
    }
    return low;
}

/**
 * Which connection an event came from. The name is what the person typed on
 * the way in, and two people can type the same one, so it is used only for a
 * recording that has nothing better.
 */
const connectionOf = (event) => event.who ?? event.by;

/**
 * What is worth pointing at in a recording, in the order it happened.
 *
 * Three kinds are a reason to look closer. A paste and time away are what a
 * browser reported. Text arriving all at once is what the server saw, and no
 * report can take it off the list: a paste reported beside it only says what
 * to call it. The one thing left out is a starter, which the server marked as
 * one because it knows them all.
 *
 * @param {{events: object[], until: number}} recording
 * @returns {object[]} each with `kind`, `at` and `by`; a time away also has
 *   `ms` and, if it had not ended, `open`
 */
function markersOf(recording) {
    const { events } = recording;
    // Copies, because a paste is told how much the server saw arrive with it.
    const pastes = events.filter(({ kind }) => kind === 'paste').map((event) => ({ ...event }));
    /** The paste reported nearest after this insert by the same connection, or failing that nearest before. */
    const reportedWith = (insert) => {
        const one = connectionOf(insert);
        const after = countBy(pastes, insert.at - 1);
        for (let i = after; i < pastes.length && pastes[i].at - insert.at <= NEAR_MS; i++) {
            if (connectionOf(pastes[i]) === one) return pastes[i];
        }
        for (let i = after - 1; i >= 0 && insert.at - pastes[i].at <= NEAR_MS; i--) {
            if (connectionOf(pastes[i]) === one) return pastes[i];
        }
        return null;
    };

    const markers = [];
    const away = new Map();
    const comeBack = (event) => {
        const open = away.get(connectionOf(event));
        if (!open) return;
        open.ms = event.at - open.at;
        open.open = false;
        away.delete(connectionOf(event));
    };

    let pasteNumber = 0;
    for (const event of events) {
        const { kind, at, by } = event;
        if (kind === 'insert') {
            if (event.text.length < BULK_CHARS || event.starter) continue;
            const paste = reportedWith(event);
            // A browser's count is its own. What arrived is the server's, and the larger is shown.
            if (paste) paste.chars = Math.max(paste.chars, event.text.length);
            else markers.push({ kind: 'bulk', at, by, chars: event.text.length });
        } else if (kind === 'paste') {
            markers.push(pastes[pasteNumber++]);
        } else if (kind === 'away') {
            if (!away.has(connectionOf(event))) {
                const open = { kind, at, by, ms: 0, open: true };
                away.set(connectionOf(event), open);
                markers.push(open);
            }
        } else if (kind === 'back') {
            comeBack(event);
        } else if (kind !== 'delete') {
            // Somebody who leaves the room is no longer away from it.
            if (kind === 'left') comeBack(event);
            // A snapshot carries the whole text, which a marker has no use for.
            markers.push(kind === 'snapshot' ? { kind, at } : { ...event });
        }
    }
    for (const open of away.values()) open.ms = Math.max(0, recording.until - open.at);
    return markers;
}

const plural = (count, word) => `${count.toLocaleString('en')} ${word}${count === 1 ? '' : 's'}`;

/** A length of time as somebody would say it: "40 s", "2 min 5 s". */
function span(ms) {
    const seconds = Math.max(1, Math.round(ms / 1000));
    if (seconds < 60) return `${seconds} s`;
    const rest = seconds % 60;
    return `${Math.floor(seconds / 60)} min${rest ? ` ${rest} s` : ''}`;
}

/** A point in a recording as a clock shows it: "4:07", "1:02:45". */
function clock(ms) {
    const seconds = Math.max(0, Math.floor(ms / 1000));
    const two = (value) => String(value).padStart(2, '0');
    const hours = Math.floor(seconds / 3600);
    const minutes = Math.floor(seconds / 60) % 60;
    return hours ? `${hours}:${two(minutes)}:${two(seconds % 60)}` : `${minutes}:${two(seconds % 60)}`;
}

const RUN_ENDINGS = { ok: '', error: ', and it failed', timeout: ', and it ran out of time' };

/** A marker in words. */
function describe(marker) {
    const who = marker.by || 'Somebody';
    switch (marker.kind) {
        case 'paste':
            return `${who} pasted ${plural(marker.chars, 'character')}`;
        case 'bulk':
            return `${plural(marker.chars, 'character')} from ${who} arrived at once`;
        case 'away':
            return marker.open
                ? `${who} left the page and had not come back`
                : `${who} was away from the page for ${span(marker.ms)}`;
        case 'joined':
            return `${who} joined`;
        case 'left':
            return `${who} left the room`;
        case 'language':
            return `${who} switched to ${LANGUAGES[marker.language]?.label ?? 'another language'}`;
        case 'question':
            return marker.title ? `${who} set the question: ${marker.title}` : `${who} removed the question`;
        case 'run':
            return `${who} ran the code${RUN_ENDINGS[marker.status] ?? ''}`;
        case 'ended':
            return `${who} ended the interview`;
        case 'reopened':
            return `${who} reopened the interview`;
        case 'snapshot':
            return 'The recording lost the thread here, and carries on from the code the room held';
        default:
            return 'Something happened';
    }
}

module.exports = { replayOf, countBy, markersOf, describe, clock, span, FLAGGED, BULK_CHARS };
