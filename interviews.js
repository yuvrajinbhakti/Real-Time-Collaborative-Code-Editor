/**
 * What an interview is, apart from its document.
 *
 * `ot-rooms.js` owns the text. This owns the facts around it: who created the
 * interview, which language it is in, what question it was put, and what the
 * interviewer wrote down. They are kept apart from the text because they
 * have different lifetimes. A room's document leaves memory when the last
 * person does; an interview has to outlive that, because the ordinary case is
 * an interviewer who creates one, copies the link, and closes the tab until the
 * candidate turns up.
 *
 * ## Who the host is
 *
 * There are no accounts yet, so "the interviewer" means "the browser that
 * created this interview". Creating one mints a random secret; the route hands
 * it to that browser as an HttpOnly cookie and nothing else ever sees it. Only
 * its SHA-256 is kept here, so a copy of this map or of the store does not let
 * anybody become a host.
 *
 * Host status lapses after an hour without use and cannot be revived, which is
 * the behaviour of a session rather than of a key. The cost is real: create an
 * interview in the morning for the afternoon and you arrive as an ordinary
 * participant. Until there are accounts to sign back in with, that is the
 * price of not leaving a week-long credential in a browser. Nothing a
 * participant needs to run an interview depends on being the host.
 *
 * ## Persistence
 *
 * The same arrangement as `ot-store.js`: optional, never the reason something
 * fails, and a damaged record is treated as an absent one. Without a store an
 * interview lasts as long as the process does.
 */

const crypto = require('crypto');
const { LANGUAGES, DEFAULT_LANGUAGE } = require('./src/languages');
const { MAX_ROOM_ID } = require('./src/limits');
const questions = require('./questions');
const notes = require('./notes');
// An interview is kept for as long as its document is.
const { TTL_SECONDS } = require('./ot-store');

const HOST_IDLE_MS = 60 * 60 * 1000;

/**
 * How many interviews this process will hold at once.
 *
 * Each is a few hundred bytes, so the number is not about memory in the
 * ordinary case. It is about the unordinary one: creating an interview needs
 * no login, and without a ceiling that is an endpoint that grows a map for as
 * long as somebody cares to call it.
 */
const MAX_IN_MEMORY = 5000;

/**
 * How often a host's "last seen" is written to the store.
 *
 * It changes on every check, and a check happens on every page load and every
 * socket join. Writing each one would be a store write per request to record
 * something that only matters to the nearest hour.
 */
const SEEN_WRITE_INTERVAL_MS = 5 * 60 * 1000;

const KEY = (roomId) => `interview:${roomId}`;
const CREATED_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * @typedef {object} Entry
 * @property {Buffer|null} hostHash   null for a room that was joined without being created
 * @property {number} hostSeenAt
 * @property {number} seenWrittenAt
 * @property {number} touchedAt
 * @property {string} language
 * @property {object|null} question   as `questions.choice` keeps it: a bank id, or the host's own text
 * @property {string|null} notes      the host's notes as `notes.seal` gives them: ciphertext this module cannot read
 * @property {object|null} lastRun    memory only: output is not worth a store write
 */

/** @type {Map<string, Entry>} */
const entries = new Map();
/** roomId -> a read from the store that has not come back yet. */
const loading = new Map();
let store = null;

/** @returns {Entry} a room nobody has created, unless `fields` says otherwise */
const newEntry = (now, fields = {}) => ({
  hostHash: null,
  hostSeenAt: 0,
  seenWrittenAt: 0,
  touchedAt: now,
  language: DEFAULT_LANGUAGE,
  question: null,
  notes: null,
  lastRun: null,
  ...fields,
});

/** Wire this to the Redis service. Safe to skip entirely. */
function use(service) {
  store = service ?? null;
}

const digest = (secret) => crypto.createHash('sha256').update(secret).digest();
/** Whether a host has gone unseen for so long that it is a host no more. */
const lapsed = (entry, now) => now - entry.hostSeenAt > HOST_IDLE_MS;
const isLanguage = (value) => typeof value === 'string' && Object.hasOwn(LANGUAGES, value);

async function save(roomId, entry) {
  if (!store || !entry.hostHash) return;
  try {
    await store.setWithExpiration(
      KEY(roomId),
      JSON.stringify({
        hostHash: entry.hostHash.toString('hex'),
        hostSeenAt: entry.hostSeenAt,
        language: entry.language,
        question: entry.question,
        notes: entry.notes,
      }),
      TTL_SECONDS
    );
    entry.seenWrittenAt = entry.hostSeenAt;
  } catch (error) {
    console.warn('[interviews] save failed:', error.message);
  }
}

async function load(roomId) {
  if (!store) return null;
  try {
    const parsed = JSON.parse(await store.get(KEY(roomId)));
    if (typeof parsed?.hostHash !== 'string' || !/^[0-9a-f]{64}$/.test(parsed.hostHash)) return null;
    if (!Number.isFinite(parsed.hostSeenAt) || !isLanguage(parsed.language)) return null;
    return newEntry(Date.now(), {
      hostHash: Buffer.from(parsed.hostHash, 'hex'),
      hostSeenAt: parsed.hostSeenAt,
      seenWrittenAt: parsed.hostSeenAt,
      language: parsed.language,
      // Checked again on the way back in. A question since removed from the
      // bank comes back as no question.
      question: questions.choice(parsed.question),
      notes: notes.isSealed(parsed.notes) ? parsed.notes : null,
    });
  } catch {
    return null;
  }
}

/** The created interview with this id, from memory or the store, or null. */
async function created(roomId) {
  if (typeof roomId !== 'string' || !CREATED_ID.test(roomId)) return null;
  if (!entries.has(roomId) && store) {
    // One read however many callers are waiting: a join asks about the same
    // room three times at once.
    if (!loading.has(roomId)) {
      loading.set(
        roomId,
        load(roomId).then((loaded) => {
          loading.delete(roomId);
          // Re-check: an await happened, and somebody may have made one.
          if (loaded && !entries.has(roomId)) entries.set(roomId, loaded);
        })
      );
    }
    await loading.get(roomId);
  }
  const held = entries.get(roomId);
  return held?.hostHash ? held : null;
}

/** Whether one more entry fits, after dropping what has expired if it does not. */
function hasRoom(now) {
  if (entries.size >= MAX_IN_MEMORY) sweep(now);
  return entries.size < MAX_IN_MEMORY;
}

/**
 * The entry for any room, created interview or not.
 *
 * The socket layer lets anything join any room id, which is what the
 * convergence and chaos harnesses do. Those rooms still need somewhere to keep
 * a language, so they get an entry with no host. `find` does not report them.
 */
async function entryFor(roomId) {
  const interview = await created(roomId);
  if (interview) return interview;

  const held = entries.get(roomId);
  if (held) return held;
  if (typeof roomId !== 'string' || roomId.length === 0 || roomId.length > MAX_ROOM_ID) return null;
  const now = Date.now();
  if (!hasRoom(now)) return null;

  const open = newEntry(now);
  entries.set(roomId, open);
  return open;
}

/** Drop everything untouched for longer than the store would have kept it. */
function sweep(now) {
  for (const [roomId, held] of entries) {
    if (now - held.touchedAt > TTL_SECONDS * 1000) entries.delete(roomId);
  }
}

/**
 * Create an interview.
 *
 * @returns {Promise<{ roomId: string, hostSecret: string } | null>}
 *   null when this process is already holding as many as it will.
 */
async function create(now = Date.now()) {
  if (!hasRoom(now)) return null;

  const roomId = crypto.randomUUID();
  const hostSecret = crypto.randomBytes(32).toString('base64url');
  const interview = newEntry(now, { hostHash: digest(hostSecret), hostSeenAt: now });
  entries.set(roomId, interview);
  await save(roomId, interview);
  return { roomId, hostSecret };
}

/** @returns {Promise<{ roomId: string, language: string } | null>} */
async function find(roomId) {
  const entry = await created(roomId);
  return entry ? { roomId, language: entry.language } : null;
}

/**
 * Whether `secret` is the one issued when this interview was created, and
 * still in use.
 *
 * A successful check counts as use and extends the hour. A failed one changes
 * nothing, so a lapsed host stays lapsed however often the secret is offered.
 */
async function isHost(roomId, secret, now = Date.now()) {
  if (typeof secret !== 'string' || secret.length === 0) return false;
  const entry = await created(roomId);
  if (!entry) return false;
  if (!crypto.timingSafeEqual(digest(secret), entry.hostHash)) return false;
  if (lapsed(entry, now)) return false;

  entry.hostSeenAt = now;
  entry.touchedAt = now;
  if (now - entry.seenWrittenAt > SEEN_WRITE_INTERVAL_MS) await save(roomId, entry);
  return true;
}

/**
 * Whether this interview still has a host who could come back to it.
 *
 * Answered from memory and without waiting, for the code that cannot wait.
 * False for a room nobody created, and for an interview this process has not
 * been asked about yet; asking about one in any other way loads it.
 */
function hostIsLive(roomId, now = Date.now()) {
  const entry = entries.get(roomId);
  return Boolean(entry?.hostHash) && !lapsed(entry, now);
}

async function languageOf(roomId) {
  return (await entryFor(roomId))?.language ?? DEFAULT_LANGUAGE;
}

/** @returns {Promise<boolean>} whether the language was one on the list */
async function setLanguage(roomId, language) {
  if (!isLanguage(language)) return false;
  const entry = await entryFor(roomId);
  if (!entry) return false;
  entry.language = language;
  entry.touchedAt = Date.now();
  await save(roomId, entry);
  return true;
}

async function lastRunOf(roomId) {
  return (await entryFor(roomId))?.lastRun ?? null;
}

/** The question the room has been put, as a browser is sent it, or null. */
async function questionOf(roomId) {
  return questions.resolve((await created(roomId))?.question);
}

/**
 * Put a question to an interview, or with null take it away.
 *
 * Who may is the caller's business; this checks only that it is a question.
 * Only an interview somebody created can be put one: a room that was merely
 * joined has no interviewer to have chosen it.
 *
 * @returns {Promise<{question: object|null}|null>} the question as the room is
 *   to be sent it, which is null when it was taken away; or null if refused
 */
async function setQuestion(roomId, input) {
  const entry = await created(roomId);
  const kept = questions.choice(input);
  if (!entry || (input !== null && !kept)) return null;
  entry.question = kept;
  entry.touchedAt = Date.now();
  await save(roomId, entry);
  return { question: questions.resolve(kept) };
}

/**
 * The host's notes, sealed, or null if there are none.
 *
 * Sealed is how they arrive and how they leave. Opening them takes the host
 * secret, which this module is shown only long enough to compare with a hash,
 * so who is asking is the caller's business here too.
 */
async function sealedNotesOf(roomId) {
  return (await created(roomId))?.notes ?? null;
}

/**
 * @returns {Promise<boolean>} whether they were kept: there was an interview
 *   to keep them on, and they were sealed notes or null
 */
async function keepSealedNotes(roomId, sealed) {
  const entry = await created(roomId);
  if (!entry || (sealed !== null && !notes.isSealed(sealed))) return false;
  entry.notes = sealed;
  entry.touchedAt = Date.now();
  await save(roomId, entry);
  return true;
}

async function rememberRun(roomId, run) {
  const entry = await entryFor(roomId);
  if (entry) entry.lastRun = run;
}

module.exports = {
  use,
  create,
  find,
  isHost,
  hostIsLive,
  languageOf,
  setLanguage,
  lastRunOf,
  rememberRun,
  questionOf,
  setQuestion,
  sealedNotesOf,
  keepSealedNotes,
  isLanguage,
  HOST_IDLE_MS,
};
