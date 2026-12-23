/**
 * The collaborative editing socket protocol, in one place.
 *
 * `server.js` and `dev-server.js` each used to carry their own copy of this
 * wiring. Keeping two copies of a protocol in step is a thing nobody actually
 * does, and they had drifted three separate ways by the time this was written:
 *
 *   - `ot-resync` existed only in `dev-server.js`, so the catch-up route was
 *     unreachable in production and every reconnect there threw away the work
 *     it had in flight. The chaos harness was pointed at the dev server and
 *     reported a catch-up rate the deployed service could not deliver.
 *   - `getAllConnectedClients` filtered out half-joined sockets in `server.js`
 *     only, so the dev server still drew the nameless avatars that fix removed.
 *   - `dev-server.js` still called `socket.leave()` with no argument, which
 *     joins a room literally named "undefined".
 *
 * Each of those was fixed once, in one file, by someone who had no reason to
 * know the other existed. The duplication was the bug; this module is the fix.
 *
 * What stays outside: HTTP routes, CORS, static files, clustering, Redis and
 * the AI review service. Those legitimately differ between the two servers.
 * Only the protocol lives here, and the protocol is the part that must not.
 */

const ACTIONS = require('./src/Actions');
const otRooms = require('./ot-rooms');
const interviews = require('./interviews');
const recording = require('./recording');
const hostCookie = require('./host-cookie');
const metrics = require('./services/metrics');
const { starterFor, startersFor } = require('./src/languages');
const { MAX_ROOM_ID, MAX_NAME, MAX_RUN_OUTPUT, RUN_STATUSES } = require('./src/limits');

/** The least time between two messages of one kind from one socket, for the kinds a person sends by hand. */
const EVENT_GAP_MS = 250;

/** The most characters one paste report may claim. Nothing is done with the number but show it. */
const MAX_PASTE_REPORT = 10 * 1000 * 1000;

/**
 * Register a handler that cannot take the process down.
 *
 * A client can emit any event with any payload, including none. Every handler
 * here destructures its payload, and destructuring `undefined` throws; thrown
 * from a Socket.IO listener that is an uncaught exception, and from an async
 * one an unhandled rejection. Either ends the process, and with it every room.
 * So the payload is made an object before the handler sees it, and whatever the
 * handler throws is logged and stops there.
 *
 * The handler's second argument answers the client that asked, if it asked for
 * an answer. It is always a function, so a handler can call it without looking.
 *
 * The handler is still called synchronously. `OPERATION` depends on that: the
 * server's job is to put operations in an order, and a deferred call is an
 * invitation to interleave two of them.
 */
const unanswered = () => {};

function listen(socket, event, handler) {
    const failed = (error) => console.error(`[socket] ${event} failed:`, error?.message);
    socket.on(event, (payload, answer) => {
        const fields = payload !== null && typeof payload === 'object' ? payload : {};
        try {
            const pending = handler(fields, typeof answer === 'function' ? answer : unanswered);
            if (typeof pending?.catch === 'function') pending.catch(failed);
        } catch (error) {
            failed(error);
        }
    });
}

/**
 * A run result as it will be shown to the room, or null if it is not one.
 *
 * Only the fields listed are passed on, each checked for type, so a client
 * cannot put anything into another client's panel but text of a bounded size.
 * Who ran it is not among them: that comes from the server's own record.
 */
function cleanRun(result) {
    if (result === null || typeof result !== 'object') return null;
    const { language, status, output, durationMs } = result;
    if (!interviews.isLanguage(language)) return null;
    if (!RUN_STATUSES.includes(status)) return null;
    if (typeof output !== 'string') return null;
    return {
        language,
        status,
        output: output.slice(0, MAX_RUN_OUTPUT),
        truncated: result.truncated === true || output.length > MAX_RUN_OUTPUT,
        durationMs: Number.isFinite(durationMs) ? Math.min(Math.max(Math.round(durationMs), 0), 600000) : 0,
    };
}

/**
 * Wire an `io` instance for collaborative editing.
 *
 * Metrics are recorded unconditionally. Every function in `services/metrics` is
 * inert until `init()` has been called, so the dev server — which never calls
 * it — pays nothing and behaves exactly as it did before.
 */
function attach(io) {
    // Per-instance rather than module-level: the map is this server's view of
    // who is connected, and a second `io` would need its own.
    const userSocketMap = {};
    let connections = 0;

    /**
     * Who an event in a room's recording is from: the name this socket gave,
     * and a number that is this connection's alone. The name is for reading.
     * The number is what tells two connections apart when they gave the same
     * name, which anybody can.
     *
     * The name is given only for a socket that is in the room. An edit is
     * taken from one that is not: a browser that reconnects sends what it was
     * holding before it has joined again, and turning that away would lose it.
     * But a socket outside the room has shown nobody in it a name, so its
     * edits go on the record as nobody's.
     */
    const from = (socket, roomId) => ({
        by: socket.rooms.has(roomId) ? userSocketMap[socket.id] : undefined,
        who: (socket.data.connection ??= ++connections),
    });

    /**
     * Whether this socket's browser created the interview.
     *
     * Decided from the cookie the browser sent when the socket connected, and
     * never from anything in a message: a role a client can state is a role a
     * client can claim. The cookie is SameSite=Strict, so another site cannot
     * cause it to be sent; the Origin check is the same rule enforced here as
     * well, for the browser that does not apply it.
     */
    async function isHost(socket, roomId) {
        const { headers } = socket.handshake;
        if (!hostCookie.fromThisSite(headers)) return false;
        return interviews.isHost(roomId, hostCookie.read(headers.cookie, roomId));
    }

    /** Whether enough time has passed since this socket's last message of this kind. */
    function spaced(socket, kind) {
        const now = Date.now();
        const last = socket.data[kind] ?? 0;
        if (now - last < EVENT_GAP_MS) return false;
        socket.data[kind] = now;
        return true;
    }

    function getAllConnectedClients(roomId) {
        return Array.from(io.sockets.adapter.rooms.get(roomId) || [])
            .map((socketId) => ({
                socketId,
                username: userSocketMap[socketId],
                role: io.sockets.sockets.get(socketId)?.data.hosting?.has(roomId) ? 'host' : 'guest',
            }))
            // A socket in the room with no username has either not finished joining
            // or is in the middle of leaving — `disconnecting` clears the name while
            // the socket is still a member. Either way it is not a person to draw,
            // and drawing it is permanent: the client list is only ever pruned by a
            // DISCONNECTED event, and one has already been sent for a socket in that
            // state. That is where the nameless avatars came from.
            .filter((client) => Boolean(client.username));
    }

    /**
     * Put this socket's arrival in the recording, once.
     *
     * Tried both when the socket has joined and when it is handed the room's
     * text, and kept by whichever comes second. It takes both: joining is
     * where the name comes from, and handing out the text is what starts a
     * recording. A browser sends the two in either order, and asks for the
     * text again after a bad reconnect, which is not arriving twice.
     */
    function noteArrival(socket, roomId) {
        if (!socket.data.joined?.has(roomId) || socket.data.recorded?.has(roomId)) return;
        if (recording.note(roomId, { kind: 'joined', ...from(socket, roomId) })) {
            (socket.data.recorded ??= new Set()).add(roomId);
        }
    }

    /** Send this socket the room as it stands, or tell it that could not be done. */
    async function openRoom(socket, roomId, what) {
        // Caught here rather than left to `listen`, because the client is
        // waiting for a document and has to be told when none is coming.
        try {
            // A room with nothing saved opens with the starter for the question
            // and language the interview is in. Without a store a room is
            // forgotten when it empties, and an interviewer who picked Python
            // and stepped out would come back to JavaScript's starter under
            // Python's colours.
            const [language, question] = await Promise.all([
                interviews.languageOf(roomId),
                interviews.questionOf(roomId),
            ]);
            const starter = starterFor(language, question);
            // Awaited because a cold room is read back from the store first.
            // Only this path awaits; operations stay synchronous so nothing can
            // interleave in the ordering.
            const opened = await otRooms.join(roomId, socket.id, userSocketMap[socket.id], starter);
            // Before anything else can run, so the recording starts from
            // exactly the text this socket is about to be sent.
            recording.resume(roomId, opened);
            recording.expect(roomId, startersFor(question));
            noteArrival(socket, roomId);
            socket.emit(ACTIONS.INIT, opened);
        } catch (error) {
            console.error(`[ot] ${what} failed:`, error.message);
            socket.emit(ACTIONS.OT_ERROR, { reason: 'could not open the room' });
        }
    }

    io.on('connection', (socket) => {
        console.log('🚀 Socket connected:', socket.id);

        listen(socket, ACTIONS.JOIN, async ({ roomId, username }) => {
            if (typeof roomId !== 'string' || roomId.length === 0 || roomId.length > MAX_ROOM_ID) return;
            if (typeof username !== 'string' || username.length === 0 || username.length > MAX_NAME) return;

            // Before the first await, so a SYNC that arrives while the role is
            // being looked up still finds a name to record.
            userSocketMap[socket.id] = username;
            socket.join(roomId);

            const [host, language, lastRun, question] = await Promise.all([
                isHost(socket, roomId),
                interviews.languageOf(roomId),
                interviews.lastRunOf(roomId),
                interviews.questionOf(roomId),
            ]);
            // An await happened; the socket may have gone in the meantime.
            if (!socket.rooms.has(roomId)) return;
            // Kept on the socket, so it goes when the socket does.
            if (host) (socket.data.hosting ??= new Set()).add(roomId);
            (socket.data.joined ??= new Set()).add(roomId);
            noteArrival(socket, roomId);

            // No document here. It is sent in reply to SYNC instead, because the
            // component that renders it mounts after the socket connects — sending
            // it on JOIN as well meant every client initialised twice, and the
            // second initialisation replaced the document while the collaborative
            // binding was already attached, which reported the replacement as an
            // edit and wiped the room.

            const joined = { clients: getAllConnectedClients(roomId), username, socketId: socket.id, language };
            // Only the joiner needs these. Everybody else was here.
            socket.emit(ACTIONS.JOINED, { ...joined, lastRun, question });
            socket.to(roomId).emit(ACTIONS.JOINED, joined);
        });

        listen(socket, ACTIONS.LANGUAGE, async ({ roomId, language }) => {
            if (!socket.rooms.has(roomId) || !spaced(socket, 'languageAt')) return;
            if (!(await interviews.setLanguage(roomId, language))) return;
            recording.note(roomId, { kind: 'language', ...from(socket, roomId), language });
            io.to(roomId).emit(ACTIONS.LANGUAGE, { language, by: userSocketMap[socket.id] });
        });

        /*
         * The one thing here only the host may do. Asked of the cookie again
         * rather than remembered from joining, because the hour it is good for
         * may have run out since; and never taken from the message, where
         * anybody could say it. The question itself is either the id of one
         * in the bank or text of a bounded size, and `setQuestion` refuses
         * anything else.
         */
        listen(socket, ACTIONS.QUESTION, async ({ roomId, question }, answer) => {
            const set =
                socket.rooms.has(roomId) &&
                spaced(socket, 'questionAt') &&
                (await isHost(socket, roomId)) &&
                (await interviews.setQuestion(roomId, question));
            // Whoever asked is told either way, so the interviewer is not left
            // looking at a question that did not change.
            answer(Boolean(set));
            if (!set) return;
            recording.note(roomId, { kind: 'question', ...from(socket, roomId), title: set.question?.title ?? null });
            // Before anybody is told, so the starter that follows is known for one.
            recording.expect(roomId, startersFor(set.question));
            // What was just set, not what the room holds by now: read again
            // after the save, it could be somebody else's and go out under
            // this name.
            io.to(roomId).emit(ACTIONS.QUESTION, {
                question: set.question,
                by: userSocketMap[socket.id],
                socketId: socket.id,
            });
        });

        /*
         * Running code.
         *
         * Nothing is executed here. A participant's code runs in that
         * participant's own browser, in a sandbox, when they press Run; these
         * two messages only tell the rest of the room that it happened and what
         * it printed. The server's part is to make sure what it passes on is
         * text of a bounded size, from somebody actually in the room, at a rate
         * a person could produce.
         */
        listen(socket, ACTIONS.RUN_STARTED, ({ roomId }) => {
            if (!socket.rooms.has(roomId) || !spaced(socket, 'runStartedAt')) return;
            socket.in(roomId).emit(ACTIONS.RUN_STARTED, { by: userSocketMap[socket.id] });
        });

        listen(socket, ACTIONS.RUN_RESULT, async ({ roomId, result }) => {
            if (!socket.rooms.has(roomId)) return;
            const run = cleanRun(result);
            if (!run || !spaced(socket, 'runResultAt')) return;

            const shown = { ...run, by: userSocketMap[socket.id], at: Date.now() };
            recording.note(roomId, { kind: 'run', ...from(socket, roomId), status: run.status });
            socket.in(roomId).emit(ACTIONS.RUN_RESULT, shown);
            await interviews.rememberRun(roomId, shown);
        });

        /*
         * What a browser says about itself, for the recording.
         *
         * Both are taken at the browser's word and are worth exactly that:
         * see recording.js. What is checked is what can be: that whoever
         * says it is in the room, that it is the shape it should be, and
         * that it comes no faster than a person could cause it. When it
         * happened is the server's clock, never the message's.
         */
        listen(socket, ACTIONS.PASTE, ({ roomId, chars }) => {
            if (!socket.rooms.has(roomId) || !Number.isSafeInteger(chars) || chars < 1) return;
            if (!spaced(socket, 'pasteAt')) return;
            recording.note(roomId, { kind: 'paste', ...from(socket, roomId), chars: Math.min(chars, MAX_PASTE_REPORT) });
        });

        /*
         * Away or back is a state, not an occurrence, so a report that comes
         * too soon after the last is not dropped the way a paste is: dropped,
         * the server would go on believing the opposite of the truth until
         * the next change, and somebody back at their desk would be away for
         * the rest of the interview. It is held instead, and when the gap is
         * up whatever was said last is what is recorded, if it is a change.
         */
        listen(socket, ACTIONS.ATTENTION, ({ roomId, away }) => {
            // Not until joining has finished, because that is when it is known
            // who is hosting, and the interviewer is not the one being watched.
            if (typeof away !== 'boolean' || !socket.data.joined?.has(roomId)) return;
            if (socket.data.hosting?.has(roomId)) return;

            const rooms = (socket.data.attention ??= new Map());
            if (!rooms.has(roomId)) rooms.set(roomId, { away: false, said: false, waiting: null });
            const attention = rooms.get(roomId);
            attention.said = away;
            if (attention.waiting) return;

            const settle = () => {
                attention.waiting = null;
                if (attention.said === attention.away || !socket.rooms.has(roomId)) return;
                // Believed only once it is on the record: a report made before
                // there is a recording is one to take again when there is.
                if (!recording.note(roomId, { kind: attention.said ? 'away' : 'back', ...from(socket, roomId) })) return;
                attention.away = attention.said;
                attention.waiting = setTimeout(settle, EVENT_GAP_MS);
                attention.waiting.unref?.();
            };
            settle();
        });

        // The editor asks for the document when it is ready to receive it.
        // Emitting it on JOIN alone raced the client: the React component that
        // listens for it mounts after the socket connects, so the broadcast
        // could arrive before anything was listening and the editor stayed
        // empty. Asking is not subject to that ordering.
        listen(socket, ACTIONS.SYNC, ({ roomId }) => openRoom(socket, roomId, 'sync'));

        /*
         * A reconnecting client asking what it missed.
         *
         * The cheap way back into a room. SYNC hands over a whole fresh snapshot,
         * which is correct but makes the client drop everything it had in flight
         * when the socket died; this hands back just the operations after the
         * revision it reached, so it can rebase what it was holding and keep it.
         *
         * `catchUp` is synchronous, unlike SYNC: a room that is already open is
         * the only case it answers, and it says `resync` for every other — including a
         * revision the room has compacted past, and anything the client sends that
         * is not a revision this server issued. The fallback is the snapshot path,
         * so the worst outcome is the behaviour that existed before this route.
         */
        listen(socket, ACTIONS.RESYNC, async ({ roomId, revision }) => {
            const result = otRooms.catchUp(roomId, socket.id, revision);

            if (result.error) {
                metrics.recordCatchUp('rejected');
                socket.emit(ACTIONS.OT_ERROR, { reason: result.error });
                return;
            }

            if (result.resync) {
                // Counted before the fallback runs, not after: this client has
                // already lost its unconfirmed work by this point, whether or not
                // re-opening the room succeeds.
                metrics.recordCatchUp('snapshot');
                await openRoom(socket, roomId, 'resync fallback');
                return;
            }

            metrics.recordCatchUp('caught-up');
            socket.emit(ACTIONS.MISSED, { missed: result.missed, revision: result.revision });
        });

        listen(socket, ACTIONS.OPERATION, ({ roomId, message }) => {
            const startedAt = process.hrtime.bigint();
            const result = otRooms.operation(roomId, socket.id, message);
            const seconds = Number(process.hrtime.bigint() - startedAt) / 1e9;

            // Three outcomes worth telling apart: applied, rejected (the client is
            // too far behind to rebase), and a duplicate resend that changed
            // nothing. A rising rejection rate is the signal that the retention
            // window is too small.
            // A refusal comes back in two shapes: `error` when the room is not
            // open here at all, and an acknowledgement of type `error` when it
            // is and would not take the edit. Read as one shape, the second
            // was counted as a duplicate, which is the figure meant to say
            // nothing went wrong.
            const refused = Boolean(result.error) || result.ack?.type === 'error';
            metrics.recordOperation(refused ? 'rejected' : result.broadcast ? 'applied' : 'duplicate', seconds);

            if (result.error) {
                socket.emit(ACTIONS.OT_ERROR, { reason: result.error });
                return;
            }

            // Broadcast before acknowledging. Acknowledging first lets the author
            // send its next operation against a revision the room has not finished
            // distributing, which silently loses one operation per collision — a
            // bug found in ot-core's own fan-out rather than predicted.
            if (result.broadcast) {
                // In the same turn as the edit, so the recording has them in
                // the order the room does.
                recording.edit(roomId, result.broadcast, from(socket, roomId));
                socket.in(roomId).emit(ACTIONS.OPERATION, result.broadcast);
            }
            socket.emit(ACTIONS.ACK, result.ack);
        });

        listen(socket, ACTIONS.CURSOR, ({ roomId, selection, revision }) => {
            const username = userSocketMap[socket.id];
            otRooms.cursor(roomId, socket.id, { selection, revision, username });
            socket.in(roomId).emit(ACTIONS.CURSOR, {
                socketId: socket.id,
                selection,
                revision,
                username,
            });
        });

        socket.on('disconnecting', () => {
            const rooms = [...socket.rooms];
            rooms.forEach((roomId) => {
                // Read before leaving: the last one out takes the room with them.
                recording.rest(roomId, otRooms.snapshot(roomId));
                if (socket.data.recorded?.has(roomId)) {
                    recording.note(roomId, { kind: 'left', ...from(socket, roomId) });
                }
                otRooms.leave(roomId, socket.id);
                socket.in(roomId).emit(ACTIONS.DISCONNECTED, {
                    socketId: socket.id,
                    username: userSocketMap[socket.id],
                });
            });
            delete userSocketMap[socket.id];
            // No `socket.leave()` here. With no argument it leaves a room called
            // "undefined"; disconnecting removes the socket from its rooms anyway,
            // so the call was doing nothing except looking like it did something.
        });
    });
}

module.exports = { attach };
