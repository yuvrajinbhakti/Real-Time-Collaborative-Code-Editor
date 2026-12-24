/**
 * What stands between the editor and the room's text.
 *
 * CommonJS, and under src/, for the same reason as limits.js, though the
 * server has no use for it: the tests at the top of the repository load it
 * into a real CodeMirror and a real `ot-core` client without a browser, and
 * what they check is the code the page runs. `ot-core` is an ES module, which
 * a file like this cannot `require`, so the three things wanted from it are
 * handed in by whoever calls: the page imports them, and so do the tests.
 *
 * Three jobs, each of which was once done wrongly somewhere else.
 *
 * `bindEditor` turns what is done in the editor into edits for the room, and
 * puts the room's edits into the editor. The library's own binding did this
 * from a copy of the text it took before each change. CodeMirror reports
 * several changes together when one key does several things, and by the last
 * of them that copy already had the others in it: indenting two lines with
 * Tab sent the second indent to the wrong place, for everybody but the
 * person who pressed it, and nothing said so.
 *
 * `groupHistory` makes undo take back what a person thinks of as one thing.
 * The library keeps one entry for each edit, and a key press is an edit.
 *
 * `caretReports` says where this person's cursor is, at a moment when saying
 * so is true.
 */

/**
 * Options the editor must be made with for its text to be the room's text.
 *
 * Left to itself CodeMirror takes a carriage return for the end of a line and
 * hands the text back with a line feed there instead: one character where the
 * room has two, or a different one. Everything after it is then counted from
 * the wrong place. Told what ends a line, it keeps any other character as it
 * came.
 */
const TEXT_OPTIONS = { lineSeparator: '\n' };

/** A pause in typing longer than this starts a new step for undo. */
const TYPING_PAUSE_MS = 1000;

/** What CodeMirror calls typing and deleting by hand. Only these run on into one step. */
const BY_HAND = ['+input', '+delete'];

/**
 * Keep an editor and the room's client in step.
 *
 * The text a batch of changes is measured against is the client's own. It is
 * what the editor showed before the batch, because every earlier change has
 * been given to the client, and it cannot have any of this batch in it.
 *
 * `batch` is called around the edits one batch makes, with what CodeMirror
 * says caused them, so that whatever keeps a history can keep them together.
 *
 * @param {object} cm  a CodeMirror 5 editor, made with TEXT_OPTIONS
 * @param {object} client  an ot-core Client
 * @param {{operationsFromChanges: Function, applyOperation: Function, REMOTE_ORIGIN: string}} library
 *   from `ot-core/codemirror5`
 * @param {{batch?: (origin: string|undefined, run: () => void) => void}} [options]
 * @returns {{apply: (op: object) => void, detach: () => void}}
 *   `apply` puts into the editor an edit the client already has, such as an
 *   undo, without it being read back out and sent a second time.
 */
function bindEditor(cm, client, library, { batch = (origin, run) => run() } = {}) {
    const { operationsFromChanges, applyOperation, REMOTE_ORIGIN } = library;
    const previousRemote = client.onRemote;
    let applying = false;

    const apply = (op) => {
        applying = true;
        try {
            applyOperation(cm, op);
        } finally {
            applying = false;
        }
    };

    client.onRemote = (op) => {
        apply(op);
        previousRemote?.(op);
    };

    const onChanges = (instance, changes) => {
        // What was just put in from the room. Marked as well as flagged: put
        // in during a larger operation of the editor's, it is reported when
        // that ends, by which time the flag is down again.
        if (applying || changes.every((change) => change.origin === REMOTE_ORIGIN)) return;
        // The whole text set at once is the room's text arriving, never an
        // edit. Sent as one it would be "delete everything, insert
        // everything", and has been: it emptied a room.
        if (changes.some((change) => change.origin === 'setValue')) return;

        const operations = operationsFromChanges(client.document, changes);
        batch(changes[0].origin, () => {
            for (const op of operations) client.edit(op);
        });
    };
    cm.on('changes', onChanges);

    // A line ended the way another system ends one. Typed or pasted,
    // CodeMirror has made it a line feed before it gets here. Dropped onto
    // the editor it has not, because TEXT_OPTIONS says what ends a line and
    // a carriage return is not it: the room takes none, so the whole drop
    // was refused and taken back out. Made a line feed here, before it is in
    // the editor, so the editor and the room are given the same thing.
    const onBeforeChange = (instance, change) => {
        if (applying || change.origin === 'setValue' || !change.update) return;
        if (!change.text.some((line) => line.includes('\r'))) return;
        change.update(change.from, change.to, change.text.join('\n').split(/\r\n?|\n/));
    };
    cm.on('beforeChange', onBeforeChange);

    return {
        apply,
        detach() {
            cm.off('changes', onChanges);
            cm.off('beforeChange', onBeforeChange);
            client.onRemote = previousRemote;
        },
    };
}

/**
 * Undo and redo in steps a person would recognise.
 *
 * The library's history is kept, because it does the hard part: every entry
 * is moved past what other people do, so undoing takes out what is left of
 * your own edit and nothing of theirs. This only remembers how many of its
 * entries make one step. A batch from the editor is one step however many
 * edits it took, which is what makes typing over a selection one step and
 * not two. Typing, or deleting, that follows the last within a short pause
 * joins that step.
 *
 * The counts are of the library's own lists, which are read here and, for an
 * entry that other people's edits have left nothing of, shortened here: the
 * library drops such an entry by going on to the one before, and that one
 * may belong to an earlier step.
 *
 * @param {object} client  an ot-core Client
 * @param {Function} attachHistory  from `ot-core/undo`
 * @param {{pauseMs?: number, now?: () => number, limit?: number}} [options]
 * @returns {{undo: () => object[], redo: () => object[], batch: Function, detach: () => void}}
 *   `undo` and `redo` hand back the edits they made, in order, already given
 *   to the client and still to be put into the editor.
 */
function groupHistory(client, attachHistory, { pauseMs = TYPING_PAUSE_MS, now = Date.now, limit } = {}) {
    const history = attachHistory(client, { limit });
    const { stack } = history;
    // How many entries each step is, oldest first.
    const steps = { undoable: [], redoable: [] };
    // The batch being made, if one is: whether its next entry joins the last step, and whether it has had one.
    let making = null;
    // What the last step was made by and when, while more typing may still join it.
    let last = null;

    // The library forgets its oldest entry when it has too many, and all of
    // what could be redone when something new is done. The counts follow.
    const agree = (side) => {
        const counts = steps[side];
        let extra = counts.reduce((sum, count) => sum + count, 0) - stack[side].length;
        while (extra > 0 && counts.length > 0) {
            const taken = Math.min(extra, counts[0]);
            counts[0] -= taken;
            extra -= taken;
            if (counts[0] === 0) counts.shift();
        }
        // An entry nothing here counted. Not known to happen; a step of its own if it does.
        for (; extra < 0; extra++) counts.unshift(1);
    };

    const record = client.onLocal;
    client.onLocal = (op, before) => {
        record(op, before);
        // The same two it does not keep: its own undoing, and an edit of nothing.
        if (stack.applying || op.length === 0) return;

        if (making?.joins) steps.undoable[steps.undoable.length - 1] += 1;
        else steps.undoable.push(1);
        // The rest of a batch goes with its first.
        if (making) making.joins = making.counted = true;
        else last = null;
        agree('undoable');
        agree('redoable');
    };

    const take = (side, which) => {
        agree(side);
        const made = [];
        // A step with nothing left in it is passed over, so that the key does something.
        while (made.length === 0 && steps[side].length > 0) {
            for (let left = steps[side].pop(); left > 0; left--) {
                const entries = stack[side];
                if (entries[entries.length - 1].length === 0) {
                    entries.pop();
                    continue;
                }
                const op = history[which]();
                if (op) made.push(op);
            }
        }
        // Each edit made went onto the other list, to be taken back as one step.
        const other = side === 'undoable' ? 'redoable' : 'undoable';
        if (made.length > 0) steps[other].push(made.length);
        agree(other);
        // Typing after this is a new step, however soon.
        last = null;
        return made;
    };

    return {
        undo: () => take('undoable', 'undo'),
        redo: () => take('redoable', 'redo'),
        batch(origin, run) {
            const at = now();
            const byHand = BY_HAND.includes(origin);
            const joins = byHand && last !== null && last.origin === origin && at - last.at <= pauseMs && steps.undoable.length > 0;
            making = { joins, counted: false };
            try {
                run();
            } finally {
                // A batch that came to nothing is not a step, and ends none.
                if (making.counted) last = byHand ? { origin, at } : null;
                making = null;
            }
        },
        detach() {
            client.onLocal = record;
            history.detach();
        },
    };
}

/**
 * Tell the room where this person's cursor is.
 *
 * A place in the text means nothing without the revision it is counted in,
 * and the revision the client holds is the server's: it has none of what was
 * typed here and not yet acknowledged. A report made then gave a place that
 * already had the typing in it and a revision that did not, so everybody else
 * moved the cursor along a second time when the typing reached them: one
 * character too far for each key, and the length of a paste too far for a
 * paste.
 *
 * So a report waits until nothing typed here is unacknowledged, and then the
 * two go together. CodeMirror says the cursor moved before it says what
 * changed, which is before the client has heard of the edit, so nothing is
 * decided at that moment either: `moved` only notes that a report is owed and
 * looks again once the change has been dealt with.
 *
 * @param {object} cm
 * @param {object} client
 * @param {(report: {selection: {anchor: number, head: number}, revision: number}) => void} send
 * @param {{later?: (run: () => void) => void}} [options]
 * @returns {{moved: () => void, say: () => void}}
 *   `say` is for whoever knows the client has just heard from the server.
 */
function caretReports(cm, client, send, { later = queueMicrotask } = {}) {
    let owed = false;
    let looking = false;

    const say = () => {
        if (!owed || client.unconfirmed.length > 0) return;
        owed = false;
        const text = cm.getValue();
        send({
            selection: {
                anchor: codePointsIn(text, cm.indexFromPos(cm.getCursor('anchor'))),
                head: codePointsIn(text, cm.indexFromPos(cm.getCursor('head'))),
            },
            revision: client.revision,
        });
    };

    return {
        say,
        moved() {
            owed = true;
            if (looking) return;
            looking = true;
            later(() => {
                looking = false;
                say();
            });
        },
    };
}

/**
 * CodeMirror counts UTF-16 code units; ot-core counts code points, so an emoji
 * is two to one and one to the other. The library converts every edit it
 * handles. Cursors are reported and drawn by this application, so these two do
 * the same job for those.
 */
function codePointsIn(text, offset) {
    const clamped = Math.max(0, Math.min(offset, text.length));
    return [...text.slice(0, clamped)].length;
}

function codeUnitsFrom(text, position) {
    if (position <= 0) return 0;
    let seen = 0;
    for (let i = 0; i < text.length; i++) {
        if (seen === position) return i;
        const unit = text.charCodeAt(i);
        if (unit >= 0xd800 && unit <= 0xdbff && i + 1 < text.length) {
            const next = text.charCodeAt(i + 1);
            if (next >= 0xdc00 && next <= 0xdfff) i++;
        }
        seen++;
    }
    return text.length;
}

module.exports = { TEXT_OPTIONS, TYPING_PAUSE_MS, bindEditor, groupHistory, caretReports, codePointsIn, codeUnitsFrom };
