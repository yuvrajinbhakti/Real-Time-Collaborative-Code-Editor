import React, { useCallback, useEffect, useReducer, useRef, useState } from 'react';
import toast from 'react-hot-toast';
import { Link, useNavigate } from 'react-router-dom';
import ACTIONS from '../Actions';
import { interviewAddress } from '../api';
import { reportAttention } from '../attention';
import languages from '../languages';
import limits from '../limits';
import { initSocket } from '../socket';
import { keepWarm, runCode } from '../runner';
import { runElsewhere } from '../run-elsewhere';
import runState from '../run-state';
import Client from './Client';
import Editor, { colourFor } from './Editor';
import EndConfirm from './EndConfirm';
import KeepInterview from './KeepInterview';
import ErrorBoundary from './ErrorBoundary';
import Brand from './Brand';
import NotesPanel, { NOTES_PANEL_ID } from './NotesPanel';
import OutputPanel from './OutputPanel';
import Playback from './Playback';
import QuestionPanel from './QuestionPanel';
import QuestionPicker from './QuestionPicker';
import SimpleAIReview from './SimpleAIReview';
import SplitHandle from './SplitHandle';

const { LANGUAGES, starterFor } = languages;
const { REMOTE_RUN_PATIENCE_MS } = runState;

/** How often a host's page asks the server about the interview, which is what
    keeps an hour-long host session alive through an hour-long interview. */
const HOST_KEEPALIVE_MS = 10 * 60 * 1000;

/** How long the server is given to answer a request to join, how long before asking again, and how often. */
const JOIN_PATIENCE_MS = 10 * 1000;
const JOIN_RETRY_MS = 3 * 1000;
const JOIN_TRIES = 5;

/** How the editor stands with the room, in words. See Editor's `onLink`. */
const LINK_WORDS = {
    connecting: 'Connecting…',
    live: 'Connected',
    offline: 'Reconnecting. Typing is paused.',
    failed: 'Not connected',
    gone: 'No longer here',
};

/** The keys that run the code, as this machine's keyboard has them. */
const RUN_KEYS = /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘↵' : 'Ctrl ↵';

/**
 * Whether the window is too narrow for the question, the notes and the review
 * to all be open beside the editor. Where it is, the question gives way to
 * the third of them, until one of the others is closed or a button in the bar
 * brings it back. Not narrower than that again, where the review opens over
 * the page and takes no room from it.
 */
const crowded = () => window.matchMedia('(min-width: 1101px) and (max-width: 1749px)').matches;

/** Whether the room is one column that scrolls, with the output under the code: as the styles have it. */
const oneColumn = () => window.matchMedia('(max-width: 720px)').matches;

/** When an interview was ended, as the page says it. */
const whenOf = (endedAt) => new Date(endedAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });

/**
 * Who is in the room once somebody has joined. The joiner is sent everybody;
 * those already there are sent only the one who came.
 */
const withJoiner = (previous, { clients: present, socketId, username, role }) => {
    if (Array.isArray(present)) return present;
    const joiner = { socketId, username, role: role ?? 'guest' };
    if (!joiner.socketId || !joiner.username) return previous;
    return [...previous.filter((known) => known.socketId !== joiner.socketId), joiner];
};

const InterviewRoom = ({ roomId, name, interview }) => {
    const navigate = useNavigate();
    const codeRef = useRef('');
    const editorApiRef = useRef(null);
    // A ref cannot wake a component up. The socket is opened once the page is
    // drawn, so the editor renders first with nothing to bind to; this is
    // what tells it to try again.
    const [socket, setSocket] = useState(null);
    const [clients, setClients] = useState([]);
    // Everyone who has used this room before, when the server has a store.
    const [recent, setRecent] = useState([]);
    const [language, setLanguage] = useState(interview.language);
    const [run, setRun] = useState(null);
    // This page's own run and anybody else's, kept apart: see run-state.js.
    const [runs, tellRuns] = useReducer(runState.reduce, runState.NOBODY);
    // The same thing as `runs.mine`, known at once: two presses of the key
    // can arrive before the page has been drawn again.
    const runningMineRef = useRef(false);
    const [showReview, setShowReview] = useState(false);
    const [reviewsAsked, setReviewsAsked] = useState(0);
    const [question, setQuestion] = useState(null);
    // That there is a question is known before the question is: the page was
    // told so on its way in, and is told the question on being let in. Until
    // then its place is kept, so the editor is not moved aside when it comes.
    const [questionAwaited, setQuestionAwaited] = useState(Boolean(interview.hasQuestion));
    // Whether it is wanted here, and whether it has given way to what was
    // opened beside it all the same: see `crowded`. Kept apart, so that one
    // somebody hid is not brought back by closing something else.
    const [questionWanted, setQuestionWanted] = useState(true);
    const [questionAside, setQuestionAside] = useState(false);
    const questionShown = questionWanted && !questionAside;
    const showQuestion = useCallback(() => {
        setQuestionWanted(true);
        setQuestionAside(false);
    }, []);
    const [picking, setPicking] = useState(false);
    const [notesShown, setNotesShown] = useState(false);
    const notesToggleRef = useRef(null);
    const [watching, setWatching] = useState(false);
    const playbackToggleRef = useRef(null);
    const pickerToggleRef = useRef(null);
    const reviewToggleRef = useRef(null);
    const [confirmingEnd, setConfirmingEnd] = useState(false);
    const endToggleRef = useRef(null);
    const endedNoticeRef = useRef(null);
    // How tall the output has been dragged, or null while it is as it comes.
    const [outputHeight, setOutputHeight] = useState(null);
    const workRef = useRef(null);
    // The id of the connection this page is in the room on, once the server
    // has said it is. The editor waits for it before asking for the text.
    const [joinedAs, setJoinedAs] = useState(null);
    const [link, setLink] = useState('connecting');
    // The server no longer has this interview: it was restarted without
    // anywhere to keep one, or the interview ran out.
    const [gone, setGone] = useState(false);
    // The server would not, or could not, let this page into the room.
    const [stranded, setStranded] = useState(false);
    // What the editor held when it had to take the server's text instead.
    const [unsent, setUnsent] = useState(null);
    // When the interviewer ended this interview, or null. From then on the
    // code, the language and the question are as they were left: the server
    // refuses a change to any of them, so the page does not offer one.
    const [endedAt, setEndedAt] = useState(interview.endedAt ?? null);
    const [ending, setEnding] = useState(false);

    // For the socket handlers below, which are installed once and would
    // otherwise go on seeing the language the room opened in.
    const languageRef = useRef(language);
    languageRef.current = language;
    const questionRef = useRef(question);
    questionRef.current = question;
    // The question before this one. Changing or removing a question can leave
    // its starter in the editor, and that is still nobody's typing.
    const lastQuestionRef = useRef(null);
    // Whether the question this browser has just asked for should bring its
    // starter with it. Acted on when the server says the question is set, not
    // when it is asked for, so a refusal leaves the code alone.
    const replaceCodeRef = useRef(false);

    const handleCodeChange = useCallback((code) => {
        codeRef.current = code;
    }, []);
    const closePicker = useCallback(() => setPicking(false), []);
    const currentCode = useCallback(() => codeRef.current, []);
    const closeReview = useCallback(() => {
        setShowReview(false);
        setQuestionAside(false);
    }, []);
    // A review that cannot be drawn costs the review, not the room.
    const reviewBroken = useCallback(
        (retry) => (
            <div className="iv-notice is-serious" role="alert">
                <p>The review could not be shown.</p>
                <div className="iv-noticeActions">
                    <button className="iv-button" onClick={retry}>
                        Try again
                    </button>
                    <button className="iv-button" onClick={closeReview}>
                        Close
                    </button>
                </div>
            </div>
        ),
        [closeReview]
    );
    // One toast however many keys are held down.
    const tooLong = useCallback(() => {
        toast.error(`The code cannot be longer than ${limits.MAX_DOCUMENT.toLocaleString()} characters.`, { id: 'too-long' });
    }, []);
    // The panel's own Hide button goes with the panel, so the keyboard is put
    // back on the button that opens it rather than left nowhere.
    const hideNotes = useCallback(() => {
        setNotesShown(false);
        setQuestionAside(false);
        notesToggleRef.current?.focus();
    }, []);
    const closePlayback = useCallback(() => setWatching(false), []);
    const closeEndConfirm = useCallback(() => setConfirmingEnd(false), []);
    // The server refused an edit because the interview has ended, and that
    // can arrive before the message that says when.
    const refusedAsEnded = useCallback(() => setEndedAt((known) => known ?? Date.now()), []);

    useEffect(() => {
        const remoteRunTimers = new Set();
        let joinTimer = null;
        let connection = null;

        try {
            connection = initSocket();
        } catch (error) {
            console.error('Could not open the connection:', error);
            toast.error('Could not connect. Reload the page to try again.');
            return undefined;
        }
        setSocket(connection);

        const lost = (error) => {
            console.error('Socket error:', error);
            toast.error('Lost the connection. Trying again…', { id: 'connection' });
        };
        connection.on('connect_error', lost);
        connection.on('disconnect', (reason) => {
            setJoinedAs(null);
            // The server ended it, so the client will not retry by itself.
            if (reason === 'io server disconnect') connection.connect();
        });
        // A reconnect is a new socket as far as the server's rooms go,
        // so the room is joined again on every one, and the server
        // answers each time. No such interview any more: there is
        // nothing to reconnect to, and trying is stopped. No answer,
        // or one that says it could not look: asked again a few times,
        // and then the page says it is not connected, rather than
        // saying "connecting" for as long as it is left open. A room
        // that is full says so, and is not asked again.
        let tries = 0;
        const enter = () => {
            clearTimeout(joinTimer);
            connection.timeout(JOIN_PATIENCE_MS).emit(ACTIONS.JOIN, { roomId, username: name }, (unanswered, answer) => {
                if (answer?.joined) {
                    tries = 0;
                    setStranded(false);
                } else if (answer?.gone) {
                    setGone(true);
                    connection.disconnect();
                } else if (answer?.full) {
                    // As many people as a room takes are in it already.
                    // Asking again a moment later gets the same answer, so
                    // it is said once, in the server's words, and left.
                    toast.error(answer.reason, { id: 'connection' });
                    setStranded(true);
                } else if (connection.connected) {
                    tries += 1;
                    if (tries > JOIN_TRIES) setStranded(true);
                    else joinTimer = setTimeout(enter, JOIN_RETRY_MS);
                }
            });
        };
        connection.on('connect', enter);
        if (connection.connected) enter();

        connection.on(ACTIONS.JOINED, (joined) => {
            const { username, socketId, language: current, lastRun, question: asked } = joined;
            if (socketId === connection.id) setJoinedAs(socketId);
            else toast.success(`${username} joined`);
            setClients((previous) => withJoiner(previous, joined));
            if (current) setLanguage(current);
            if (lastRun) setRun(lastRun);
            // Present, as a question or as null, only on our own join.
            if (asked !== undefined) {
                setQuestion(asked);
                setQuestionAwaited(false);
            }
            // The same, as a time or as null.
            if (joined.endedAt !== undefined) setEndedAt(joined.endedAt);
        });

        connection.on(ACTIONS.ENDED, ({ endedAt: at, language: left, by, socketId }) => {
            setEndedAt(at ?? null);
            if (LANGUAGES[left]) setLanguage(left);
            if (socketId !== connection.id) toast(at ? `${by} ended the interview` : `${by} reopened the interview`);
        });

        connection.on(ACTIONS.QUESTION, ({ question: next, by, socketId }) => {
            lastQuestionRef.current = questionRef.current;
            setQuestion(next);
            showQuestion();
            if (socketId !== connection.id) {
                toast(next ? `${by} set the question: ${next.title}` : `${by} removed the question`);
            } else if (replaceCodeRef.current) {
                replaceCodeRef.current = false;
                editorApiRef.current?.replaceAll(starterFor(languageRef.current, next));
            }
        });

        connection.on(ACTIONS.DISCONNECTED, ({ socketId, username }) => {
            if (username) toast(`${username} left`);
            setClients((previous) => previous.filter((client) => client.socketId !== socketId));
            // Their program went with their page, and will not report back.
            tellRuns({ type: 'left', socketId, username });
        });

        connection.on(ACTIONS.LANGUAGE, ({ language: next, by }) => {
            setLanguage(next);
            if (by && by !== name) toast(`${by} switched to ${LANGUAGES[next]?.label ?? next}`);
        });

        connection.on(ACTIONS.RUN_STARTED, ({ by, socketId }) => {
            const at = Date.now();
            tellRuns({ type: 'theirs-started', by, socketId, at });
            // By the time it was heard of, not by this clock when the timer
            // fires: a timer can be a moment early.
            const timer = setTimeout(() => {
                remoteRunTimers.delete(timer);
                tellRuns({ type: 'waited', at: at + REMOTE_RUN_PATIENCE_MS });
            }, REMOTE_RUN_PATIENCE_MS);
            remoteRunTimers.add(timer);
        });

        connection.on(ACTIONS.RUN_RESULT, (result) => {
            tellRuns({ type: 'theirs-finished', by: result?.by });
            setRun(result);
        });

        return () => {
            remoteRunTimers.forEach(clearTimeout);
            clearTimeout(joinTimer);
            connection.disconnect();
        };
    }, [roomId, name, showQuestion]);

    // Whoever opened this page as the host goes on being shown the host's
    // buttons. What the server says on joining used to be able to take them
    // away, and did, from a host whose page outlived a restart. Showing them
    // decides nothing: the server asks the cookie each time one is used.
    const me = clients.find((client) => client.socketId === socket?.id);
    const isHost = interview.role === 'host' || me?.role === 'host';
    const standing = gone ? 'gone' : stranded ? 'failed' : link;
    const ended = endedAt !== null;

    // However it ended, the question about ending it is over. And the button
    // that asked it has gone, which leaves the keyboard nowhere: it is put on
    // what says the interview ended.
    const wasEnded = useRef(ended);
    useEffect(() => {
        if (ended === wasEnded.current) return;
        wasEnded.current = ended;
        if (!ended) return;
        setConfirmingEnd(false);
        if (document.activeElement === document.body) endedNoticeRef.current?.focus();
    }, [ended]);

    useEffect(() => {
        if (!isHost) return undefined;
        const timer = setInterval(() => {
            fetch(interviewAddress(roomId)).catch(() => {});
        }, HOST_KEEPALIVE_MS);
        return () => clearInterval(timer);
    }, [isHost, roomId]);

    // Everybody's browser says when its tab is left; the server keeps it only
    // for those who are not the interviewer. The page says so, below.
    useEffect(() => (socket ? reportAttention(socket, roomId) : undefined), [socket, roomId]);

    // Whoever presses Run should not be the one who waits for Python to start,
    // and anybody here might press it.
    useEffect(() => {
        keepWarm(language);
        return () => keepWarm(null);
    }, [language]);

    // Whether the editor holds a starter and nothing anybody typed: this
    // question's, the last one's, or the language's own. Asked when it matters
    // rather than kept, because the answer changes with every keystroke.
    const untouched = () =>
        [question, lastQuestionRef.current, null].some((from) => codeRef.current === starterFor(language, from));

    const changeLanguage = (next) => {
        if (ended || next === language || !LANGUAGES[next]) return;

        // While nobody has typed, the starter follows the language: Python's
        // `#` comment is not much use left in a file of `//` ones. After the
        // first real edit the text is the candidate's and is left alone. Only
        // the person who picked does this, as an ordinary edit, so it merges
        // like any other.
        if (untouched()) {
            editorApiRef.current?.replaceAll(starterFor(next, question));
        }
        setLanguage(next);
        socket?.emit(ACTIONS.LANGUAGE, { roomId, language: next });
    };

    // A new function every render, which is fine: the button takes whatever it
    // is given and the editor's key binding always calls the newest one.
    // Held back by this page's own run and by nobody else's: theirs is in
    // their browser, and takes nothing from this one.
    const handleRun = async () => {
        const chosen = language;
        if (runningMineRef.current) return;

        runningMineRef.current = true;
        tellRuns({ type: 'started' });
        socket?.emit(ACTIONS.RUN_STARTED, { roomId });

        // Here, or at a compiler service for a language no browser compiles.
        const result =
            LANGUAGES[chosen].runsIn === 'service'
                ? await runElsewhere(socket, roomId, chosen, codeRef.current)
                : await runCode(chosen, codeRef.current);
        setRun({ ...result, language: chosen, by: name });
        runningMineRef.current = false;
        tellRuns({ type: 'finished' });
        socket?.emit(ACTIONS.RUN_RESULT, {
            roomId,
            result: {
                language: chosen,
                status: result.status,
                output: result.output,
                truncated: result.truncated,
                durationMs: result.durationMs,
            },
        });
    };

    // On a phone the output is under the code and off the screen, and pressing
    // Run looked like nothing. So whoever pressed it is taken there, and again
    // when the output has come and is taller, unless they have moved on
    // meanwhile. By its foot: its head could come to rest under the bar.
    const ranAt = useRef(null);
    useEffect(() => {
        if (!runs.mine && ranAt.current === null) return;
        const stayed = runs.mine || Math.abs(window.scrollY - ranAt.current) < 8;
        if (stayed && oneColumn()) workRef.current?.querySelector('.iv-output')?.scrollIntoView({ block: 'end' });
        ranAt.current = runs.mine ? window.scrollY : null;
    }, [runs.mine]);

    const chooseQuestion = (choice, replaceCode) => {
        replaceCodeRef.current = replaceCode;
        socket?.emit(ACTIONS.QUESTION, { roomId, question: choice }, (done) => {
            if (done) return;
            replaceCodeRef.current = false;
            toast.error('The question was not changed. Reload the page and try again.');
        });
        setPicking(false);
    };

    // One at a time: the button is there until the room is told, and pressed
    // twice the second is refused for coming too soon after the first.
    const endInterview = (end) => {
        if (!socket || ending) return;
        setEnding(true);
        // Not waited on for ever: an answer lost with the connection would
        // leave the button dead.
        socket.timeout(8000).emit(ACTIONS.ENDED, { roomId, ended: end }, (lost, done) => {
            setEnding(false);
            if (done) return;
            toast.error(`The interview was not ${end ? 'ended' : 'reopened'}. Reload the page and try again.`);
        });
    };

    const copy = async (text, done) => {
        try {
            await navigator.clipboard.writeText(text);
            toast.success(done);
        } catch (error) {
            console.error(error);
            toast.error('Could not copy that');
        }
    };
    const copyInvite = () => copy(`${window.location.origin}/interview/${roomId}`, 'Invite link copied');
    const copyCode = () => copy(codeRef.current, 'Code copied');

    const restoreUnsent = () => {
        editorApiRef.current?.replaceAll(unsent);
        setUnsent(null);
    };

    const downloadCode = () => {
        if (!codeRef.current.trim()) {
            toast.error('No code to download');
            return;
        }
        const link = document.createElement('a');
        const address = URL.createObjectURL(new Blob([codeRef.current], { type: 'text/plain' }));
        link.href = address;
        link.download = `interview-${roomId.slice(0, 8)}.${LANGUAGES[language].extension}`;
        document.body.appendChild(link);
        link.click();
        link.remove();
        URL.revokeObjectURL(address);
    };

    const reviewCode = () => {
        if (!codeRef.current.trim()) {
            toast.error('No code to review');
            return;
        }
        // Only on opening it: asked for again with it open, the question may
        // have been brought back on purpose.
        if (!showReview && notesShown && crowded()) setQuestionAside(true);
        setShowReview(true);
        setReviewsAsked((count) => count + 1);
    };

    // Until the server has said who is here, the one person on their way in:
    // so that what is under the list is not moved down when it fills. Not
    // once the server has said no, which is nobody being here.
    const refused = gone || stranded;
    const arriving = clients.length === 0 && !refused;
    const present = arriving ? [{ socketId: null, username: name, role: interview.role }] : clients;
    const absent = recent.filter((person) => !clients.some((client) => client.username === person.username));
    const recordedNotice = isHost
        ? 'Playback shows how the code was written, what was pasted, and when a candidate left the page. Everybody here is told.'
        : 'The interviewer can replay how the code was written, and sees what was pasted and when this page was left.';
    const running = runState.shownRunning(runs, name);
    // The host, let in and with nobody else here: what there is to do is send the link.
    const waiting = isHost && joinedAs !== null && clients.length === 1 && !ended;
    const inviteButton = (
        <button className={waiting ? 'iv-button is-primary' : 'iv-button'} onClick={copyInvite}>
            Copy invite link
        </button>
    );

    return (
        <div className="iv-room">
            <aside className="iv-side">
                <Brand className="iv-logo" />
                <h3 className="iv-sideHeading">In the room</h3>
                <div className="iv-people">
                    {present.map((client) => (
                        <Client
                            key={client.socketId ?? 'me'}
                            username={client.username}
                            isHost={client.role === 'host'}
                            // Nobody is shown a cursor of their own, and nobody has one before they are in.
                            colour={!client.socketId || client.socketId === joinedAs ? null : colourFor(client.socketId)}
                        />
                    ))}
                </div>
                {/* Said to everybody, always: nobody is recorded without being told. */}
                <p className="iv-recorded">
                    <span className="iv-recordedMark">Recorded</span>
                    <span className="iv-recordedDetail">{recordedNotice}</span>
                </p>
                {/* By the people it adds to, for whoever does the inviting. The
                    line is under the button, which stays where it is when the
                    line goes. */}
                {isHost && (
                    <div className="iv-invite">
                        {inviteButton}
                        {waiting && (
                            <p className="iv-inviteWait">
                                Waiting for your candidate.<span> Send them this link.</span>
                            </p>
                        )}
                    </div>
                )}
                {isHost && <KeepInterview roomId={roomId} kept={interview.kept} />}
                {/* Only rendered when the server persists rooms, and only for
                    people who are not already in the list above. */}
                {absent.length > 0 && (
                    <div className="recentList">
                        <h3>Been here before</h3>
                        {absent.map((person) => (
                            <div className="recentUser" key={person.username}>
                                <span className="recentName">{person.username}</span>
                                <span className="recentWhen">
                                    {person.lastSeen ? new Date(person.lastSeen).toLocaleDateString() : ''}
                                </span>
                            </div>
                        ))}
                    </div>
                )}
                <div className="iv-sideActions">
                    {!isHost && inviteButton}
                    <button className="iv-button" onClick={downloadCode}>
                        Download code
                    </button>
                    {/* The candidate is being assessed on this code. The review
                        is the interviewer's tool, not theirs. */}
                    {isHost && (
                        <button ref={reviewToggleRef} className="iv-button" onClick={reviewCode}>
                            AI review
                        </button>
                    )}
                    {/* Shown by role, enforced by the server, like the question.
                        Once ended, the way back is in the notice that says so. */}
                    {isHost && !ended && (
                        <button
                            ref={endToggleRef}
                            className="iv-button is-danger"
                            onClick={() => setConfirmingEnd(true)}
                            disabled={standing !== 'live' || ending}
                        >
                            End interview
                        </button>
                    )}
                    <button className="iv-button is-quiet" onClick={() => navigate('/')}>
                        Leave
                    </button>
                </div>
            </aside>

            <main className="iv-main">
                <div className="iv-bar">
                    <label className="iv-field">
                        <span>Language</span>
                        {/* Not while apart from the room: it would change here and nowhere else. */}
                        <select
                            value={language}
                            disabled={standing !== 'live' || ended}
                            onChange={(event) => changeLanguage(event.target.value)}
                        >
                            {Object.entries(LANGUAGES).map(([id, { label }]) => (
                                <option key={id} value={id}>
                                    {label}
                                </option>
                            ))}
                        </select>
                    </label>
                    <button
                        className="iv-button is-primary"
                        onClick={handleRun}
                        disabled={runs.mine}
                        title="Run (Ctrl/Cmd + Enter)"
                        aria-keyshortcuts="Control+Enter Meta+Enter"
                        data-keys={runs.mine ? undefined : RUN_KEYS}
                    >
                        {runs.mine ? 'Running…' : 'Run'}
                    </button>
                    {/* Always there, so a change in it is read out. */}
                    <span className={`iv-standing is-${standing}`} role="status">
                        {LINK_WORDS[standing]}
                    </span>
                    <div className="iv-barEnd">
                        {question && !questionShown && (
                            <button className="iv-button" onClick={showQuestion}>
                                Show question
                            </button>
                        )}
                        {/* Shown by role, enforced by the server: it asks the
                            cookie, whatever this page believes. */}
                        {isHost && (
                            <button ref={pickerToggleRef} className="iv-button" onClick={() => setPicking(true)} disabled={ended}>
                                {question || questionAwaited ? 'Change question' : 'Choose a question'}
                            </button>
                        )}
                        {isHost && (
                            <button ref={playbackToggleRef} className="iv-button" onClick={() => setWatching(true)}>
                                Playback
                            </button>
                        )}
                        {isHost && (
                            <button
                                ref={notesToggleRef}
                                className="iv-button"
                                aria-expanded={notesShown}
                                aria-controls={NOTES_PANEL_ID}
                                onClick={() => {
                                    setQuestionAside(!notesShown && showReview && crowded());
                                    setNotesShown(!notesShown);
                                }}
                            >
                                Notes
                            </button>
                        )}
                    </div>
                </div>
                {/* The same sentence as in the sidebar, for a screen too narrow
                    to have room for it there. Somebody whose name is remembered
                    never sees the way in, so this is where they are told. */}
                <p className="iv-recordedStrip">{recordedNotice}</p>
                {(standing === 'gone' || standing === 'failed') && (
                    <div className="iv-notice is-serious" role="alert">
                        <p>
                            {standing === 'gone'
                                ? 'This interview is no longer on the server, so it cannot be carried on here. The code as this page last had it is still below.'
                                : 'The room could not be reached. The code as this page last had it is still below; reloading will show what the room has.'}
                        </p>
                        <div className="iv-noticeActions">
                            <button className="iv-button" onClick={copyCode}>
                                Copy the code
                            </button>
                            {standing === 'gone' ? (
                                <Link className="iv-link" to="/">
                                    Start a new interview
                                </Link>
                            ) : (
                                <button className="iv-button" onClick={() => window.location.reload()}>
                                    Reload
                                </button>
                            )}
                        </div>
                    </div>
                )}
                {ended && standing !== 'gone' && (
                    <div ref={endedNoticeRef} className="iv-notice iv-ended" role="status" tabIndex={-1}>
                        <p>
                            {isHost ? 'You ended this interview' : 'The interviewer ended this interview'} on{' '}
                            {whenOf(endedAt)}. The code, the language and the question can no longer be changed.
                            {isHost && ' Your notes, the playback and the AI review still work.'}
                        </p>
                        {isHost && (
                            <div className="iv-noticeActions">
                                <button className="iv-button" onClick={() => endInterview(false)} disabled={standing !== 'live' || ending}>
                                    Reopen interview
                                </button>
                            </div>
                        )}
                    </div>
                )}
                {unsent !== null && (
                    <div className="iv-notice" role="alert">
                        <p>
                            {ended
                                ? 'The interview ended before something typed here reached the room, so the editor now shows the room’s code. Your version from before is kept.'
                                : 'The editor was out of step with the room and now shows the room’s code. Something typed here may not have reached it: your version from before is kept.'}
                        </p>
                        <div className="iv-noticeActions">
                            <button className="iv-button" onClick={() => copy(unsent, 'Your version copied')}>
                                Copy my version
                            </button>
                            <button className="iv-button" onClick={restoreUnsent} disabled={standing !== 'live' || ended}>
                                Put my version back
                            </button>
                            <button className="iv-button is-quiet" onClick={() => setUnsent(null)}>
                                Dismiss
                            </button>
                        </div>
                    </div>
                )}
                <div className="iv-body">
                    {question && questionShown && (
                        <QuestionPanel question={question} onHide={() => setQuestionWanted(false)} />
                    )}
                    {!question && questionAwaited && !refused && (
                        <section className="iv-question is-awaited" aria-label="Question" aria-busy="true">
                            <p className="iv-questionWait">The question is on its way.</p>
                        </section>
                    )}
                    <div
                        ref={workRef}
                        className="iv-work"
                        style={outputHeight === null ? undefined : { '--iv-output': `${outputHeight}px` }}
                    >
                        <div className="iv-editor">
                            <Editor
                                socket={socket}
                                roomId={roomId}
                                joinedAs={joinedAs}
                                onLink={setLink}
                                onUnsent={setUnsent}
                                onTooLong={tooLong}
                                language={language}
                                frozen={ended}
                                onEnded={refusedAsEnded}
                                apiRef={editorApiRef}
                                onRun={handleRun}
                                onRecent={setRecent}
                                onCodeChange={handleCodeChange}
                            />
                        </div>
                        <SplitHandle boxRef={workRef} height={outputHeight} onResize={setOutputHeight} />
                        <OutputPanel run={run} running={running} language={language} />
                    </div>
                    {/* Not in a guest's page at all, shown or hidden. */}
                    {isHost && (
                        <NotesPanel
                            roomId={roomId}
                            shown={notesShown}
                            question={question?.title}
                            language={LANGUAGES[language].label}
                            onHide={hideNotes}
                        />
                    )}
                </div>
            </main>

            {picking && (
                <QuestionPicker
                    roomId={roomId}
                    current={question}
                    isUntouched={untouched}
                    onChoose={chooseQuestion}
                    onClose={closePicker}
                    returnFocusTo={pickerToggleRef}
                />
            )}

            {confirmingEnd && !ended && (
                <EndConfirm
                    able={standing === 'live'}
                    onEnd={() => {
                        setConfirmingEnd(false);
                        endInterview(true);
                    }}
                    onClose={closeEndConfirm}
                    returnFocusTo={endToggleRef}
                />
            )}

            {/* Asked again by the server when it opens: the recording is the host's alone. */}
            {isHost && watching && <Playback roomId={roomId} language={language} onClose={closePlayback} returnFocusTo={playbackToggleRef} />}

            {showReview && (
                <div className="aiResultsWrap">
                    <ErrorBoundary fallback={reviewBroken}>
                        <SimpleAIReview
                            roomId={roomId}
                            getCode={currentCode}
                            language={language}
                            asked={reviewsAsked}
                            onClose={closeReview}
                            returnFocusTo={reviewToggleRef}
                        />
                    </ErrorBoundary>
                </div>
            )}
        </div>
    );
};

export default InterviewRoom;
