import React, { useEffect, useRef } from 'react';
import Codemirror from 'codemirror';
import 'codemirror/lib/codemirror.css';
import 'codemirror/theme/dracula.css';
import 'codemirror/mode/javascript/javascript';
import 'codemirror/mode/python/python';
import 'codemirror/mode/clike/clike';
import 'codemirror/mode/go/go';
import 'codemirror/addon/edit/closetag';
import 'codemirror/addon/edit/closebrackets';
import { Client } from 'ot-core/client';
import { applyOperation, operationsFromChanges, REMOTE_ORIGIN } from 'ot-core/codemirror5';
import { Presence, track } from 'ot-core/presence';
import { attachHistory } from 'ot-core/undo';
import ACTIONS from '../Actions';
import editorBinding from '../editor-binding';
import languages from '../languages';
import limits from '../limits';
import './remote-cursors.css';

const { LANGUAGES } = languages;
const { MAX_DOCUMENT } = limits;
const { TEXT_OPTIONS, bindEditor, groupHistory, caretReports, codeUnitsFrom } = editorBinding;

/** What the binding wants of the library, which it cannot import for itself. */
const LIBRARY = { applyOperation, operationsFromChanges, REMOTE_ORIGIN };

/** Keys that are held with another and are not a key press of their own. */
const MODIFIER_KEYS = new Set(['Shift', 'Control', 'Alt', 'Meta']);

/** How long the way out is shown to somebody who has just arrived in the editor by keyboard. */
const WAY_OUT_HINT_MS = 5000;

/**
 * The editor, now sending edits instead of documents.
 *
 * This component used to emit `instance.getValue()` — the whole file — on every
 * keystroke, and call `setValue(code)` on every message that arrived. Two people
 * typing within a round trip of each other did not merge badly; the later
 * message replaced the entire document and the earlier person's work vanished.
 * `setValue` also reset the cursor, the scroll position and the undo history of
 * everybody who was not the one typing.
 *
 * Now it holds an `ot-core` Client, which keeps one operation on the wire at a
 * time, buffers what you type while waiting, and rebases arriving operations
 * past everything you have not had acknowledged yet. The server orders them. The
 * binding between that and CodeMirror is in editor-binding.js, where it can
 * be tested without a browser.
 */

/**
 * How long pastes are added up before the server is told.
 *
 * Holding the paste key down is a paste thirty times a second, and the server
 * takes one report from a connection every quarter of a second and drops any
 * that come sooner. Adding them up says how much was pasted, once, instead of
 * how much the first one was. Twice the server's gap, so two reports that the
 * network bunches together still arrive far enough apart to both be taken.
 */
const PASTE_REPORT_MS = 500;

/** Stable per-user colour, so somebody's cursor is the same colour for everyone. */
export function colourFor(id) {
    let hash = 0;
    for (let i = 0; i < id.length; i++) hash = (hash * 31 + id.charCodeAt(i)) | 0;
    return `hsl(${Math.abs(hash) % 360} 85% 62%)`;
}

/** How long somebody's name stays over their cursor after they last did something. */
const NAME_SHOWN_MS = 2500;

/**
 * How long after an edit a report of somebody else's cursor is taken to be
 * that edit pushing it along, and not them moving it.
 */
const EDIT_ECHO_MS = 1000;

/** How long the server is given to answer a request for the room's text. */
const ANSWER_PATIENCE_MS = 8000;

/** How many times it is asked again, each wait twice the last, before giving up. */
const MAX_ATTEMPTS = 5;
const RETRY_BASE_MS = 500;
const RETRY_CAP_MS = 15000;

/**
 * `joinedAs` is the id of the connection this page has joined the room on, or
 * null while it has not. It is what says the server will answer for the room:
 * asking before then is refused, and asking on `connect` only works if this
 * component's listener happens to run after the one that joins.
 *
 * `onLink` is told how the editor stands with the room: 'connecting' while it
 * is asking for the text, 'live' once edits flow both ways, 'offline' while
 * there is no connection, and 'failed' when it has stopped asking.
 *
 * `onUnsent` is handed the text this editor held when the room's text had to
 * be taken whole from the server and the two were not the same: something
 * typed here did not get there.
 *
 * `onTooLong` is called when something typed or pasted was not put in,
 * because the code would have been longer than a room's may be.
 *
 * `frozen` says the interview has been ended: the code is read and not
 * written, by this page as by everybody's. `onEnded` is called when the
 * server says so first, by refusing an edit for that reason.
 */
const Editor = ({
    socket,
    roomId,
    joinedAs,
    language,
    frozen = false,
    apiRef,
    onRun,
    onCodeChange,
    onRecent,
    onLink,
    onUnsent,
    onTooLong,
    onEnded,
}) => {
    const editorRef = useRef(null);
    const markersRef = useRef([]);
    const linkRef = useRef(null);
    // Whether edits flow both ways just now, for what is set up outside the effect that knows.
    const liveRef = useRef(false);
    const frozenRef = useRef(frozen);
    frozenRef.current = frozen;
    // The newest of each, for code that is set up once.
    const told = useRef({});
    told.current = { onRun, onCodeChange, onRecent, onLink, onUnsent, onTooLong, onEnded };

    // The editor itself, created once.
    useEffect(() => {
        if (!editorRef.current) {
            editorRef.current = Codemirror.fromTextArea(
                document.getElementById('realtimeEditor'),
                {
                    // First, so that the text the editor hands back is the
                    // text it was given, character for character.
                    ...TEXT_OPTIONS,
                    theme: 'dracula',
                    autoCloseTags: true,
                    autoCloseBrackets: true,
                    lineNumbers: true,
                    // Until the room's text has arrived there is nothing to
                    // type into: whatever went in would be replaced by it.
                    readOnly: true,
                    screenReaderLabel: 'Code editor. Press Escape, then Tab, to move out of it.',
                    extraKeys: {
                        'Ctrl-Enter': () => told.current.onRun?.(),
                        'Cmd-Enter': () => told.current.onRun?.(),
                    },
                }
            );
            const cm = editorRef.current;
            /*
             * The way out for somebody using the keyboard. Tab indents, as it
             * has to in a code editor, so there was none: the keyboard went
             * into the editor and never reached Run. Escape, then Tab or
             * Shift-Tab, is left to the browser, which moves on. Any other key
             * after Escape and Tab indents again.
             */
            let leaving = false;
            let byMouse = false;
            let hintTimer = null;
            // Said where it is news: for a few seconds when the keyboard
            // arrives in the editor without a click, and after Escape for as
            // long as Tab would leave. Not all the time, over the code.
            const hint = (shown, forMs) => {
                clearTimeout(hintTimer);
                cm.getWrapperElement().classList.toggle('shows-wayOut', shown);
                if (shown && forMs) hintTimer = setTimeout(() => hint(leaving), forMs);
            };
            const stay = () => {
                leaving = false;
                hint(false);
            };
            cm.on('keydown', (instance, event) => {
                // Escape that ends a composition is the input method's, not a step towards the door.
                if (MODIFIER_KEYS.has(event.key) || event.isComposing || event.keyCode === 229) return;
                if (event.key === 'Tab' && leaving) event.codemirrorIgnore = true;
                leaving = event.key === 'Escape';
                hint(leaving);
            });
            // Escape, then a click or time spent elsewhere, and Tab indents again.
            cm.on('mousedown', () => {
                byMouse = true;
                stay();
            });
            cm.on('blur', () => {
                byMouse = false;
                stay();
            });
            cm.on('focus', () => {
                if (!byMouse) hint(true, WAY_OUT_HINT_MS);
                byMouse = false;
            });
        }

        // What the page around the editor may do to the document. Replacing it
        // goes through the editor as one ordinary change, so the collaborative
        // binding sends it as an edit like any other: `setValue` here would
        // also reset the cursor and the undo history.
        if (apiRef) {
            apiRef.current = {
                replaceAll(text) {
                    const cm = editorRef.current;
                    // Not while apart from the room. Being read-only stops a
                    // person typing and does not stop this, and an edit made
                    // now would be sent from a client the room has stopped
                    // answering, or be replaced with the room's text. Nor
                    // into an interview that has ended, which would refuse it.
                    if (!cm || !liveRef.current || frozenRef.current) return;
                    // A line past the last one is clipped to the end of the document.
                    cm.replaceRange(text, { line: 0, ch: 0 }, { line: cm.lineCount(), ch: 0 });
                },
            };
        }

        // The editor draws the lines its box had room for when it last
        // looked, and looks again only when the window changes size. Its box
        // changes without that: a panel opens beside it, or the output under
        // it is dragged taller.
        const box = editorRef.current.getWrapperElement();
        const resized = typeof ResizeObserver === 'function' ? new ResizeObserver(() => editorRef.current?.refresh()) : null;
        resized?.observe(box);

        return () => {
            resized?.disconnect();
            if (apiRef) apiRef.current = null;
            if (editorRef.current) {
                editorRef.current.toTextArea();
                editorRef.current = null;
            }
        };
    }, [apiRef]);

    // Highlighting and indentation follow the room's language. The text does
    // not: changing the mode never touches the document.
    useEffect(() => {
        const cm = editorRef.current;
        const chosen = LANGUAGES[language];
        if (!cm || !chosen) return;
        cm.operation(() => {
            cm.setOption('mode', chosen.mode);
            cm.setOption('indentUnit', chosen.indentUnit);
            cm.setOption('indentWithTabs', chosen.indentWithTabs);
        });
    }, [language]);

    /*
     * The collaborative half.
     *
     * It asks the server for the room's text and builds on what comes back,
     * and it does that again whenever the two may have come apart: after the
     * connection was lost, and after the server refuses an edit. For years it
     * did it once. A connection that dropped came back to a server that no
     * longer knew this editor, every edit after that was refused, the refusal
     * was written to the console, and two people went on typing into two
     * different files with nothing on the page to say so.
     *
     * Coming back is tried the cheap way first: the server is asked for the
     * edits since the revision this editor reached, and what was typed and
     * not yet acknowledged is rebased over them and sent again. If it cannot
     * answer that, it sends the room's text whole, and what this editor held
     * is handed up to the page if it was not the same.
     */
    useEffect(() => {
        const cm = editorRef.current;
        if (!socket || !cm) return undefined;

        let client = null;
        let presence = null;
        let history = null;
        let bound = null;
        let carets = null;
        let detachers = [];
        // Which room of this name the client's revisions are counted in. A
        // server that has lost the room and opened it again counts from
        // somewhere else, and a number from before means nothing to it: it
        // is sent this with every edit and every request to catch up, and
        // answers one that is not its own with the text whole.
        let epoch;
        // What the server has been asked for and not yet answered. An answer
        // nobody asked for is dropped: a second document set over a live
        // binding used to be reported to the room as an edit, and wiped it.
        let waiting = null;
        // The client's idea of the text is no longer what the editor shows:
        // an edit was refused, or one arrived that does not follow. Only the
        // room's text whole will do, and something typed here may not be in it.
        let diverged = false;
        // The cheap way back was tried and not answered. Nothing is known to
        // be wrong with what the editor holds; the text is asked for whole
        // because the server can always give that.
        let wholeNext = false;
        let attempts = 0;
        let timer = null;
        let live = false;
        let cancelled = false;

        const say = (state) => told.current.onLink?.(state);
        // How long the text is, kept as it changes: the editor has no cheap
        // way to say, and it is wanted before every edit.
        let length = cm.getValue().length;
        const changed = () => {
            const text = cm.getValue();
            length = text.length;
            told.current.onCodeChange?.(text);
        };

        // The server refuses an edit that would make the code longer than a
        // room's may be, and a refused edit means taking the room's text
        // again. Better not to make it: what would not fit is not put in, and
        // the page says why. Only what this person does is stopped here; an
        // edit from the room has been through the same check there.
        const fits = (instance, change) => {
            const added = change.text.reduce((sum, line) => sum + line.length, change.text.length - 1);
            const removed = cm.indexFromPos(change.to) - cm.indexFromPos(change.from);
            const mine = change.origin !== 'setValue' && change.origin !== REMOTE_ORIGIN;
            // Only what makes the code longer: somebody over the limit some
            // other way has to be able to delete.
            if (mine && added > removed && length + added - removed > MAX_DOCUMENT) {
                change.cancel();
                told.current.onTooLong?.();
                return;
            }
            // Counted here as well as in `changed`, which is told once for
            // however many changes arrive together: a paste at several
            // cursors is that many, each measured against the one before.
            length += added - removed;
        };
        cm.on('beforeChange', fits);

        const hold = () => {
            live = false;
            liveRef.current = false;
            cm.setOption('readOnly', true);
        };

        // When each person last did something: typed, or moved their cursor.
        // Their name is shown over it for a moment after that and then gets
        // out of the way: left there, it sat on the line above for as long
        // as they were on a line.
        const heardAt = new Map();
        // When the text last changed and whose edit it was, null for one made
        // on this page. Text typed in front of somebody pushes their cursor
        // along and their browser reports where it now is, which is not them
        // doing anything. Where it lands cannot tell the two apart: typed at
        // the very place somebody's cursor is, it stays put here and moves
        // there.
        let editedAt = 0;
        let editedBy = null;
        // Taking each name away again. By a timer and not by an animation in
        // the stylesheet: the editor puts a cursor's element back in the
        // page whenever it draws that line again, which starts an animation
        // over, and the name came back with every key pressed on its line.
        let nameTimers = [];
        const clearCursors = () => {
            for (const marker of markersRef.current) marker.clear();
            markersRef.current = [];
            for (const waiting of nameTimers) clearTimeout(waiting);
            nameTimers = [];
        };

        const drawCursors = (peers) => {
            clearCursors();

            const text = cm.getValue();
            const now = Date.now();
            for (const peer of peers) {
                const at = cm.posFromIndex(codeUnitsFrom(text, peer.selection.head));
                const element = document.createElement('span');
                element.className = 'remote-cursor';
                element.style.borderColor = colourFor(peer.id);
                if (peer.meta.username) {
                    const label = document.createElement('span');
                    label.className = 'remote-cursor-label';
                    label.style.background = colourFor(peer.id);
                    label.textContent = peer.meta.username;
                    element.title = peer.meta.username;
                    const since = now - (heardAt.get(peer.id) ?? 0);
                    if (since < NAME_SHOWN_MS) {
                        // Every cursor is drawn again when any one of them
                        // moves, so each is shown for what is left of its
                        // time and not for the whole of it again.
                        label.classList.add('is-fresh');
                        nameTimers.push(setTimeout(() => label.classList.remove('is-fresh'), NAME_SHOWN_MS - since));
                    }
                    element.appendChild(label);
                }
                markersRef.current.push(cm.setBookmark(at, { widget: element }));
            }
        };

        const showCursors = (cursors) => {
            presence.clear();
            heardAt.clear();
            const now = Date.now();
            for (const { socketId, selection, revision, username } of cursors ?? []) {
                // On arriving, so that who is where is said once.
                heardAt.set(socketId, now);
                presence.see(socketId, selection, { revision, meta: { username } });
            }
        };

        // Where our own cursor is. Not said while apart from the room, and
        // said again by `settled` on the way back.
        const report = (caret) => {
            if (live) socket.emit(ACTIONS.CURSOR, { roomId, ...caret });
        };
        const moved = () => carets?.moved();

        const ask = () => {
            clearTimeout(timer);
            if (cancelled || !socket.connected) return;
            if (client && !diverged && !wholeNext) {
                waiting = 'catch-up';
                socket.emit(ACTIONS.RESYNC, { roomId, revision: client.revision, epoch });
            } else {
                waiting = 'snapshot';
                socket.emit(ACTIONS.SYNC, { roomId });
            }
            timer = setTimeout(askAgain, ANSWER_PATIENCE_MS);
        };

        // No answer, or a refusal. Whatever was asked for, the next thing
        // asked for is the text whole.
        const askAgain = () => {
            clearTimeout(timer);
            if (cancelled || waiting === null) return;
            wholeNext = true;
            attempts += 1;
            if (attempts > MAX_ATTEMPTS) {
                waiting = null;
                say('failed');
                return;
            }
            timer = setTimeout(ask, Math.min(RETRY_BASE_MS * 2 ** attempts, RETRY_CAP_MS));
        };

        // The editor and the room have come apart while connected: the server
        // refused an edit, or sent one that does not follow from the last.
        const recover = () => {
            if (cancelled || waiting !== null) return;
            diverged = true;
            hold();
            say('connecting');
            ask();
        };

        const settled = () => {
            clearTimeout(timer);
            waiting = null;
            diverged = false;
            wholeNext = false;
            attempts = 0;
            live = true;
            liveRef.current = true;
            cm.setOption('readOnly', frozenRef.current);
            say('live');
            // Where we are, straight away. Reporting only on movement meant
            // somebody who joined and sat still was invisible to everyone
            // else until they happened to click, and, because the server
            // hands a joiner the cursors it has stored, to every later
            // joiner too.
            moved();
        };

        const unbuild = () => {
            // Last on, first off: each puts back what it found on the client.
            for (const detach of detachers.reverse()) detach();
            detachers = [];
            clearCursors();
            client = null;
            presence = null;
            history = null;
            bound = null;
            carets = null;
        };

        const build = ({ document: text, revision, epoch: room, cursors, recent }) => {
            const returning = client !== null;
            const at = returning ? cm.getCursor() : null;
            const scrolled = returning ? cm.getScrollInfo() : null;
            unbuild();

            // Replacing the whole document is correct here and nowhere else:
            // nothing is bound to the editor at this moment, so nobody is told
            // that the room's text was deleted and typed again.
            cm.setValue(text);
            if (returning) {
                cm.setCursor(at);
                cm.scrollTo(scrolled.left, scrolled.top);
            }
            epoch = room;

            client = new Client({
                id: socket.id,
                document: text,
                revision,
                // Not while there is no connection. Socket.IO would keep it and
                // send it first thing on the next one, before this page has
                // joined the room again, where it is refused. The client holds
                // on to what was not acknowledged and sends it itself.
                send: (message) => {
                    if (socket.connected) socket.emit(ACTIONS.OPERATION, { roomId, message, epoch });
                },
                onError: ({ reason }) => {
                    console.error('[ot]', reason);
                    recover();
                },
            });

            presence = new Presence({ onChange: drawCursors });
            detachers.push(track(client, presence));
            history = groupHistory(client, attachHistory);
            detachers.push(history.detach);
            bound = bindEditor(cm, client, LIBRARY, { batch: history.batch });
            detachers.push(bound.detach);
            carets = caretReports(cm, client, report);

            showCursors(cursors);
            // Only present when the server has a store behind it.
            if (recent?.length) told.current.onRecent?.(recent);
        };

        const onInit = (snapshot) => {
            if (cancelled || waiting === null) return;
            if (typeof snapshot?.document !== 'string' || !Number.isSafeInteger(snapshot.revision)) return;

            if (client) {
                // What this editor held is about to be replaced. If any of it
                // may not have reached the room, it is not thrown away: the
                // page is handed it, for whoever typed it to keep. Only then.
                // Text that differs because other people went on typing is
                // not a version to offer anybody, and putting it back would
                // undo their work.
                const mine = cm.getValue();
                // A room opened again by the server is not known to have
                // everything the last one acknowledged.
                const notAllSent =
                    diverged || client.unconfirmed.length > 0 || snapshot.epoch !== epoch || snapshot.revision < client.revision;
                if (notAllSent && mine !== snapshot.document) told.current.onUnsent?.(mine);
            }
            build(snapshot);
            settled();
        };

        const onMissed = ({ missed, cursors, epoch: room }) => {
            if (cancelled || waiting !== 'catch-up' || !client) return;
            try {
                if (!Array.isArray(missed)) throw new TypeError('not a list of edits');
                // Edits counted in another room's revisions cannot be built on.
                if (room !== epoch) throw new TypeError('not this room’s edits');
                // Still under the id it sent them with. An edit of its own
                // that reached the room, and whose acknowledgement was lost
                // with the connection, comes back in this list under that id:
                // known for its own, it is settled. Under the new id it would
                // be taken for somebody else's and applied a second time.
                client.reconnect(missed);
            } catch (error) {
                console.error('[ot] could not catch up:', error.message);
                diverged = true;
                ask();
                return;
            }
            client.id = socket.id;
            showCursors(cursors);
            settled();
        };

        // While the text is being asked for, what arrives is not applied: it
        // was sent before the answer was worked out, so the answer has it.
        const onServerMessage = (message) => {
            if (!live) return;
            if (message?.type === 'op' && typeof message.author === 'string') {
                editedAt = Date.now();
                editedBy = message.author;
                heardAt.set(message.author, editedAt);
            }
            client.receive(message);
            // An acknowledgement may be what a report of the cursor was waiting for.
            carets?.say();
        };

        const onCursor = ({ socketId, selection, revision, username }) => {
            const now = Date.now();
            const pushed = now - editedAt < EDIT_ECHO_MS && editedBy !== socketId;
            if (!pushed) heardAt.set(socketId, now);
            presence?.see(socketId, selection, { revision, meta: { username } });
        };

        const onDisconnected = ({ socketId }) => {
            heardAt.delete(socketId);
            presence?.forget(socketId);
        };

        const onOtError = ({ reason, code }) => {
            console.error('[ot] refused:', reason);
            // The interview ended with this edit on its way, and the refusal
            // can be the first this page hears of it. Said before the room's
            // text is asked for, so that the editor is not opened to typing
            // when it arrives.
            if (code === 'ended') told.current.onEnded?.();
            if (waiting !== null) askAgain();
            else recover();
        };

        const offline = () => {
            clearTimeout(timer);
            waiting = null;
            // Told, so that it keeps what it is holding instead of sending it
            // into a connection that is not there.
            client?.disconnect();
            hold();
            say('offline');
        };

        linkRef.current = {
            joined() {
                // Dropped again already: `offline` has said so, and the next
                // time this page joins will be the time to ask.
                if (!socket.connected) return;
                attempts = 0;
                hold();
                say('connecting');
                ask();
            },
        };

        /*
         * CodeMirror's own undo would undo *everyone's* edits, because from
         * its point of view a remote operation is just another change to the
         * document. The collaborative stack undoes only your own.
         *
         * It undoes them in the client, and sends that to the room, and hands
         * back what it did. Putting that into the editor is this code's job:
         * for a long time nothing did, so an undo took the text away for
         * everybody else and left it on the screen of whoever pressed the
         * key, and every edit after it went in at the wrong place.
         *
         * One press takes back one step, which may be several edits: a run
         * of typing, or a selection typed over. See `groupHistory`.
         */
        const step = (which) => () => {
            // Being read-only stops typing and does not stop this.
            if (!live || frozenRef.current) return;
            const made = history[which]();
            cm.operation(() => {
                for (const op of made) bound.apply(op);
            });
        };
        const undo = step('undo');
        const redo = step('redo');
        // Every key CodeMirror gives to its own history, so none of them
        // reaches it. The last three would undo a selection, and then go on
        // to undo edits, other people's included.
        const nothing = () => {};
        cm.setOption('extraKeys', {
            ...(cm.getOption('extraKeys') || {}),
            'Ctrl-Z': undo,
            'Cmd-Z': undo,
            'Shift-Ctrl-Z': redo,
            'Shift-Cmd-Z': redo,
            'Ctrl-Y': redo,
            'Cmd-Y': redo,
            'Ctrl-U': nothing,
            'Cmd-U': nothing,
            'Shift-Ctrl-U': nothing,
            'Shift-Cmd-U': nothing,
            'Alt-U': nothing,
        });

        socket.on(ACTIONS.INIT, onInit);
        socket.on(ACTIONS.MISSED, onMissed);
        socket.on(ACTIONS.OPERATION, onServerMessage);
        socket.on(ACTIONS.ACK, onServerMessage);
        socket.on(ACTIONS.CURSOR, onCursor);
        socket.on(ACTIONS.DISCONNECTED, onDisconnected);
        socket.on(ACTIONS.OT_ERROR, onOtError);
        socket.on('disconnect', offline);

        // Our own cursor, on every movement. Throttled by the browser's own
        // event rate rather than a timer: `cursorActivity` fires once per
        // interaction, not once per frame. When it is said is `caretReports`'
        // business.
        cm.on('cursorActivity', moved);

        // What was pasted is said to the server, for the recording the
        // interviewer can watch. CodeMirror marks a paste as such, and a drop
        // too, whether dragged in from outside or moved within the editor;
        // typing never is. So cutting one's own code and pasting it lower
        // down is reported like any other paste, and it is the playback that
        // shows where the text came from. How much, not what: the text itself
        // is already in the room as an edit.
        let pasted = 0;
        let pasteTimer = null;
        const reportPaste = () => {
            socket.emit(ACTIONS.PASTE, { roomId, chars: pasted });
            pasted = 0;
            pasteTimer = null;
        };

        // Report the document upward whenever it changes, whoever changed it,
        // so the download and AI-review features keep seeing current text.
        const onLocalChange = (instance, changes) => {
            changed();
            for (const change of changes) {
                if (change.origin === 'paste') pasted += change.text.join('\n').length;
                if (change.origin !== 'setValue' && change.origin !== REMOTE_ORIGIN) {
                    editedAt = Date.now();
                    editedBy = null;
                }
            }
            if (pasted > 0 && pasteTimer === null) pasteTimer = setTimeout(reportPaste, PASTE_REPORT_MS);
        };
        cm.on('changes', onLocalChange);

        return () => {
            cancelled = true;
            linkRef.current = null;
            clearTimeout(timer);
            socket.off(ACTIONS.INIT, onInit);
            socket.off(ACTIONS.MISSED, onMissed);
            socket.off(ACTIONS.OPERATION, onServerMessage);
            socket.off(ACTIONS.ACK, onServerMessage);
            socket.off(ACTIONS.CURSOR, onCursor);
            socket.off(ACTIONS.DISCONNECTED, onDisconnected);
            socket.off(ACTIONS.OT_ERROR, onOtError);
            socket.off('disconnect', offline);
            cm.off('cursorActivity', moved);
            cm.off('changes', onLocalChange);
            cm.off('beforeChange', fits);
            // Said now rather than dropped: the paste happened.
            if (pasteTimer !== null) {
                clearTimeout(pasteTimer);
                reportPaste();
            }
            unbuild();
            hold();
        };
    }, [socket, roomId]);

    // An interview that ends, or is reopened, while this page is in it.
    // While apart from the room the editor is read-only whatever this says,
    // and `settled` asks again on the way back.
    useEffect(() => {
        if (editorRef.current && liveRef.current) editorRef.current.setOption('readOnly', frozen);
    }, [frozen]);

    // After the effect above, so there is something to tell. Each time this
    // page joins the room, on whichever connection, is a time to ask for it.
    useEffect(() => {
        if (joinedAs) linkRef.current?.joined();
    }, [joinedAs, socket, roomId]);

    return <textarea id="realtimeEditor"></textarea>;
};

export default Editor;
