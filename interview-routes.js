/**
 * Creating an interview and asking about one, over HTTP.
 *
 * In its own module for the reason `collab-socket.js` gives: there are two
 * servers, and anything written into one of them is missing from the other
 * until somebody notices.
 */

const express = require('express');
const rateLimit = require('express-rate-limit');
const interviews = require('./interviews');
const hostCookie = require('./host-cookie');
const questions = require('./questions');
const notes = require('./notes');
const recording = require('./recording');

/*
 * Per caller where the server knows who is calling (`trust proxy`, set in
 * server.js from TRUST_PROXY), and otherwise ceilings on the whole site: with
 * a proxy in front and nothing trusted, every visitor has the proxy's address.
 * They are set with that second case in mind: high enough that real use does
 * not reach them, low enough that a loop cannot fill the interview map.
 */
const creating = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: 'Too many interviews created. Try again later.' },
});

const perMinute = () =>
  rateLimit({
    windowMs: 60 * 1000,
    max: 600,
    standardHeaders: true,
    legacyHeaders: false,
    message: { message: 'Too many requests. Try again shortly.' },
  });

// Two of them, so that a page being read a lot cannot stop notes being saved.
// Notes are saved as they are typed, a second or so after the typing stops.
const reading = perMinute();
const writing = perMinute();

const NO_INTERVIEW = 'This interview does not exist or has expired.';
const NOT_NOTES = 'Those are not notes this can keep.';
const NOTES_ARE_PRIVATE = 'Only the interviewer has notes.';

const NOTES_ROUTE = '/api/interviews/:roomId/notes';
// As Express matches NOTES_ROUTE: in any case, with or without a slash at the
// end. It was case-sensitive, and `/API/interviews/…/notes` reached the same
// route with its body already read by the reader this is here to keep out.
const NOTES_PATH = /^\/api\/interviews\/[^/]+\/notes\/?$/i;

/**
 * Whether this is a request whose body this module reads for itself.
 *
 * `server.js` parses every JSON body before any route sees it. For notes that
 * is the wrong order and the wrong reader: the body would be parsed, up to a
 * megabyte of it, before anybody had asked who sent it, and a body that does
 * not parse would go to Express's own error handler, which logs the error,
 * and the error quotes what it could not read. So the server asks this first
 * and leaves these alone.
 */
const readsOwnBody = (req) => req.method === 'PUT' && NOTES_PATH.test(req.path);

const notesBody = express.json({ limit: '64kb' });

/** The request's body, or the status to refuse it with. Says nothing about why. */
function readNotes(req, res) {
  return new Promise((resolve) => {
    notesBody(req, res, (error) => resolve(error ? { refused: error.status === 413 ? 413 : 400 } : { body: req.body }));
  });
}

/**
 * The host secret this request carries, or null if it does not come from the
 * interview's host.
 *
 * When it does, the cookie is sent again with a new expiry, so the browser's
 * copy lapses an hour after the last use rather than an hour after creation,
 * the same rule the server applies to its own record.
 */
async function hostSecret(req, res, roomId) {
  const secret = hostCookie.read(req.headers.cookie, roomId);
  if (!(await interviews.isHost(roomId, secret))) return null;
  res.cookie(hostCookie.name(roomId), secret, hostCookie.options());
  return secret;
}

/**
 * The host secret, for a route that only the host of an interview that exists
 * may use. Otherwise the refusal has been sent and this returns null.
 */
async function hostOnly(req, res, refusal, roomId = req.params.roomId) {
  if (!(await interviews.find(roomId))) {
    res.status(404).json({ message: NO_INTERVIEW });
    return null;
  }
  const secret = await hostSecret(req, res, roomId);
  if (!secret) res.status(403).json({ message: refusal });
  return secret;
}

function attach(app) {
  app.post('/api/interviews', creating, async (req, res) => {
    try {
      const interview = await interviews.create();
      if (!interview) {
        res.status(503).json({ message: 'Cannot create an interview right now.' });
        return;
      }
      // The secret leaves in the cookie and nowhere else. A copy in the body
      // would be a copy in the page, which is what HttpOnly is there to avoid.
      res.cookie(hostCookie.name(interview.roomId), interview.hostSecret, hostCookie.options());
      res.status(201).json({ roomId: interview.roomId });
    } catch (error) {
      console.error('[interviews] create failed:', error.message);
      res.status(500).json({ message: 'Could not create the interview.' });
    }
  });

  app.get('/api/interviews/:roomId', reading, async (req, res) => {
    try {
      const { roomId } = req.params;
      const interview = await interviews.find(roomId);
      if (!interview) {
        res.status(404).json({ message: 'This interview does not exist or has expired.' });
        return;
      }

      const host = await hostSecret(req, res, roomId);
      res.json({ ...interview, role: host ? 'host' : 'guest' });
    } catch (error) {
      console.error('[interviews] lookup failed:', error.message);
      res.status(500).json({ message: 'Could not load the interview.' });
    }
  });

  // The bank, for whoever is choosing from it. A candidate is sent the one
  // question that was chosen, over the socket, and cannot ask for the rest.
  app.get('/api/interviews/:roomId/questions', reading, async (req, res) => {
    try {
      if (!(await hostOnly(req, res, 'Only the interviewer can see the questions.'))) return;
      res.setHeader('Cache-Control', 'no-store');
      res.json({ questions: questions.list() });
    } catch (error) {
      console.error('[interviews] questions failed:', error.message);
      res.status(500).json({ message: 'Could not load the questions.' });
    }
  });

  /*
   * How the code was written, for the interviewer to watch back. The whole
   * recording in one reply, so each interview may ask for it only so often;
   * that is counted after asking who it is, so that somebody who is not the
   * host cannot use up the host's turn.
   */
  app.get('/api/interviews/:roomId/recording', reading, async (req, res) => {
    try {
      if (!(await hostOnly(req, res, 'Only the interviewer can watch the recording.'))) return;
      res.setHeader('Cache-Control', 'no-store');

      const { recording: recorded, dropped, tooSoon } = recording.read(req.params.roomId);
      if (tooSoon) {
        res.status(429).json({ message: 'The recording was only just read. Try again in a moment.' });
        return;
      }
      res.json({ recording: recorded, dropped });
    } catch (error) {
      console.error('[interviews] reading the recording failed:', error.message);
      res.status(500).json({ message: 'Could not load the recording.' });
    }
  });

  /*
   * The interviewer's notes. Over HTTP and never over the socket: the socket
   * is the room, and these are the one thing in an interview that is not the
   * room's. Whatever goes wrong here, what is logged is that it went wrong and
   * never what was written.
   */
  app.get(NOTES_ROUTE, reading, async (req, res) => {
    try {
      const { roomId } = req.params;
      const secret = await hostOnly(req, res, NOTES_ARE_PRIVATE);
      if (!secret) return;
      res.setHeader('Cache-Control', 'no-store');

      const sealed = await interviews.sealedNotesOf(roomId);
      const opened = sealed ? notes.open(sealed, secret, roomId) : notes.EMPTY;
      if (!opened) {
        // Something is kept and it does not open. Saying "no notes" would
        // invite the next keystroke to be saved over whatever it is.
        res.status(500).json({ message: 'Could not load the notes.' });
        return;
      }
      res.json({ notes: opened });
    } catch (error) {
      console.error('[interviews] reading notes failed:', error.message);
      res.status(500).json({ message: 'Could not load the notes.' });
    }
  });

  // Who is asking comes first, and only then is anything they sent read.
  app.put(NOTES_ROUTE, writing, async (req, res) => {
    try {
      const { roomId } = req.params;
      // SameSite=Strict keeps the cookie off another site's requests; this
      // refuses one that arrived with it anyway.
      if (!hostCookie.fromThisSite(req.headers)) {
        res.status(403).json({ message: NOTES_ARE_PRIVATE });
        return;
      }
      const secret = await hostOnly(req, res, NOTES_ARE_PRIVATE);
      if (!secret) return;

      // Said outright, because the alternative is quiet and destructive: a
      // body nothing reads looks the same as empty notes, and empty notes are
      // a request to keep none.
      if (!req.is('application/json')) {
        res.status(415).json({ message: NOT_NOTES });
        return;
      }
      const { body, refused } = await readNotes(req, res);
      const written = refused ? null : notes.clean(body);
      if (!written) {
        res.status(refused ?? 400).json({ message: NOT_NOTES });
        return;
      }
      const sealed = notes.isEmpty(written) ? null : notes.seal(written, secret, roomId);
      // What is passed is sealed or null, so a refusal can only mean this.
      if (!(await interviews.keepSealedNotes(roomId, sealed))) {
        res.status(404).json({ message: NO_INTERVIEW });
        return;
      }
      res.setHeader('Cache-Control', 'no-store');
      res.status(204).end();
    } catch (error) {
      console.error('[interviews] saving notes failed:', error.message);
      res.status(500).json({ message: 'Could not save the notes.' });
    }
  });
}

module.exports = { attach, readsOwnBody, hostOnly };
