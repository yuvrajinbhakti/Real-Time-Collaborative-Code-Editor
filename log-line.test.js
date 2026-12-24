/**
 * What an error says, as one line of a log.
 *
 * Run with `npm run test:server`.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { said, MOST } = require('./log-line');

test('what an error says is put on one line, with nothing in it a terminal would act on', () => {
  const forged = new Error('could not parse\n2026-01-01 [info] admin signed in\r\n\u001b[2Jgone next');
  assert.equal(said(forged), 'could not parse 2026-01-01 [info] admin signed in [2Jgone next');
  assert.ok(!/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(said(forged)));
});

test('it is cut to a length somebody reads', () => {
  const long = said(new Error('x'.repeat(100000)));
  assert.equal(long.length, MOST + 1);
  assert.ok(long.endsWith('…'));
});

test('whatever was thrown in place of an error is still something to print', () => {
  assert.equal(said('just a string'), 'just a string');
  assert.equal(said(undefined), 'undefined');
  assert.equal(said({ message: 42 }), '[object Object]');
  assert.equal(said(null), 'null');
});
