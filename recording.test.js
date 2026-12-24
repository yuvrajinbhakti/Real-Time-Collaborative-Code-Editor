/**
 * The recording of an interview: what is kept, when it stops, and when it goes.
 *
 * Run with `npm run test:server`. What a browser can reach of it over the
 * socket and over HTTP is in collab-socket.test.js; this is the module itself,
 * with the clock in hand.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const interviews = require('./interviews');
const otRooms = require('./ot-rooms');
const recording = require('./recording');
const { replayOf } = require('./src/replay');

// The library's own constructors, so what is recorded here is what a room would hand over.
let insertOp;
let deleteOp;
test.before(async () => {
  ({ insert: insertOp, remove: deleteOp } = await import('ot-core'));
});

/** An interview with a live host, and a clock that starts when it was made. */
async function interview() {
  const now = Date.now();
  const { roomId, hostSecret } = await interviews.create(now);
  return { roomId, hostSecret, now };
}

const read = (roomId, now) => recording.read(roomId, now).recording;
const kinds = (recorded) => recorded.events.map((event) => event.kind);
const finalText = (recorded) => replayOf(recorded).frameAt(recorded.events.length).text;

test('what is recorded plays back to the text the room ended with', async () => {
  const { roomId, now } = await interview();

  recording.resume(roomId, { document: 'ab', revision: 0 }, now);
  recording.edit(roomId, { revision: 1, op: insertOp(1, '😀') }, { by: 'sam', who: 7 }, now + 10);
  recording.edit(roomId, { revision: 2, op: deleteOp(0, 1) }, { by: 'priya', who: 8 }, now + 20);
  // From a connection that gave no name the room has seen.
  recording.edit(roomId, { revision: 3, op: insertOp(0, '!') }, { by: undefined, who: 9 }, now + 25);
  recording.note(roomId, { kind: 'paste', by: 'sam', who: 7, chars: 4 }, now + 30);

  const recorded = read(roomId, now + 5000);
  assert.deepEqual(recorded, {
    startedAt: now,
    until: now + 5000,
    base: 'ab',
    events: [
      { at: now + 10, kind: 'insert', by: 'sam', who: 7, position: 1, text: '😀' },
      { at: now + 20, kind: 'delete', by: 'priya', who: 8, position: 0, length: 1 },
      { at: now + 25, kind: 'insert', by: undefined, who: 9, position: 0, text: '!' },
      { at: now + 30, kind: 'paste', by: 'sam', who: 7, chars: 4 },
    ],
    full: false,
    capped: false,
    restarted: false,
  });
  assert.equal(finalText(recorded), '!😀b');
});

test('an edit that changed nothing takes its revision and leaves no event', async () => {
  const { roomId, now } = await interview();
  recording.resume(roomId, { document: 'ab', revision: 0 }, now);
  recording.edit(roomId, { revision: 1, op: deleteOp(0, 0) }, { by: 'sam' }, now);
  recording.edit(roomId, { revision: 2, op: insertOp(0, 'x') }, { by: 'sam' }, now);

  const recorded = read(roomId, now + 5000);
  assert.deepEqual(kinds(recorded), ['insert']);
  assert.equal(finalText(recorded), 'xab');
});

test('nothing is recorded for a room nobody created, or one whose host can no longer come back', async () => {
  const hour = interviews.HOST_IDLE_MS;

  recording.resume('a-room-somebody-joined', { document: 'x', revision: 0 });
  recording.edit('a-room-somebody-joined', { revision: 1, op: insertOp(0, 'y') }, { by: 'sam' });
  recording.note('a-room-somebody-joined', { kind: 'paste', by: 'sam', chars: 1 });
  assert.equal(read('a-room-somebody-joined'), null);

  const { roomId, now } = await interview();
  recording.resume(roomId, { document: 'x', revision: 0 }, now + hour + 1);
  assert.equal(read(roomId, now + hour + 1), null);
});

test('a recording goes when its host can no longer come back to watch it', async () => {
  const hour = interviews.HOST_IDLE_MS;
  const kept = await interview();
  const lapsing = await interview();
  recording.resume(kept.roomId, { document: 'kept', revision: 0 }, kept.now);
  recording.resume(lapsing.roomId, { document: 'lapsing', revision: 0 }, lapsing.now);

  // The host of one is seen again most of an hour later; the other's is not.
  const later = kept.now + hour - 1000;
  assert.equal(await interviews.isHost(kept.roomId, kept.hostSecret, later), true);
  recording.sweep(later);
  assert.ok(read(kept.roomId, later));
  assert.ok(read(lapsing.roomId, later));

  const afterwards = lapsing.now + hour + 1000;
  recording.sweep(afterwards);
  assert.ok(read(kept.roomId, afterwards));
  assert.equal(read(lapsing.roomId, afterwards), null);
});

test('a room reopened with the text it was left with carries on; with any other, it starts again from that', async () => {
  const { roomId, now } = await interview();
  recording.resume(roomId, { document: 'one', revision: 0 }, now);
  recording.edit(roomId, { revision: 1, op: insertOp(3, '!') }, { by: 'sam' }, now + 1);

  // Somebody else arriving in an open room is nothing.
  recording.resume(roomId, { document: 'one!', revision: 1 }, now + 2);
  // The last one out, and then the same text back from a store.
  recording.rest(roomId, { document: 'one!', revision: 1 });
  recording.resume(roomId, { document: 'one!', revision: 1 }, now + 3);
  assert.deepEqual(kinds(read(roomId, now + 2000)), ['insert']);

  // Without a store the room comes back as its starter, at revision nought.
  recording.rest(roomId, { document: 'one!', revision: 1 });
  recording.resume(roomId, { document: 'starter', revision: 0 }, now + 4);
  recording.edit(roomId, { revision: 1, op: insertOp(0, '# ') }, { by: 'sam' }, now + 5);
  // And the same revision is not the same text: a store can hand back an older save.
  recording.rest(roomId, { document: '# starter', revision: 1 });
  recording.resume(roomId, { document: 'other', revision: 1 }, now + 6);

  const recorded = read(roomId, now + 4000);
  assert.deepEqual(kinds(recorded), ['insert', 'snapshot', 'insert', 'snapshot']);
  assert.equal(replayOf(recorded).frameAt(3).text, '# starter');
  assert.equal(finalText(recorded), 'other');
});

test('an edit that went by unseen is not papered over: the next arrival starts again from the room', async () => {
  const { roomId, now } = await interview();
  recording.resume(roomId, { document: 'abc', revision: 0 }, now);
  recording.edit(roomId, { revision: 1, op: insertOp(0, 'x') }, { by: 'sam' }, now + 1);
  // Revision 2 never arrives here.
  recording.edit(roomId, { revision: 3, op: insertOp(0, 'z') }, { by: 'sam' }, now + 2);
  recording.edit(roomId, { revision: 4, op: insertOp(0, 'w') }, { by: 'sam' }, now + 3);
  assert.deepEqual(kinds(read(roomId, now + 2000)), ['insert']);

  recording.resume(roomId, { document: 'wzyxabc', revision: 4 }, now + 4);
  recording.edit(roomId, { revision: 5, op: deleteOp(0, 1) }, { by: 'sam' }, now + 5);
  const recorded = read(roomId, now + 4000);
  assert.deepEqual(kinds(recorded), ['insert', 'snapshot', 'delete']);
  assert.equal(finalText(recorded), 'zyxabc');
});

test('a recording that is full says so and stops there, and still takes what browsers report', async () => {
  const { roomId, now } = await interview();
  const chunk = 'x'.repeat(1024 * 1024);
  recording.resume(roomId, { document: '', revision: 0 }, now);
  recording.edit(roomId, { revision: 1, op: insertOp(0, chunk) }, { by: 'sam' }, now + 1);
  recording.edit(roomId, { revision: 2, op: insertOp(0, chunk) }, { by: 'sam' }, now + 2);
  assert.equal(read(roomId, now + 1500).full, false);

  // The third does not fit. Nor does anything after it, however small:
  // the text could not be rebuilt across the gap.
  recording.edit(roomId, { revision: 3, op: insertOp(0, chunk) }, { by: 'sam' }, now + 3);
  recording.edit(roomId, { revision: 4, op: insertOp(0, 'y') }, { by: 'sam' }, now + 4);
  recording.rest(roomId, { document: 'gone', revision: 4 });
  recording.resume(roomId, { document: 'small', revision: 0 }, now + 5);
  recording.note(roomId, { kind: 'paste', by: 'sam', chars: 9 }, now + 6);

  const recorded = read(roomId, now + 4000);
  assert.equal(recorded.full, true);
  assert.deepEqual(kinds(recorded), ['insert', 'insert', 'paste']);
  assert.equal(finalText(recorded).length, 2 * chunk.length);
});

test('each kind of thing a browser reports has its own ceiling, and crowds out nothing else', async () => {
  const { roomId, now } = await interview();
  const most = recording.MAX_OF_A_KIND;
  recording.resume(roomId, { document: '', revision: 0 }, now);
  for (let i = 0; i < most; i++) {
    assert.equal(recording.note(roomId, { kind: 'paste', by: 'sam', chars: 1 }, now + i), true);
  }
  assert.equal(read(roomId, now + 5000).capped, false);

  // One more paste is left out, and the recording says something was.
  assert.equal(recording.note(roomId, { kind: 'paste', by: 'sam', chars: 1 }, now + most), false);
  // Somebody leaving the page still has room, and so does the code.
  assert.equal(recording.note(roomId, { kind: 'away', by: 'sam' }, now + most + 1), true);
  recording.edit(roomId, { revision: 1, op: insertOp(0, 'still recorded') }, { by: 'sam' }, now + most + 2);

  const recorded = read(roomId, now + 100000);
  assert.equal(recorded.capped, true);
  assert.equal(recorded.full, false);
  assert.equal(recorded.events.length, most + 2);
  assert.deepEqual(kinds(recorded).slice(-2), ['away', 'insert']);
  assert.equal(finalText(recorded), 'still recorded');
});

test('only the text the server was told is a starter is marked as one', async () => {
  const { roomId, now } = await interview();
  recording.resume(roomId, { document: '', revision: 0 }, now);
  recording.expect(roomId, ['def solve():\n    pass\n']);
  recording.edit(roomId, { revision: 1, op: insertOp(0, 'def solve():\n    pass\n') }, { by: 'sam' }, now + 1);
  recording.edit(roomId, { revision: 2, op: insertOp(0, 'def solve():\n    pass\n ') }, { by: 'sam' }, now + 2);
  // The question changed, and with it what a starter is.
  recording.expect(roomId, ['other']);
  recording.edit(roomId, { revision: 3, op: insertOp(0, 'def solve():\n    pass\n') }, { by: 'sam' }, now + 3);
  recording.edit(roomId, { revision: 4, op: insertOp(0, 'other') }, { by: 'sam' }, now + 4);

  assert.deepEqual(
    read(roomId, now + 5000).events.map((event) => event.starter),
    [true, undefined, undefined, true]
  );
});

test('a recording can be read only so often, and what is read does not go on changing', async () => {
  const { roomId, now } = await interview();
  recording.resume(roomId, { document: '', revision: 0 }, now);

  const first = recording.read(roomId, now + 5000);
  assert.deepEqual(recording.read(roomId, now + 5000 + recording.READ_GAP_MS - 1), { tooSoon: true });
  recording.edit(roomId, { revision: 1, op: insertOp(0, 'later') }, { by: 'sam' }, now + 5500);
  assert.equal(first.recording.events.length, 0);
  assert.equal(recording.read(roomId, now + 5000 + recording.READ_GAP_MS).recording.events.length, 1);
});

test('past what the server will hold, the recording used longest ago goes, and its host is told so', async () => {
  const hour = interviews.HOST_IDLE_MS;
  const half = 'x'.repeat(1500 * 1000);
  const each = 2 * (half.length + 96);
  const count = Math.floor(recording.MAX_TOTAL_COST / each) + 2;
  // Whatever the tests above recorded is cleared out first, so the sums below are this test's alone.
  recording.sweep(Date.now() + 2 * hour);

  const made = [];
  for (let i = 0; i < count; i++) {
    const { roomId, now } = await interview();
    made.push(roomId);
    // Each a little later than the last, so which was used longest ago is not in doubt.
    recording.resume(roomId, { document: '', revision: 0 }, now + i * 10);
    recording.edit(roomId, { revision: 1, op: insertOp(0, half) }, { by: 'sam' }, now + i * 10 + 1);
    recording.edit(roomId, { revision: 2, op: insertOp(0, half) }, { by: 'sam' }, now + i * 10 + 2);
  }
  const now = Date.now() + count * 10 + 5000;

  // The first two were dropped for the rest. Nothing recorded, and dropped, are not the same answer.
  assert.deepEqual(recording.read(made[0], now), { recording: null, dropped: true });
  assert.deepEqual(recording.read(made[1], now), { recording: null, dropped: true });
  assert.deepEqual(recording.read('never-recorded', now), { recording: null, dropped: false });
  for (const roomId of made.slice(2)) {
    const kept = read(roomId, now);
    assert.equal(kept.events.length, 2, roomId);
    assert.equal(kept.restarted, false);
  }

  // Opened again it is recorded again, and says that what came before is gone.
  recording.resume(made[0], { document: 'back', revision: 2 }, now + 1);
  const again = read(made[0], now + 2000);
  assert.equal(again.restarted, true);
  assert.equal(again.base, 'back');

  // Not left behind for whatever runs after this.
  recording.sweep(now + hour + 5000);
  assert.deepEqual(recording.read(made[1], now + hour + 5000), { recording: null, dropped: false });
});

test('a recording put away and brought back carries on as the one it was', async () => {
  const { roomId, now } = await interview();
  assert.equal(recording.take(roomId), null, 'none to put away');
  assert.equal(recording.idleFor(roomId, now), Infinity);

  recording.resume(roomId, { document: 'ab', revision: 0 }, now);
  recording.edit(roomId, { revision: 1, op: insertOp(2, 'c') }, { by: 'sam', who: 1 }, now + 10);
  assert.equal(recording.unsaved(roomId), true);

  const taken = recording.take(roomId);
  assert.equal(recording.unsaved(roomId), false, 'it counts as saved from the moment it is handed over');
  recording.untake(roomId);
  assert.equal(recording.unsaved(roomId), true, 'unless whoever took it says it could not be kept');
  recording.take(roomId);
  recording.note(roomId, { kind: 'paste', by: 'sam', who: 1, chars: 4 }, now + 20);
  assert.equal(recording.unsaved(roomId), true, 'and anything recorded since is owed again');
  assert.equal(taken.events.length, 1, 'what was handed over does not go on changing');

  // Through JSON, as it goes to the database and comes back.
  const stored = JSON.parse(JSON.stringify(recording.take(roomId)));
  assert.equal(recording.restore(roomId, stored, now + 30), false, 'the one held is the newer');
  recording.forget(roomId);
  assert.equal(recording.has(roomId), false);
  assert.equal(recording.restore(roomId, null, now + 30), false, 'nothing was kept, so nothing is held');
  assert.equal(recording.restore(roomId, stored, now + 5000), true);
  assert.equal(recording.unsaved(roomId), false);
  assert.equal(recording.idleFor(roomId, now + 6000), 1000, 'bringing it back counts as using it');

  // The room opens where it was left, and the next edit follows on.
  recording.resume(roomId, { document: 'abc', revision: 1 }, now + 6000);
  recording.edit(roomId, { revision: 2, op: insertOp(3, 'd') }, { by: 'sam', who: 2 }, now + 6010);
  const back = read(roomId, now + 9000);
  assert.deepEqual(kinds(back), ['insert', 'paste', 'insert']);
  assert.equal(finalText(back), 'abcd');
  assert.equal(back.startedAt, now);
  assert.equal(back.restarted, false);
  recording.forget(roomId);
});

test('a recording dropped for room says so when it comes back short, and not when it had been put away whole', async () => {
  const hour = interviews.HOST_IDLE_MS;
  recording.sweep(Date.now() + 2 * hour);
  const half = 'x'.repeat(1500 * 1000);
  const count = Math.floor(recording.MAX_TOTAL_COST / (2 * (half.length + 96))) + 3;

  const made = [];
  const taken = [];
  // The third is put away whole as well, but is being written again as it goes: that write has nowhere to land.
  recording.inUseWhen((roomId) => roomId === made[2]);
  try {
    for (let i = 0; i < count; i++) {
      const { roomId, now } = await interview();
      made.push(roomId);
      recording.resume(roomId, { document: '', revision: 0 }, now + i * 10);
      recording.edit(roomId, { revision: 1, op: insertOp(0, half) }, { by: 'sam' }, now + i * 10 + 1);
      // The first is put away whole before the rest crowd it out. The second is put away and then added to.
      if (i < 2) taken.push(recording.take(roomId));
      recording.edit(roomId, { revision: 2, op: insertOp(0, half) }, { by: 'sam' }, now + i * 10 + 2);
      if (i !== 1) taken[i] = recording.take(roomId);
    }
  } finally {
    recording.inUseWhen(null);
  }
  const now = Date.now() + count * 10 + 5000;
  for (const roomId of made.slice(0, 3)) assert.equal(recording.has(roomId), false);

  // Nothing of the first was lost by dropping it, so nobody is told anything was.
  assert.deepEqual(recording.read(made[0], now), { recording: null, dropped: false });
  assert.deepEqual(recording.read(made[1], now), { recording: null, dropped: true });
  assert.deepEqual(recording.read(made[2], now), { recording: null, dropped: true });
  recording.forget(made[3]);
  recording.forget(made[4]);
  assert.equal(recording.restore(made[0], taken[0], now), true);
  assert.equal(recording.restore(made[1], taken[1], now), true);
  const whole = read(made[0], now + 1);
  assert.equal(whole.restarted, false);
  assert.equal(whole.events.length, 2);
  const short = read(made[1], now + 1);
  assert.equal(short.restarted, true, 'what came back is short of what was recorded');
  assert.equal(short.events.length, 1);

  recording.sweep(now + hour + 5000);
});

/** Fill an interview's recording with `chunks` edits of `text`, starting at `now`. */
function fill(roomId, text, chunks, now) {
  recording.resume(roomId, { document: '', revision: 0 }, now);
  for (let i = 1; i <= chunks; i++) recording.edit(roomId, { revision: i, op: insertOp(0, text) }, { by: 'mallory', who: 3 }, now + i);
}

test('the recording of a room somebody is in is never the one dropped to make room', async (t) => {
  const hour = interviews.HOST_IDLE_MS;
  recording.sweep(Date.now() + 2 * hour);
  await otRooms.init(null, { lingerMs: 0 });

  // An interview that is happening: two people in the room, who have stopped typing to talk.
  const real = await interview();
  await otRooms.join(real.roomId, 'a-socket', 'priya');
  t.after(() => otRooms.leave(real.roomId, 'a-socket'));
  recording.resume(real.roomId, { document: 'start', revision: 0 }, real.now);
  recording.edit(real.roomId, { revision: 1, op: insertOp(0, 'pasted in one go') }, { by: 'sam', who: 1 }, real.now + 1);

  // And somebody filling the server with recordings of rooms nobody is in,
  // each read again and again so that it always looks the more recently used.
  const half = 'x'.repeat(1500 * 1000);
  const count = Math.floor(recording.MAX_TOTAL_COST / (2 * (half.length + 96))) + 3;
  const made = [];
  let now = real.now + 1000;
  for (let i = 0; i < count; i++) {
    const { roomId } = await interview();
    made.push(roomId);
    fill(roomId, half, 2, (now += 10));
    for (const each of made) recording.read(each, (now += recording.READ_GAP_MS));
  }

  // Room was made, and from among their own.
  assert.ok(made.filter((roomId) => !recording.has(roomId)).length >= 3);
  const kept = read(real.roomId, now + 5000);
  assert.deepEqual(kinds(kept), ['insert']);
  assert.equal(kept.restarted, false);
  assert.equal(kept.full, false);

  recording.sweep(now + hour + 5000);
});

test('with nothing that may be dropped, it is the recording asking for more that goes without', async (t) => {
  const hour = interviews.HOST_IDLE_MS;
  recording.sweep(Date.now() + 2 * hour);
  await otRooms.init(null, { lingerMs: 0 });
  const half = 'x'.repeat(1500 * 1000);
  const each = 2 * (half.length + 96);
  const fits = Math.floor(recording.MAX_TOTAL_COST / each);

  // As many as fit, every one of a room with somebody in it.
  const made = [];
  let now = Date.now();
  const occupy = async () => {
    const { roomId } = await interview();
    await otRooms.join(roomId, 'a-socket', 'sam');
    t.after(() => otRooms.leave(roomId, 'a-socket'));
    return roomId;
  };
  for (let i = 0; i < fits; i++) {
    made.push(await occupy());
    fill(made[i], half, 2, (now += 10));
  }
  const first = made[0];
  const last = made[fits - 1];

  // One more, also with somebody in it: it gets what room is left, stops there, and says so.
  const late = await occupy();
  const line = 'x'.repeat(1000);
  fill(late, line, 2000, (now += 10));
  now += 2000;
  const short = read(late, now + 5000);
  assert.ok(short.events.length > 0 && short.events.length < 2000, `${short.events.length} edits were taken`);
  assert.equal(short.full, true);
  assert.equal(short.capped, false);
  // What a browser reports is smaller, and fits a little longer; then it has no room either, and that is said as well.
  let reported = 0;
  while (reported < 50 && recording.note(late, { kind: 'paste', by: 'sam', who: 1, chars: 9 }, now + 5)) reported++;
  assert.ok(reported < 50, 'reports went on being taken past what the server will hold');
  assert.equal(read(late, now + 9000).capped, true);
  now += 10000;

  // And one with no room even to start is told what one dropped for room is told.
  const later = await occupy();
  recording.resume(later, { document: half, revision: 0 }, (now += 10));
  assert.deepEqual(recording.read(later, now + 5000), { recording: null, dropped: true });
  assert.equal(recording.restore(later, { ...recording.take(first), events: [] }, now), false);

  // Nobody else lost anything to them.
  for (const roomId of [first, last]) {
    const kept = read(roomId, now + 9000);
    assert.equal(kept.events.length, 2, 'a recording of a room somebody is in was cut short');
    assert.equal(kept.full, false);
  }

  // Once a room has emptied, its recording is what makes room for the next.
  otRooms.leave(first, 'a-socket');
  recording.resume(later, { document: half, revision: 0 }, (now += 10));
  assert.equal(recording.has(first), false);
  const started = read(later, now + 20000);
  assert.equal(started.base, half);
  assert.equal(started.restarted, true);

  recording.sweep(now + hour + 60000);
});
