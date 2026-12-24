import React, { useCallback, useEffect, useRef, useState } from 'react';
import toast from 'react-hot-toast';
import { Link, useNavigate } from 'react-router-dom';
import ACTIONS from '../Actions';
import { interviewAddress } from '../api';
import { reportAttention } from '../attention';
import languages from '../languages';
import limits from '../limits';
import { initSocket } from '../socket';
import { keepWarm, runCode } from '../runner';
import Client from './Client';
import Editor from './Editor';
import KeepInterview from './KeepInterview';
import ErrorBoundary from './ErrorBoundary';
import NotesPanel, { NOTES_PANEL_ID } from './NotesPanel';
import OutputPanel from './OutputPanel';
import Playback from './Playback';
import QuestionPanel from './QuestionPanel';
import QuestionPicker from './QuestionPicker';
import SimpleAIReview from './SimpleAIReview';

const { LANGUAGES, starterFor } = languages;

/** How often a host's page asks the server about the interview, which is what
    keeps an hour-long host session alive through an hour-long interview. */
const HOST_KEEPALIVE_MS = 10 * 60 * 1000;

/** If somebody else's run never reports back, stop saying they are running. */
const REMOTE_RUN_PATIENCE_MS = 70 * 1000;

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
    gone: 'Ended',
};

const InterviewRoom = ({ roomId, name, interview }) => {
    const navigate = useNavigate();
    const codeRef = useRef('');
    const editorApiRef = useRef(null);
    // A ref cannot wake a component up. `initSocket` is awaited, so the editor
    // renders first with nothing to bind to; this is what tells it to try again.
    const [socket, setSocket] = useState(null);
    const [clients, setClients] = useState([]);
    // Everyone who has used this room before, when the server has a store.
    const [recent, setRecent] = useState([]);
    const [language, setLanguage] = useState(interview.language);
    const [run, setRun] = useState(null);
    const [running, setRunning] = useState(null);
    const [showReview, setShowReview] = useState(false);
    const [question, setQuestion] = useState(null);
    const [questionShown, setQuestionShown] = useState(true);
    const [picking, setPicking] = useState(false);
    const [notesShown, setNotesShown] = useState(false);
    const notesToggleRef = useRef(null);
    const [watching, setWatching] = useState(false);
    const playbackToggleRef = useRef(null);
    const pickerToggleRef = useRef(null);
    const reviewToggleRef = useRef(null);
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
    const closeReview = useCallback(() => setShowReview(false), []);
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
        notesToggleRef.current?.focus();
    }, []);
    const closePlayback = useCallback(() => setWatching(false), []);

    useEffect(() => {
        let created = null;
        let remoteRunTimer = null;
        let joinTimer = null;

        const init = async () => {
            try {
                const connection = await initSocket();
                // Held locally as well as on the ref, because this function is
                // async: under StrictMode the effect runs twice and its cleanup
                // can fire before the ref has been assigned, leaving a live
                // socket that nothing ever disconnects.
                created = connection;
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
                // saying "connecting" for as long as it is left open.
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
                        } else if (connection.connected) {
                            tries += 1;
                            if (tries > JOIN_TRIES) setStranded(true);
                            else joinTimer = setTimeout(enter, JOIN_RETRY_MS);
                        }
                    });
                };
                connection.on('connect', enter);
                if (connection.connected) enter();

                connection.on(ACTIONS.JOINED, ({ clients: present, username, socketId, language: current, lastRun, question: asked }) => {
                    if (socketId === connection.id) setJoinedAs(socketId);
                    else toast.success(`${username} joined`);
                    setClients(present);
                    if (current) setLanguage(current);
                    if (lastRun) setRun(lastRun);
                    // Present, as a question or as null, only on our own join.
                    if (asked !== undefined) setQuestion(asked);
                });

                connection.on(ACTIONS.QUESTION, ({ question: next, by, socketId }) => {
                    lastQuestionRef.current = questionRef.current;
                    setQuestion(next);
                    setQuestionShown(true);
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
                });

                connection.on(ACTIONS.LANGUAGE, ({ language: next, by }) => {
                    setLanguage(next);
                    if (by && by !== name) toast(`${by} switched to ${LANGUAGES[next]?.label ?? next}`);
                });

                connection.on(ACTIONS.RUN_STARTED, ({ by }) => {
                    setRunning({ by });
                    clearTimeout(remoteRunTimer);
                    remoteRunTimer = setTimeout(() => setRunning(null), REMOTE_RUN_PATIENCE_MS);
                });

                connection.on(ACTIONS.RUN_RESULT, (result) => {
                    clearTimeout(remoteRunTimer);
                    setRunning(null);
                    setRun(result);
                });
            } catch (error) {
                console.error('Could not open the connection:', error);
                toast.error('Could not connect. Reload the page to try again.');
            }
        };
        init();

        return () => {
            clearTimeout(remoteRunTimer);
            clearTimeout(joinTimer);
            created?.disconnect();
        };
    }, [roomId, name]);

    // Whoever opened this page as the host goes on being shown the host's
    // buttons. What the server says on joining used to be able to take them
    // away, and did, from a host whose page outlived a restart. Showing them
    // decides nothing: the server asks the cookie each time one is used.
    const me = clients.find((client) => client.socketId === socket?.id);
    const isHost = interview.role === 'host' || me?.role === 'host';
    const standing = gone ? 'gone' : stranded ? 'failed' : link;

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
        if (next === language || !LANGUAGES[next]) return;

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
    const handleRun = async () => {
        const chosen = language;
        if (running || !LANGUAGES[chosen].runnable) return;

        setRunning({ by: name });
        socket?.emit(ACTIONS.RUN_STARTED, { roomId });

        const result = await runCode(chosen, codeRef.current);
        setRun({ ...result, language: chosen, by: name });
        setRunning(null);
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

    const chooseQuestion = (choice, replaceCode) => {
        replaceCodeRef.current = replaceCode;
        socket?.emit(ACTIONS.QUESTION, { roomId, question: choice }, (done) => {
            if (done) return;
            replaceCodeRef.current = false;
            toast.error('The question was not changed. Reload the page and try again.');
        });
        setPicking(false);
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
        setShowReview(true);
    };

    const absent = recent.filter((person) => !clients.some((client) => client.username === person.username));
    const recordedNotice = isHost
        ? 'Playback shows how the code was written, what was pasted, and when a candidate left the page. Everybody here is told.'
        : 'The interviewer can replay how the code was written, and sees what was pasted and when this page was left.';
    const runnable = LANGUAGES[language].runnable;

    return (
        <div className="iv-room">
            <aside className="iv-side">
                <img className="iv-logo" src="/code-sync.png" alt="Code sync" />
                <h3 className="iv-sideHeading">In the room</h3>
                <div className="iv-people">
                    {clients.map((client) => (
                        <Client key={client.socketId} username={client.username} isHost={client.role === 'host'} />
                    ))}
                </div>
                {/* Said to everybody, always: nobody is recorded without being told. */}
                <p className="iv-recorded">
                    <span className="iv-recordedMark">Recorded</span>
                    <span className="iv-recordedDetail">{recordedNotice}</span>
                </p>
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
                    <button className="iv-button" onClick={copyInvite}>
                        Copy invite link
                    </button>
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
                            disabled={standing !== 'live'}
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
                        disabled={!runnable || Boolean(running)}
                        title={runnable ? 'Run (Ctrl/Cmd + Enter)' : `${LANGUAGES[language].label} cannot be run here yet`}
                    >
                        {running ? 'Running…' : 'Run'}
                    </button>
                    {/* Always there, so a change in it is read out. */}
                    <span className={`iv-standing is-${standing}`} role="status">
                        {LINK_WORDS[standing]}
                    </span>
                    <div className="iv-barEnd">
                        {question && !questionShown && (
                            <button className="iv-button" onClick={() => setQuestionShown(true)}>
                                Show question
                            </button>
                        )}
                        {/* Shown by role, enforced by the server: it asks the
                            cookie, whatever this page believes. */}
                        {isHost && (
                            <button ref={pickerToggleRef} className="iv-button" onClick={() => setPicking(true)}>
                                {question ? 'Change question' : 'Choose a question'}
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
                                onClick={() => setNotesShown((shown) => !shown)}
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
                {unsent !== null && (
                    <div className="iv-notice" role="alert">
                        <p>
                            The editor was out of step with the room and now shows the room’s code. Something typed
                            here may not have reached it: your version from before is kept.
                        </p>
                        <div className="iv-noticeActions">
                            <button className="iv-button" onClick={() => copy(unsent, 'Your version copied')}>
                                Copy my version
                            </button>
                            <button className="iv-button" onClick={restoreUnsent} disabled={standing !== 'live'}>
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
                        <QuestionPanel question={question} onHide={() => setQuestionShown(false)} />
                    )}
                    <div className="iv-work">
                        <div className="iv-editor">
                            <Editor
                                socket={socket}
                                roomId={roomId}
                                joinedAs={joinedAs}
                                onLink={setLink}
                                onUnsent={setUnsent}
                                onTooLong={tooLong}
                                language={language}
                                apiRef={editorApiRef}
                                onRun={handleRun}
                                onRecent={setRecent}
                                onCodeChange={handleCodeChange}
                            />
                        </div>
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

            {/* Asked again by the server when it opens: the recording is the host's alone. */}
            {isHost && watching && <Playback roomId={roomId} language={language} onClose={closePlayback} returnFocusTo={playbackToggleRef} />}

            {showReview && (
                <div className="aiResultsWrap">
                    <ErrorBoundary fallback={reviewBroken}>
                        <SimpleAIReview
                            roomId={roomId}
                            getCode={currentCode}
                            language={language}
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
