/**
 * The question bank: that every question in it can be put to a room, and that
 * nothing else can pass for one.
 *
 * Run with `npm run test:server`.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');

const questions = require('./questions');
const { LANGUAGES } = require('./src/languages');
const { MAX_QUESTION_TITLE, MAX_QUESTION_PROMPT } = require('./src/limits');

const forARoom = ({ topic, ...question }) => question;

test('every question in the bank is complete, and no two share an id', () => {
  const bank = questions.list();
  assert.ok(bank.length >= 10);
  assert.equal(new Set(bank.map((q) => q.id)).size, bank.length);

  for (const question of bank) {
    assert.match(question.id, /^[a-z0-9-]+$/);
    assert.ok(['easy', 'medium', 'hard'].includes(question.difficulty), question.id);
    assert.ok(question.topic.length > 0, question.id);
    assert.ok(question.title.length > 0 && question.title.length <= MAX_QUESTION_TITLE, question.id);
    assert.ok(question.prompt.length > 0 && question.prompt.length <= MAX_QUESTION_PROMPT, question.id);
  }
});

test('every question starts the candidate off in each language that runs in the browser', () => {
  const runnable = Object.keys(LANGUAGES).filter((name) => LANGUAGES[name].runsIn === 'browser');

  for (const question of questions.list()) {
    assert.deepEqual(Object.keys(question.starters).sort(), [...runnable].sort(), question.id);
    for (const starter of Object.values(question.starters)) assert.ok(starter.endsWith('\n'), question.id);
    assert.doesNotThrow(() => new vm.Script(question.starters.javascript), question.id);
  }
});

test('a question from the bank is kept as its id, and found again by it', () => {
  const [first] = questions.list();

  const kept = questions.choice({ id: first.id, title: 'ignored', prompt: 'ignored' });
  assert.deepEqual(kept, { id: first.id });
  assert.deepEqual(questions.resolve(kept), forARoom(first));
});

test('a room is sent the question without its topic, which can name the approach', () => {
  for (const question of questions.list()) {
    assert.ok(question.topic.length > 0, question.id);
    assert.equal('topic' in questions.resolve({ id: question.id }), false, question.id);
  }
});

test("an interviewer's own question is tidied and nothing else", () => {
  const kept = questions.choice({ title: '  Two\n words  ', prompt: '\r\nLine one\r\n\r\n  indented\r\n', extra: 'dropped' });

  assert.deepEqual(kept, { title: 'Two words', prompt: 'Line one\n\n  indented' });
  assert.equal(questions.resolve(kept), kept);
});

test('anything else is not a question', () => {
  const tooLong = { title: 'x'.repeat(MAX_QUESTION_TITLE + 1), prompt: 'p' };
  const tooMuch = { title: 't', prompt: 'x'.repeat(MAX_QUESTION_PROMPT + 1) };

  for (const bad of [
    null, undefined, 'pair-sum', 42, [], {},
    { id: 'no-such-question' }, { id: '__proto__' }, { id: 42 },
    { title: 'only a title' }, { prompt: 'only a prompt' },
    { title: '   ', prompt: 'p' }, { title: 't', prompt: ' \n ' },
    { title: ['t'], prompt: 'p' }, tooLong, tooMuch,
  ]) {
    assert.equal(questions.choice(bad), null, `accepted ${JSON.stringify(bad)?.slice(0, 60)}`);
  }
  assert.equal(questions.resolve(null), null);
  assert.equal(questions.resolve({ id: 'no-such-question' }), null);
});

test('what a string can hold and text cannot is left out of a question', () => {
  // A NUL, a high half with no low half after it, and a low half with no high half before it.
  const kept = questions.choice({ title: 'Pair\u0000 sum \ud83d', prompt: '\udc00Find 😀 them\u0000.' });

  assert.deepEqual(kept, { title: 'Pair sum', prompt: 'Find 😀 them.' });
  // What is left is what the limits are counted on, and nothing at all is no question.
  assert.equal(questions.choice({ title: '\u0000', prompt: 'p' }), null);
});
