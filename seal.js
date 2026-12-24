/**
 * Sealing: text or bytes encrypted for one interview and one purpose, so
 * that what is written to a store is of no use to whoever has only the store.
 *
 * AES-256-GCM. The key is never the secret it is given: it is derived from
 * it for this interview and this purpose, so the same secret seals an
 * interview's notes and its recording under different keys, and a sealed
 * record moved to another interview, or offered as another kind of thing,
 * does not open. The interview is bound in a second time as authenticated
 * data, for the same reason.
 *
 * What comes out is text: `v1.nonce.tag.ciphertext`, the last three in
 * base64url. That is 16 characters for the 12-byte nonce and 22 for GCM's
 * 16-byte tag. The ciphertext is as long as what was sealed, so nothing
 * sealed is no characters at all: a room somebody has emptied is that.
 */

const crypto = require('node:crypto');

const VERSION = 'v1';
const IV_BYTES = 12;
const SEALED = /^v1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]*$/;

const keyFor = (secret, roomId, purpose) =>
  Buffer.from(crypto.hkdfSync('sha256', secret, roomId, `${purpose}-${VERSION}`, 32));

/** Whether a string has the shape `seal` gives one, and is no longer than `longest`. */
const isSealed = (value, longest = Infinity) => typeof value === 'string' && value.length <= longest && SEALED.test(value);

/**
 * @param {string|Buffer} plain
 * @param {string|Buffer} secret   what the key is derived from
 * @param {string} roomId
 * @param {string} purpose         what kind of thing this is, e.g. `interview-notes`
 */
function seal(plain, secret, roomId, purpose) {
  // A new random nonce every time: GCM is broken by one repeated under a key.
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv('aes-256-gcm', keyFor(secret, roomId, purpose), iv);
  cipher.setAAD(Buffer.from(roomId));
  const body = Buffer.concat([cipher.update(plain), cipher.final()]);
  const [nonce, tag, ciphertext] = [iv, cipher.getAuthTag(), body].map((part) => part.toString('base64url'));
  return `${VERSION}.${nonce}.${tag}.${ciphertext}`;
}

/** What was sealed, as bytes, or null if this secret, interview and purpose do not open it. */
function open(sealed, secret, roomId, purpose) {
  if (!isSealed(sealed)) return null;
  try {
    const [, iv, tag, body] = sealed.split('.').map((part) => Buffer.from(part, 'base64url'));
    const decipher = crypto.createDecipheriv('aes-256-gcm', keyFor(secret, roomId, purpose), iv);
    decipher.setAAD(Buffer.from(roomId));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(body), decipher.final()]);
  } catch {
    return null;
  }
}

module.exports = { seal, open, isSealed };
