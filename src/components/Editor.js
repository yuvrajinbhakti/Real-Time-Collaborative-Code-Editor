import React, { useEffect, useRef, useCallback } from 'react';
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
import { applyOperation, collaborate } from 'ot-core/codemirror5';
import { Presence, track } from 'ot-core/presence';
import { attachHistory } from 'ot-core/undo';
import ACTIONS from '../Actions';
import languages from '../languages';
import './remote-cursors.css';

const { LANGUAGES } = languages;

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
 * binding between that and CodeMirror lives in the library rather than here.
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
function colourFor(id) {
    let hash = 0;
    for (let i = 0; i < id.length; i++) hash = (hash * 31 + id.charCodeAt(i)) | 0;
    return `hsl(${Math.abs(hash) % 360} 85% 62%)`;
}

const Editor = ({ socket: socketProp, socketRef, roomId, language, apiRef, onRun, onCodeChange, onRecent }) => {
    const editorRef = useRef(null);
    // The newest onRun, for a key binding that is installed once.
    const onRunRef = useRef(onRun);
    onRunRef.current = onRun;
    const clientRef = useRef(null);
    const presenceRef = useRef(null);
    const markersRef = useRef([]);

    const handleCodeChange = useCallback(
        (code) => {
            onCodeChange(code);
        },
        [onCodeChange]
    );

    // The editor itself, created once.
    useEffect(() => {
        if (!editorRef.current) {
            editorRef.current = Codemirror.fromTextArea(
                document.getElementById('realtimeEditor'),
                {
                    theme: 'dracula',
                    autoCloseTags: true,
                    autoCloseBrackets: true,
                    lineNumbers: true,
                    extraKeys: {
                        'Ctrl-Enter': () => onRunRef.current?.(),
                        'Cmd-Enter': () => onRunRef.current?.(),
                    },
                }
            );
        }

        // What the page around the editor may do to the document. Replacing it
        // goes through the editor as one ordinary change, so the collaborative
        // binding sends it as an edit like any other: `setValue` here would
        // also reset the cursor and the undo history.
        if (apiRef) {
            apiRef.current = {
                replaceAll(text) {
                    const cm = editorRef.current;
                    if (!cm) return;
                    // A line past the last one is clipped to the end of the document.
                    cm.replaceRange(text, { line: 0, ch: 0 }, { line: cm.lineCount(), ch: 0 });
                },
            };
        }

        return () => {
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

    // The collaborative half. Waits for the server's document rather than
    // assuming the editor starts empty, because a joiner arrives mid-session.
    useEffect(() => {
        // The prop, not the ref: `initSocket` is awaited, so on the first render
        // the ref is still null and an effect keyed on it would never run again.
        const socket = socketProp ?? socketRef.current;
        const cm = editorRef.current;
        if (!socket || !cm) return undefined;

        let detachEditor = null;
        let detachPresence = null;
        let history = null;
        // INIT arrives asynchronously, so two things can go wrong and both did.
        // A second INIT would re-run setValue while the binding was already
        // attached, which reports replacing the document as an edit and wipes
        // the room. And an INIT arriving after this effect was torn down would
        // attach a binding that nothing ever detaches.
        let started = false;
        let cancelled = false;

        const drawCursors = (peers) => {
            for (const marker of markersRef.current) marker.clear();
            markersRef.current = [];

            const text = cm.getValue();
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
                    element.appendChild(label);
                }
                markersRef.current.push(cm.setBookmark(at, { widget: element }));
            }
        };

        const report = () => {
            const client = clientRef.current;
            if (!client) return;
            const text = cm.getValue();
            const selection = {
                anchor: codePointsIn(text, cm.indexFromPos(cm.getCursor('anchor'))),
                head: codePointsIn(text, cm.indexFromPos(cm.getCursor('head'))),
            };
            socket.emit(ACTIONS.CURSOR, { roomId, selection, revision: client.revision });
        };

        const onInit = ({ document: text, revision, cursors, recent }) => {
            if (started || cancelled) return;
            started = true;

            // Replacing the whole document is correct exactly once — here, on
            // arrival, before there is any local state to lose.
            cm.setValue(text);

            const client = new Client({
                id: socket.id,
                document: text,
                revision,
                send: (message) => socket.emit(ACTIONS.OPERATION, { roomId, message }),
                onError: ({ reason }) => console.error('[ot]', reason),
            });
            clientRef.current = client;

            const presence = new Presence({ onChange: drawCursors });
            presenceRef.current = presence;
            detachPresence = track(client, presence);

            history = attachHistory(client);
            // CodeMirror's own undo would undo *everyone's* edits, because from
            // its point of view a remote operation is just another change to the
            // document. The collaborative stack undoes only your own.
            //
            // It undoes them in the client, and sends that to the room, and
            // hands back what it did. Putting that into the editor is this
            // code's job: for a long time nothing did, so an undo took the
            // text away for everybody else and left it on the screen of
            // whoever pressed the key, and every edit after it went in at
            // the wrong place.
            const step = (which) => () => {
                const op = history[which]();
                if (op) applyOperation(cm, op);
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

            detachEditor = collaborate(cm, client);

            for (const { socketId, selection, revision: at, username } of cursors ?? []) {
                presence.see(socketId, selection, { revision: at, meta: { username } });
            }

            handleCodeChange(text);
            // Only present when the server has a store behind it.
            if (recent?.length) onRecent?.(recent);

            // Report where we are straight away. Reporting only on movement
            // meant somebody who joined and sat still was invisible to everyone
            // else until they happened to click — and, because the server hands
            // a joiner the cursors it has stored, invisible to every later
            // joiner too. One emit closes both.
            report();
        };

        const onOperation = (message) => {
            clientRef.current?.receive(message);
            handleCodeChange(clientRef.current.document);
        };

        const onAck = (message) => clientRef.current?.receive(message);

        const onCursor = ({ socketId, selection, revision, username }) => {
            presenceRef.current?.see(socketId, selection, {
                revision,
                meta: { username },
            });
        };

        const onDisconnected = ({ socketId }) => presenceRef.current?.forget(socketId);

        const onOtError = ({ reason }) => console.error('[ot] rejected:', reason);

        socket.on(ACTIONS.INIT, onInit);
        // Ask, rather than waiting for the JOIN broadcast — that broadcast can
        // be sent before this component has mounted its listener.
        socket.emit(ACTIONS.SYNC, { roomId });
        socket.on(ACTIONS.OPERATION, onOperation);
        socket.on(ACTIONS.ACK, onAck);
        socket.on(ACTIONS.CURSOR, onCursor);
        socket.on(ACTIONS.DISCONNECTED, onDisconnected);
        socket.on(ACTIONS.OT_ERROR, onOtError);

        // Our own cursor, on every movement. Throttled by the browser's own
        // event rate rather than a timer: `cursorActivity` fires once per
        // interaction, not once per frame.
        cm.on('cursorActivity', report);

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

        // Also report the local document upward whenever it changes, so the
        // download and AI-review features keep seeing current text.
        const onLocalChange = (instance, changes) => {
            handleCodeChange(cm.getValue());
            for (const change of changes) {
                if (change.origin === 'paste') pasted += change.text.join('\n').length;
            }
            if (pasted > 0 && pasteTimer === null) pasteTimer = setTimeout(reportPaste, PASTE_REPORT_MS);
        };
        cm.on('changes', onLocalChange);

        return () => {
            cancelled = true;
            socket.off(ACTIONS.INIT, onInit);
            socket.off(ACTIONS.OPERATION, onOperation);
            socket.off(ACTIONS.ACK, onAck);
            socket.off(ACTIONS.CURSOR, onCursor);
            socket.off(ACTIONS.DISCONNECTED, onDisconnected);
            socket.off(ACTIONS.OT_ERROR, onOtError);
            cm.off('cursorActivity', report);
            cm.off('changes', onLocalChange);
            // Said now rather than dropped: the paste happened.
            if (pasteTimer !== null) {
                clearTimeout(pasteTimer);
                reportPaste();
            }
            detachEditor?.();
            detachPresence?.();
            history?.detach();
            for (const marker of markersRef.current) marker.clear();
            markersRef.current = [];
            clientRef.current = null;
            presenceRef.current = null;
        };
    }, [socketProp, socketRef, roomId, handleCodeChange, onRecent]);

    return <textarea id="realtimeEditor"></textarea>;
};

/**
 * CodeMirror counts UTF-16 code units; ot-core counts code points, so an emoji
 * is two to one and one to the other. The binding converts everything it
 * handles, but cursor reporting happens here, so these two do the same job for
 * the positions this component sends and draws.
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

export default Editor;
