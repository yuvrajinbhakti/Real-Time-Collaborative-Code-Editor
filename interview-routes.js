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
const session = require('./session');
const vault = require('./vault');
const kept = require('./kept-interviews');
const otRooms = require('./ot-rooms');
const otStore = require('./ot-store');
const keptRecordings = require('./kept-recordings');
const collabSocket = require('./collab-socket');
const { callerKey } = require('./address-key');

/*
 * Per caller where the server knows who is calling (`trust proxy`, set in
 * server.js from TRUST_PROXY), and otherwise ceilings on the whole site: with
 * a proxy in front and nothing trusted, every visitor has the proxy's address.
 * They are set with that second case in mind: high enough that real use does
 * not reach them, low enough that a loop cannot fill the interview map. How
 * many an hour that is, is `interviews.CREATED_AN_HOUR`, where the size of
 * the map is worked out from it.
 *
 * A caller is an address, or for IPv6 the /64 it is in: see `address-key.js`.
 */

const creating = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: interviews.CREATED_AN_HOUR,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: callerKey,
  message: { message: 'Too many interviews created. Try again later.' },
});

const perMinute = () =>
  rateLimit({
    windowMs: 60 * 1000,
    max: 600,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: callerKey,
    message: { message: 'Too many requests. Try again shortly.' },
  });

// Two of them, so that a page being read a lot cannot stop notes being saved.
// Notes are saved as they are typed, a second or so after the typing stops.
const reading = perMinute();
const writing = perMinute();

const NO_INTERVIEW = 'This interview does not exist or has expired.';
const NOT_NOTES = 'Those are not notes this can keep.';
const NOTES_ARE_PRIVATE = 'Only the interviewer has notes.';
const NOT_FROM_HERE = 'That request did not come from this site.';
const SIGN_IN_FIRST = 'Sign in first.';
const NOT_CARRIED = 'This interview is on your account, but its code could not be copied there yet. Try again.';
const ACCOUNT_IS_FULL =
  'This account is keeping as many interviews as it can. Delete some, or sign out to start one that is not kept.';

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
 * @typedef {object} Host  the host of an interview, as far as a route needs to know
 * @property {{id: string, email: string}|null} account   who, for an interview kept on an account
 * @property {string|Buffer} sealWith     what the host's notes are sealed under
 * @property {(string|Buffer)[]} openWith   what may open the ones already there
 */

/**
 * The host this request comes from, or null if it does not come from the
 * interview's host.
 *
 * For an interview kept on an account, that is whoever is signed in to it,
 * and the notes are sealed under this server's key. For one nobody keeps, it
 * is the browser holding the secret the interview was created with, and that
 * secret is what seals. Either way the cookie that says so is sent again
 * with a new expiry, so the browser's copy lapses an hour after the last use
 * rather than an hour after it was set, the same rule the server applies to
 * its own record.
 *
 * @returns {Promise<Host|null>}
 */
async function hostOf(req, res, roomId) {
  const ownerId = await interviews.ownerOf(roomId);
  if (ownerId) {
    const account = await session.account(req, res);
    return account?.id === ownerId ? { account, sealWith: vault.current, openWith: vault.all } : null;
  }
  const secret = hostCookie.read(req.headers.cookie, roomId);
  if (!(await interviews.isHost(roomId, secret))) return null;
  res.cookie(hostCookie.name(roomId), secret, hostCookie.options());
  return { account: null, sealWith: secret, openWith: [secret] };
}

/**
 * The host, for a route that only the host of an interview that exists may
 * use. Otherwise the refusal has been sent and this returns null.
 *
 * @returns {Promise<Host|null>}
 */
async function hostOnly(req, res, refusal, roomId = req.params.roomId) {
  if (!(await interviews.find(roomId))) {
    res.status(404).json({ message: NO_INTERVIEW });
    return null;
  }
  const host = await hostOf(req, res, roomId);
  if (!host) res.status(403).json({ message: refusal });
  return host;
}

/*
 * Deleting an interview happens in three places, in the order that leaves
 * nothing behind if it stops part of the way.
 *
 * First Redis, which may hold the interview as it was before it had an
 * owner: `unstore`. Nothing has been written there since, so deleting it
 * changes nothing anybody can see, and if it fails the deletion stops with
 * everything in place and can be asked for again. Done last, a failure would
 * leave a copy that outlives the interview, and that a restart would find
 * and take for an interview nobody keeps.
 *
 * Then the database, which is the caller's to do. Then this process:
 * `forgetHere`.
 */

/** Delete what Redis holds of an interview. Throws when it could not be asked to. */
async function unstore(roomId) {
  await Promise.all([interviews.unstore(roomId), otStore.forget(roomId)]);
}

/** Who else is told when an interview is let go of: see `onForget`. */
const forgetting = new Set();

/**
 * Have `also` called with the id of each interview this process lets go of.
 * For a module that holds something of an interview and that this one does
 * not load, the AI reviews being the case: `review-routes.js` loads this.
 */
function onForget(also) {
  forgetting.add(also);
}

/**
 * Let go of an interview the database has stopped keeping, whoever is in it.
 * Nothing is awaited: from the first line it is no interview, and nothing
 * the people being put out of it do on their way is written anywhere.
 */
function forgetHere(roomId) {
  interviews.forget(roomId);
  collabSocket.evict(roomId);
  otRooms.drop(roomId);
  recording.forget(roomId);
  for (const also of forgetting) {
    // One that fails is not a reason for the rest to keep what they hold.
    try {
      also(roomId);
    } catch (error) {
      console.warn('[interviews] something of a deleted interview was not let go of:', error.message);
    }
  }
}

/** The notes in a sealed record, opened with whichever of the host's keys fits, or null. */
function openNotes(sealed, host, roomId) {
  for (const key of host.openWith) {
    const opened = notes.open(sealed, key, roomId);
    if (opened) return opened;
  }
  return null;
}

/** The account a request is signed in to, or null after refusing it. */
async function signedIn(req, res) {
  const account = await session.account(req, res);
  if (!account) res.status(401).json({ message: SIGN_IN_FIRST });
  return account;
}

function attach(app) {
  /*
   * The interviews the account that is asking keeps. Which account is the
   * cookie's to say: there is nothing in the request that names one.
   */
  app.get('/api/interviews', reading, async (req, res) => {
    try {
      const account = await signedIn(req, res);
      if (!account) return;
      const mine = await kept.list(account.id);
      res.json({
        interviews: mine.map(({ question, ...rest }) => ({
          ...rest,
          // Checked on the way out as it is on the way in: a question since
          // removed from the bank is no question.
          question: questions.resolve(questions.choice(question))?.title ?? null,
        })),
        keptForDays: kept.KEEP_DAYS,
      });
    } catch (error) {
      console.error('[interviews] listing failed:', error.message);
      res.status(500).json({ message: 'Could not load your interviews.' });
    }
  });

  app.post('/api/interviews', creating, async (req, res) => {
    try {
      // Only this site's own page creates one. Another site's request used
      // to be given an interview nobody keeps, which looked harmless and was
      // a way to fill the space interviews are held in, and use up a
      // visitor's allowance, from a page they only happened to open.
      if (!hostCookie.fromThisSite(req.headers)) {
        res.status(403).json({ message: NOT_FROM_HERE });
        return;
      }
      // Somebody signed in keeps what they create.
      const account = await session.account(req, res);
      const interview = await interviews.create(Date.now(), { ownerId: account?.id ?? null });
      if (!interview) {
        res.status(503).json({ message: 'Cannot create an interview right now.' });
        return;
      }
      if (interview.full) {
        res.status(409).json({ message: ACCOUNT_IS_FULL });
        return;
      }
      // The secret leaves in the cookie and nowhere else. A copy in the body
      // would be a copy in the page, which is what HttpOnly is there to avoid.
      // One kept on an account has no secret: the account is its host.
      if (interview.hostSecret) res.cookie(hostCookie.name(interview.roomId), interview.hostSecret, hostCookie.options());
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

      const host = await hostOf(req, res, roomId);
      // Whether it is kept is told to everybody: it is how the page knows to
      // offer its owner, arriving signed out, the way back in.
      //
      // Whether there is a question, and not the question: that is told on
      // joining the room, which everybody in it is shown and the recording
      // notes, and here it would be told to whoever opened the link and went
      // away again. That there is one is enough for the room to be drawn
      // with the place for it. Drawn without, the question arrived a moment
      // later and pushed the editor a third of the way across the page.
      res.json({
        ...interview,
        role: host ? 'host' : 'guest',
        kept: Boolean(await interviews.ownerOf(roomId)),
        hasQuestion: (await interviews.questionOf(roomId)) !== null,
      });
    } catch (error) {
      console.error('[interviews] lookup failed:', error.message);
      res.status(500).json({ message: 'Could not load the interview.' });
    }
  });

  /*
   * Keep an interview on the account that is signed in. For the host of one
   * nobody keeps yet, who has both things to show for it: the browser secret
   * that makes them its host, and a session. From here on the account is the
   * host and the secret is nothing.
   */
  app.post('/api/interviews/:roomId/keep', writing, async (req, res) => {
    try {
      const { roomId } = req.params;
      if (!hostCookie.fromThisSite(req.headers)) {
        res.status(403).json({ message: NOT_FROM_HERE });
        return;
      }
      const host = await hostOnly(req, res, 'Only the interviewer can keep an interview.');
      if (!host) return;
      if (!host.account) {
        const account = await signedIn(req, res);
        if (!account) return;

        // The notes are sealed under the browser's secret, which this is the
        // last request to be shown. Opened with it and sealed again under the
        // server's key, or they would be kept and never read.
        const reseal = (sealed) => {
          if (sealed === null) return null;
          const written = openNotes(sealed, host, roomId);
          return written ? notes.seal(written, vault.current, roomId) : undefined;
        };
        const outcome = await interviews.keep(roomId, account.id, reseal);
        if (outcome === 'unreadable') {
          res.status(500).json({ message: 'The notes on this interview could not be read, so it was not kept.' });
          return;
        }
        if (outcome !== 'kept') {
          res.status(409).json({ message: outcome === 'full' ? ACCOUNT_IS_FULL : 'This interview cannot be kept.' });
          return;
        }
        hostCookie.clear(res, roomId);
      }

      // Theirs, now or already. The code and the recording follow it to the
      // database: an open room is written from here, and one that is not
      // open is carried over by being read. Done for one that was theirs
      // already as well, so that asking again is how a failure here is put
      // right, and "kept" is not said of an interview whose code is still
      // only where it lapses in a week.
      const open = otRooms.resave(roomId);
      const carried = open ? await open : await otStore.load(roomId).then(() => true);
      if (!carried) {
        res.status(500).json({ message: NOT_CARRIED });
        return;
      }
      await keptRecordings.save(roomId);
      res.status(204).end();
    } catch (error) {
      console.error('[interviews] keeping failed:', error.message);
      res.status(500).json({ message: 'Could not keep the interview.' });
    }
  });

  /*
   * Delete an interview from the account that keeps it: the record, the
   * notes, the code and the recording, here and wherever else this server
   * wrote them. Whoever is in it is put out of it. It used to wait until the
   * room was empty, and anybody with the link could then keep it from being
   * deleted by staying in it.
   */
  app.delete('/api/interviews/:roomId', writing, async (req, res) => {
    try {
      const { roomId } = req.params;
      if (!hostCookie.fromThisSite(req.headers)) {
        res.status(403).json({ message: NOT_FROM_HERE });
        return;
      }
      const account = await signedIn(req, res);
      if (!account) return;
      // Somebody else's is answered as one that is not there.
      if ((await interviews.ownerOf(roomId)) !== account.id) {
        res.status(404).json({ message: NO_INTERVIEW });
        return;
      }
      await unstore(roomId);
      if (!(await kept.remove(roomId, account.id))) {
        res.status(404).json({ message: NO_INTERVIEW });
        return;
      }
      forgetHere(roomId);
      res.status(204).end();
    } catch (error) {
      console.error('[interviews] deleting failed:', error.message);
      res.status(500).json({ message: 'Could not delete the interview.' });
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

      await keptRecordings.restore(req.params.roomId);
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
      const host = await hostOnly(req, res, NOTES_ARE_PRIVATE);
      if (!host) return;
      res.setHeader('Cache-Control', 'no-store');

      const sealed = await interviews.sealedNotesOf(roomId);
      const opened = sealed ? openNotes(sealed, host, roomId) : notes.EMPTY;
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
      const host = await hostOnly(req, res, NOTES_ARE_PRIVATE);
      if (!host) return;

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
      const keepFor = (whose) =>
        interviews.keepSealedNotes(
          roomId,
          notes.isEmpty(written) ? null : notes.seal(written, whose.sealWith, roomId),
          whose.account?.id ?? null
        );
      let saved;
      try {
        saved = await keepFor(host);
      } catch (error) {
        if (error.code !== interviews.HOST_CHANGED) throw error;
        // Kept on an account between this request being asked whose it was
        // and now. What sealed the notes then opens nothing any more, so who
        // the host is is asked again, and they are sealed for that one.
        hostCookie.clear(res, roomId);
        const hostNow = await hostOf(req, res, roomId);
        if (!hostNow) {
          res.status(403).json({ message: NOTES_ARE_PRIVATE });
          return;
        }
        saved = await keepFor(hostNow);
      }
      // What is passed is sealed or null, so a refusal can only mean this.
      if (!saved) {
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

module.exports = { attach, readsOwnBody, hostOnly, unstore, forgetHere, onForget };
