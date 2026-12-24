/**
 * What a program printed, as the sandbox reports it.
 *
 * Run with `npm run test:server`. It is the real public/run-frame.js that
 * runs, both halves of it, with the real Pyodide: what stands in is the
 * browser. The page's half is given a window that is an object, and its
 * Worker is a thread of this process, which can be stopped mid-loop just as a
 * browser's can. So the time limit here is the frame's own.
 *
 * What cannot be checked this way is the frame's policy, which is the
 * browser's to keep: see page-policies.test.js and e2e/two-people.mjs.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { Worker } = require('node:worker_threads');

const source = readFileSync(path.join(__dirname, 'public', 'run-frame.js'), 'utf8');

/*
 * Run in the thread before the frame's own Worker code, to make the thread
 * look like a browser's Worker to that code and to Pyodide. A file's path
 * stands for the address of a script, since nothing here can import from a
 * Blob; a program's own script is evaluated from the text it was made of.
 */
const AS_A_BROWSER_WORKER = `
const { parentPort } = require('node:worker_threads');
const { pathToFileURL } = require('node:url');
globalThis.self = globalThis;
globalThis.location = new URL('https://frame.invalid/run-frame.html');
globalThis.WorkerGlobalScope = class { static [Symbol.hasInstance](it) { return it === globalThis; } };
process.browser = true;
self.postMessage = (message) => parentPort.postMessage(message);
self.addEventListener = (type, heard) => {
  if (type === 'message') parentPort.on('message', (data) => heard({ data }));
};
const scripts = new Map();
const NodeBlob = Blob;
globalThis.Blob = class extends NodeBlob {
  constructor(parts, options) {
    super(parts, options);
    this.written = parts.join('');
  }
};
URL.createObjectURL = (thing) => {
  if (typeof thing === 'string') return pathToFileURL(thing).href;
  scripts.set('script:' + scripts.size, thing.written);
  return 'script:' + (scripts.size - 1);
};
URL.revokeObjectURL = () => {};
// Nothing but a script made here, which is what the frame's policy allows.
self.importScripts = (address) => {
  if (!scripts.has(address)) throw new Error('refused to load ' + address);
  (0, eval)(scripts.get(address));
};
`;

class BrowserWorker {
  constructor(script) {
    this.thread = new Worker(AS_A_BROWSER_WORKER + script.written, { eval: true });
    this.thread.on('message', (data) => this.onmessage?.({ data }));
    this.thread.on('error', (error) => this.onerror?.({ message: String(error), preventDefault() {} }));
  }

  postMessage(message) {
    this.thread.postMessage(message);
  }

  terminate() {
    this.thread.terminate();
  }
}

const PYODIDE = path.join(__dirname, 'node_modules', 'pyodide');
const file = (name, type) => new Blob([readFileSync(path.join(PYODIDE, name))], { type });
let runtime = null;
/** Pyodide's files as the application hands them over, but for the two scripts: see above. */
const python = () =>
  (runtime ??= {
    'pyodide.mjs': path.join(PYODIDE, 'pyodide.mjs'),
    'pyodide.asm.mjs': path.join(PYODIDE, 'pyodide.asm.mjs'),
    'pyodide.asm.wasm': file('pyodide.asm.wasm', 'application/wasm'),
    'python_stdlib.zip': file('python_stdlib.zip', 'application/zip'),
    'pyodide-lock.json': file('pyodide-lock.json', 'application/json'),
  });

/**
 * Run one program as the application does: load the frame, tell it the
 * language, wait to be told it is ready, hand over the program.
 *
 * @returns {Promise<{ output: string, pieces: string[], status: string, truncated: boolean }>}
 */
function run(language, code, { timeoutMs = 5000, maxOutput = 64 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    const pieces = [];
    let truncated = false;
    let tell = null;
    const giveUp = setTimeout(() => reject(new Error(`the frame said nothing more after ${JSON.stringify(pieces)}`)), 60000);
    const parent = {
      postMessage(message) {
        if (message.type === 'frame-ready') {
          // Not from inside the frame's own script, which is still running.
          setImmediate(() => tell({ type: 'prepare', language, maxOutput, runtime: language === 'python' ? python() : undefined }));
        } else if (message.type === 'prepared') {
          tell({ type: 'run', code, timeoutMs });
        } else if (message.type === 'output') {
          pieces.push(message.text);
        } else if (message.type === 'truncated') {
          truncated = true;
        } else if (message.type === 'done') {
          clearTimeout(giveUp);
          resolve({ output: pieces.join(''), pieces, status: message.status, truncated });
        }
      },
    };
    const listeners = [];
    const window = { parent, addEventListener: (type, heard) => listeners.push(heard) };
    tell = (data) => listeners.forEach((heard) => heard({ source: parent, data }));
    class Script {
      constructor(parts) {
        this.written = parts.join('');
      }
    }
    const addresses = { createObjectURL: (script) => script, revokeObjectURL() {} };
    new Function('window', 'Worker', 'Blob', 'URL', source)(window, BrowserWorker, Script, addresses);
  });
}

const lines = (...all) => all.join('\n');

test('Python: a line that is never finished is printed', async () => {
  const result = await run('python', 'print("Enter a number: ", end="")');
  assert.deepEqual(result, { output: 'Enter a number: ', pieces: ['Enter a number: '], status: 'ok', truncated: false });
});

test('Python: what is written to the two streams comes out in the order it was written', async () => {
  const result = await run(
    'python',
    lines(
      'import sys',
      'print("one ", end="")',
      'print("two ", end="", file=sys.stderr)',
      'sys.stdout.write("three ")',
      'sys.stderr.write("four\\n")',
      'print("five")',
      'print("six", end="", file=sys.stderr)'
    )
  );
  assert.equal(result.output, 'one two three four\nfive\nsix');
  assert.equal(result.status, 'ok');
});

test('Python: a program that fails has said what it said first, and the traceback starts a line of its own', async () => {
  const result = await run(
    'python',
    lines('import sys', 'print("so far", end="")', 'print(" so bad", end="", file=sys.stderr)', 'raise ValueError("boom")')
  );
  assert.equal(
    result.output,
    'so far so bad\nTraceback (most recent call last):\n  File "<exec>", line 4, in <module>\nValueError: boom\n'
  );
  assert.equal(result.status, 'error');
});

test('Python: a traceback after a finished line is not pushed down by an empty one', async () => {
  const result = await run('python', lines('print("fine")', 'raise ValueError("boom")'));
  assert.equal(result.output, 'fine\nTraceback (most recent call last):\n  File "<exec>", line 2, in <module>\nValueError: boom\n');
});

test('Python: a program stopped by the time limit has said what it said before it', async () => {
  const result = await run('python', lines('import sys', 'print("thinking", end="")', 'print("...", end="", file=sys.stderr)', 'while True:', '    pass'), {
    timeoutMs: 1500,
  });
  assert.equal(result.output, 'thinking...');
  assert.equal(result.status, 'timeout');
});

test('Python: bytes, characters of more than one, and the streams Python started with', async () => {
  const result = await run(
    'python',
    lines(
      'import sys',
      'sys.stdout.buffer.write("é😀 ".encode())',
      'print("naïve 🐍", end="")',
      // Held by Python until the end, which is where it comes out.
      'sys.__stdout__.write(" kept")'
    )
  );
  assert.equal(result.output, 'é😀 naïve 🐍 kept');
  assert.equal(result.status, 'ok');
});

test('Python: the program starts with nothing of ours in its names', async () => {
  const result = await run('python', 'print([name for name in ("io", "sys", "unbuffered", "flush") if name in dir()], end="")');
  assert.equal(result.output, '[]');
});

test('Python: output stops at the limit, in the middle of a line too', async () => {
  const result = await run('python', lines('print("abc")', 'print("x" * 100, end="")'), { maxOutput: 10 });
  assert.equal(result.output, 'abc\nxxxxxx');
  assert.equal(result.truncated, true);
});

test('JavaScript is printed as it was: a line for each call, and an error after them', async () => {
  const result = await run('javascript', lines('console.log("one", 2, { three: 3 });', 'console.error("four");', 'throw new RangeError("five");'));
  assert.equal(result.output, 'one 2 {"three":3}\nfour\nRangeError: five\n');
  assert.equal(result.status, 'error');
});
