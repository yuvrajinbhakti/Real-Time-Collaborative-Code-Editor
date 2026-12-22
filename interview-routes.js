/**
 * Creating an interview and asking about one, over HTTP.
 *
 * In its own module for the reason `collab-socket.js` gives: there are two
 * servers, and anything written into one of them is missing from the other
 * until somebody notices.
 */

const rateLimit = require('express-rate-limit');
const interviews = require('./interviews');
const hostCookie = require('./host-cookie');
const questions = require('./questions');

/*
 * Neither server sets `trust proxy`, so behind the host's proxy every visitor
 * has the proxy's address and these are ceilings on the whole site rather than
 * on one caller. They are set with that in mind: high enough that real use
 * does not reach them, low enough that a loop cannot fill the interview map.
 */
const creating = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: 'Too many interviews created. Try again later.' },
});

const reading = rateLimit({
  windowMs: 60 * 1000,
  max: 600,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: 'Too many requests. Try again shortly.' },
});

/**
 * Whether this request comes from the interview's host.
 *
 * When it does, the cookie is sent again with a new expiry, so the browser's
 * copy lapses an hour after the last use rather than an hour after creation,
 * the same rule the server applies to its own record.
 */
async function fromHost(req, res, roomId) {
  const secret = hostCookie.read(req.headers.cookie, roomId);
  const host = await interviews.isHost(roomId, secret);
  if (host) res.cookie(hostCookie.name(roomId), secret, hostCookie.options());
  return host;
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

      const host = await fromHost(req, res, roomId);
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
      const { roomId } = req.params;
      if (!(await interviews.find(roomId))) {
        res.status(404).json({ message: 'This interview does not exist or has expired.' });
        return;
      }
      if (!(await fromHost(req, res, roomId))) {
        res.status(403).json({ message: 'Only the interviewer can see the questions.' });
        return;
      }
      res.setHeader('Cache-Control', 'no-store');
      res.json({ questions: questions.list() });
    } catch (error) {
      console.error('[interviews] questions failed:', error.message);
      res.status(500).json({ message: 'Could not load the questions.' });
    }
  });
}

module.exports = { attach };
