/**
 * The editor and the room's text, kept in step: a real CodeMirror, in a DOM
 * that is not a browser's, bound to a real `ot-core` client, with a real
 * `ot-core` server and a second client for the other person.
 *
 * Run with `npm run test:server`. What is checked each time is the thing that
 * went wrong: that what the editor shows, what its client holds, what the
 * server holds and what the other person holds are one text. The binding the
 * library ships fails the tests about several changes at once, which is why
 * the application has its own.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

// CodeMirror looks for these when it is loaded, so they are there first.
const dom = new JSDOM('<!doctype html><html><body></body></html>', { pretendToBeVisual: true });
for (const [name, value] of Object.entries({ window: dom.window, document: dom.window.document, navigator: dom.window.navigator })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
// It measures text to draw it. Nothing here is drawn, so every measurement is nothing.
const NOWHERE = { left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 };
const createRange = document.createRange.bind(document);
document.createRange = () => Object.assign(createRange(), { getBoundingClientRect: () => NOWHERE, getClientRects: () => [NOWHERE] });
dom.window.Element.prototype.getClientRects = () => [NOWHERE];

const CodeMirror = require('codemirror');
require('codemirror/mode/javascript/javascript');
require('codemirror/mode/python/python');
const { TEXT_OPTIONS, TYPING_PAUSE_MS, bindEditor, groupHistory, caretReports, codePointsIn, codeUnitsFrom } = require('./src/editor-binding');

/** `ot-core` is an ES module, so it is fetched rather than required, once. */
let loading = null;
const otCore = () =>
  (loading ??= Promise.all([
    import('ot-core/client'),
    import('ot-core/server'),
    import('ot-core/codemirror5'),
    import('ot-core/undo'),
    import('ot-core/presence'),
  ]).then(([{ Client }, { Server }, cm5, { attachHistory }, { Presence, track }]) => ({ Client, Server, cm5, attachHistory, Presence, track })));

const at = (line, ch) => ({ line, ch });
const cursorsAt = (...places) => places.map(([line, ch]) => ({ anchor: at(line, ch), head: at(line, ch) }));

/**
 * One person at an editor, and somebody else in the same room without one.
 *
 * Nothing is delivered until `deliver` is called, so a test decides what
 * crosses on the way. `agreed` delivers everything and insists the four
 * copies of the text are the same.
 */
async function room(text, { options = {}, bind = bindEditor, limit } = {}) {
  const { Client, Server, cm5, attachHistory, Presence, track } = await otCore();
  const server = new Server({ document: text });
  const wire = [];
  const clock = { now: 0 };

  const cm = CodeMirror(document.body, { ...TEXT_OPTIONS, ...options });
  cm.setValue(text);
  const mine = new Client({ id: 'me', document: text, revision: 0, send: (op) => wire.push({ from: 'me', op }) });
  const theirs = new Client({ id: 'them', document: text, revision: 0, send: (op) => wire.push({ from: 'them', op }) });
  const clients = { me: mine, them: theirs };

  // Where the other person believes this one's cursor is.
  const presence = new Presence({ onChange: () => {} });
  track(theirs, presence);

  const history = groupHistory(mine, attachHistory, { now: () => clock.now, limit });
  const bound = bind(cm, mine, cm5, { batch: history.batch });
  // Every report of this one's cursor, as well as putting it on the wire.
  const said = [];
  const carets = caretReports(cm, mine, (caret) => {
    said.push(caret);
    wire.push({ from: 'me', caret });
  });
  cm.on('cursorActivity', carets.moved);

  const deliver = (only = () => true) => {
    for (let next = wire.findIndex(only); next !== -1; next = wire.findIndex(only)) {
      const [{ from, op, caret }] = wire.splice(next, 1);
      if (caret) {
        presence.see('me', caret.selection, { revision: caret.revision });
        continue;
      }
      const { ack, broadcast } = server.receive(from, op);
      for (const [id, client] of Object.entries(clients)) {
        if (id !== from && broadcast) client.receive(broadcast);
      }
      clients[from].receive(ack);
      // As the page does on every message from the server.
      carets.say();
    }
  };
  const agreed = () => {
    deliver();
    const shown = cm.getValue();
    assert.equal(mine.document, shown, 'the client holds what the editor shows');
    assert.equal(server.document, shown, 'the server holds what the editor shows');
    assert.equal(theirs.document, shown, 'the other person holds what the editor shows');
    return shown;
  };
  const insertByThem = (position, content) => theirs.edit({ type: 'insert', position, content, length: [...content].length });
  const removeByThem = (position, length) => theirs.edit({ type: 'delete', position, content: '', length });
  /** Type as a person does: one change, marked as typing. */
  const type = (typed) => cm.replaceSelection(typed, null, '+input');
  const press = (which) => {
    cm.operation(() => {
      for (const op of history[which]()) bound.apply(op);
    });
  };

  return { cm, mine, theirs, server, wire, clock, presence, said, history, bound, carets, deliver, agreed, insertByThem, removeByThem, type, press };
}

const javascript = { mode: 'javascript', indentUnit: 2 };
const python = { mode: 'python', indentUnit: 4 };

test('Tab with several lines selected indents each of them, for everybody', async () => {
  for (const lines of [2, 3, 4]) {
    const { cm, agreed } = await room('aa\nbb\ncc\ndd', { options: javascript });
    cm.setSelection(at(0, 0), at(lines - 1, 2));
    cm.execCommand('defaultTab');
    assert.equal(agreed(), ['aa', 'bb', 'cc', 'dd'].map((line, index) => (index < lines ? `  ${line}` : line)).join('\n'));
  }
});

test('Shift-Tab over a block puts each line where the language wants it, for everybody', async () => {
  const { cm, agreed } = await room('function f(){\nreturn 1;\nif (x) {\ny();\n}\n}', { options: javascript });
  cm.execCommand('selectAll');
  cm.execCommand('indentAuto');
  assert.equal(agreed(), 'function f(){\n  return 1;\n  if (x) {\n    y();\n  }\n}');
});

test('taking the indent off several lines takes it off the same lines for everybody', async () => {
  const { cm, agreed } = await room('def f():\n    a = 1\n    b = 2\n    c = 3\n', { options: python });
  cm.setSelection(at(1, 0), at(3, 9));
  cm.execCommand('indentLess');
  assert.equal(agreed(), 'def f():\na = 1\nb = 2\nc = 3\n');
});

test('three cursors type, paste and delete in three places', async () => {
  const { cm, agreed, type } = await room('line0\nline1\nline2\nline3');
  cm.setSelections(cursorsAt([0, 2], [1, 2], [2, 2]));
  type('X');
  assert.equal(agreed(), 'liXne0\nliXne1\nliXne2\nline3');

  cm.replaceSelection('two\nlines', null, 'paste');
  assert.equal(agreed(), 'liXtwo\nlinesne0\nliXtwo\nlinesne1\nliXtwo\nlinesne2\nline3');

  cm.execCommand('delCharBefore');
  assert.equal(agreed(), 'liXtwo\nlinene0\nliXtwo\nlinene1\nliXtwo\nlinene2\nline3');
});

test('three selections are each replaced by what was typed', async () => {
  const { cm, agreed, type } = await room('abcdef\nabcdef\nabcdef\nabcdef');
  cm.setSelections([0, 1, 3].map((line) => ({ anchor: at(line, 1), head: at(line, 4) })));
  type('-');
  assert.equal(agreed(), 'a-ef\na-ef\nabcdef\na-ef');
});

test('characters that are two units to the editor and one to the room are counted as each wants', async () => {
  const { cm, agreed, type } = await room('😀a😀\n😀b😀\n😀c😀\nd', { options: javascript });
  cm.setSelection(at(0, 0), at(2, 5));
  cm.execCommand('defaultTab');
  assert.equal(agreed(), '  😀a😀\n  😀b😀\n  😀c😀\nd');

  // After the first of them on each line, and one of them typed there.
  cm.setSelections(cursorsAt([0, 4], [1, 4], [2, 4]));
  type('🎉');
  assert.equal(agreed(), '  😀🎉a😀\n  😀🎉b😀\n  😀🎉c😀\nd');

  // And three of them selected and typed over.
  cm.setSelections([0, 1, 2].map((line) => ({ anchor: at(line, 2), head: at(line, 6) })));
  type('x');
  assert.equal(agreed(), '  xa😀\n  xb😀\n  xc😀\nd');
});

test('somebody else’s edit arriving between two batches is in the text the second is measured against', async () => {
  const { cm, agreed, deliver, insertByThem, mine } = await room('aa\nbb\ncc\ndd\nee', { options: javascript });
  cm.setSelection(at(0, 0), at(1, 2));
  cm.execCommand('defaultTab');
  // Theirs reaches the server first, and this editor while its own is still unacknowledged.
  insertByThem(0, '// top 😀\n');
  deliver(({ from }) => from === 'them');
  assert.equal(mine.unconfirmed.length > 0, true);
  assert.equal(cm.getValue(), '// top 😀\n  aa\n  bb\ncc\ndd\nee');

  cm.setSelection(at(3, 0), at(5, 2));
  cm.execCommand('defaultTab');
  assert.equal(agreed(), '// top 😀\n  aa\n  bb\n  cc\n  dd\n  ee');

  // And one that arrives when nothing of this editor's is outstanding.
  insertByThem(0, '#');
  deliver();
  cm.setSelection(at(1, 0), at(3, 2));
  cm.execCommand('indentLess');
  assert.equal(agreed(), '#// top 😀\naa\nbb\ncc\n  dd\n  ee');
});

test('what arrives from the room is put in the editor and not sent back', async () => {
  const { cm, wire, agreed, deliver, insertByThem, removeByThem } = await room('hello world');
  insertByThem(5, ',');
  removeByThem(0, 1);
  deliver();
  assert.equal(cm.getValue(), 'ello, world');
  assert.deepEqual(wire, []);
  agreed();
});

test('the whole text set at once is never sent as an edit', async () => {
  const { cm, mine, wire } = await room('the room’s text');
  cm.setValue('something else entirely');
  assert.deepEqual(wire, []);
  assert.equal(mine.document, 'the room’s text');
});

test('once detached, neither side hears the other', async () => {
  const { cm, mine, wire, bound, deliver, insertByThem, type } = await room('abc');
  bound.detach();
  type('x');
  assert.deepEqual(wire, []);
  assert.equal(mine.document, 'abc');

  insertByThem(3, '!');
  deliver();
  assert.equal(mine.document, 'abc!');
  assert.equal(cm.getValue(), 'xabc');
});

test('a carriage return in the room’s text is kept as it is, so nothing after it is counted wrongly', async () => {
  const { cm, agreed, deliver, insertByThem, type } = await room('a\r\nbc');
  assert.equal(cm.getValue(), 'a\r\nbc');
  insertByThem(0, 'x\ry');
  deliver();
  assert.equal(cm.getValue(), 'x\rya\r\nbc');

  cm.setCursor(cm.posFromIndex(cm.getValue().length));
  type('Z');
  assert.equal(agreed(), 'x\rya\r\nbcZ');
});

test('text dropped in with another system’s line endings goes in with line feeds, for everybody', async () => {
  const { cm, wire, agreed } = await room('one\n', { options: javascript });
  cm.setCursor(at(1, 0));
  // How a dropped file or dragged text arrives: not typed, and not through the paste that tidies it.
  cm.replaceSelection('two\r\nthree\rfour\n', null, 'paste');
  assert.ok(wire.length > 0 && wire.every(({ op }) => !JSON.stringify(op).includes('\\r')), 'a carriage return was sent to the room');
  assert.equal(agreed(), 'one\ntwo\nthree\nfour\n');
});

test('typing without a pause is undone as one step, and a pause starts another', async () => {
  const { cm, clock, agreed, type, press } = await room('.');
  cm.setCursor(at(0, 0));
  for (const key of 'abc') {
    type(key);
    clock.now += 100;
  }
  clock.now += TYPING_PAUSE_MS + 1;
  for (const key of 'xyz') {
    type(key);
    clock.now += 100;
  }
  assert.equal(agreed(), 'abcxyz.');

  press('undo');
  assert.equal(agreed(), 'abc.');
  press('undo');
  assert.equal(agreed(), '.');
  // Nothing left to undo, and the key does nothing.
  press('undo');
  assert.equal(agreed(), '.');

  press('redo');
  assert.equal(agreed(), 'abc.');
  press('redo');
  assert.equal(agreed(), 'abcxyz.');
  press('redo');
  assert.equal(agreed(), 'abcxyz.');
});

test('typing over a selection is one step, and so is a key that changes several lines', async () => {
  const { cm, clock, agreed, type, press } = await room('hello world\nbb\ncc', { options: javascript });
  cm.setSelection(at(0, 0), at(0, 5));
  type('J');
  assert.equal(agreed(), 'J world\nbb\ncc');
  press('undo');
  assert.equal(agreed(), 'hello world\nbb\ncc');
  press('redo');
  assert.equal(agreed(), 'J world\nbb\ncc');

  clock.now += TYPING_PAUSE_MS + 1;
  cm.setSelection(at(0, 0), at(2, 2));
  cm.execCommand('defaultTab');
  assert.equal(agreed(), '  J world\n  bb\n  cc');
  press('undo');
  assert.equal(agreed(), 'J world\nbb\ncc');
});

test('a paste is a step of its own, however soon typing follows it', async () => {
  const { cm, agreed, type, press } = await room('');
  type('a');
  cm.replaceSelection('PASTED', null, 'paste');
  type('b');
  type('c');
  assert.equal(agreed(), 'aPASTEDbc');
  press('undo');
  assert.equal(agreed(), 'aPASTED');
  press('undo');
  assert.equal(agreed(), 'a');
  press('undo');
  assert.equal(agreed(), '');
});

test('typing after an undo is a new step, and ends what could be redone', async () => {
  const { agreed, type, press } = await room('');
  type('a');
  type('b');
  press('undo');
  type('c');
  type('d');
  assert.equal(agreed(), 'cd');
  press('redo');
  assert.equal(agreed(), 'cd');
  press('undo');
  assert.equal(agreed(), '');
});

test('undo takes out what is left of your own step and nothing of anybody else’s', async () => {
  const { cm, clock, agreed, deliver, insertByThem, removeByThem, type, press } = await room('');
  for (const key of 'abc') type(key);
  clock.now += TYPING_PAUSE_MS + 1;
  for (const key of 'xy') type(key);
  deliver();
  // They take out the y, and put something of their own in front.
  removeByThem(4, 1);
  insertByThem(0, 'THEIRS ');
  deliver();
  assert.equal(cm.getValue(), 'THEIRS abcx');

  // The second step has one edit left in it. Undoing it does not reach into the first.
  press('undo');
  assert.equal(agreed(), 'THEIRS abc');
  press('undo');
  assert.equal(agreed(), 'THEIRS ');
  press('redo');
  assert.equal(agreed(), 'THEIRS abc');
});

test('a step somebody else has already deleted all of is passed over', async () => {
  const { cm, clock, agreed, deliver, removeByThem, type, press } = await room('');
  for (const key of 'abc') type(key);
  clock.now += TYPING_PAUSE_MS + 1;
  for (const key of 'xy') type(key);
  deliver();
  removeByThem(3, 2);
  deliver();
  assert.equal(cm.getValue(), 'abc');
  press('undo');
  assert.equal(agreed(), '');
});

test('when the oldest edits are forgotten, the steps still end where they did', async () => {
  const { clock, agreed, type, press } = await room('', { limit: 4 });
  // Three steps of two keys each, and room to remember four keys.
  for (const pair of ['ab', 'cd', 'ef']) {
    for (const key of pair) type(key);
    clock.now += TYPING_PAUSE_MS + 1;
  }
  assert.equal(agreed(), 'abcdef');
  press('undo');
  assert.equal(agreed(), 'abcd');
  press('undo');
  assert.equal(agreed(), 'ab');
  press('undo');
  assert.equal(agreed(), 'ab');
});

/** Where the other person has this one's cursor, and where it is. */
const carets = ({ cm, presence }) => ({
  seen: presence.get('me')?.selection.head,
  is: codePointsIn(cm.getValue(), cm.indexFromPos(cm.getCursor())),
});
/** Long enough for what `moved` put off. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

test('a cursor is reported where it is, after typing and after a paste in the middle of a line', async () => {
  const here = await room('hello 😀 world');
  const { cm, agreed, type } = here;
  cm.setCursor(at(0, 5));
  await settle();
  agreed();
  assert.deepEqual(carets(here), { seen: 5, is: 5 });

  for (const key of 'XYZ') {
    type(key);
    await settle();
    agreed();
    assert.equal(carets(here).seen, carets(here).is);
  }
  assert.equal(carets(here).is, 8);

  cm.replaceSelection('a paste of some length 🎉', null, 'paste');
  await settle();
  assert.equal(agreed(), 'helloXYZa paste of some length 🎉 😀 world');
  assert.deepEqual(carets(here), { seen: 32, is: 32 });

  // Past the emoji, the editor counts two for it and the room one.
  cm.setCursor(at(0, cm.getLine(0).length));
  await settle();
  agreed();
  assert.equal(carets(here).seen, carets(here).is);
  assert.equal(codeUnitsFrom(cm.getValue(), carets(here).seen), cm.getValue().length);
});

test('nothing is said of the cursor while something typed is unacknowledged, and then it is said once', async () => {
  const { cm, mine, said, agreed, type } = await room('hello world');
  cm.setCursor(at(0, 5));
  await settle();
  agreed();
  assert.deepEqual(said, [{ selection: { anchor: 5, head: 5 }, revision: 0 }]);

  type('X');
  type('Y');
  await settle();
  assert.equal(said.length, 1);
  assert.equal(mine.unconfirmed.length, 2);

  agreed();
  assert.deepEqual(said.slice(1), [{ selection: { anchor: 7, head: 7 }, revision: 2 }]);
});

test('somebody else typing before the cursor moves it for them too', async () => {
  const here = await room('hello world');
  const { cm, agreed, deliver, insertByThem } = here;
  cm.setCursor(at(0, 5));
  await settle();
  agreed();
  insertByThem(0, '>> ');
  deliver();
  await settle();
  agreed();
  assert.deepEqual(carets(here), { seen: 8, is: 8 });
});
