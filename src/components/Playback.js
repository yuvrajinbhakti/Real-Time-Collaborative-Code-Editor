import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Codemirror from 'codemirror';
import { interviewAddress } from '../api';
import editorBinding from '../editor-binding';
import languages from '../languages';
import replaying from '../replay';
import { useModal } from './useModal';

const { LANGUAGES } = languages;
const { TEXT_OPTIONS } = editorBinding;
const { replayOf, countBy, markersOf, describe, clock, FLAGGED, BULK_CHARS } = replaying;

const SPEEDS = [1, 4, 16];

/** The longest the playback sits still, in real time, waiting for the next thing to happen. */
const LONGEST_WAIT_MS = 1000;

/** How long before the next thing a skipped wait lands, so it is seen arriving. */
const LEAD_IN_MS = 250;

/** One frame is never taken to be longer than this, or coming back to the tab would leap ahead. */
const LONGEST_FRAME_MS = 250;

/**
 * What the track moves in. A recording's length is rounded up to a whole
 * number of these, because a slider stops only on its steps and the last
 * thing that happened has to be somewhere it can stop.
 */
const STEP_MS = 100;

/** The server hands a recording out once a second. Asked sooner, ask once more after this. */
const ASK_AGAIN_MS = 1200;

const SUMMARY = [
    ['paste', 'paste', 'pastes'],
    ['away', 'time away', 'times away'],
    ['bulk', 'block of text at once', 'blocks of text at once'],
];

/** Why a recording could not be loaded, in words. */
const PROBLEMS = {
    refused: 'This browser is no longer taken for the interviewer’s, so the recording cannot be loaded.',
    failed: 'Could not load the recording. Try again in a moment.',
};

/**
 * What the server says of the recording, or why it said nothing.
 *
 * @returns {Promise<{answer: object} | {problem: 'refused' | 'failed'}>}
 */
async function fetchRecording(roomId) {
    const address = interviewAddress(roomId, '/recording');
    try {
        let response = await fetch(address);
        if (response.status === 429) {
            await new Promise((resolve) => setTimeout(resolve, ASK_AGAIN_MS));
            response = await fetch(address);
        }
        if (response.ok) return { answer: await response.json() };
        return { problem: response.status === 403 || response.status === 404 ? 'refused' : 'failed' };
    } catch {
        return { problem: 'failed' };
    }
}

/** Who made the last change to the text among the first `count` events. */
function lastChangedBy(events, count) {
    for (let i = count - 1; i >= 0; i--) {
        if (events[i].kind === 'insert' || events[i].kind === 'delete') return events[i].by || 'Somebody';
    }
    return null;
}

/**
 * How the code was written, for the interviewer to watch back.
 *
 * The recording is fetched when this opens and held only while it is open.
 * The editor here is a second, read-only one: nothing in it is connected to
 * the room, so scrubbing about in the past cannot change the present.
 *
 * Time on the track is real time, so a marker sits where it happened. Playing
 * does not make anybody sit through a silence: a wait for the next event is
 * cut to a second.
 */
const Playback = ({ roomId, language, onClose, returnFocusTo }) => {
    // What the server last said, in which `recording` is null if there is
    // none. Undefined until it has said anything. Asking again does not take
    // away what is already on the screen: the recording is evidence, and a
    // request that fails is no reason to stop showing it.
    const [found, setFound] = useState(undefined);
    const [loading, setLoading] = useState(true);
    const [problem, setProblem] = useState(null);
    const [position, setPosition] = useState(0);
    const [playing, setPlaying] = useState(false);
    const [speed, setSpeed] = useState(SPEEDS[1]);
    const codeRef = useRef(null);
    const editorRef = useRef(null);
    const shownRef = useRef(null);
    const markRef = useRef(null);
    const currentRef = useRef(null);

    const load = useCallback(() => {
        let cancelled = false;
        setLoading(true);
        setPlaying(false);
        fetchRecording(roomId).then(({ answer, problem: why = null }) => {
            if (cancelled) return;
            setLoading(false);
            setProblem(why);
            if (!answer) return;
            // The server can stop holding a recording that is still open here.
            // The copy already loaded stays, and says that it is one.
            setFound((before) => (answer.recording || !before?.recording ? answer : { ...before, gone: true }));
        });
        return () => {
            cancelled = true;
        };
    }, [roomId]);
    useEffect(load, [load]);

    const modal = useModal(onClose, returnFocusTo);

    const recording = found?.recording;
    const tape = useMemo(() => {
        if (!recording) return null;
        const { events, startedAt } = recording;
        const lasted = (events[events.length - 1]?.at ?? startedAt) - startedAt;
        const markers = markersOf(recording);
        return {
            events,
            startedAt,
            // Never nothing, so the track always has a length to be dragged along.
            length: Math.max(1000, Math.ceil(lasted / STEP_MS) * STEP_MS),
            replay: replayOf(recording),
            markers,
            flagged: markers.filter((marker) => FLAGGED.includes(marker.kind)),
        };
    }, [recording]);

    // A recording loaded again is a longer one; where the playback had got to still means the same thing.
    useEffect(() => {
        if (tape) setPosition((before) => Math.min(before, tape.length));
    }, [tape]);

    useEffect(() => {
        if (!playing || !tape) return undefined;
        const { events, startedAt, length } = tape;
        let frame = null;
        let before = performance.now();
        const tick = (now) => {
            const passed = Math.min(now - before, LONGEST_FRAME_MS) * speed;
            before = now;
            setPosition((from) => {
                const upcoming = events[countBy(events, startedAt + from)];
                if (!upcoming) return length;
                const wait = upcoming.at - startedAt - from;
                const skipped = wait > LONGEST_WAIT_MS * speed ? wait - LEAD_IN_MS * speed : 0;
                return Math.min(length, from + Math.max(passed, skipped));
            });
            frame = requestAnimationFrame(tick);
        };
        frame = requestAnimationFrame(tick);
        return () => cancelAnimationFrame(frame);
    }, [playing, tape, speed]);

    const atEnd = Boolean(tape) && position >= tape.length;
    useEffect(() => {
        if (atEnd) setPlaying(false);
    }, [atEnd]);

    // The editor, made once there is something to show in it.
    useEffect(() => {
        if (!tape || !codeRef.current) return undefined;
        const editor = Codemirror(codeRef.current, {
            // As the room's editor has it, so the text shown is the text recorded.
            ...TEXT_OPTIONS,
            theme: 'dracula',
            lineNumbers: true,
            readOnly: true,
            // Tab moves on to the controls. Left to the editor it would do
            // nothing here, and the keyboard could not get out.
            extraKeys: { Tab: false, 'Shift-Tab': false },
        });
        editor.getInputField().setAttribute('aria-label', 'The code at this point in the recording');
        editorRef.current = editor;
        shownRef.current = null;
        return () => {
            editorRef.current = null;
            markRef.current = null;
            editor.getWrapperElement().remove();
        };
    }, [tape]);

    useEffect(() => {
        const chosen = LANGUAGES[language];
        if (chosen) editorRef.current?.setOption('mode', chosen.mode);
    }, [language, tape]);

    const count = tape ? Math.min(countBy(tape.events, tape.startedAt + position), tape.replay.fits) : 0;

    useEffect(() => {
        const editor = editorRef.current;
        if (!editor || !tape) return;
        const { text, touched } = tape.replay.frameAt(count);
        editor.operation(() => {
            if (shownRef.current !== text) {
                editor.setValue(text);
                shownRef.current = text;
            }
            markRef.current?.clear();
            markRef.current = null;
            if (!touched) return;
            const from = editor.posFromIndex(touched.from);
            const to = editor.posFromIndex(touched.to);
            if (touched.to > touched.from) {
                markRef.current = editor.markText(from, to, { className: 'iv-replayFresh' });
            } else {
                // Something was removed here, and there is nothing left to colour in.
                const caret = document.createElement('span');
                caret.className = 'iv-replayCaret';
                markRef.current = editor.setBookmark(from, { widget: caret });
            }
            editor.scrollIntoView({ from, to }, 80);
        });
    }, [count, tape]);

    // The last thing in the list to have happened by now, or -1 before the first.
    const current = tape ? countBy(tape.markers, tape.startedAt + position) - 1 : -1;
    useEffect(() => {
        if (playing) currentRef.current?.scrollIntoView({ block: 'nearest' });
    }, [current, playing]);

    const seek = useCallback(
        (to) => {
            setPlaying(false);
            setPosition(Math.max(0, Math.min(to, tape.length)));
        },
        [tape]
    );
    const togglePlaying = () => {
        if (!playing && atEnd) setPosition(0);
        setPlaying(!playing);
    };

    // While it plays, this component is drawn again every frame, for the
    // clock and the slider. The list and the marks are the same from one frame
    // to the next unless what they are made from changes, and are kept so that
    // a long recording is not rebuilt sixty times a second.
    const list = useMemo(
        () =>
            tape && (
                <ol className="iv-replayList" aria-label="What happened">
                    {tape.markers.map((marker, index) => (
                        <li key={`${marker.at}-${index}`}>
                            <button
                                ref={index === current ? currentRef : null}
                                className={`iv-replayItem${FLAGGED.includes(marker.kind) ? ' is-flagged' : ''}`}
                                aria-current={index === current ? 'true' : undefined}
                                onClick={() => seek(marker.at - tape.startedAt)}
                            >
                                <span className="iv-replayWhen">{clock(marker.at - tape.startedAt)}</span>
                                <span>{describe(marker)}</span>
                            </button>
                        </li>
                    ))}
                </ol>
            ),
        [tape, current, seek]
    );
    const marks = useMemo(() => {
        if (!tape) return null;
        const percent = (ms) => `${Math.max(0, Math.min(100, (ms / tape.length) * 100))}%`;
        return tape.flagged.map((marker, index) => {
            const from = marker.at - tape.startedAt;
            return (
                <span
                    key={`${marker.at}-${index}`}
                    className={`iv-replayMark is-${marker.kind}`}
                    style={{
                        left: percent(from),
                        // Time away that has not ended runs to now, which is past the end of the track.
                        width: marker.kind === 'away' ? percent(Math.min(marker.ms, tape.length - from)) : undefined,
                    }}
                />
            );
        });
    }, [tape]);
    const summary = SUMMARY.map(([kind, one, many]) => {
        const number = tape ? tape.flagged.filter((marker) => marker.kind === kind).length : 0;
        return number ? `${number} ${number === 1 ? one : many}` : null;
    }).filter(Boolean);
    const changedBy = tape ? lastChangedBy(tape.events, count) : null;
    const cutShort = tape && tape.replay.fits < tape.events.length;

    return (
        <div ref={modal} className="iv-dialogBackdrop" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
            <div className="iv-dialog is-wide" role="dialog" aria-modal="true" aria-labelledby="playback-title">
                <header className="iv-dialogHead">
                    <div>
                        <h2 id="playback-title">Playback</h2>
                        {tape && (
                            <p className="iv-replaySummary">
                                {clock(tape.length)} recorded.{' '}
                                {summary.length > 0
                                    ? `${summary.join(', ')}.`
                                    : 'No paste or time away was reported, and no block of text arrived at once.'}
                            </p>
                        )}
                        {tape && (loading || problem || found.gone) && (
                            <p className="iv-replaySummary" role="status">
                                {loading
                                    ? 'Loading it again…'
                                    : problem
                                    ? `${PROBLEMS[problem]} What is shown is the recording as it was last loaded.`
                                    : 'The server no longer holds this recording. What is shown is the copy loaded earlier.'}
                            </p>
                        )}
                    </div>
                    <div className="iv-dialogActions">
                        <button className="iv-button" onClick={load} disabled={loading}>
                            Load again
                        </button>
                        <button className="iv-button" onClick={onClose} autoFocus={!tape}>
                            Close
                        </button>
                    </div>
                </header>

                {!tape && (
                    <div className="iv-dialogBody">
                        <p className="iv-dialogNote" role="status">
                            {loading
                                ? 'Loading the recording…'
                                : problem
                                ? PROBLEMS[problem]
                                : found?.dropped
                                ? 'The recording of this interview was dropped to make room for others. It starts ' +
                                  'again when somebody next opens the room.'
                                : 'Nothing has been recorded for this interview yet. A recording is kept only in the ' +
                                  'server’s memory, so it is also gone if the server has restarted.'}
                        </p>
                    </div>
                )}

                {tape && (
                    <>
                        <div className="iv-dialogBody">
                            <div className="iv-replayCode" ref={codeRef} />
                            {list}
                        </div>

                        <footer className="iv-dialogFoot is-replay">
                            <div className="iv-replayControls">
                                <button className="iv-button is-primary" onClick={togglePlaying} autoFocus>
                                    {playing ? 'Pause' : atEnd ? 'Play again' : 'Play'}
                                </button>
                                <label className="iv-field">
                                    <span>Speed</span>
                                    <select value={speed} onChange={(event) => setSpeed(Number(event.target.value))}>
                                        {SPEEDS.map((times) => (
                                            <option key={times} value={times}>
                                                {times}×
                                            </option>
                                        ))}
                                    </select>
                                </label>
                                <span className="iv-replayClock">
                                    {clock(position)} / {clock(tape.length)}
                                    {changedBy && ` · last change by ${changedBy}`}
                                </span>
                            </div>
                            <div className="iv-replayTrack">
                                {/* For the eye only. The same things are in the list, as buttons. */}
                                <div className="iv-replayMarks" aria-hidden="true">
                                    {marks}
                                </div>
                                <input
                                    type="range"
                                    min={0}
                                    max={tape.length}
                                    step={STEP_MS}
                                    value={position}
                                    onChange={(event) => seek(Number(event.target.value))}
                                    aria-label="Position in the recording"
                                    aria-valuetext={`${clock(position)} of ${clock(tape.length)}`}
                                />
                            </div>
                            <p className="iv-replayNote">
                                {recording.restarted &&
                                    'An earlier recording of this interview was dropped to make room, and this one starts after it. '}
                                {recording.full && 'This recording reached its size limit, so the end of it is missing. '}
                                {recording.capped && 'Some of what browsers reported was left out, because there was too much of one kind. '}
                                {cutShort && 'The recording could not be followed to its end, and the code shown stops where it could. '}
                                A paste and time away are what each participant’s browser reported, and a browser that
                                has been tampered with can stay quiet. Away means the page was hidden or was not the
                                window in use, which a video call in another window also is. {BULK_CHARS} characters or more arriving at once
                                are listed whatever the browser says; text sent in smaller pieces is not. A name is what
                                somebody typed on the way in. Quiet stretches are skipped while playing.
                            </p>
                        </footer>
                    </>
                )}
            </div>
        </div>
    );
};

export default Playback;
