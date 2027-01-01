/**
 * Running a language the browser has no compiler for.
 *
 * JavaScript and Python run in the browser of whoever pressed Run; see
 * src/runner.js. Java, C++ and Go need a compiler, and nothing is compiled or
 * run on this server either: it has secrets in its memory and no sandbox to
 * put a stranger's program in. The program is passed to a Compiler Explorer
 * (godbolt.org unless RUNNER_URL names another), which compiles it, runs it
 * in a sandbox of its own, and says what it printed.
 *
 * ## What leaves
 *
 * The program, and which compiler to give it to. Not who wrote it, which
 * interview it is from, or the address that asked: the request is built here
 * from those two things and carries nothing of the browser's.
 *
 * ## What is believed
 *
 * Nothing but the shape. The answer is somebody else's, about a program a
 * participant wrote, so it is read up to a size, each part of it is used
 * only if it is the type it should be, and what comes out is text of a
 * bounded length with nothing in it a terminal would act on.
 *
 * ## How much is asked
 *
 * godbolt.org is run by volunteers, for free, and is not this site's to
 * wear out. Every run is counted three times: by the socket that asked
 * (collab-socket.js), by the address it came from, and for the whole site,
 * with only so many in flight at once, for one address and for everybody.
 * One address with a hundred sockets gets one address's share, which is a
 * third of the site's: a program that never ends is with the service for
 * twenty seconds, and one address sending those could otherwise hold every
 * place there is. And when the service says it is being asked too often, it
 * is not asked again for a minute.
 *
 * `run` never rejects. Whatever went wrong is said as the program's output,
 * which is where somebody who pressed Run is looking.
 */

const { MAX_RUN_OUTPUT } = require('./src/limits');
const { LANGUAGES } = require('./src/languages');
const { said } = require('./log-line');

const DEFAULT_URL = 'https://godbolt.org';
/** What RUNNER_URL is set to for a deployment that sends no code anywhere. */
const OFF = 'off';

/**
 * Its 20 seconds for the program, and what compiling costs on top: Go takes
 * most of that again there.
 */
const ANSWER_WITHIN_MS = 60 * 1000;
/** It cuts a program's output itself, far below this; this is for an answer that is not one. */
const MOST_ANSWER_BYTES = 2 * 1024 * 1024;

/** One address: ten in a row, and ten a minute kept up for as long as it likes. */
const PER_CALLER = { burst: 10, everyMs: 6000 };
/** Everybody together: three times that. */
const PER_SITE = { burst: 20, everyMs: 2000 };
/** How many are with the service at one moment, of everybody's and of one address's. */
const MOST_AT_ONCE = 8;
const MOST_AT_ONCE_EACH = 3;
/** How long it is left alone after saying it is asked too often. */
const REST_AFTER_LIMITED_MS = 60 * 1000;

/**
 * A Java file may hold one public class, and must be named after it. The
 * file is theirs to name, and they name it `example.java`, so `public class
 * Main` does not compile there. The word is blanked, by as many spaces, so
 * that a line and column in an error are still the ones in the editor.
 *
 * Wherever a line begins with it, indented or not: a program pasted in is
 * often indented throughout, and a nested class that stops being public is
 * the same class to a program that is all in one file.
 */
const PUBLIC_TYPE = /^([ \t]*)public(?=[ \t]+(?:(?:abstract|final|sealed|non-sealed|strictfp)[ \t]+)*(?:class|interface|enum|record|@interface)\b)/gm;
const inAnyFile = (source) => source.replace(PUBLIC_TYPE, '$1      ');

/** Its word for: use the compiled program it has kept, and run it again. */
const RUN_AFRESH = 2;

/** Which of its compilers each language is given to, with which flags. */
const COMPILERS = {
  java: { id: 'java2502', flags: '', prepare: inAnyFile },
  cpp: { id: 'g153', flags: '-std=c++20 -O1' },
  go: { id: 'gl1260', flags: '' },
};

/** The languages that are run here, which the list of languages says and this file must cover. */
const served = (language) => typeof language === 'string' && Object.hasOwn(COMPILERS, language) && LANGUAGES[language]?.runsIn === 'service';

const notRun = (why) => ({ status: 'error', output: `${why}\n`, truncated: false, durationMs: 0 });

const BUSY = 'Too many programs are being run at the moment. Try again in a few seconds.';
const TOO_OFTEN = 'Too many runs from this address. Wait a little and run again.';
const LIMITED = 'The compiler service is limiting how often this site may ask. Try again in a minute.';
const SLOW = 'The compiler service took too long to answer. Try again.';
const FAILED = 'The compiler service did not answer as expected. Try again.';

/**
 * An allowance of `burst`, one more every `everyMs`, kept for each key.
 * The same sum collab-socket.js does for a socket, for things that are not one.
 */
function rations({ burst, everyMs }, now) {
  const buckets = new Map();
  // A bucket that has filled up again says nothing a new one would not.
  const forgetFull = (at) => {
    for (const [key, bucket] of buckets) if (at - bucket.at >= burst * everyMs) buckets.delete(key);
  };

  return function take(key) {
    const at = now();
    if (buckets.size > 10000) forgetFull(at);
    const bucket = buckets.get(key) ?? { left: burst, at };
    // Never less than none: a clock put back would otherwise take away what was left.
    bucket.left = Math.min(burst, bucket.left + Math.max(0, at - bucket.at) / everyMs);
    bucket.at = at;
    buckets.set(key, bucket);
    if (bucket.left < 1) return false;
    bucket.left -= 1;
    return true;
  };
}

/**
 * Where the service is, as the deployment wrote it, or null for none.
 *
 * Over TLS, or on this machine: a program on its way to be run is not sent
 * across a network in the clear. And no name and password in the address,
 * which is where one would end up in a log.
 */
function serviceAt(written) {
  const given = String(written ?? '').trim();
  if (given.toLowerCase() === OFF) return null;
  let url;
  try {
    url = new URL(given || DEFAULT_URL);
  } catch {
    throw new Error(`RUNNER_URL is not an address: it should be like ${DEFAULT_URL}, or "${OFF}"`);
  }
  const here = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && here)) {
    throw new Error('RUNNER_URL must be https, or http on this machine');
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error('RUNNER_URL must be an address and a path, with nothing after it and no name or password in it');
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

/** The answer as JSON, read no further than an answer could be long. */
async function answerOf(response) {
  const reader = response.body.getReader();
  const parts = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > MOST_ANSWER_BYTES) {
      await reader.cancel();
      throw new Error('the answer was too long to be one');
    }
    parts.push(value);
  }
  return JSON.parse(Buffer.concat(parts).toString('utf8'));
}

/** Colour codes, which a compiler writes for a terminal, and then whatever else is not text. */
const plain = (text) => text.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '');

/** What a list of `{ text }` says, a line each. */
const lines = (list) =>
  Array.isArray(list)
    ? list.map((line) => (typeof line?.text === 'string' ? `${plain(line.text)}\n` : '')).join('')
    : '';

/**
 * What the room is shown, from what the service answered.
 *
 * What the program printed comes first and what it wrote to its error
 * stream after: they arrive apart, and the order between them is not known.
 */
function shown(answer) {
  if (answer === null || typeof answer !== 'object') throw new Error('the answer was not an object');
  const build = answer.buildResult !== null && typeof answer.buildResult === 'object' ? answer.buildResult : {};

  let status = 'ok';
  let output;
  if (answer.didExecute !== true) {
    status = 'error';
    output =
      lines(build.stderr) + lines(build.stdout) ||
      lines(answer.stderr) ||
      (build.code === 0 ? 'The program was compiled and then not run.\n' : 'The program could not be compiled.\n');
  } else {
    output = lines(answer.stdout) + lines(answer.stderr);
    if (answer.timedOut === true) status = 'timeout';
    else if (answer.code !== 0) {
      status = 'error';
      if (Number.isInteger(answer.code)) output += `Exited with code ${answer.code}\n`;
    }
  }

  const took = Number(answer.execTime);
  return {
    status,
    output: output.slice(0, MAX_RUN_OUTPUT),
    // Cut here, that is. What the service cut, at a length of its own, it has said in the output.
    truncated: output.length > MAX_RUN_OUTPUT,
    durationMs: answer.didExecute === true && Number.isFinite(took) && took >= 0 ? took : 0,
  };
}

/**
 * @param {{ url?: string, fetch?: typeof fetch, now?: () => number }} [options]
 *   `url` as RUNNER_URL would be written. `fetch` and `now` are for the tests.
 * @returns {{ on: boolean, run: (language: string, code: string, caller?: string|null) => Promise<{ status: string, output: string, truncated: boolean, durationMs: number }> }}
 */
function compilerService({ url, fetch: ask = globalThis.fetch, now = Date.now } = {}) {
  const base = serviceAt(url);
  const callerMay = rations(PER_CALLER, now);
  const siteMay = rations(PER_SITE, now);
  let atOnce = 0;
  /** caller -> how many of theirs are with the service. Only callers that have any. */
  const atOnceEach = new Map();
  /** When it last said it was asked too often, if it has. */
  let limitedAt = null;

  /**
   * @param {string|null} [caller] whose allowance it comes out of: an address,
   *   as address-key.js reads one, or null when nobody's is known.
   */
  async function run(language, code, caller = null) {
    if (!served(language) || typeof code !== 'string') return notRun('This cannot be run here.');
    if (base === null) return notRun(`Running ${LANGUAGES[language].label} is switched off on this server.`);
    // Within a minute of it either way, so that a clock put back does not make the minute a long one.
    if (limitedAt !== null && Math.abs(now() - limitedAt) < REST_AFTER_LIMITED_MS) return notRun(LIMITED);
    // What costs nobody anything is asked first: a run refused for want of
    // room does not come out of an allowance. Then theirs before
    // everybody's, so that somebody over their own does not spend the site's.
    if (atOnce >= MOST_AT_ONCE) return notRun(BUSY);
    const theirs = atOnceEach.get(caller) ?? 0;
    if (caller !== null && theirs >= MOST_AT_ONCE_EACH) return notRun(TOO_OFTEN);
    if (caller !== null && !callerMay(caller)) return notRun(TOO_OFTEN);
    if (!siteMay('site')) return notRun(BUSY);

    const { id, flags, prepare } = COMPILERS[language];
    atOnce += 1;
    if (caller !== null) atOnceEach.set(caller, theirs + 1);
    try {
      const response = await ask(`${base}/api/compiler/${id}/compile`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
          source: prepare ? prepare(code) : code,
          options: {
            userArguments: flags,
            executeParameters: { args: [], stdin: '' },
            compilerOptions: { executorRequest: true },
            filters: { execute: true },
            tools: [],
            libraries: [],
          },
          // Theirs to keep for looking into a failure, unless told not to.
          allowStoreCodeDebug: false,
          // Compiled once and run every time. It keeps what a program
          // printed and gives it again for the same program, so one that
          // prints the time, or a random number, printed the first one's.
          bypassCache: RUN_AFRESH,
        }),
        // An answer from somewhere it sent us is not its answer.
        redirect: 'error',
        signal: AbortSignal.timeout(ANSWER_WITHIN_MS),
      });
      if (!response.ok) {
        // Not read, and not left open for the rest of its minute.
        await response.body?.cancel().catch(() => {});
        if (response.status !== 429) throw new Error(`status ${response.status}`);
        limitedAt = now();
        return notRun(LIMITED);
      }
      return shown(await answerOf(response));
    } catch (error) {
      // fetch says only that it failed; why is in what caused it.
      console.error(`[run] ${language} was not run:`, said(error), error?.cause ? `(${said(error.cause)})` : '');
      return notRun(error?.name === 'TimeoutError' ? SLOW : FAILED);
    } finally {
      atOnce -= 1;
      if (caller !== null) {
        const left = atOnceEach.get(caller) - 1;
        if (left > 0) atOnceEach.set(caller, left);
        else atOnceEach.delete(caller);
      }
    }
  }

  return { on: base !== null, run };
}

/** The one a deployment asked for. Throws for a RUNNER_URL that cannot be used, which a server should say and not start. */
const fromEnvironment = (env = process.env) => compilerService({ url: env.RUNNER_URL });

/**
 * The same, for a server that is starting. A setting that cannot be used is
 * said in a line and ends the process, as its other refusals to start do: a
 * deployment that mistyped where its code is sent should not come up and
 * send it nowhere, or somewhere.
 */
function forThisServer(env = process.env) {
  try {
    return fromEnvironment(env);
  } catch (error) {
    console.error('Refusing to start:', said(error));
    return process.exit(1);
  }
}

/** One that sends nothing anywhere: what a server is given that was not given another. */
const switchedOff = () => compilerService({ url: OFF });

module.exports = { compilerService, fromEnvironment, forThisServer, switchedOff, served, notRun, inAnyFile, PER_CALLER, PER_SITE, MOST_AT_ONCE, MOST_AT_ONCE_EACH, REST_AFTER_LIMITED_MS };
