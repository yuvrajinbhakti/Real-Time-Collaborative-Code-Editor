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

const crypto = require('node:crypto');
const ACTIONS = require('./src/Actions');
const { said } = require('./log-line');
const otRooms = require('./ot-rooms');
const interviews = require('./interviews');
const compilerService = require('./compiler-service');
const recording = require('./recording');
const hostCookie = require('./host-cookie');
const session = require('./session');
const keptRecordings = require('./kept-recordings');
const metrics = require('./services/metrics');
const { starterFor, startersFor } = require('./src/languages');
const { MAX_ROOM_ID, MAX_NAME, MAX_RUN_OUTPUT, RUN_STATUSES, MAX_ROOM_PEOPLE, MAX_DOCUMENT } = require('./src/limits');

/** The least time between two messages of one kind from one socket, for the kinds a person sends by hand. */
const EVENT_GAP_MS = 250;
const BY_HAND = { burst: 1, everyMs: EVENT_GAP_MS };

/** The most characters one paste report may claim. Nothing is done with the number but show it. */
const MAX_PASTE_REPORT = 10 * 1000 * 1000;

/** What a socket is told when it sends something for a room it has not joined. */
const NOT_IN_ROOM = { reason: 'join the room first', code: 'not-in-room' };

/** And when it sends more than anybody at a keyboard could. */
const TOO_FAST = { reason: 'too many requests; slow down', code: 'too-fast' };

/** And when it sends an edit for an interview its host has ended. */
const HAS_ENDED = { reason: 'the interview has ended', code: 'ended' };

/** What a browser is answered when it asks to join a room that has as many in it as one takes. */
const ROOM_IS_FULL = { full: true, reason: `This interview already has ${MAX_ROOM_PEOPLE} people in it, which is as many as one takes.` };

/**
 * A number for one connection, that no other connection has or will have.
 *
 * It used to be a count from one, begun again by every process. A recording
 * that is kept on an account outlasts the process that began it, so after a
 * restart the first person in was connection 1 again, in a recording that
 * already had a connection 1 who was somebody else: one leaving the room
 * ended the other's time away from the page. Drawn at random, and from above
 * any number a count ever reached, so one never meets another, in this
 * recording or in one made before this was changed.
 */
const newConnection = () => crypto.randomInt(2 ** 32, 2 ** 48);

/**
 * How much of each thing one socket may do: so many at once, and one more
 * every so many milliseconds after.
 *
 * None of these had a limit. Joining and asking for the text each cost a
 * look in the store; an edit costs a rebase against the room's history and a
 * message to everybody in it; a cursor costs the message. The figures are
 * several times what the editor does at its busiest, which sends one edit at
 * a time and waits for the answer, so nobody typing meets them. The rest are
 * things done by hand, one at a time.
 */
const RATES = {
    join: { burst: 30, everyMs: 1000 },
    text: { burst: 10, everyMs: 2000 },
    edit: { burst: 300, everyMs: 1000 / 60 },
    cursor: { burst: 120, everyMs: 1000 / 60 },
    language: BY_HAND,
    question: BY_HAND,
    end: BY_HAND,
    runStarted: BY_HAND,
    runResult: BY_HAND,
    // Each is a compiler started on somebody else's machine, and takes seconds
    // to answer: a person presses Run, reads, and presses it again.
    runElsewhere: { burst: 3, everyMs: 4000 },
    paste: BY_HAND,
};

/** A position in a document, or a revision of one, as a client may state it. */
const isCount = (value) => Number.isSafeInteger(value) && value >= 0;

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
    const failed = (error) => console.error(`[socket] ${event} failed:`, said(error));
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
/** Every Socket.IO server this has been attached to. One, outside the tests. */
const servers = new Set();

/**
 * Put everybody out of a room, for an interview that has been deleted. Each
 * browser connects again, asks to join, and is told there is no such
 * interview, which is how its page comes to say so.
 */
function evict(roomId) {
    for (const io of servers) io.in(roomId).disconnectSockets(true);
}

/**
 * @param {import('socket.io').Server} io
 * @param {object} [options]
 * @param {{ run: Function }} [options.runner] what runs the languages a browser cannot: see
 *   compiler-service.js. A server that is not given one sends no code anywhere.
 * @param {(socket: import('socket.io').Socket) => string|null} [options.callerOf] the address a
 *   socket's runs are counted against, or null when that is nobody's to say.
 */
function attach(io, { runner = compilerService.switchedOff(), callerOf = () => null } = {}) {
    servers.add(io);
    // Per-instance rather than module-level: the map is this server's view of
    // who is connected, and a second `io` would need its own.
    const userSocketMap = {};

    /**
     * Whether this socket has joined this room, and is still connected.
     *
     * Asked of the server's own note of who it let in, and not of Socket.IO's
     * list of rooms, which is what every check here used to read. That list
     * has every socket in a room named after itself, so a socket that gave its
     * own id as the room was in it without joining anything, and could set a
     * language or open a document for a room that is nobody's.
     */
    const inRoom = (socket, roomId) => socket.connected && socket.data.joined?.has(roomId) === true;

    /**
     * The same, for something that may be sent straight after joining.
     *
     * Joining looks the interview up, which takes a moment, and a client that
     * sends "join" and "send me the text" one after the other is in the right:
     * so this waits for a join that is under way before it answers.
     */
    async function nowInRoom(socket, roomId) {
        await socket.data.joining?.get(roomId);
        return inRoom(socket, roomId);
    }

    /**
     * Who an event in a room's recording is from: the name this socket gave,
     * and a number that is this connection's alone. The name is for reading.
     * The number is what tells two connections apart when they gave the same
     * name, which anybody can.
     */
    const from = (socket) => ({
        by: userSocketMap[socket.id],
        who: (socket.data.connection ??= newConnection()),
    });

    /**
     * Whether this socket is the interview's host: signed in to the account
     * that keeps it, or, for one nobody keeps, the browser that created it.
     *
     * Decided from the cookies the browser sent when the socket connected, and
     * never from anything in a message: a role a client can state is a role a
     * client can claim. Both cookies are SameSite=Strict, so another site
     * cannot cause them to be sent; the Origin check is the same rule enforced
     * here as well, for the browser that does not apply it.
     *
     * Asked again each time it matters, and of the database for an account:
     * signing out, or an hour away, ends it on a socket that is still open.
     */
    async function isHost(socket, roomId) {
        const { headers } = socket.handshake;
        if (!hostCookie.fromThisSite(headers)) return false;
        const ownerId = await interviews.ownerOf(roomId);
        if (ownerId) return (await session.accountOfHandshake(headers))?.id === ownerId;
        return interviews.isHost(roomId, hostCookie.read(headers.cookie, roomId));
    }

    /** Whether this socket still has some of its allowance for this kind of thing, which is then one less. */
    function allowed(socket, kind) {
        const { burst, everyMs } = RATES[kind];
        const now = Date.now();
        const bucket = ((socket.data.rates ??= {})[kind] ??= { left: burst, at: now });
        bucket.left = Math.min(burst, bucket.left + (now - bucket.at) / everyMs);
        bucket.at = now;
        if (bucket.left < 1) return false;
        bucket.left -= 1;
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
     * Tried both when the socket joins and when it is handed the room's text,
     * because the first person into a room joins before there is a recording
     * to put anything in: handing out the text is what starts one. Asking for
     * the text again, after an edit was refused, is not arriving twice.
     */
    function noteArrival(socket, roomId) {
        if (socket.data.recorded?.has(roomId)) return;
        if (recording.note(roomId, { kind: 'joined', ...from(socket) })) {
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
            // forgotten a while after it empties, and an interviewer who picked Python
            // and stepped out would come back to JavaScript's starter under
            // Python's colours.
            const [language, question, mayRecord] = await Promise.all([
                interviews.languageOf(roomId),
                interviews.questionOf(roomId),
                // An interview that is kept has its recording brought back
                // before the room opens, so that it is carried on and not
                // begun again over the one that was kept. Where there is no
                // room to hold it, the room goes unrecorded this time: one
                // begun now would be saved over the one that is kept.
                keptRecordings.restore(roomId),
            ]);
            const starter = starterFor(language, question);
            // Awaited because a cold room is read back from the store first.
            // Only this path awaits; operations stay synchronous so nothing can
            // interleave in the ordering.
            const opened = await otRooms.join(roomId, socket.id, userSocketMap[socket.id], starter);
            // Gone while the room was being read back, or the interview was
            // deleted. Its `disconnecting` ran before the room knew of it, so
            // nothing else will let go of it.
            if (!inRoom(socket, roomId) || interviews.isGone(roomId)) {
                otRooms.leave(roomId, socket.id);
                if (interviews.isGone(roomId)) {
                    // The read that was under way put the room back. And this
                    // socket may have been let in a moment too late to be
                    // put out with the others.
                    otRooms.drop(roomId);
                    socket.disconnect(true);
                }
                return;
            }
            // Before anything else can run, so the recording starts from
            // exactly the text this socket is about to be sent.
            if (mayRecord) {
                recording.resume(roomId, opened);
                recording.expect(roomId, startersFor(question));
            }
            noteArrival(socket, roomId);
            socket.emit(ACTIONS.INIT, opened);
        } catch (error) {
            console.error(`[ot] ${what} failed:`, said(error));
            socket.emit(ACTIONS.OT_ERROR, { reason: 'could not open the room' });
        }
    }

    io.on('connection', (socket) => {
        /*
         * The way into a room, and the only one: everything else here is
         * refused from a socket that has not been through it.
         *
         * A room is an interview somebody created. This used to let a socket
         * into any name it gave, and keep a record for each, so a few thousand
         * made-up names filled the space the real ones are kept in and nobody
         * could create an interview. It also answers the browser that asked,
         * which is how a page left open across a restart finds out its
         * interview is not there any more, instead of typing into a room
         * nobody else will ever be shown.
         */
        async function join(roomId, username, answer) {
            const interview = await interviews.find(roomId);
            if (!interview) {
                answer({ gone: true });
                return;
            }
            const { language } = interview;
            const [host, lastRun, question] = await Promise.all([
                isHost(socket, roomId),
                interviews.lastRunOf(roomId),
                interviews.questionOf(roomId),
            ]);
            // Awaits happened; the socket may have gone in the meantime.
            if (!socket.connected) return;
            // So may the interview. Everybody in it was put out, and this
            // socket was not in it yet to be.
            if (interviews.isGone(roomId)) {
                answer({ gone: true });
                return;
            }
            // A room takes so many and no more: see MAX_ROOM_PEOPLE. Counted
            // here, with nothing awaited before the socket is let in, so two
            // arriving at once are not both the last one. Somebody already in,
            // asking again, is not one more.
            const present = io.sockets.adapter.rooms.get(roomId);
            if (present && !present.has(socket.id) && present.size >= MAX_ROOM_PEOPLE) {
                answer(ROOM_IS_FULL);
                return;
            }

            // All at once and with nothing awaited between, so there is no
            // moment when the socket is half in: named but not counted, or in
            // the room but not yet known to be its host.
            userSocketMap[socket.id] = username;
            socket.join(roomId);
            // Kept on the socket, so they go when the socket does.
            if (host) (socket.data.hosting ??= new Set()).add(roomId);
            (socket.data.joined ??= new Set()).add(roomId);
            noteArrival(socket, roomId);

            // No document here. It is sent in reply to SYNC instead, because the
            // component that renders it mounts after the socket connects — sending
            // it on JOIN as well meant every client initialised twice, and the
            // second initialisation replaced the document while the collaborative
            // binding was already attached, which reported the replacement as an
            // edit and wiped the room.

            // Who has arrived, said the way each person in the list is: the
            // role is read back off the socket, as it is for them.
            const role = socket.data.hosting?.has(roomId) ? 'host' : 'guest';
            const arrived = { username, socketId: socket.id, role, language };
            // Only the joiner needs the rest: everybody else was here, and
            // has the list. They used to be sent all of it again each time,
            // so a room filling up sent every name to every person once for
            // each arrival, and somebody joining over and over had the server
            // write the whole room to the whole room as fast as they could ask.
            // Whether it has ended is read now, and not when the interview
            // was looked up: awaits happened, and it may have ended in one.
            socket.emit(ACTIONS.JOINED, {
                ...arrived,
                clients: getAllConnectedClients(roomId),
                lastRun,
                question,
                endedAt: interviews.endedAt(roomId),
            });
            socket.to(roomId).emit(ACTIONS.JOINED, arrived);
            answer({ joined: true });
        }

        listen(socket, ACTIONS.JOIN, ({ roomId, username }, answer) => {
            const wellFormed =
                typeof roomId === 'string' && roomId.length > 0 && roomId.length <= MAX_ROOM_ID &&
                typeof username === 'string' && username.length > 0 && username.length <= MAX_NAME;
            if (!wellFormed) {
                answer({ refused: true });
                return undefined;
            }
            // The browser asks again in a few seconds, by which time it may.
            if (!allowed(socket, 'join')) {
                answer({ failed: true });
                return undefined;
            }

            // Could not be looked up, which is not the same as not being
            // there: the browser is told, so that it asks again instead of
            // waiting on an answer that is not coming.
            const underWay = join(roomId, username, answer).catch((error) => {
                console.error('[socket] joining failed:', said(error));
                answer({ failed: true });
            });
            // Kept while it is under way, and no longer, for `nowInRoom` to wait on.
            const joining = (socket.data.joining ??= new Map());
            joining.set(roomId, underWay);
            underWay.then(() => {
                if (joining.get(roomId) === underWay) joining.delete(roomId);
            });
            return underWay;
        });

        listen(socket, ACTIONS.LANGUAGE, async ({ roomId, language }) => {
            if (!inRoom(socket, roomId) || !allowed(socket, 'language')) return;
            if (!(await interviews.setLanguage(roomId, language))) return;
            recording.note(roomId, { kind: 'language', ...from(socket), language });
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
                inRoom(socket, roomId) &&
                allowed(socket, 'question') &&
                (await isHost(socket, roomId)) &&
                (await interviews.setQuestion(roomId, question));
            // Whoever asked is told either way, so the interviewer is not left
            // looking at a question that did not change.
            answer(Boolean(set));
            if (!set) return;
            recording.note(roomId, { kind: 'question', ...from(socket), title: set.question?.title ?? null });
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
         * Ending an interview, and reopening one: the host's alone, and
         * asked of the cookie each time, like the question. Whether it is
         * ended is a yes or a no and nothing else. From then on the room is
         * as it was left: an edit is refused below, and a language or a
         * question by `interviews` itself.
         */
        listen(socket, ACTIONS.ENDED, async ({ roomId, ended }, answer) => {
            const set =
                inRoom(socket, roomId) &&
                typeof ended === 'boolean' &&
                allowed(socket, 'end') &&
                (await isHost(socket, roomId)) &&
                (await interviews.setEnded(roomId, ended));
            answer(Boolean(set));
            // Ended already, or open already: nobody has anything to be told.
            if (!set || !set.changed) return;
            recording.note(roomId, { kind: ended ? 'ended' : 'reopened', ...from(socket) });
            io.to(roomId).emit(ACTIONS.ENDED, {
                endedAt: set.endedAt,
                // A page that picked a language as it ended, and was not
                // answered, shows the one it picked until it is told.
                language: set.language,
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
         *
         * A language with no compiler in the browser is the third message:
         * see below.
         */
        listen(socket, ACTIONS.RUN_STARTED, ({ roomId }) => {
            if (!inRoom(socket, roomId) || !allowed(socket, 'runStarted')) return;
            socket.in(roomId).emit(ACTIONS.RUN_STARTED, { by: userSocketMap[socket.id], socketId: socket.id });
        });

        listen(socket, ACTIONS.RUN_RESULT, async ({ roomId, result }) => {
            if (!inRoom(socket, roomId)) return;
            const run = cleanRun(result);
            if (!run || !allowed(socket, 'runResult')) return;

            const shown = { ...run, by: userSocketMap[socket.id], at: Date.now() };
            recording.note(roomId, { kind: 'run', ...from(socket), status: run.status });
            socket.in(roomId).emit(ACTIONS.RUN_RESULT, shown);
            await interviews.rememberRun(roomId, shown);
        });

        /*
         * Running a language the browser cannot: Java, C++, Go.
         *
         * Still not executed here. The program is handed to a compiler
         * service and what it printed is handed back to whoever asked, who
         * then tells the room the way a run in their own browser is told.
         *
         * Asked over the socket and not a route, so that who is asking is
         * already known: somebody who was let into this interview, on a
         * connection that is counted. The program is the one in the message
         * and not the room's text as this server holds it, which is a
         * keystroke behind a page that is still typing; what is run is what
         * the person who pressed Run was looking at. It is held to what a
         * room's text may be, so nothing can be run that could not have been
         * typed into the room first.
         *
         * A refusal that is the caller's doing has no words: the page has
         * its own for an answer that is not one.
         */
        listen(socket, ACTIONS.RUN_ELSEWHERE, async ({ roomId, language, code }, answer) => {
            // Waited for, if a join is under way: a page that has just come
            // back sends its join and a run one after the other.
            const askable =
                (await nowInRoom(socket, roomId)) &&
                compilerService.served(language) &&
                typeof code === 'string' &&
                code.length <= MAX_DOCUMENT;
            if (!askable) {
                answer(null);
                return;
            }
            if (!allowed(socket, 'runElsewhere')) {
                answer(compilerService.notRun('Too many runs. Wait a few seconds and run again.'));
                return;
            }
            answer(await runner.run(language, code, callerOf(socket)));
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
            if (!inRoom(socket, roomId) || !Number.isSafeInteger(chars) || chars < 1) return;
            if (!allowed(socket, 'paste')) return;
            recording.note(roomId, { kind: 'paste', ...from(socket), chars: Math.min(chars, MAX_PASTE_REPORT) });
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
            // The interviewer is not the one being watched.
            if (typeof away !== 'boolean' || !inRoom(socket, roomId)) return;
            if (socket.data.hosting?.has(roomId)) return;

            const rooms = (socket.data.attention ??= new Map());
            if (!rooms.has(roomId)) rooms.set(roomId, { away: false, said: false, waiting: null });
            const attention = rooms.get(roomId);
            attention.said = away;
            if (attention.waiting) return;

            const settle = () => {
                attention.waiting = null;
                if (attention.said === attention.away || !inRoom(socket, roomId)) return;
                // Believed only once it is on the record: a report made before
                // there is a recording is one to take again when there is.
                if (!recording.note(roomId, { kind: attention.said ? 'away' : 'back', ...from(socket) })) return;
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
        //
        // Asked from outside the room it is refused, and said to be: the
        // client is waiting for a document and has to be told none is coming.
        // It used to be answered for any room named, in any shape, by anybody,
        // and each one opened was a document kept for good.
        listen(socket, ACTIONS.SYNC, async ({ roomId }) => {
            if (!(await nowInRoom(socket, roomId))) {
                socket.emit(ACTIONS.OT_ERROR, NOT_IN_ROOM);
                return;
            }
            if (!allowed(socket, 'text')) {
                socket.emit(ACTIONS.OT_ERROR, TOO_FAST);
                return;
            }
            await openRoom(socket, roomId, 'sync');
        });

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
         * revision the room has compacted past, a room that is no longer open
         * here, a room that has been opened again since the client was in it
         * (which is what `epoch` says), and anything the client sends that is
         * not a revision this server issued. The fallback is the snapshot
         * path, so the worst outcome is the behaviour that existed before
         * this route.
         */
        listen(socket, ACTIONS.RESYNC, async ({ roomId, revision, epoch }) => {
            if (!(await nowInRoom(socket, roomId))) {
                metrics.recordCatchUp('rejected');
                socket.emit(ACTIONS.OT_ERROR, NOT_IN_ROOM);
                return;
            }
            const result = otRooms.catchUp(roomId, socket.id, revision, epoch);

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
                if (!allowed(socket, 'text')) {
                    socket.emit(ACTIONS.OT_ERROR, TOO_FAST);
                    return;
                }
                await openRoom(socket, roomId, 'resync fallback');
                return;
            }

            metrics.recordCatchUp('caught-up');
            socket.emit(ACTIONS.MISSED, result);
        });

        /*
         * An edit. Taken only from a socket in the room: it used to be taken
         * from any socket that named a room that was open, which is to say
         * that anybody who learnt an interview's address could write into it
         * without ever appearing in it.
         *
         * And only into the room it was written for: `epoch` is what the
         * client was told with the text, and an edit that names another, or
         * none, is refused before it is looked at. The client asks for the
         * text again, as it does after any refusal.
         *
         * And not into an interview that has ended. A page that knows it has
         * does not offer to type, so this is for the edit already on its way
         * when the interview ended, and for whoever is not using the page.
         */
        listen(socket, ACTIONS.OPERATION, ({ roomId, message, epoch }) => {
            let refusal = null;
            if (!inRoom(socket, roomId)) refusal = NOT_IN_ROOM;
            else if (!allowed(socket, 'edit')) refusal = TOO_FAST;
            else if (interviews.endedAt(roomId) !== null) refusal = HAS_ENDED;
            if (refusal) {
                metrics.recordOperation('rejected', 0);
                socket.emit(ACTIONS.OT_ERROR, refusal);
                return;
            }
            const startedAt = process.hrtime.bigint();
            const result = otRooms.operation(roomId, socket.id, message, epoch);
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
                socket.emit(ACTIONS.OT_ERROR, { reason: result.error, ...(result.code && { code: result.code }) });
                return;
            }

            // Broadcast before acknowledging. Acknowledging first lets the author
            // send its next operation against a revision the room has not finished
            // distributing, which silently loses one operation per collision — a
            // bug found in ot-core's own fan-out rather than predicted.
            if (result.broadcast) {
                // In the same turn as the edit, so the recording has them in
                // the order the room does.
                recording.edit(roomId, result.broadcast, from(socket));
                socket.in(roomId).emit(ACTIONS.OPERATION, result.broadcast);
            }
            socket.emit(ACTIONS.ACK, result.ack);
        });

        // Where somebody's cursor is. Kept and passed on, so it is only what a
        // cursor is: two places in the document and the revision they are
        // counted at. Anything else used to be stored and sent to the room as
        // it came.
        listen(socket, ACTIONS.CURSOR, ({ roomId, selection, revision }) => {
            if (!inRoom(socket, roomId) || !allowed(socket, 'cursor')) return;
            if (!isCount(selection?.anchor) || !isCount(selection?.head) || !isCount(revision)) return;

            const cursor = {
                selection: { anchor: selection.anchor, head: selection.head },
                revision,
                username: userSocketMap[socket.id],
            };
            otRooms.cursor(roomId, socket.id, cursor);
            socket.in(roomId).emit(ACTIONS.CURSOR, { socketId: socket.id, ...cursor });
        });

        socket.on('disconnecting', () => {
            // The rooms this socket was let into, not Socket.IO's list: that
            // one has a room in it named after the socket itself.
            (socket.data.joined ?? []).forEach((roomId) => {
                recording.rest(roomId, otRooms.snapshot(roomId));
                if (socket.data.recorded?.has(roomId)) {
                    recording.note(roomId, { kind: 'left', ...from(socket) });
                }
                otRooms.leave(roomId, socket.id);
                keptRecordings
                    .save(roomId)
                    .catch((error) => console.warn('[recording] a recording was not written:', said(error)));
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

module.exports = { attach, evict };
