/**
 * The interviewer's notes: what counts as notes, and that what is kept of
 * them can be read only with the host secret of the interview they are for.
 *
 * Run with `npm run test:server`.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const notes = require('./notes');
const { CRITERIA, RATINGS, VERDICTS, summary } = require('./src/scorecard');
const { MAX_NOTES } = require('./src/limits');

const ROOM = '3e0d9c1e-5d0b-4c53-9d3b-0f3a1c2b4d5e';
const OTHER_ROOM = '7a1b2c3d-5d0b-4c53-9d3b-0f3a1c2b4d5e';
const secret = () => crypto.randomBytes(32).toString('base64url');
const written = { text: 'Found the hash map quickly.\nMissed the empty list.', ratings: { code: 3, testing: 2 }, verdict: 'yes' };

test('notes are text, a rating on any of the criteria, and a verdict; all of it optional', () => {
  assert.deepEqual(notes.clean(written), written);
  assert.deepEqual(notes.clean({}), { text: '', ratings: {}, verdict: null });
  assert.deepEqual(notes.clean({ text: 'a\r\nb\rc' }), { text: 'a\nb\nc', ratings: {}, verdict: null });
  assert.equal(notes.isEmpty(notes.clean({})), true);
  assert.equal(notes.isEmpty(notes.clean({ verdict: 'no' })), false);

  const everything = Object.fromEntries(CRITERIA.map(({ id }) => [id, RATINGS.at(-1).value]));
  for (const { id } of VERDICTS) {
    assert.deepEqual(notes.clean({ ratings: everything, verdict: id }), { text: '', ratings: everything, verdict: id });
  }
});

test('anything that does not fit is refused whole, not trimmed to fit', () => {
  for (const bad of [
    null, undefined, 'text', 42, [],
    { text: 42 }, { text: 'x'.repeat(MAX_NOTES + 1) },
    { ratings: [] }, { ratings: null }, { ratings: 'code' },
    { ratings: { 'no-such-criterion': 3 } }, JSON.parse('{"ratings":{"__proto__":3}}'), { ratings: { constructor: 3 } },
    { ratings: { code: 0 } }, { ratings: { code: 5 } }, { ratings: { code: 2.5 } }, { ratings: { code: '3' } }, { ratings: { code: null } },
    { verdict: 'maybe' }, { verdict: 3 }, { verdict: ['yes'] },
    // A part that notes do not have. Dropping it kept the rest, and when the
    // rest was nothing, as with notes sent a level too deep, kept nothing.
    { text: 'a', extra: 'x' }, { notes: written }, { notes: {} }, { Text: 'a' },
  ]) {
    assert.equal(notes.clean(bad), null, `accepted ${JSON.stringify(bad)?.slice(0, 60)}`);
  }
  assert.equal(notes.clean({ text: 'x'.repeat(MAX_NOTES) }).text.length, MAX_NOTES);
});

test('sealed notes open with the secret and room they were sealed for, and say nothing without them', () => {
  const mine = secret();
  const sealed = notes.seal(written, mine, ROOM);

  assert.equal(notes.isSealed(sealed), true);
  assert.deepEqual(notes.open(sealed, mine, ROOM), written);
  // Not a search of the base64 for short words: random text contains those
  // often enough to fail a run now and then.
  const ciphertext = Buffer.from(sealed.split('.')[3], 'base64url').toString('latin1');
  for (const phrase of ['hash map', 'Missed the empty list', '"verdict"']) assert.ok(!ciphertext.includes(phrase));

  assert.equal(notes.open(sealed, secret(), ROOM), null);
  assert.equal(notes.open(sealed, mine, OTHER_ROOM), null);
});

test('the same notes sealed twice are not the same bytes', () => {
  const mine = secret();
  const sealed = new Set(Array.from({ length: 50 }, () => notes.seal(written, mine, ROOM)));
  assert.equal(sealed.size, 50);
  assert.equal(new Set([...sealed].map((one) => one.split('.')[1])).size, 50);
});

test('a sealed record that has been altered, or never was one, opens as nothing', () => {
  const mine = secret();
  const sealed = notes.seal(written, mine, ROOM);
  const [version, iv, tag, body] = sealed.split('.');
  const flipped = (part) => (part[0] === 'A' ? 'B' : 'A') + part.slice(1);

  for (const altered of [
    [version, flipped(iv), tag, body], [version, iv, flipped(tag), body], [version, iv, tag, flipped(body)],
    ['v2', iv, tag, body], [version, iv, tag], [version, iv, tag, `${body}AAAA`],
  ]) {
    assert.equal(notes.open(altered.join('.'), mine, ROOM), null, altered.join('.').slice(0, 40));
  }
  for (const junk of [null, undefined, '', 42, {}, 'v1...', JSON.stringify(written), `v1.${'A'.repeat(16)}.${'A'.repeat(22)}.${'A'.repeat(MAX_NOTES * 9)}`]) {
    assert.equal(notes.isSealed(junk), false);
    assert.equal(notes.open(junk, mine, ROOM), null);
  }
});

test('the notes that seal longest are still recognised as sealed, and open', () => {
  // Control characters: JSON spends six bytes on each.
  const everything = Object.fromEntries(CRITERIA.map(({ id }) => [id, 4]));
  const mine = secret();

  for (const text of ['\u0000'.repeat(MAX_NOTES), '\u{1F600}'.repeat(MAX_NOTES / 2), '\ud800'.repeat(MAX_NOTES)]) {
    const longest = notes.clean({ text, ratings: everything, verdict: 'strong-yes' });
    const sealed = notes.seal(longest, mine, ROOM);
    assert.equal(notes.isSealed(sealed), true, `${sealed.length} characters`);
    assert.equal(notes.open(sealed, mine, ROOM).text.length, text.length);
  }
});

test('the summary says what was decided, in words somebody else can read', () => {
  assert.equal(
    summary(written, { question: 'Pair with a target sum', language: 'Python' }),
    [
      'Interview notes',
      'Question: Pair with a target sum',
      'Language: Python',
      'Verdict: Yes',
      '',
      'Problem solving: not rated',
      'Code: 3/4 Good',
      'Testing: 2/4 Mixed',
      'Communication: not rated',
      '',
      'Found the hash map quickly.',
      'Missed the empty list.',
      '',
    ].join('\n')
  );
  assert.ok(summary(notes.EMPTY).includes('Verdict: not given'));
});

test('nothing at all can be sealed, and opens as nothing at all', () => {
  // Not notes, which are never empty, but the code of a room somebody has
  // emptied, which is sealed the same way. It used to seal and then not be
  // recognised as sealed, so the room could not be opened again.
  const seal = require('./seal');
  const key = crypto.randomBytes(32);
  const sealed = seal.seal('', key, ROOM, 'interview-code');

  assert.equal(seal.isSealed(sealed), true);
  assert.deepEqual(seal.open(sealed, key, ROOM, 'interview-code'), Buffer.alloc(0));
  assert.equal(seal.open(sealed, key, OTHER_ROOM, 'interview-code'), null);
  assert.equal(seal.open(sealed, key, ROOM, 'interview-notes'), null);
});
