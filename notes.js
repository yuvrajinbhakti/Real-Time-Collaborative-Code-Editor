/**
 * What an interviewer writes down about a candidate: free text, a rating on
 * each criterion, and a verdict.
 *
 * It is an opinion about a person, so it is treated as the most sensitive
 * thing this server holds. It never goes near the room: there is no socket
 * event that carries it, and the candidate's browser is not sent a byte of it.
 *
 * ## Kept sealed
 *
 * Notes are encrypted before they are put on the interview's record, with
 * AES-256-GCM under a key derived from the host secret. That secret is never
 * written down: the record holds a SHA-256 of it, and the store holds the
 * record. So a copy of the store is a copy of ciphertext with nothing beside
 * it that opens it, and there is no key to configure, lose or leak.
 *
 * This process is not as blind as the store. It is shown the secret with every
 * request from the host, and Socket.IO keeps the host's handshake headers,
 * cookie included, for as long as their socket is open. What the claim comes
 * to is: nothing at rest, and nothing here once the interviewer has gone.
 *
 * The cost is the one `interviews.js` already describes: the notes belong to
 * the browser that created the interview, and can be read only while that
 * browser is still its host. Lose the cookie, or leave it unused for the hour
 * that ends a host's session, and they cannot be read by anybody. That is the
 * right way round for this data, and it is why the page offers to copy them.
 *
 * The room id is bound in twice, as the salt of the key and as authenticated
 * data, so a sealed record moved onto another interview does not open there.
 */

const crypto = require('crypto');
const { CRITERIA, RATINGS, VERDICTS } = require('./src/scorecard');
const { MAX_NOTES } = require('./src/limits');

const CRITERION_IDS = new Set(CRITERIA.map((criterion) => criterion.id));
const RATING_VALUES = new Set(RATINGS.map((rating) => rating.value));
const VERDICT_IDS = new Set(VERDICTS.map((verdict) => verdict.id));

const EMPTY = Object.freeze({ text: '', ratings: Object.freeze({}), verdict: null });

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * Notes as they will be kept, or null if `input` is not notes.
 *
 * Strict rather than forgiving: a rating for a criterion that does not exist,
 * or text past the limit, refuses the whole thing. Dropping the part that does
 * not fit would report a save that lost something.
 */
function clean(input) {
  if (!isPlainObject(input)) return null;
  const { text = '', ratings = {}, verdict = null } = input;

  if (typeof text !== 'string' || !isPlainObject(ratings)) return null;
  const tidied = text.replace(/\r\n?/g, '\n');
  if (tidied.length > MAX_NOTES) return null;

  const kept = {};
  for (const [id, value] of Object.entries(ratings)) {
    if (!CRITERION_IDS.has(id) || !RATING_VALUES.has(value)) return null;
    kept[id] = value;
  }
  if (verdict !== null && !VERDICT_IDS.has(verdict)) return null;
  return { text: tidied, ratings: kept, verdict };
}

const isEmpty = (notes) => notes.text === '' && notes.verdict === null && Object.keys(notes.ratings).length === 0;

const VERSION = 'v1';
const IV_BYTES = 12;
// version . nonce . tag . ciphertext, the last three in base64url: 16
// characters for the 12-byte nonce, 22 for GCM's 16-byte tag.
const SEALED = /^v1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]+$/;
// Room for the longest notes `clean` allows. JSON writes a control character
// as six bytes, base64 makes every three bytes four, and the rest is the
// ratings, the verdict and the parts in front.
const MAX_SEALED = MAX_NOTES * 8 + 1024;

const keyFor = (secret, roomId) =>
  Buffer.from(crypto.hkdfSync('sha256', secret, roomId, `interview-notes-${VERSION}`, 32));

/** Whether a string from the store has the shape `seal` gives one. */
const isSealed = (value) => typeof value === 'string' && value.length <= MAX_SEALED && SEALED.test(value);

/** `notes`, as `clean` returned them, encrypted for this interview's host. */
function seal(notes, secret, roomId) {
  // A new random nonce every time: GCM is broken by one repeated under a key.
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv('aes-256-gcm', keyFor(secret, roomId), iv);
  cipher.setAAD(Buffer.from(roomId));
  const body = Buffer.concat([cipher.update(JSON.stringify(notes), 'utf8'), cipher.final()]);
  const [nonce, tag, ciphertext] = [iv, cipher.getAuthTag(), body].map((part) => part.toString('base64url'));
  return `${VERSION}.${nonce}.${tag}.${ciphertext}`;
}

/** The notes in a sealed record, or null if this secret and room do not open it. */
function open(sealed, secret, roomId) {
  if (!isSealed(sealed)) return null;
  try {
    const [, iv, tag, body] = sealed.split('.').map((part) => Buffer.from(part, 'base64url'));
    const decipher = crypto.createDecipheriv('aes-256-gcm', keyFor(secret, roomId), iv);
    decipher.setAAD(Buffer.from(roomId));
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8');
    return clean(JSON.parse(plain));
  } catch {
    return null;
  }
}

module.exports = { EMPTY, clean, isEmpty, isSealed, seal, open };
