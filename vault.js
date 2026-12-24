/**
 * The key this server seals with, for what is kept on an account.
 *
 * An interview nobody signed in for is sealed under the secret in its
 * creator's browser, and can be read only while that browser is its host;
 * see `notes.js`. That cannot work for an account. The point of one is to
 * come back next month on another machine, and there is no browser secret
 * that is there too. So what an account keeps is sealed under a key this
 * server holds: DATA_KEY.
 *
 * What that buys is narrower than the browser secret and should be said
 * plainly. A copy of the database, a backup of it, or whoever runs it, has
 * ciphertext. This process, and anybody who can read its environment, can
 * read all of it.
 *
 * ## Changing the key
 *
 * Set DATA_KEY to a new one and move the old one to DATA_KEY_OLD (several,
 * separated by commas). Everything is opened with whichever key fits and
 * sealed with the new one, so a record is moved to the new key the next
 * time it is saved. An old key can be dropped once nothing is left under it,
 * and until then losing it loses what it sealed.
 */

const seals = require('./seal');

const KEY_BYTES = 32;

/** Current first, then the ones that only open. Empty while there is no key. */
let keys = [];

/** A key from the environment, or a thrown error that names the setting and never the value. */
function read(text, name) {
  const key = Buffer.from(text.trim(), 'base64');
  // Decoding never fails; it returns what it could. So the length is the check.
  if (key.length !== KEY_BYTES) {
    throw new Error(`${name} has to be ${KEY_BYTES} random bytes in base64; make one with: openssl rand -base64 ${KEY_BYTES}`);
  }
  return key;
}

/**
 * Take the keys from the environment. Throws if there is none, or one is not a key.
 *
 * @param {NodeJS.ProcessEnv} env
 */
function use(env) {
  if (!env.DATA_KEY) throw new Error('DATA_KEY is not set, so what an account keeps could not be sealed');
  const old = (env.DATA_KEY_OLD ?? '').split(',').filter((part) => part.trim());
  keys = [read(env.DATA_KEY, 'DATA_KEY'), ...old.map((text) => read(text, 'DATA_KEY_OLD'))];
}

function forget() {
  keys = [];
}

/** @param {string|Buffer} plain */
function seal(plain, roomId, purpose) {
  if (keys.length === 0) throw new Error('there is no key to seal with');
  return seals.seal(plain, keys[0], roomId, purpose);
}

/** What was sealed, as bytes, or null if no key this server has opens it. */
function open(sealed, roomId, purpose) {
  for (const key of keys) {
    const opened = seals.open(sealed, key, roomId, purpose);
    if (opened) return opened;
  }
  return null;
}

module.exports = {
  use,
  forget,
  seal,
  open,
  /** What `notes.seal` is given in place of a browser's secret. */
  get current() {
    return keys[0] ?? null;
  },
  get all() {
    return keys;
  },
};
