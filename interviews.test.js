/**
 * What an interview is, apart from its document: who created it, what
 * language it is in, and what question it was put.
 *
 * Run with `npm run test:server`. No Redis: the store is a Map with the two
 * methods this module uses, which is enough to check that a restarted process
 * finds what the previous one wrote, and what happens while it cannot be read.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const notes = require('./notes');
const { fakeStore } = require('./fake-store');

const MODULE = require.resolve('./interviews');

function fresh() {
  delete require.cache[MODULE];
  return require('./interviews');
}

const MINUTE = 60 * 1000;

test('a new interview has an unguessable id, a host secret, and the default language', async () => {
  const interviews = fresh();
  const a = await interviews.create();
  const b = await interviews.create();

  assert.match(a.roomId, /^[0-9a-f-]{36}$/);
  assert.notEqual(a.roomId, b.roomId);
  assert.ok(a.hostSecret.length >= 43, 'fewer than 256 bits of secret');
  assert.notEqual(a.hostSecret, b.hostSecret);
  assert.deepEqual(await interviews.find(a.roomId), { roomId: a.roomId, language: 'javascript', endedAt: null });
});

test('a room nobody created is not an interview', async () => {
  const interviews = fresh();
  assert.equal(await interviews.find('3e0d9c1e-5d0b-4c53-9d3b-0f3a1c2b4d5e'), null);
  assert.equal(await interviews.find('../../etc/passwd'), null);
  assert.equal(await interviews.find(undefined), null);
});

test('only the secret the server issued makes somebody the host', async () => {
  const interviews = fresh();
  const { roomId, hostSecret } = await interviews.create();
  const other = await interviews.create();

  assert.equal(await interviews.isHost(roomId, hostSecret), true);
  assert.equal(await interviews.isHost(roomId, other.hostSecret), false);
  assert.equal(await interviews.isHost(roomId, ''), false);
  assert.equal(await interviews.isHost(roomId, undefined), false);
  assert.equal(await interviews.isHost(roomId, { toString: () => hostSecret }), false);
});

test('the secret itself is never kept, in memory or in the store', async () => {
  const interviews = fresh();
  const store = fakeStore();
  interviews.use(store);
  const { hostSecret } = await interviews.create();

  for (const saved of store.data.values()) {
    assert.ok(!saved.includes(hostSecret), 'the store holds the secret in the clear');
  }
});

test('host status lapses after an hour away, and using it keeps it alive', async () => {
  const interviews = fresh();
  const start = 1_000_000;
  const { roomId, hostSecret } = await interviews.create(start);

  assert.equal(await interviews.isHost(roomId, hostSecret, start + 50 * MINUTE), true);
  // 100 minutes after creation, but only 50 since it was last used.
  assert.equal(await interviews.isHost(roomId, hostSecret, start + 100 * MINUTE), true);
  assert.equal(await interviews.isHost(roomId, hostSecret, start + 161 * MINUTE), false);
  // Lapsed is lapsed: presenting the secret again later does not revive it.
  assert.equal(await interviews.isHost(roomId, hostSecret, start + 162 * MINUTE), false);
});

test('the language changes only to one on the list', async () => {
  const interviews = fresh();
  const { roomId } = await interviews.create();

  assert.equal(await interviews.setLanguage(roomId, 'python'), true);
  assert.equal(await interviews.languageOf(roomId), 'python');

  for (const bad of ['cobol', '', null, 42, '__proto__', 'constructor', ['python']]) {
    assert.equal(await interviews.setLanguage(roomId, bad), false, `accepted ${JSON.stringify(bad)}`);
  }
  assert.equal(await interviews.languageOf(roomId), 'python');
});

test('a room nobody created is not an interview, and nothing is kept for it', async () => {
  const interviews = fresh();
  const roomId = 'e2e-anything';

  assert.equal(await interviews.languageOf(roomId), 'javascript');
  assert.equal(await interviews.setLanguage(roomId, 'go'), false);
  assert.equal(await interviews.languageOf(roomId), 'javascript');
  assert.equal(await interviews.find(roomId), null);
});

test('with a store, a restarted process finds the interview, its language and its host', async () => {
  const store = fakeStore();
  const before = fresh();
  before.use(store);
  const { roomId, hostSecret } = await before.create();
  await before.setLanguage(roomId, 'python');

  const after = fresh();
  after.use(store);
  assert.deepEqual(await after.find(roomId), { roomId, language: 'python', endedAt: null });
  assert.equal(await after.isHost(roomId, hostSecret), true);
});

test('an interview that cannot be looked up is not called missing, and is found once it can be', async () => {
  const store = fakeStore();
  const before = fresh();
  before.use(store);
  const { roomId, hostSecret } = await before.create();

  const after = fresh();
  after.use(store);
  store.down = true;
  await assert.rejects(after.find(roomId), /not answering/);
  await assert.rejects(after.isHost(roomId, hostSecret), /not answering/);
  // Three at once share one read, and each is told.
  const readsBefore = store.reads;
  const asked = await Promise.allSettled([after.find(roomId), after.languageOf(roomId), after.questionOf(roomId)]);
  assert.deepEqual(asked.map((answer) => answer.status), ['rejected', 'rejected', 'rejected']);
  assert.equal(store.reads - readsBefore, 1);

  store.down = false;
  assert.deepEqual(await after.find(roomId), { roomId, language: 'javascript', endedAt: null });
  assert.equal(await after.isHost(roomId, hostSecret), true);
});

test('a damaged record in the store is treated as no record', async () => {
  const interviews = fresh();
  const store = fakeStore();
  interviews.use(store);
  const roomId = '3e0d9c1e-5d0b-4c53-9d3b-0f3a1c2b4d5e';

  for (const junk of ['not json', '{"language":"cobol"}', '{"hostHash":42,"language":"go"}', 'null']) {
    store.data.set(`interview:${roomId}`, junk);
    assert.equal(await interviews.find(roomId), null, `trusted ${junk}`);
  }
});

test('an interview can be put a question from the bank, one of its own, or none', async () => {
  const interviews = fresh();
  const { roomId } = await interviews.create();
  assert.equal(await interviews.questionOf(roomId), null);

  const fromBank = await interviews.setQuestion(roomId, { id: 'pair-sum' });
  assert.equal(fromBank.question.id, 'pair-sum');
  assert.ok(fromBank.question.starters.python.length > 0);
  assert.deepEqual(await interviews.questionOf(roomId), fromBank.question);

  for (const bad of [{ id: 'no-such-question' }, { title: '', prompt: 'p' }, 'pair-sum', undefined, 42]) {
    assert.equal(await interviews.setQuestion(roomId, bad), null, `accepted ${JSON.stringify(bad)}`);
  }
  assert.equal((await interviews.questionOf(roomId)).id, 'pair-sum');

  const own = { title: 'Mine', prompt: 'Do it.' };
  assert.deepEqual(await interviews.setQuestion(roomId, { title: ' Mine ', prompt: 'Do it.' }), { question: own });
  assert.deepEqual(await interviews.questionOf(roomId), own);

  assert.deepEqual(await interviews.setQuestion(roomId, null), { question: null });
  assert.equal(await interviews.questionOf(roomId), null);
});

test('an interview can be ended and reopened, and while it is ended its language and question are as they were left', async () => {
  const interviews = fresh();
  const { roomId } = await interviews.create();
  await interviews.setLanguage(roomId, 'python');
  await interviews.setQuestion(roomId, { id: 'pair-sum' });
  assert.equal(interviews.endedAt(roomId), null);

  assert.deepEqual(await interviews.setEnded(roomId, true, 5000), { endedAt: 5000, changed: true, language: 'python' });
  assert.equal(interviews.endedAt(roomId), 5000);
  assert.equal((await interviews.find(roomId)).endedAt, 5000);
  // Ending it again is not ending it later.
  assert.deepEqual(await interviews.setEnded(roomId, true, 9000), { endedAt: 5000, changed: false, language: 'python' });

  assert.equal(await interviews.setLanguage(roomId, 'go'), false);
  assert.equal(await interviews.setQuestion(roomId, { id: 'lru-cache' }), null);
  assert.equal(await interviews.setQuestion(roomId, null), null);
  assert.equal(await interviews.languageOf(roomId), 'python');
  assert.equal((await interviews.questionOf(roomId)).id, 'pair-sum');

  assert.deepEqual(await interviews.setEnded(roomId, false, 9000), { endedAt: null, changed: true, language: 'python' });
  assert.deepEqual(await interviews.setEnded(roomId, false, 9500), { endedAt: null, changed: false, language: 'python' });
  assert.equal(interviews.endedAt(roomId), null);
  assert.equal(await interviews.setLanguage(roomId, 'go'), true);
  assert.equal((await interviews.setQuestion(roomId, { id: 'lru-cache' })).question.id, 'lru-cache');
});

test('ending is a yes or a no, for an interview somebody created', async () => {
  const interviews = fresh();
  const { roomId } = await interviews.create();

  for (const junk of [undefined, null, 1, 0, 'true', 'yes', {}, []]) {
    assert.equal(await interviews.setEnded(roomId, junk), null, `took ${JSON.stringify(junk)} for an answer`);
  }
  assert.equal(interviews.endedAt(roomId), null);
  assert.equal(await interviews.setEnded('3e0d9c1e-5d0b-4c53-9d3b-0f3a1c2b4d5e', true), null);
  assert.equal(interviews.endedAt('3e0d9c1e-5d0b-4c53-9d3b-0f3a1c2b4d5e'), null);
  assert.equal(interviews.endedAt(undefined), null);
});

test('with a store, a restarted process finds that an interview had ended, and distrusts a time that is not one', async () => {
  const store = fakeStore();
  const before = fresh();
  before.use(store);
  const { roomId, hostSecret } = await before.create();
  await before.setEnded(roomId, true, 1234567);

  const after = fresh();
  after.use(store);
  // Not known until it has been asked about, which joining a room does.
  assert.equal(after.endedAt(roomId), null);
  assert.equal((await after.find(roomId)).endedAt, 1234567);
  assert.equal(after.endedAt(roomId), 1234567);
  assert.equal(await after.setLanguage(roomId, 'python'), false);
  assert.equal(await after.isHost(roomId, hostSecret), true);

  await after.setEnded(roomId, false);
  const reopened = fresh();
  reopened.use(store);
  assert.equal((await reopened.find(roomId)).endedAt, null);

  const key = `interview:${roomId}`;
  const record = JSON.stringify({ ...JSON.parse(await store.read(key)), endedAt: 'when' });
  for (const junk of ['"yesterday"', 'true', '-5', '1.5', '{}', '1e400']) {
    await store.setWithExpiration(key, record.replace('"when"', junk), 60);
    const distrusting = fresh();
    distrusting.use(store);
    assert.equal((await distrusting.find(roomId)).endedAt, null, `trusted ${junk}`);
  }
});

test('a room nobody created cannot be put a question', async () => {
  const interviews = fresh();

  assert.equal(await interviews.setQuestion('e2e-anything', { id: 'pair-sum' }), null);
  assert.equal(await interviews.questionOf('e2e-anything'), null);
});

test('with a store, a restarted process finds the question, and distrusts one it would not have kept', async () => {
  const store = fakeStore();
  const before = fresh();
  before.use(store);
  const { roomId } = await before.create();
  await before.setQuestion(roomId, { title: 'Mine', prompt: 'Do it.' });

  const after = fresh();
  after.use(store);
  assert.deepEqual(await after.questionOf(roomId), { title: 'Mine', prompt: 'Do it.' });

  const key = `interview:${roomId}`;
  const record = JSON.parse(store.data.get(key));
  store.data.set(key, JSON.stringify({ ...record, question: { id: 'no-such-question' } }));
  const later = fresh();
  later.use(store);
  assert.equal(await later.questionOf(roomId), null);
  assert.equal((await later.find(roomId)).roomId, roomId);
});

test('notes are kept sealed, and only sealed', async () => {
  const interviews = fresh();
  const { roomId, hostSecret } = await interviews.create();
  assert.equal(await interviews.sealedNotesOf(roomId), null);

  const sealed = notes.seal(notes.clean({ text: 'Strong on recursion.' }), hostSecret, roomId);
  assert.equal(await interviews.keepSealedNotes(roomId, sealed), true);
  assert.equal(await interviews.sealedNotesOf(roomId), sealed);

  for (const plain of ['Strong on recursion.', '{"text":"x"}', { text: 'x' }, undefined, 42]) {
    assert.equal(await interviews.keepSealedNotes(roomId, plain), false, `kept ${JSON.stringify(plain)}`);
  }
  assert.equal(await interviews.sealedNotesOf(roomId), sealed);

  assert.equal(await interviews.keepSealedNotes(roomId, null), true);
  assert.equal(await interviews.sealedNotesOf(roomId), null);
  assert.equal(await interviews.keepSealedNotes('e2e-anything', sealed), false);
});

test('with a store, the notes survive a restart and the store never holds a word of them', async () => {
  const store = fakeStore();
  const before = fresh();
  before.use(store);
  const { roomId, hostSecret } = await before.create();
  const written = notes.clean({ text: 'Strong on recursion.', ratings: { code: 4 }, verdict: 'strong-yes' });
  await before.keepSealedNotes(roomId, notes.seal(written, hostSecret, roomId));

  const record = store.data.get(`interview:${roomId}`);
  for (const word of ['recursion', 'strong-yes', hostSecret]) assert.ok(!record.includes(word), `the store holds "${word}"`);

  const after = fresh();
  after.use(store);
  assert.deepEqual(notes.open(await after.sealedNotesOf(roomId), hostSecret, roomId), written);

  store.data.set(`interview:${roomId}`, JSON.stringify({ ...JSON.parse(record), notes: 'Strong on recursion.' }));
  const later = fresh();
  later.use(store);
  assert.equal(await later.sealedNotesOf(roomId), null);
  assert.equal((await later.find(roomId)).roomId, roomId);
});

test('the last run is remembered for whoever joins next', async () => {
  const interviews = fresh();
  const { roomId } = await interviews.create();

  assert.equal(await interviews.lastRunOf(roomId), null);
  await interviews.rememberRun(roomId, { by: 'alice', output: 'hi\n' });
  assert.deepEqual(await interviews.lastRunOf(roomId), { by: 'alice', output: 'hi\n' });
});

test('one caller creating as fast as is allowed, for as long as an interview lasts, cannot fill the space they are held in', async () => {
  const interviews = fresh();
  const anHour = 60 * MINUTE;
  const lifetimeInHours = (interviews.TTL_SECONDS * 1000) / anHour;
  const mostOneCallerHolds = interviews.CREATED_AN_HOUR * lifetimeInHours;
  // The arithmetic the ceiling is chosen by. Raising the rate, or keeping
  // interviews longer, without raising the ceiling fails here.
  assert.ok(interviews.MAX_IN_MEMORY > mostOneCallerHolds, `${interviews.MAX_IN_MEMORY} is within reach of ${mostOneCallerHolds}`);

  // And done, not only worked out: the whole allowance, hour after hour, for a week.
  const start = 1_000_000;
  const apart = anHour / interviews.CREATED_AN_HOUR;
  for (let made = 0; made < mostOneCallerHolds; made += 1) {
    assert.ok(await interviews.create(start + made * apart), `refused after ${made}`);
  }
  const someoneElse = await interviews.create(start + mostOneCallerHolds * apart);
  assert.ok(someoneElse, 'nobody else could create an interview');
  assert.equal((await interviews.find(someoneElse.roomId)).roomId, someoneElse.roomId);
});

test('there is still a ceiling, and what is past its week makes room under it', async () => {
  const interviews = fresh();
  const start = 1_000_000;
  for (let made = 0; made < interviews.MAX_IN_MEMORY; made += 1) await interviews.create(start);
  assert.equal(await interviews.create(start + MINUTE), null);
  assert.ok(await interviews.create(start + interviews.TTL_SECONDS * 1000 + MINUTE));
});
