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
 * One of two things, and for any one interview only ever one of them.
 *
 * For an interview nobody signed in for, "the interviewer" means "the browser
 * that created this interview". Creating one mints a random secret; the route
 * hands it to that browser as an HttpOnly cookie and nothing else ever sees
 * it. Only its SHA-256 is kept here, so a copy of this map or of the store
 * does not let anybody become a host. Host status lapses after an hour
 * without use and cannot be revived, which is the behaviour of a session
 * rather than of a key. The cost is real: create an interview in the morning
 * for the afternoon and you arrive as an ordinary participant.
 *
 * An interview with an owner is the answer to that. Its host is whoever is
 * signed in to the account that keeps it, on any machine, for as long as it
 * is kept; the browser secret plays no part, and nothing lapses but the
 * sign-in, which can be done again. An interview gets an owner by being
 * created by somebody signed in, or by its host signing in and keeping it.
 *
 * Nothing a participant needs to run an interview depends on being the host.
 *
 * ## Ending
 *
 * The host can end an interview, and from then on what the room was left
 * with is what it has: its code, its language and its question. Without that,
 * the link goes on working for a week, and a candidate can come back to the
 * code after the interviewer has stopped watching it. Its language and its
 * question are refused here; an edit is refused where edits arrive
 * (`collab-socket.js`), which asks `endedAt`. Notes can still be written, and
 * the code still run, read and reviewed. The host can reopen it.
 *
 * ## Persistence
 *
 * For an interview without an owner, the same arrangement as `ot-store.js`:
 * optional, a failed write is logged and forgotten, and a damaged record is
 * treated as an absent one. Without a store it lasts as long as the process
 * does. One with an owner is written to the database (`kept-interviews.js`)
 * and to nowhere else, and is read from there first, so that what an account
 * keeps is never answered from an older copy that says nobody does.
 *
 * A store that cannot be read is the exception, and it throws. "There is no
 * such interview" is told to a person as final: the page says the link has
 * expired and stops trying. An outage is not that, and whoever asked has to be
 * able to say "try again" instead.
 */

const crypto = require('crypto');
const { LANGUAGES, DEFAULT_LANGUAGE } = require('./src/languages');
const questions = require('./questions');
const notes = require('./notes');
const otStore = require('./ot-store');

// An interview without an owner is kept for as long as its document is.
const { TTL_SECONDS } = otStore;

const HOST_IDLE_MS = 60 * 60 * 1000;

/**
 * How many interviews one caller may create in an hour. The limit itself is
 * applied where requests arrive (`interview-routes.js`); the figure is here
 * because the next one is worked out from it.
 */
const CREATED_AN_HOUR = 120;

/**
 * How many interviews this process will hold at once.
 *
 * Each is a few hundred bytes, so the number is not about memory in the
 * ordinary case: all of them at once is a few megabytes. It is about the
 * unordinary one: creating an interview needs no login, and without a
 * ceiling that is an endpoint that grows a map for as long as somebody cares
 * to call it.
 *
 * It has to be more than one caller can reach, or one caller can stop
 * everybody creating interviews. An interview is held for TTL_SECONDS, a
 * week, and nothing unused is let go of sooner: one made today for an
 * interview next Tuesday looks exactly like one made to fill the map. So at
 * CREATED_AN_HOUR, one caller can be holding 120 x 24 x 7 = 20,160 at any
 * moment. This used to be 5,000, which the same caller reached in under two
 * days, and from then on nobody could create one. `interviews.test.js`
 * checks this figure against the other two, so that changing either one
 * without this one fails there.
 *
 * It bounds one caller, and not a crowd of them: enough addresses still fill
 * it, and that is for whatever stands in front of this server to stop.
 */
const MAX_IN_MEMORY = 25000;

/**
 * How often a host's "last seen" is written to the store.
 *
 * It changes on every check, and a check happens on every page load and every
 * socket join. Writing each one would be a store write per request to record
 * something that only matters to the nearest hour.
 */
const SEEN_WRITE_INTERVAL_MS = 5 * 60 * 1000;

const KEY = (roomId) => `interview:${roomId}`;
const HOST_CHANGED = 'HOST_CHANGED';
const CREATED_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * @typedef {object} Entry
 * @property {string|null} ownerId    the account that keeps it, or null
 * @property {Buffer} hostHash        SHA-256 of the secret its creator's browser holds; of nothing, for one with an owner
 * @property {number} hostSeenAt
 * @property {number} seenWrittenAt
 * @property {number} touchedAt
 * @property {string} language
 * @property {object|null} question   as `questions.choice` keeps it: a bank id, or the host's own text
 * @property {string|null} notes      the host's notes as `notes.seal` gives them: ciphertext this module cannot read
 * @property {number|null} endedAt    when its host ended it, or null
 * @property {object|null} lastRun    memory only: output is not worth a store write
 * @property {boolean} [behind]       for one with an owner: the database is owed what is here
 */

/** @type {Map<string, Entry>} */
const entries = new Map();
/** roomId -> a read from the store that has not come back yet. */
const loading = new Map();
/**
 * The interviews deleted while this process has been running.
 *
 * Deleting one takes several steps in several places, and a room can be open
 * while they happen. This is what makes it gone from the first of them: an
 * id in here is no interview, whatever a store still says, and nothing is
 * written for it again. An id is never used twice, so being in here for good
 * costs nothing but the space, and that has a ceiling.
 */
const deleted = new Set();
const MAX_DELETED = 20000;
let store = null;
/** `kept-interviews.js`, where there are accounts. */
let keeper = null;

/** @returns {Entry} an interview as it starts, with `fields` in place of what they name */
const newEntry = (now, fields) => ({
  ownerId: null,
  seenWrittenAt: 0,
  touchedAt: now,
  language: DEFAULT_LANGUAGE,
  question: null,
  notes: null,
  endedAt: null,
  lastRun: null,
  ...fields,
});

/** Wire this to the Redis service. Safe to skip entirely. */
function use(service) {
  store = service ?? null;
}

/**
 * Wire this to where accounts keep interviews, and tell the rooms where the
 * code of a kept one is written. Safe to skip entirely: without it no
 * interview has an owner.
 *
 * @param {typeof import('./kept-interviews')|null} service
 */
function keepOn(service) {
  keeper = service ?? null;
  otStore.keepIn(
    keeper && {
      owns: (roomId) => Boolean(entries.get(roomId)?.ownerId),
      gone: (roomId) => deleted.has(roomId),
      documentOf: keeper.documentOf,
      saveDocument: keeper.saveDocument,
      nothingToCarry: keeper.nothingToCarry,
    }
  );
}

const digest = (secret) => crypto.createHash('sha256').update(secret).digest();
/** Whether a host has gone unseen for so long that it is a host no more. */
const lapsed = (entry, now) => now - entry.hostSeenAt > HOST_IDLE_MS;
const isLanguage = (value) => typeof value === 'string' && Object.hasOwn(LANGUAGES, value);
/** When an interview was ended, as it comes back from wherever it was kept: a time, or null. */
const whenEnded = (value) => (Number.isSafeInteger(value) && value > 0 ? value : null);

/** roomId -> the last write to the database asked for that has not finished. */
const writing = new Map();

/**
 * Write an interview with an owner to the database, after any write of it
 * already on its way, and as it stands when its turn comes. Two writes a
 * moment apart go out on two connections and can arrive in either order;
 * one after the other, and each with the latest, the last word is the latest.
 *
 * @returns {Promise<boolean>} whether there was a row to write to
 */
function saveKept(roomId, entry) {
  const write = () => {
    const { ownerId, language, question, notes: sealed, endedAt } = entry;
    return keeper.save(roomId, { ownerId, language, question, notes: sealed, endedAt });
  };
  const mine = (writing.get(roomId) ?? Promise.resolve()).then(write, write);
  writing.set(roomId, mine);
  const done = () => {
    if (writing.get(roomId) === mine) writing.delete(roomId);
  };
  mine.then(done, done);
  return mine;
}

/** @returns {Promise<boolean>} whether it was written somewhere that outlasts this process */
async function save(roomId, entry) {
  try {
    if (entry.ownerId) {
      const written = await saveKept(roomId, entry);
      // All of it was written, so nothing is owed any more: see `keep`.
      if (written) entry.behind = false;
      return written;
    }
    if (!store) return false;
    await store.setWithExpiration(
      KEY(roomId),
      JSON.stringify({
        hostHash: entry.hostHash.toString('hex'),
        hostSeenAt: entry.hostSeenAt,
        language: entry.language,
        question: entry.question,
        notes: entry.notes,
        endedAt: entry.endedAt,
      }),
      TTL_SECONDS
    );
    entry.seenWrittenAt = entry.hostSeenAt;
    return true;
  } catch (error) {
    console.warn('[interviews] save failed:', error.message);
    return false;
  }
}

/** A hash no secret has: for an interview whose host is an account, and not a browser. */
const noSecret = () => crypto.randomBytes(32);

/** The interview an account keeps under this id, or null. Throws when the database could not be asked. */
async function loadKept(roomId) {
  const record = keeper ? await keeper.load(roomId) : null;
  if (!record) return null;
  const now = Date.now();
  return newEntry(now, {
    ownerId: record.ownerId,
    hostHash: noSecret(),
    hostSeenAt: now,
    language: isLanguage(record.language) ? record.language : DEFAULT_LANGUAGE,
    question: questions.choice(record.question),
    // As they are, whatever they are. Notes that are not what this would have
    // written are still somebody's notes: called "none", the next thing typed
    // would be saved over them, where as they are they fail to open and say so.
    notes: record.notes,
    endedAt: whenEnded(record.endedAt),
  });
}

/** The interview kept under this id, or null. Throws when wherever it would be could not be asked. */
async function load(roomId) {
  // First, and whatever the store says: see "Persistence", at the top.
  const withOwner = await loadKept(roomId);
  if (withOwner) return withOwner;
  if (!store) return null;
  const kept = await store.read(KEY(roomId));
  if (!kept) return null;
  try {
    const parsed = JSON.parse(kept);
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
      endedAt: whenEnded(parsed.endedAt),
    });
  } catch {
    return null;
  }
}

/** The created interview with this id, from memory or the store, or null. */
async function created(roomId) {
  if (typeof roomId !== 'string' || !CREATED_ID.test(roomId) || deleted.has(roomId)) return null;
  if (!entries.has(roomId) && (store || keeper)) {
    // One read however many callers are waiting: a join asks about the same
    // room three times at once.
    if (!loading.has(roomId)) {
      loading.set(
        roomId,
        load(roomId)
          .then((loaded) => {
            // Re-check: an await happened, and somebody may have made one, or deleted it.
            if (loaded && !entries.has(roomId) && !deleted.has(roomId)) entries.set(roomId, loaded);
          })
          // However it ended, so that a read that failed is made again.
          .finally(() => loading.delete(roomId))
      );
    }
    await loading.get(roomId);
  }
  const entry = entries.get(roomId) ?? null;
  // Being asked about counts as use, for one with an owner. `sweep` would
  // otherwise let go of one whose room is open and has been for a week, and
  // the room would be told it is nobody's and written to the wrong place.
  if (entry?.ownerId) entry.touchedAt = Date.now();
  return entry;
}

/** Whether one more entry fits, after dropping what has expired if it does not. */
function hasRoom(now) {
  if (entries.size >= MAX_IN_MEMORY) sweep(now);
  return entries.size < MAX_IN_MEMORY;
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
 * With `ownerId`, one that account keeps from the start. Throws if that could
 * not be written: an interview said to be kept, and kept nowhere, is worse
 * than none.
 *
 * @param {number} [now]
 * @param {{ownerId?: string|null}} [options]
 * @returns {Promise<{ roomId: string, hostSecret: string|null } | { full: true } | null>}
 *   `hostSecret` is null for one with an owner, which has no browser secret.
 *   `{ full: true }` when the account is keeping as many as it may, and null
 *   when this process is already holding as many as it will.
 */
async function create(now = Date.now(), { ownerId = null } = {}) {
  if (!hasRoom(now)) return null;

  const roomId = crypto.randomUUID();
  if (ownerId) {
    const interview = newEntry(now, { ownerId, hostHash: noSecret(), hostSeenAt: now });
    const { language, question, notes: sealed } = interview;
    if ((await keeper.add(roomId, { ownerId, language, question, notes: sealed, fresh: true })) !== 'kept') return { full: true };
    entries.set(roomId, interview);
    return { roomId, hostSecret: null };
  }
  const hostSecret = crypto.randomBytes(32).toString('base64url');
  const interview = newEntry(now, { hostHash: digest(hostSecret), hostSeenAt: now });
  entries.set(roomId, interview);
  await save(roomId, interview);
  return { roomId, hostSecret };
}

/** @returns {Promise<{ roomId: string, language: string, endedAt: number|null } | null>} */
async function find(roomId) {
  const entry = await created(roomId);
  return entry ? { roomId, language: entry.language, endedAt: entry.endedAt } : null;
}

/** The account that keeps this interview, or null if nobody does or there is no such interview. */
async function ownerOf(roomId) {
  return (await created(roomId))?.ownerId ?? null;
}

/**
 * Give an interview an owner: from now on its host is that account, and no
 * browser's secret.
 *
 * Who may is the caller's business. So is sealing the notes again, which
 * only the caller can do, having been shown what opens them: `reseal` is
 * given the notes as they are kept and returns them as they are to be kept
 * from now on, null for none, or undefined if it could not open them.
 *
 * It is a function, and not the notes sealed beforehand, because writing the
 * database takes a moment and the interview is in use during it. Whatever is
 * saved in that moment is saved the old way; it is carried over here, at the
 * instant the interview changes hands, with nothing awaited in between.
 *
 * Throws if the database could not be written.
 *
 * @param {(sealed: string|null) => string|null|undefined} reseal
 * @returns {Promise<'kept'|'full'|'unreadable'|'refused'>} `refused` when
 *   there is no such interview, or it is somebody else's already
 */
async function keep(roomId, ownerId, reseal) {
  const entry = await created(roomId);
  if (!entry || !keeper) return 'refused';
  if (entry.ownerId) return entry.ownerId === ownerId ? caughtUp(roomId, entry) : 'refused';

  const { language, question, notes: before, endedAt } = entry;
  const sealed = reseal(before);
  if (sealed === undefined) return 'unreadable';
  if (sealed !== null && !notes.isSealed(sealed)) return 'refused';

  let outcome = await keeper.add(roomId, { ownerId, language, question, notes: sealed, endedAt });
  // In the database already. Theirs, if an earlier try wrote it and this
  // process was never told: then it is kept, and what is here is the newer.
  const adopted = outcome === 'taken' && (await keeper.load(roomId))?.ownerId === ownerId;
  if (adopted) outcome = 'kept';
  // Awaits happened, and another request to keep it may have finished first.
  if (entry.ownerId) return entry.ownerId === ownerId ? caughtUp(roomId, entry) : 'refused';
  if (deleted.has(roomId)) {
    // Kept by that other request and then deleted, all while this was being
    // written: what this one wrote is a row for an interview that is gone.
    if (outcome === 'kept') await keeper.remove(roomId, ownerId);
    return 'refused';
  }
  if (outcome !== 'kept' || entries.get(roomId) !== entry) return outcome === 'full' ? 'full' : 'refused';

  const carried = entry.notes === before ? sealed : reseal(entry.notes);
  entry.behind =
    adopted || entry.notes !== before || entry.language !== language || entry.question !== question || entry.endedAt !== endedAt;
  entry.ownerId = ownerId;
  entry.hostHash = noSecret();
  // Notes that were saved in that moment and cannot be opened are not worth
  // losing the ones that could be.
  entry.notes = carried === undefined ? sealed : carried;
  entry.touchedAt = Date.now();
  return caughtUp(roomId, entry);
}

/**
 * The last of keeping an interview, which asking again does again if it
 * failed: write what the database is owed, and delete what the store holds
 * of the interview from before it had an owner. Throws if the database
 * could not be written.
 *
 * @returns {Promise<'kept'>}
 */
async function caughtUp(roomId, entry) {
  if (entry.behind && !(await save(roomId, entry))) throw new Error('a kept interview could not be brought up to date');
  // Nothing reads the store's copy again, and it is no use to anybody, so a
  // failure to delete it is left for the store to expire.
  await unstore(roomId).catch((error) => console.warn('[interviews] an old record was not deleted:', error.message));
  return 'kept';
}

/**
 * Delete what the store holds of an interview: for one with an owner, the
 * record of it from before it had one. Throws when the store could not be
 * asked to.
 */
async function unstore(roomId) {
  await store?.forget?.([KEY(roomId)]);
}

/**
 * Stop knowing about an interview, for good and from now. For one that has
 * been deleted: see `deleted`.
 */
function forget(roomId) {
  entries.delete(roomId);
  deleted.add(roomId);
  if (deleted.size > MAX_DELETED) deleted.delete(deleted.values().next().value);
}

/** Whether this interview was deleted while this process has been running. */
const isGone = (roomId) => deleted.has(roomId);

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
  // One with an owner has no browser that is its host, whatever a browser holds.
  if (!entry || entry.ownerId) return false;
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
 * been asked about yet; asking about one in any other way loads it. Always
 * true of one with an owner, who can sign in again.
 */
function hostIsLive(roomId, now = Date.now()) {
  const entry = entries.get(roomId);
  return Boolean(entry) && (Boolean(entry.ownerId) || !lapsed(entry, now));
}

async function languageOf(roomId) {
  return (await created(roomId))?.language ?? DEFAULT_LANGUAGE;
}

/**
 * When this interview was ended, or null if it has not been, or is not one
 * this process is holding.
 *
 * Answered from memory and without waiting, because an edit is ordered in the
 * turn it arrives in and cannot wait to be told. Whoever sends one has joined
 * the room, and joining is what brings an interview into memory.
 */
function endedAt(roomId) {
  return entries.get(roomId)?.endedAt ?? null;
}

/**
 * End an interview, or reopen one. Who may is the caller's business.
 *
 * @param {boolean} ended
 * @returns {Promise<{endedAt: number|null, changed: boolean, language: string}|null>}
 *   what this call left it as, whether that is news, and the language it is
 *   in; or null if refused: no such interview, or `ended` is not a yes or a no
 */
async function setEnded(roomId, ended, now = Date.now()) {
  if (typeof ended !== 'boolean') return null;
  const entry = await created(roomId);
  if (!entry) return null;
  if ((entry.endedAt !== null) === ended) return { endedAt: entry.endedAt, changed: false, language: entry.language };
  // Kept apart from the entry: by the time the write is back, somebody else
  // may have set it again, and this answer is about what this call did.
  const at = ended ? now : null;
  entry.endedAt = at;
  entry.touchedAt = now;
  await save(roomId, entry);
  return { endedAt: at, changed: true, language: entry.language };
}

/**
 * @returns {Promise<boolean>} whether it was kept: a language on the list,
 *   for an interview somebody created and has not ended
 */
async function setLanguage(roomId, language) {
  if (!isLanguage(language)) return false;
  const entry = await created(roomId);
  if (!entry || entry.endedAt !== null) return false;
  entry.language = language;
  entry.touchedAt = Date.now();
  await save(roomId, entry);
  return true;
}

async function lastRunOf(roomId) {
  return (await created(roomId))?.lastRun ?? null;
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
 * joined has no interviewer to have chosen it. One that has ended keeps the
 * question it ended with.
 *
 * @returns {Promise<{question: object|null}|null>} the question as the room is
 *   to be sent it, which is null when it was taken away; or null if refused
 */
async function setQuestion(roomId, input) {
  const entry = await created(roomId);
  const kept = questions.choice(input);
  if (!entry || entry.endedAt !== null || (input !== null && !kept)) return null;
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
 * Throws for an interview with an owner if they could not be written to the
 * database. Notes on an account are said to be kept, and "saved" has to mean
 * somewhere that will still have them tomorrow.
 *
 * `ownerId` is whose interview the caller took it to be when it chose what
 * to seal the notes under: an account, or null for nobody's. If it has
 * changed hands since, the notes are sealed under the wrong thing and would
 * be kept and never opened, so this throws an error whose `code` is
 * `HOST_CHANGED` and keeps nothing. The caller asks who the host is again.
 *
 * @returns {Promise<boolean>} whether they were kept: there was an interview
 *   to keep them on, and they were sealed notes or null
 */
async function keepSealedNotes(roomId, sealed, ownerId = null) {
  const entry = await created(roomId);
  if (!entry || (sealed !== null && !notes.isSealed(sealed))) return false;
  if (entry.ownerId !== ownerId) throw Object.assign(new Error('the interview changed hands'), { code: HOST_CHANGED });
  entry.notes = sealed;
  entry.touchedAt = Date.now();
  const written = await save(roomId, entry);
  if (entry.ownerId && !written) throw new Error('the notes could not be written to the database');
  return true;
}

async function rememberRun(roomId, run) {
  const entry = await created(roomId);
  if (entry) entry.lastRun = run;
}

module.exports = {
  use,
  keepOn,
  create,
  find,
  ownerOf,
  keep,
  unstore,
  forget,
  isGone,
  isHost,
  hostIsLive,
  endedAt,
  setEnded,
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
  HOST_CHANGED,
  CREATED_AN_HOUR,
  MAX_IN_MEMORY,
  TTL_SECONDS,
};
