/**
 * Who a page says is running the code, and whether it may run its own.
 *
 * Run with `npm run test:server`.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { REMOTE_RUN_PATIENCE_MS, NOBODY, reduce, shownRunning } = require('./src/run-state');

const after = (...events) => events.reduce(reduce, NOBODY);
const theyStart = (by, socketId, at = 0) => ({ type: 'theirs-started', by, socketId, at });

test('nobody is running until somebody is', () => {
  assert.equal(NOBODY.mine, false);
  assert.equal(shownRunning(NOBODY, 'me'), null);
});

test('somebody else running is shown and does not stop this page running its own', () => {
  const state = after(theyStart('Ada', 'a1'));
  assert.equal(state.mine, false, 'their run was taken for this page’s');
  assert.deepEqual(shownRunning(state, 'me'), { by: 'Ada' });
});

test('somebody else finishing does not end this page’s own run', () => {
  const state = after({ type: 'started' }, theyStart('Ada', 'a1'), { type: 'theirs-finished', by: 'Ada' });
  assert.equal(state.mine, true);
  assert.deepEqual(shownRunning(state, 'me'), { by: 'me' });
});

test('this page finishing leaves somebody else’s run going', () => {
  const state = after(theyStart('Ada', 'a1'), { type: 'started' }, { type: 'finished' });
  assert.equal(state.mine, false);
  assert.deepEqual(shownRunning(state, 'me'), { by: 'Ada' });
});

test('a runner who leaves is no longer running, by connection when the server names it', () => {
  const state = after(theyStart('Ada', 'a1'));
  assert.deepEqual(shownRunning(reduce(state, { type: 'left', socketId: 'a1', username: 'Ada' }), 'me'), null);
  // Somebody of the same name, on another connection, is somebody else.
  assert.deepEqual(shownRunning(reduce(state, { type: 'left', socketId: 'a2', username: 'Ada' }), 'me'), { by: 'Ada' });
});

test('a runner who leaves is no longer running, by name when that is all there is', () => {
  const state = after(theyStart('Ada', undefined));
  assert.deepEqual(shownRunning(reduce(state, { type: 'left', socketId: 'a1', username: 'Ada' }), 'me'), null);
  assert.deepEqual(shownRunning(reduce(state, { type: 'left', socketId: 'g1', username: 'Grace' }), 'me'), { by: 'Ada' });
});

test('somebody who leaves without running changes nothing', () => {
  const state = after({ type: 'started' }, theyStart('Ada', 'a1'));
  assert.equal(reduce(state, { type: 'left', socketId: 'g1', username: 'Grace' }), state);
});

test('two others running: one finishing leaves the other shown', () => {
  const both = after(theyStart('Ada', 'a1'), theyStart('Grace', 'g1'));
  assert.deepEqual(shownRunning(both, 'me'), { by: 'Grace' });
  assert.deepEqual(shownRunning(reduce(both, { type: 'theirs-finished', by: 'Grace' }), 'me'), { by: 'Ada' });
  assert.deepEqual(shownRunning(reduce(both, { type: 'theirs-finished', by: 'Ada' }), 'me'), { by: 'Grace' });
});

test('the same person starting again is one run, not two', () => {
  const state = after(theyStart('Ada', 'a1', 0), theyStart('Ada', 'a1', 5));
  assert.equal(state.theirs.length, 1);
  assert.equal(shownRunning(reduce(state, { type: 'theirs-finished', by: 'Ada' }), 'me'), null);
});

test('a result nobody was waiting for changes nothing', () => {
  const state = after({ type: 'started' }, theyStart('Ada', 'a1'));
  assert.equal(reduce(state, { type: 'theirs-finished', by: 'Grace' }), state);
});

test('a run that never reports back is given up on, and only that one', () => {
  const state = after({ type: 'started' }, theyStart('Ada', 'a1', 0), theyStart('Grace', 'g1', 30000));
  assert.equal(reduce(state, { type: 'waited', at: REMOTE_RUN_PATIENCE_MS - 1 }), state);
  const later = reduce(state, { type: 'waited', at: REMOTE_RUN_PATIENCE_MS });
  assert.deepEqual(later.theirs.map((runner) => runner.by), ['Grace']);
  assert.equal(later.mine, true, 'giving up on theirs ended this page’s own');
  assert.deepEqual(reduce(later, { type: 'waited', at: 30000 + REMOTE_RUN_PATIENCE_MS }).theirs, []);
});
