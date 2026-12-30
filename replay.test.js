/**
 * Playing a recording back: the text at any point, and what is pointed out.
 *
 * Run with `npm run test:server`. Here rather than beside src/replay.js
 * because that is where the script looks, and because the recordings the
 * server makes are played with this same module in recording.test.js and
 * collab-socket.test.js.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { replayOf, countBy, markersOf, describe, clock, span, BULK_CHARS } = require('./src/replay');

const insert = (at, position, text, by = 'sam') => ({ at, kind: 'insert', by, position, text });
const remove = (at, position, length, by = 'sam') => ({ at, kind: 'delete', by, position, length });
const textAt = (recording, count) => replayOf(recording).frameAt(count).text;

test('edits are applied in order, and the last one says what it touched', () => {
  const recording = { base: 'ab', events: [insert(1, 1, 'XY'), remove(2, 0, 1), insert(3, 3, '!')] };
  const replay = replayOf(recording);

  assert.equal(replay.fits, 3);
  assert.deepEqual(replay.frameAt(0), { count: 0, text: 'ab', touched: null });
  assert.deepEqual(replay.frameAt(1), { count: 1, text: 'aXYb', touched: { from: 1, to: 3 } });
  assert.deepEqual(replay.frameAt(2), { count: 2, text: 'XYb', touched: { from: 0, to: 0 } });
  assert.deepEqual(replay.frameAt(3), { count: 3, text: 'XYb!', touched: { from: 3, to: 4 } });
  // Past the end is the end, and before the start is the start.
  assert.equal(replay.frameAt(99).text, 'XYb!');
  assert.equal(replay.frameAt(-1).text, 'ab');
});

test('positions count whole characters, so an emoji is one', () => {
  const recording = { base: 'a😀b', events: [insert(1, 2, '🎉'), remove(2, 1, 2), insert(3, 1, 'z')] };

  assert.equal(textAt(recording, 1), 'a😀🎉b');
  assert.equal(textAt(recording, 2), 'ab');
  assert.equal(textAt(recording, 3), 'azb');
  // What was touched is in the string's own units, which is what an editor wants.
  assert.deepEqual(replayOf(recording).frameAt(1).touched, { from: 3, to: 5 });
});

test('an edit that does not fit ends the playback there, and nothing after it is shown', () => {
  const pastTheEnd = { base: 'abc', events: [insert(1, 3, 'd'), insert(2, 9, 'x'), insert(3, 0, 'y')] };
  const replay = replayOf(pastTheEnd);
  assert.equal(replay.fits, 1);
  assert.equal(replay.frameAt(3).text, 'abcd');
  assert.equal(replay.frameAt(3).count, 1);

  assert.equal(replayOf({ base: 'abc', events: [remove(1, 2, 2)] }).fits, 0);
  for (const broken of [
    { at: 1, kind: 'insert', position: 0 },
    { at: 1, kind: 'insert', position: -1, text: 'x' },
    { at: 1, kind: 'insert', position: 0.5, text: 'x' },
    { at: 1, kind: 'delete', position: 0, length: -1 },
    { at: 1, kind: 'delete', position: 0 },
    { at: 1, kind: 'snapshot' },
  ]) {
    assert.equal(replayOf({ base: 'abc', events: [broken] }).fits, 0, JSON.stringify(broken));
  }
});

test('a reopened room carries on from the text it was reopened with', () => {
  const recording = {
    base: 'first',
    events: [insert(1, 5, '!'), { at: 2, kind: 'snapshot', text: 'second' }, insert(3, 0, '> ')],
  };
  assert.equal(textAt(recording, 1), 'first!');
  assert.equal(textAt(recording, 2), 'second');
  assert.equal(textAt(recording, 3), '> second');
});

// Twice over: a recording with no character wider than one unit of a string
// is replayed without counting characters, and has to come out the same.
for (const [what, start, pieces] of [
  ['with emoji in it', 'start😀', ['a', 'é', '😀', '\n', 'xyz']],
  ['of plain text', 'start', ['a', 'é', 'q', '\n', 'xyz']],
]) {
  test(`any point in a recording ${what} can be asked for in any order and is what playing from the start gives`, () => {
    // A long recording, so the kept texts are used; made the same way every run.
    let seed = 7;
    const random = (below) => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed % below;
    };
    const events = [];
    const expected = [start];
    const characters = Array.from(start);
    for (let i = 0; i < 1500; i++) {
      const kind = random(10);
      if (kind === 0) {
        events.push({ at: i, kind: 'paste', by: 'sam', chars: 3 });
      } else if (kind < 4 && characters.length > 0) {
        const position = random(characters.length);
        const length = 1 + random(Math.min(3, characters.length - position));
        characters.splice(position, length);
        events.push(remove(i, position, length));
      } else {
        const position = random(characters.length + 1);
        const text = pieces[random(pieces.length)];
        characters.splice(position, 0, ...Array.from(text));
        events.push(insert(i, position, text));
      }
      expected.push(characters.join(''));
    }

    const replay = replayOf({ base: start, events });
    assert.equal(replay.fits, events.length);
    for (const count of [1500, 0, 199, 200, 201, 1499, 400, 399, 1000, 1001, 1002, 3, 1500]) {
      assert.equal(replay.frameAt(count).text, expected[count], `after ${count} events`);
    }
    for (let i = 0; i < 300; i++) {
      const count = random(events.length + 1);
      assert.equal(replay.frameAt(count).text, expected[count], `after ${count} events`);
    }
  });
}

test('going back says what the last edit touched, the same as playing up to there does', () => {
  // Long enough that going back starts from a kept frame and not from the top.
  const events = [];
  let length = 0;
  for (let i = 0; i < 450; i++) {
    // The last thing before one kept frame is not an edit: what was touched is still the edit before it.
    events.push(i === 399 ? { at: i, kind: 'paste', by: 'sam', chars: 3 } : insert(i, length++, 'a'));
  }
  const recording = { base: '', events };

  const replay = replayOf(recording);
  assert.equal(replay.fits, 450);
  assert.deepEqual(replay.frameAt(450).touched, { from: 448, to: 449 });
  for (const count of [200, 400, 401, 1, 0]) {
    assert.deepEqual(replay.frameAt(count), replayOf(recording).frameAt(count), `after ${count} events`);
  }
  assert.deepEqual(replay.frameAt(200).touched, { from: 199, to: 200 });
  assert.deepEqual(replay.frameAt(400).touched, { from: 398, to: 399 });
  assert.equal(replay.frameAt(0).touched, null);
});

test('how many events had happened by a time', () => {
  const events = [1000, 1000, 2000, 5000].map((at) => ({ at }));
  assert.equal(countBy(events, 999), 0);
  assert.equal(countBy(events, 1000), 2);
  assert.equal(countBy(events, 4999), 3);
  assert.equal(countBy(events, 5000), 4);
  assert.equal(countBy([], 5000), 0);
});

test('text that arrives at once is always pointed out, and a paste report only says what to call it', () => {
  const long = 'x'.repeat(BULK_CHARS);
  const markers = markersOf({
    until: 200000,
    events: [
      // Reported as a paste, as a browser does a moment after: listed once, as the paste.
      insert(1000, 0, long),
      { at: 1500, kind: 'paste', by: 'sam', chars: 50 },
      // Nothing reported. The server saw it arrive whole, so it is listed.
      insert(20000, 0, long),
      // Somebody else's paste says nothing about it.
      { at: 40000, kind: 'paste', by: 'priya', chars: 60 },
      insert(40100, 0, long),
      // Changing the language just before is no cover for it.
      { at: 60000, kind: 'language', by: 'sam', language: 'python' },
      insert(60050, 0, long),
      // Unless it is the starter, which only the server can say it is.
      { ...insert(80000, 0, long), starter: true },
      // A browser that reports less than arrived is shown what arrived.
      insert(100000, 0, 'x'.repeat(900)),
      { at: 100400, kind: 'paste', by: 'sam', chars: 1 },
      // And one that reports more than any one edit carried is taken at its word.
      { at: 120000, kind: 'paste', by: 'sam', chars: 4000 },
      insert(120100, 0, long),
      // A report too long before or after is about something else.
      { at: 140000, kind: 'paste', by: 'sam', chars: 5 },
      insert(143001, 0, long),
      // Ordinary typing is not listed at all.
      insert(170000, 0, 'x'.repeat(BULK_CHARS - 1)),
      remove(171000, 0, 80),
    ],
  });

  assert.deepEqual(
    markers.map(({ kind, at, by, chars }) => [kind, at, by, chars]),
    [
      ['paste', 1500, 'sam', 50],
      ['bulk', 20000, 'sam', 50],
      ['paste', 40000, 'priya', 60],
      ['bulk', 40100, 'sam', 50],
      ['language', 60000, 'sam', undefined],
      ['bulk', 60050, 'sam', 50],
      ['paste', 100400, 'sam', 900],
      ['paste', 120000, 'sam', 4000],
      ['paste', 140000, 'sam', 5],
      ['bulk', 143001, 'sam', 50],
    ]
  );
  assert.equal(describe(markers[0]), 'sam pasted 50 characters');
  assert.equal(describe(markers[1]), '50 characters from sam arrived at once');
  assert.equal(describe(markers[4]), 'sam switched to Python');
});

test('two connections that gave the same name are not taken for one person', () => {
  const long = 'x'.repeat(BULK_CHARS);
  const markers = markersOf({
    until: 100000,
    events: [
      { at: 1000, kind: 'away', by: 'sam', who: 1 },
      // Another "sam" coming back, or leaving the room, does not bring the first one back.
      { at: 2000, kind: 'back', by: 'sam', who: 2 },
      { at: 3000, kind: 'left', by: 'sam', who: 2 },
      // Nor does that one's paste report put a name to what this one sent.
      { at: 50000, kind: 'paste', by: 'sam', who: 2, chars: 60 },
      { ...insert(50100, 0, long), who: 1 },
      { at: 61000, kind: 'back', by: 'sam', who: 1 },
    ],
  });

  assert.deepEqual(
    markers.map(({ kind, at, ms, open }) => [kind, at, ms, open]),
    [
      ['away', 1000, 60000, false],
      ['left', 3000, undefined, undefined],
      ['paste', 50000, undefined, undefined],
      ['bulk', 50100, undefined, undefined],
    ]
  );
});

test('time away runs until whoever it was came back, left the room, or the recording ends', () => {
  const markers = markersOf({
    until: 100000,
    events: [
      { at: 1000, kind: 'away', by: 'sam' },
      // Said twice: still one time away.
      { at: 2000, kind: 'away', by: 'sam' },
      { at: 41000, kind: 'back', by: 'sam' },
      // Coming back without having left is nothing.
      { at: 42000, kind: 'back', by: 'sam' },
      { at: 50000, kind: 'away', by: 'lee' },
      { at: 55000, kind: 'left', by: 'lee' },
      { at: 90000, kind: 'away', by: 'sam' },
    ],
  });

  assert.deepEqual(markers, [
    { kind: 'away', at: 1000, by: 'sam', ms: 40000, open: false },
    { kind: 'away', at: 50000, by: 'lee', ms: 5000, open: false },
    { kind: 'left', at: 55000, by: 'lee' },
    { kind: 'away', at: 90000, by: 'sam', ms: 10000, open: true },
  ]);
  assert.equal(describe(markers[0]), 'sam was away from the page for 40 s');
  assert.equal(describe(markers[3]), 'sam left the page and had not come back');
});

test('everything that happened is said in words, with or without a name', () => {
  assert.equal(describe({ kind: 'paste', chars: 1 }), 'Somebody pasted 1 character');
  assert.equal(describe({ kind: 'paste', by: 'sam', chars: 12345 }), 'sam pasted 12,345 characters');
  assert.equal(describe({ kind: 'joined', by: 'sam' }), 'sam joined');
  assert.equal(describe({ kind: 'left', by: 'sam' }), 'sam left the room');
  assert.equal(describe({ kind: 'ended', by: 'priya' }), 'priya ended the interview');
  assert.equal(describe({ kind: 'reopened', by: 'priya' }), 'priya reopened the interview');
  assert.equal(describe({ kind: 'run', by: 'sam', status: 'ok' }), 'sam ran the code');
  assert.equal(describe({ kind: 'run', by: 'sam', status: 'error' }), 'sam ran the code, and it failed');
  assert.equal(describe({ kind: 'run', by: 'sam', status: 'timeout' }), 'sam ran the code, and it ran out of time');
  assert.equal(describe({ kind: 'question', by: 'priya', title: 'Two sum' }), 'priya set the question: Two sum');
  assert.equal(describe({ kind: 'question', by: 'priya', title: null }), 'priya removed the question');
  assert.equal(describe({ kind: 'language', by: 'priya', language: 'cobol' }), 'priya switched to another language');
  assert.match(describe({ kind: 'snapshot' }), /carries on from the code the room held/);

  const reopened = markersOf({ until: 9, events: [{ at: 5, kind: 'snapshot', text: 'the whole document' }] });
  assert.deepEqual(reopened, [{ kind: 'snapshot', at: 5 }]);
});

test('times read the way a clock and a person say them', () => {
  assert.equal(clock(0), '0:00');
  assert.equal(clock(-5), '0:00');
  assert.equal(clock(247999), '4:07');
  assert.equal(clock(3765000), '1:02:45');
  assert.equal(span(200), '1 s');
  assert.equal(span(40400), '40 s');
  assert.equal(span(120000), '2 min');
  assert.equal(span(125000), '2 min 5 s');
});

/** Where character number `position` starts, found the way it used to be: by walking there from the top. */
function walkedTo(text, position) {
  let index = 0;
  for (let seen = 0; seen < position; seen++) {
    if (index >= text.length) return null;
    const high = text.charCodeAt(index) >= 0xd800 && text.charCodeAt(index) <= 0xdbff;
    const low = text.charCodeAt(index + 1) >= 0xdc00 && text.charCodeAt(index + 1) <= 0xdfff;
    index += high && low ? 2 : 1;
  }
  return index;
}

/** A recording played the slow way, one walk from the top for each edit: every text, and what each edit touched. */
function walked({ base, events }) {
  const frames = [{ text: base, touched: null }];
  let text = base;
  let touched = null;
  for (const event of events) {
    if (event.kind === 'snapshot') {
      text = event.text;
      touched = { from: 0, to: 0 };
    } else if (event.kind === 'insert') {
      const from = walkedTo(text, event.position);
      text = text.slice(0, from) + event.text + text.slice(from);
      touched = { from, to: from + event.text.length };
    } else if (event.kind === 'delete') {
      const from = walkedTo(text, event.position);
      const end = walkedTo(text, event.position + event.length);
      text = text.slice(0, from) + text.slice(end);
      touched = { from, to: from };
    }
    frames.push({ text, touched });
  }
  return frames;
}

const charactersIn = (text) => Array.from(text).length;

test('wide characters, halves of them and halves that meet are found where walking from the top finds them', () => {
  const HIGH = '\uD83D';
  const LOW = '\uDE00';
  // Halves on their own are not anything an editor sends. A recording is
  // still only a file, and what is in it is played as it always was.
  const pieces = ['a', 'xyz', '😀', '🎉🎉', HIGH, LOW, `${LOW}${HIGH}`, `b${HIGH}`, `${LOW}c`, '\n', `é${'😀'.repeat(40)}é`];
  for (const seed0 of [3, 11, 2024]) {
    let seed = seed0;
    const random = (below) => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed % below;
    };
    const base = `start${HIGH}😀${LOW}`;
    const events = [];
    let text = base;
    for (let i = 0; i < 2500; i++) {
      const size = charactersIn(text);
      const kind = random(20);
      if (kind === 0) {
        events.push({ at: i, kind: 'snapshot', text: `again 😀${pieces[random(pieces.length)]}` });
      } else if (kind === 1) {
        events.push({ at: i, kind: 'paste', by: 'sam', chars: 3 });
      } else if (kind < 9 && size > 0) {
        const position = random(size);
        events.push(remove(i, position, 1 + random(Math.min(4, size - position))));
      } else {
        events.push(insert(i, random(size + 1), pieces[random(pieces.length)]));
      }
      text = walked({ base: text, events: [events.at(-1)] })[1].text;
    }

    const recording = { base, events };
    const expected = walked(recording);
    const replay = replayOf(recording);
    assert.equal(replay.fits, events.length);
    // Forwards one at a time, which carries on from the frame before; then anywhere, in any order.
    for (let count = 0; count <= events.length; count++) {
      const frame = replay.frameAt(count);
      assert.equal(frame.text, expected[count].text, `seed ${seed0}, after ${count} events`);
      if (events[count - 1]?.kind !== 'paste') assert.deepEqual(frame.touched, expected[count].touched, `seed ${seed0}, after ${count} events`);
    }
    for (let i = 0; i < 400; i++) {
      const count = random(events.length + 1);
      assert.equal(replay.frameAt(count).text, expected[count].text, `seed ${seed0}, after ${count} events`);
    }
  }

  // And where the text ends is where it ended: one character past it does not fit.
  assert.equal(replayOf({ base: 'a😀', events: [insert(1, 2, '!')] }).fits, 1);
  assert.equal(replayOf({ base: 'a😀', events: [insert(1, 3, '!')] }).fits, 0);
  assert.equal(replayOf({ base: 'a😀b', events: [remove(1, 1, 2)] }).frameAt(1).text, 'a');
  assert.equal(replayOf({ base: 'a😀b', events: [remove(1, 1, 3)] }).fits, 0);
});

test('one emoji in a long recording does not make it slow to open', () => {
  // As long as a recording gets, in a file of a size people write: typed at
  // the end, with the emoji near the top. Each edit used to be a walk past
  // every character before it, and this took seconds; without the emoji, milliseconds.
  const base = `// 😀\n${'const answer = 42;\n'.repeat(1500)}`;
  const start = Array.from(base).length;
  const events = [];
  for (let i = 0; i < 30000; i++) events.push(insert(i, start + i, 'x'));
  const recording = { base, events };

  const began = process.hrtime.bigint();
  const replay = replayOf(recording);
  const { text } = replay.frameAt(events.length);
  const took = Number(process.hrtime.bigint() - began) / 1e6;

  assert.equal(replay.fits, events.length);
  assert.equal(text, base + 'x'.repeat(30000));
  assert.ok(took < 1000, `took ${Math.round(took)} ms`);

  // The worst there is: every character wide, and every edit in front of all of them.
  const crowded = { base: '😀'.repeat(20000), events: Array.from({ length: 30000 }, (_, i) => insert(i, 0, 'x')) };
  const beganCrowded = process.hrtime.bigint();
  assert.equal(replayOf(crowded).fits, 30000);
  const tookCrowded = Number(process.hrtime.bigint() - beganCrowded) / 1e6;
  assert.ok(tookCrowded < 2500, `took ${Math.round(tookCrowded)} ms`);
});

test('connections are told apart by their numbers, whichever way the numbers were given out', () => {
  // A recording made before a restart and carried on after it: the first
  // server counted its connections up from one, and so did the second, so
  // two people had the same number. One made now has numbers nobody shares.
  const counted = 1;
  const drawn = 2 ** 40 + 12345;
  const events = [
    { at: 1000, kind: 'away', by: 'sam', who: counted },
    { at: 2000, kind: 'away', by: 'sam', who: drawn },
    { at: 3000, kind: 'back', by: 'sam', who: drawn },
    insert(4000, 0, 'x'.repeat(BULK_CHARS), 'sam'),
    { at: 4100, kind: 'paste', by: 'sam', who: drawn, chars: 10 },
  ];
  events[3].who = counted;
  const markers = markersOf({ events, until: 9000 });

  assert.deepEqual(
    markers.map(({ kind, ms, open }) => [kind, ms, open]),
    [
      ['away', 8000, true],
      ['away', 1000, false],
      // Text from one connection and a paste reported by the other are two things.
      ['bulk', undefined, undefined],
      ['paste', undefined, undefined],
    ]
  );
});
