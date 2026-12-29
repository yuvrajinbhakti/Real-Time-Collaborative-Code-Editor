/**
 * The interviewer's AI review of the code in the room.
 *
 * One route. There were six, written for a feature in which everybody in a
 * room shared reviews and commented on them, and the page only ever called
 * this one. The other five answered anybody: any review by its id, every
 * review of a room by the room's id, and a comment or a "review created" that
 * the server then announced to that room. None of them asked who was calling,
 * so the code under review in one interview could be read from outside it.
 * They are gone, and with them the copy of every reviewed file the server
 * kept for a day.
 *
 * What is left is the interviewer's alone, as the button for it is: a
 * candidate is being assessed on this code, and a review of it is not theirs
 * to ask for. The server asks the cookie, whatever the page showed.
 *
 * ## What is reviewed
 *
 * The code in the room, as this server holds it, and never anything the
 * request carries. The page used to send the code along, and the server
 * reviewed whatever arrived: fifty thousand characters of anything at all,
 * put to somebody else's model on this deployment's key, for anybody who had
 * created an interview, which is anybody. Reviewing the room's own text makes
 * this a review of an interview and nothing else.
 */

const rateLimit = require('express-rate-limit');
const interviews = require('./interviews');
const hostCookie = require('./host-cookie');
const { hostOnly, onForget } = require('./interview-routes');
const otRooms = require('./ot-rooms');
const { callerKey } = require('./address-key');
const { MAX_REVIEWED_CODE } = require('./src/limits');
const { DEFAULT_LANGUAGE, LANGUAGES } = require('./src/languages');
const questions = require('./questions');

/** What a review can be asked to look for. Anything else asked for is left out. */
const ANALYSIS_TYPES = ['bugs', 'security', 'performance', 'style', 'maintainability'];

// Each review is a call to somebody else's model, on this deployment's key.
// The service has two limits of its own, per interview and for the whole site
// in a day (`checkRateLimit` there); this one is per caller, so that one
// caller with many interviews is held to it as well. It is here and not with
// the other two because it counts requests, whoever they are from, before
// anybody is asked who they are.
const asking = () =>
  rateLimit({
    windowMs: 60 * 1000,
    max: 20,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: callerKey,
    message: { success: false, message: 'Too many reviews asked for. Try again shortly.' },
  });

const refuse = (res, status, message, more) => res.status(status).json({ success: false, message, ...more });

// Said with a refusal that is nobody's failure: there is nothing of the
// candidate's to review yet. The page says that calmly, and not as an error.
const NOTHING_YET = { nothingYet: true };

/**
 * What the interviewer is told when there is no review, by the kind of failure
 * the service says it was. Each used to be "Failed to create AI review",
 * whether trying again would help or nothing would until the key was fixed.
 */
const WHY_NOT = {
  'rate-limited': [429, 'Too many reviews asked for. Try again shortly.'],
  'budget-spent': [503, 'This site has made as many AI reviews as it may in a day. Try again later.'],
  disabled: [503, 'AI review is not set up on this server.'],
  'provider-busy': [503, 'The AI provider is not taking more requests for now: its allowance is used up. Try again later.'],
  'provider-down': [503, 'The AI provider is having trouble. Try again shortly.'],
  provider: [502, 'The AI provider refused the request. The server’s log says why.'],
  unreadable: [502, 'The review came back in a form that could not be read. Try again.'],
  slow: [504, 'The review took too long. Try again.'],
  unknown: [500, 'The review could not be made.'],
};

const NOT_OPEN = 'The interview is not open, so there is no code to review. Open it and try again.';
const NO_CODE = 'There is no code to review yet.';
const NOT_STARTED = 'Nothing has been written yet: the code is still the starting template.';

/*
 * Every text a room opens with: each language's, and each question's for each
 * language. A room still holding one has nothing of the candidate's in it,
 * and a model asked to score it gave a different number each time. It is not
 * asked: there is nothing to review, which costs nothing to say.
 */
const STARTERS = new Set(
  [
    ...Object.values(LANGUAGES).map(({ starter }) => starter),
    ...questions.list().flatMap(({ starters }) => Object.values(starters ?? {})),
  ].map((starter) => starter.trim())
);

function attach(app, reviewer) {
  // A review quotes the code it is of, so it goes when the interview does.
  onForget((roomId) => reviewer.forget?.(roomId));

  app.post('/api/ai-review/create', asking(), async (req, res) => {
    try {
      // `code` is not read, whatever the request has under that name: see
      // "What is reviewed", at the top.
      const { roomId, language, analysisTypes } = req.body ?? {};

      // Before anything in the body is acted on. The cookie is SameSite=Strict
      // already; this is the same rule for a browser that does not apply it.
      if (!hostCookie.fromThisSite(req.headers)) {
        refuse(res, 403, 'Only the interviewer can ask for a review.');
        return;
      }
      if (!(await hostOnly(req, res, 'Only the interviewer can ask for a review.', roomId))) return;

      // Only a room somebody is in, or was a moment ago, has its text here.
      // One that is not is not opened for this: the interviewer asking has
      // it open, so not finding it means it is open somewhere else.
      const open = otRooms.snapshot(roomId);
      if (!open) {
        refuse(res, 409, NOT_OPEN);
        return;
      }
      const code = open.document;
      // Refused whole and never cut to fit: a review of half the code would
      // be shown as a review of the code.
      if (code.length > MAX_REVIEWED_CODE) {
        refuse(res, 400, `Code too large. Maximum ${MAX_REVIEWED_CODE.toLocaleString('en')} characters allowed.`);
        return;
      }
      if (code.trim().length === 0) {
        refuse(res, 400, NO_CODE, NOTHING_YET);
        return;
      }
      if (STARTERS.has(code.trim())) {
        refuse(res, 400, NOT_STARTED, NOTHING_YET);
        return;
      }

      const wanted = Array.isArray(analysisTypes) ? ANALYSIS_TYPES.filter((type) => analysisTypes.includes(type)) : [];
      const analysis = await reviewer.analyzeCode(code, interviews.isLanguage(language) ? language : DEFAULT_LANGUAGE, {
        analysisTypes: wanted.length > 0 ? wanted : ANALYSIS_TYPES,
        // Whose allowance this comes out of: the interview's.
        userId: roomId,
      });

      res.setHeader('Cache-Control', 'no-store');
      res.json({ success: true, data: { analysis } });
    } catch (error) {
      console.error('[review] failed:', error.message);
      const kind = error.name === 'TimeoutError' ? 'slow' : error.code;
      const [status, message] = WHY_NOT[Object.hasOwn(WHY_NOT, kind) ? kind : 'unknown'];
      refuse(res, status, message);
    }
  });

  // Which model answers. When reviews start failing, this is the first thing
  // to compare against the provider's list of retired models.
  app.get('/api/ai-review/status', (req, res) => {
    const { isEnabled, provider, model } = reviewer.getMetrics();
    res.json({ success: true, data: { enabled: isEnabled, provider, model } });
  });
}

module.exports = { attach };
