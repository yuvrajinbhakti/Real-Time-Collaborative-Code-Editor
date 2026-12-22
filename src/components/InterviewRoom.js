import React, { useCallback, useEffect, useRef, useState } from 'react';
import toast from 'react-hot-toast';
import { useNavigate } from 'react-router-dom';
import ACTIONS from '../Actions';
import languages from '../languages';
import { initSocket } from '../socket';
import { keepWarm, runCode } from '../runner';
import Client from './Client';
import Editor from './Editor';
import OutputPanel from './OutputPanel';
import SimpleAIReview from './SimpleAIReview';

const { LANGUAGES } = languages;

/** How often a host's page asks the server about the interview, which is what
    keeps an hour-long host session alive through an hour-long interview. */
const HOST_KEEPALIVE_MS = 10 * 60 * 1000;

/** If somebody else's run never reports back, stop saying they are running. */
const REMOTE_RUN_PATIENCE_MS = 70 * 1000;

const InterviewRoom = ({ roomId, name, interview }) => {
    const navigate = useNavigate();
    const socketRef = useRef(null);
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

    const handleCodeChange = useCallback((code) => {
        codeRef.current = code;
    }, []);

    useEffect(() => {
        let created = null;
        let remoteRunTimer = null;

        const init = async () => {
            try {
                const connection = await initSocket();
                // Held locally as well as on the ref, because this function is
                // async: under StrictMode the effect runs twice and its cleanup
                // can fire before the ref has been assigned, leaving a live
                // socket that nothing ever disconnects.
                created = connection;
                socketRef.current = connection;
                setSocket(connection);

                const lost = (error) => {
                    console.error('Socket error:', error);
                    toast.error('Lost the connection. Trying again…', { id: 'connection' });
                };
                connection.on('connect_error', lost);
                connection.on('disconnect', (reason) => {
                    // The server ended it, so the client will not retry by itself.
                    if (reason === 'io server disconnect') connection.connect();
                });
                // A reconnect is a new socket as far as the server's rooms go.
                connection.on('connect', () => connection.emit(ACTIONS.JOIN, { roomId, username: name }));
                if (connection.connected) connection.emit(ACTIONS.JOIN, { roomId, username: name });

                connection.on(ACTIONS.JOINED, ({ clients: present, username, language: current, lastRun }) => {
                    if (username !== name) toast.success(`${username} joined`);
                    setClients(present);
                    if (current) setLanguage(current);
                    if (lastRun) setRun(lastRun);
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
            created?.disconnect();
        };
    }, [roomId, name]);

    const me = clients.find((client) => client.socketId === socket?.id);
    const isHost = (me?.role ?? interview.role) === 'host';

    useEffect(() => {
        if (!isHost) return undefined;
        const timer = setInterval(() => {
            fetch(`/api/interviews/${encodeURIComponent(roomId)}`).catch(() => {});
        }, HOST_KEEPALIVE_MS);
        return () => clearInterval(timer);
    }, [isHost, roomId]);

    // Whoever presses Run should not be the one who waits for Python to start,
    // and anybody here might press it.
    useEffect(() => {
        keepWarm(language);
        return () => keepWarm(null);
    }, [language]);

    const changeLanguage = (next) => {
        if (next === language || !LANGUAGES[next]) return;

        // While nobody has typed, the starter follows the language: Python's
        // `#` comment is not much use left in a file of `//` ones. After the
        // first real edit the text is the candidate's and is left alone. Only
        // the person who picked does this, as an ordinary edit, so it merges
        // like any other.
        if (codeRef.current === LANGUAGES[language].starter) {
            editorApiRef.current?.replaceAll(LANGUAGES[next].starter);
        }
        setLanguage(next);
        socketRef.current?.emit(ACTIONS.LANGUAGE, { roomId, language: next });
    };

    // A new function every render, which is fine: the button takes whatever it
    // is given and the editor's key binding always calls the newest one.
    const handleRun = async () => {
        const chosen = language;
        if (running || !LANGUAGES[chosen].runnable) return;

        setRunning({ by: name });
        socketRef.current?.emit(ACTIONS.RUN_STARTED, { roomId });

        const result = await runCode(chosen, codeRef.current);
        setRun({ ...result, language: chosen, by: name });
        setRunning(null);
        socketRef.current?.emit(ACTIONS.RUN_RESULT, {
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

    const copyInvite = async () => {
        try {
            await navigator.clipboard.writeText(`${window.location.origin}/interview/${roomId}`);
            toast.success('Invite link copied');
        } catch (error) {
            console.error(error);
            toast.error('Could not copy the link');
        }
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
                        <button className="iv-button" onClick={reviewCode}>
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
                        <select value={language} onChange={(event) => changeLanguage(event.target.value)}>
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
                </div>
                <div className="iv-editor">
                    <Editor
                        socket={socket}
                        socketRef={socketRef}
                        roomId={roomId}
                        language={language}
                        apiRef={editorApiRef}
                        onRun={handleRun}
                        onRecent={setRecent}
                        onCodeChange={handleCodeChange}
                    />
                </div>
                <OutputPanel run={run} running={running} language={language} />
            </main>

            {showReview && (
                <div className="aiResultsWrap">
                    <SimpleAIReview
                        roomId={roomId}
                        currentCode={codeRef.current}
                        language={language}
                        onClose={() => setShowReview(false)}
                    />
                </div>
            )}
        </div>
    );
};

export default InterviewRoom;
