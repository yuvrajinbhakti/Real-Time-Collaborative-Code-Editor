/**
 * What is sent to the compiler service, what is made of its answer, and how
 * often it is asked.
 *
 * Run with `npm run test:server`. The service here is a stand-in that notes
 * what it was asked, so nothing leaves the machine. The answers it gives are
 * the shapes godbolt.org gave for each case when this was written.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { compilerService, fromEnvironment, switchedOff, served, inAnyFile, PER_CALLER, PER_SITE, MOST_AT_ONCE, MOST_AT_ONCE_EACH, REST_AFTER_LIMITED_MS } = require('./compiler-service');
const { LANGUAGES } = require('./src/languages');
const { MAX_RUN_OUTPUT } = require('./src/limits');

const text = (...said) => said.map((line) => ({ text: line }));
const RAN = { code: 0, didExecute: true, timedOut: false, truncated: false, execTime: 42, stdout: text('hello'), stderr: [], buildResult: { code: 0, stderr: [], stdout: [] } };

/**
 * A service that answers each request with the next of `answers`, or the
 * last of them again. An answer is the JSON to send, a function of the
 * request that returns a Response, or an Error to fail with.
 */
function standIn(...answers) {
  const asked = [];
  const fetch = async (url, options) => {
    asked.push({ url, options, body: JSON.parse(options.body) });
    const answer = answers[Math.min(asked.length, answers.length) - 1];
    if (answer instanceof Error) throw answer;
    if (typeof answer === 'function') return answer(url, options);
    return new Response(JSON.stringify(answer), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  return { asked, fetch };
}

/** Whatever it logs is expected here, and is not wanted in the report. */
async function quietly(work) {
  const real = console.error;
  const logged = [];
  console.error = (...said) => logged.push(said.join(' '));
  try {
    return { result: await work(), logged };
  } finally {
    console.error = real;
  }
}

test('every language that is run by a service has a compiler to be given to, and the others have none', () => {
  for (const [language, { runsIn }] of Object.entries(LANGUAGES)) {
    assert.equal(served(language), runsIn === 'service', language);
  }
  // A list of one name reads as the name, and a thing that cannot be read as text throws when it is tried.
  for (const junk of ['constructor', '__proto__', '', null, undefined, 7, {}, ['java'], { toString: 1 }]) assert.equal(served(junk), false);
});

test('the program and the compiler are all that is sent', async () => {
  const { asked, fetch } = standIn(RAN);
  const service = compilerService({ url: 'https://compilers.example/ce/', fetch });

  const result = await service.run('cpp', 'int main() {}\n', '203.0.113.9');

  assert.deepEqual(result, { status: 'ok', output: 'hello\n', truncated: false, durationMs: 42 });
  assert.equal(asked.length, 1);
  const [{ url, options, body }] = asked;
  assert.equal(url, 'https://compilers.example/ce/api/compiler/g153/compile');
  assert.equal(options.method, 'POST');
  assert.equal(options.redirect, 'error');
  assert.ok(options.signal instanceof AbortSignal);
  assert.deepEqual(Object.keys(options.headers).sort(), ['Accept', 'Content-Type']);
  assert.deepEqual(body, {
    source: 'int main() {}\n',
    options: {
      userArguments: '-std=c++20 -O1',
      executeParameters: { args: [], stdin: '' },
      compilerOptions: { executorRequest: true },
      filters: { execute: true },
      tools: [],
      libraries: [],
    },
    allowStoreCodeDebug: false,
    bypassCache: 2,
  });
  // Whose run it was is for counting, and goes nowhere.
  assert.ok(!JSON.stringify(asked).includes('203.0.113.9'));
});

test('a public Java class is sent as one that may be in a file of any name, with every column where it was', async () => {
  const source = [
    'import java.util.*;',
    'public class Main {',
    '    public static class Node {}',
    '    public static void main(String[] args) {}',
    '}',
    'public final class Other {}',
    'public record Point(int x) {}',
    'public interface Shape {}',
    'public enum Colour { RED }',
    '  public class Indented {}',
    '\tpublic abstract class Tabbed {}',
    'publicclass NotOne {}',
    '    public static void main(String[] args) {}',
    '',
  ].join('\n');
  const sent = inAnyFile(source);

  assert.equal(sent.length, source.length);
  assert.deepEqual(sent.split('\n'), [
    'import java.util.*;',
    '       class Main {',
    '    public static class Node {}',
    '    public static void main(String[] args) {}',
    '}',
    '       final class Other {}',
    '       record Point(int x) {}',
    '       interface Shape {}',
    '       enum Colour { RED }',
    '         class Indented {}',
    '\t       abstract class Tabbed {}',
    'publicclass NotOne {}',
    '    public static void main(String[] args) {}',
    '',
  ]);

  const { asked, fetch } = standIn(RAN);
  await compilerService({ fetch }).run('java', 'public class Main {}\n');
  assert.equal(asked[0].body.source, '       class Main {}\n');
  assert.equal(asked[0].url, 'https://godbolt.org/api/compiler/java2502/compile');

  // And only Java: the word means something else, or nothing, in the others.
  await compilerService({ fetch }).run('cpp', 'public class Main {}\n');
  assert.equal(asked[1].body.source, 'public class Main {}\n');
});

test('what the program printed comes first, then what it wrote to its error stream', async () => {
  const { fetch } = standIn({ ...RAN, stdout: text('one', 'two'), stderr: text('warned') });
  assert.equal((await compilerService({ fetch }).run('go', 'package main\n')).output, 'one\ntwo\nwarned\n');
});

test('a program that ends badly is an error, with how it ended', async () => {
  const thrown = { ...RAN, code: 1, stdout: text('before'), stderr: text('Exception in thread "main" java.lang.ArrayIndexOutOfBoundsException', '\tat Main.main(example.java:6)') };
  const { fetch } = standIn(thrown, { ...RAN, code: 139, stdout: [], stderr: text('Program terminated with signal SIGSEGV (11)') });
  const service = compilerService({ fetch });

  assert.deepEqual(await service.run('java', 'class Main {}'), {
    status: 'error',
    output: 'before\nException in thread "main" java.lang.ArrayIndexOutOfBoundsException\n\tat Main.main(example.java:6)\nExited with code 1\n',
    truncated: false,
    durationMs: 42,
  });
  const crashed = await service.run('cpp', 'int main() {}');
  assert.equal(crashed.status, 'error');
  assert.equal(crashed.output, 'Program terminated with signal SIGSEGV (11)\nExited with code 139\n');
});

test('a program stopped for running too long is a timeout, and says so in its own words', async () => {
  const { fetch } = standIn({ ...RAN, code: 143, timedOut: true, execTime: 20276, stdout: [], stderr: text('', 'Killed - execution timed out after 20s: the program was still running') });
  const result = await compilerService({ fetch }).run('cpp', 'int main() { for (;;); }');

  assert.equal(result.status, 'timeout');
  assert.match(result.output, /timed out after 20s/);
  assert.doesNotMatch(result.output, /Exited with code/);
  assert.equal(result.durationMs, 20276);
});

test('a program that does not compile is shown what the compiler said, without its colours', async () => {
  const cpp = {
    code: -1,
    didExecute: false,
    timedOut: false,
    execTime: 447,
    stdout: [],
    stderr: text('Build failed'),
    buildResult: { code: 1, stdout: [], stderr: text("\u001b[01m\u001b[K<source>:3:13:\u001b[m\u001b[K \u001b[01;31m\u001b[Kerror: \u001b[m\u001b[Kinvalid conversion", '    3 |     int x = \u001b[01;32m\u001b[K"no"\u001b[m\u001b[K;') },
  };
  const java = { code: 1, didExecute: false, execTime: 1552, stdout: [], stderr: text('<source>:3: error: incompatible types'), buildResult: { code: 1, stderr: text('<source>:3: error: incompatible types', '1 error') } };
  const silent = { code: -1, didExecute: false, stdout: [], stderr: [], buildResult: { code: 1 } };
  const built = { code: -1, didExecute: false, stdout: [], stderr: [], buildResult: { code: 0, stderr: [] } };
  const { fetch } = standIn(cpp, java, silent, built);
  const service = compilerService({ fetch });

  assert.deepEqual(await service.run('cpp', 'x'), { status: 'error', output: '<source>:3:13: error: invalid conversion\n    3 |     int x = "no";\n', truncated: false, durationMs: 0 });
  assert.equal((await service.run('java', 'x')).output, '<source>:3: error: incompatible types\n1 error\n');
  assert.deepEqual(await service.run('go', 'x'), { status: 'error', output: 'The program could not be compiled.\n', truncated: false, durationMs: 0 });
  // Compiled, and then not run: not a fault in the program, and not said to be one.
  assert.equal((await service.run('go', 'x')).output, 'The program was compiled and then not run.\n');
});

test('output is text of a length a room can be sent, whatever the answer had in it', async () => {
  const long = { ...RAN, stdout: text('x'.repeat(MAX_RUN_OUTPUT), 'more') };
  const odd = { ...RAN, execTime: 'soon', stdout: [{ text: 'kept\u0007\u001b[2J' }, { text: 7 }, null, 'bare', { text: 'tab\there' }], stderr: 'not a list' };
  const { fetch } = standIn(long, odd);
  const service = compilerService({ fetch });

  const cut = await service.run('cpp', 'x');
  assert.equal(cut.output.length, MAX_RUN_OUTPUT);
  assert.equal(cut.truncated, true);

  assert.deepEqual(await service.run('cpp', 'x'), { status: 'ok', output: 'kept\ntab\there\n', truncated: false, durationMs: 0 });
});

test('a service that fails, in any way it can, is said as the output and never thrown', async () => {
  const timedOut = Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
  // An answer that could be read, if all of it were: what is wrong with it is only its length.
  const tooLong = () => new Response(JSON.stringify(RAN) + ' '.repeat(3 * 1024 * 1024));
  const cases = [
    [() => new Response('slow down', { status: 429 }), /limiting how often this site may ask/],
    [() => new Response('oops', { status: 500 }), /did not answer as expected/],
    [() => new Response('<html>not json</html>', { status: 200 }), /did not answer as expected/],
    [() => new Response('null', { status: 200 }), /did not answer as expected/],
    [() => new Response(null, { status: 204 }), /did not answer as expected/],
    [tooLong, /did not answer as expected/],
    [new TypeError('fetch failed'), /did not answer as expected/],
    [timedOut, /took too long to answer/],
  ];

  for (const [answer, says] of cases) {
    const { fetch } = standIn(answer);
    const { result, logged } = await quietly(() => compilerService({ fetch }).run('cpp', 'SECRET_PROGRAM_TEXT'));
    assert.equal(result.status, 'error');
    assert.match(result.output, says);
    assert.equal(result.durationMs, 0);
    // The program is not the log's to keep.
    assert.ok(!logged.join('\n').includes('SECRET_PROGRAM_TEXT'));
  }
});

test('nothing is asked for a language it does not run, or of a service that is switched off', async () => {
  const { asked, fetch } = standIn(RAN);

  for (const language of ['javascript', 'python', 'constructor', undefined, ['java'], { toString: 1 }]) {
    assert.match((await compilerService({ fetch }).run(language, 'x')).output, /cannot be run here/);
  }
  assert.match((await compilerService({ fetch }).run('java', { not: 'text' })).output, /cannot be run here/);

  for (const off of [compilerService({ url: 'off', fetch }), compilerService({ url: ' OFF ', fetch }), switchedOff()]) {
    assert.equal(off.on, false);
    assert.deepEqual(await off.run('java', 'class Main {}'), { status: 'error', output: 'Running Java is switched off on this server.\n', truncated: false, durationMs: 0 });
  }
  assert.equal(asked.length, 0);
});

test('one address is held to its own allowance, which comes back with time', async () => {
  let clock = 1000;
  const { asked, fetch } = standIn(RAN);
  const service = compilerService({ fetch, now: () => clock });

  for (let run = 0; run < PER_CALLER.burst; run += 1) assert.equal((await service.run('cpp', 'x', 'a')).status, 'ok');
  assert.match((await service.run('cpp', 'x', 'a')).output, /Too many runs from this address/);
  assert.equal(asked.length, PER_CALLER.burst);

  // Somebody else's is their own.
  assert.equal((await service.run('cpp', 'x', 'b')).status, 'ok');

  clock += PER_CALLER.everyMs;
  assert.equal((await service.run('cpp', 'x', 'a')).status, 'ok');
  assert.match((await service.run('cpp', 'x', 'a')).output, /Too many runs from this address/);

  // A clock that is put back takes nothing away: the next one is earned from where it now stands.
  clock -= 10 * 60 * 1000;
  assert.match((await service.run('cpp', 'x', 'a')).output, /Too many runs from this address/);
  clock += PER_CALLER.everyMs;
  assert.equal((await service.run('cpp', 'x', 'a')).status, 'ok');
});

test('one address is a third of the site, so that two of them are not all of it', () => {
  assert.equal(PER_CALLER.everyMs, 3 * PER_SITE.everyMs);
  assert.ok(MOST_AT_ONCE_EACH * 2 < MOST_AT_ONCE);
});

test('the whole site is held to one too, however many addresses it is asked from', async () => {
  let clock = 1000;
  const { asked, fetch } = standIn(RAN);
  const service = compilerService({ fetch, now: () => clock });

  for (let run = 0; run < PER_SITE.burst; run += 1) assert.equal((await service.run('cpp', 'x', `caller-${run}`)).status, 'ok');
  assert.match((await service.run('cpp', 'x', 'one-more')).output, /Too many programs are being run/);
  // And from nobody in particular, which is how a server with no address to go by asks.
  assert.match((await service.run('cpp', 'x', null)).output, /Too many programs are being run/);
  assert.equal(asked.length, PER_SITE.burst);

  clock += PER_SITE.everyMs;
  assert.equal((await service.run('cpp', 'x', 'one-more')).status, 'ok');
});

test('only so many are with the service at once, and one that ends makes room', async () => {
  const waiting = [];
  const fetch = () => new Promise((resolve) => waiting.push(() => resolve(new Response(JSON.stringify(RAN)))));
  let clock = 1000;
  const service = compilerService({ fetch, now: () => clock });

  const going = Array.from({ length: MOST_AT_ONCE }, (unused, at) => service.run('cpp', 'x', `caller-${at}`));
  // Refused for want of room, which comes out of nobody's allowance: as many times as it likes.
  for (let tries = 0; tries < PER_CALLER.burst + 5; tries += 1) {
    assert.match((await service.run('cpp', 'x', 'late')).output, /Too many programs are being run/);
  }
  assert.equal(waiting.length, MOST_AT_ONCE);

  waiting.shift()();
  assert.equal((await going[0]).status, 'ok');
  const next = service.run('cpp', 'x', 'late');
  assert.equal(waiting.length, MOST_AT_ONCE);

  for (const answer of waiting) answer();
  assert.equal((await next).status, 'ok');
  await Promise.all(going);
});

test('one address has only so many with the service at once, whatever room there is', async () => {
  const waiting = [];
  const fetch = () => new Promise((resolve) => waiting.push(() => resolve(new Response(JSON.stringify(RAN)))));
  const service = compilerService({ fetch });

  const going = Array.from({ length: MOST_AT_ONCE_EACH }, () => service.run('cpp', 'for (;;) {}', 'a'));
  assert.match((await service.run('cpp', 'x', 'a')).output, /Too many runs from this address/);
  assert.equal(waiting.length, MOST_AT_ONCE_EACH);

  // Somebody else is not kept waiting by it, and neither is a server that has no address to go by.
  const others = [service.run('cpp', 'x', 'b'), service.run('cpp', 'x', null), service.run('cpp', 'x', null), service.run('cpp', 'x', null), service.run('cpp', 'x', null)];
  assert.equal(waiting.length, MOST_AT_ONCE_EACH + others.length);

  waiting.shift()();
  await going[0];
  const again = service.run('cpp', 'x', 'a');
  assert.equal(waiting.length, MOST_AT_ONCE_EACH + others.length);

  for (const answer of waiting) answer();
  assert.equal((await again).status, 'ok');
  await Promise.all([...going, ...others]);
});

test('a run that fails gives its place back', async () => {
  const { fetch } = standIn(new TypeError('fetch failed'));
  const service = compilerService({ fetch });

  const { result } = await quietly(async () => {
    const answers = [];
    for (let run = 0; run < MOST_AT_ONCE + MOST_AT_ONCE_EACH + 1; run += 1) answers.push(await service.run('cpp', 'x', run % 2 ? 'a' : 'b'));
    return answers;
  });

  for (const answer of result) assert.match(answer.output, /did not answer as expected/);
});

test('told it is asked too often, the site leaves the service alone for a minute', async () => {
  let clock = 1000;
  const { asked, fetch } = standIn(() => new Response('slow down', { status: 429 }), RAN);
  const service = compilerService({ fetch, now: () => clock });

  assert.match((await service.run('cpp', 'x', 'a')).output, /limiting how often this site may ask/);
  assert.match((await service.run('cpp', 'x', 'b')).output, /limiting how often this site may ask/);
  clock += REST_AFTER_LIMITED_MS - 1;
  assert.match((await service.run('cpp', 'x', 'b')).output, /limiting how often this site may ask/);
  assert.equal(asked.length, 1);

  clock += 1;
  assert.equal((await service.run('cpp', 'x', 'b')).status, 'ok');
  assert.equal(asked.length, 2);
});

test('the service is reached over TLS or on this machine, and nowhere a deployment mistyped', () => {
  for (const good of [undefined, '', 'https://godbolt.org', 'https://compilers.example/ce/', 'http://localhost:10240', 'http://127.0.0.1:10240/', 'http://[::1]:10240']) {
    assert.equal(compilerService({ url: good }).on, true, String(good));
  }
  for (const bad of ['http://compilers.example', 'ftp://compilers.example', 'compilers.example', 'https://name:word@compilers.example', 'https://compilers.example/?key=1', 'https://compilers.example/#x']) {
    assert.throws(() => compilerService({ url: bad }), /RUNNER_URL/, bad);
  }

  assert.equal(fromEnvironment({}).on, true);
  assert.equal(fromEnvironment({ RUNNER_URL: 'off' }).on, false);
  assert.throws(() => fromEnvironment({ RUNNER_URL: 'http://compilers.example' }), /RUNNER_URL must be https/);
});
