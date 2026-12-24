// Two people in one interview, in a real browser.
//
// Starts the server it is told to, drives a headless Chromium over the
// DevTools protocol with each person in their own browser context (so they
// share no cookies), and checks what each of them sees. It starts the server
// itself because some of what it checks is what happens when the server goes
// away and comes back.
//
//   npm run build && npm run test:browser              # against server.js
//   npm run test:browser -- dev-server.js              # against the dev server
//
// Needs a Chromium to drive: CHROME_BIN, or the headless shell that
// `npx playwright install chromium-headless-shell` puts in its cache.
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { connect as connectTo, createServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import limits from '../src/limits.js';

const { MAX_DOCUMENT } = limits;

const REPO = dirname(dirname(fileURLToPath(import.meta.url)));
const SERVER = process.argv[2] ?? 'server.js';
const SERVER_PORT = process.env.PORT ?? '5055';
const BASE = `http://localhost:${SERVER_PORT}`;
const PORT = 9334;
// The same server, reached through a network this script can break.
const SHAKY_PORT = Number(SERVER_PORT) + 1;
const SHAKY = `http://localhost:${SHAKY_PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function findChrome() {
    if (process.env.CHROME_BIN) return process.env.CHROME_BIN;
    for (const cache of [join(homedir(), 'Library/Caches/ms-playwright'), join(homedir(), '.cache/ms-playwright')]) {
        if (!existsSync(cache)) continue;
        for (const shell of readdirSync(cache).filter((name) => name.startsWith('chromium_headless_shell')).sort().reverse()) {
            for (const inner of readdirSync(join(cache, shell))) {
                const binary = join(cache, shell, inner, 'chrome-headless-shell');
                if (existsSync(binary)) return binary;
            }
        }
    }
    throw new Error('No Chromium found. Set CHROME_BIN, or run: npx playwright install chromium-headless-shell');
}

/** Everything the server printed, to check what it did not. */
let serverLog = '';

/** Start the server and resolve once it answers. */
async function startServer() {
    const child = spawn('node', [SERVER], { cwd: REPO, env: { ...process.env, PORT: SERVER_PORT, GEMINI_API_KEY: '', OPENAI_API_KEY: '', REDIS_URL: '', REDIS_HOST: '' }, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.on('data', (chunk) => (serverLog += chunk));
    child.stderr.on('data', (chunk) => (serverLog += chunk));
    for (let i = 0; i < 100; i++) {
        if (await fetch(`${BASE}/`).then((r) => r.ok).catch(() => false)) return child;
        await sleep(100);
    }
    child.kill();
    throw new Error(`${SERVER} did not start on ${BASE}`);
}

/**
 * A network between one browser and the server that can be made to fail.
 *
 * `swallow('everything')` leaves connections open and delivers nothing either
 * way; `swallow('answers')` delivers what the browser sends and none of what
 * the server says back. `cut` closes every connection and refuses new ones,
 * and `mend` puts it all right.
 */
function shakyNetwork() {
    const pairs = new Set();
    let down = false;
    let swallowing = null;
    const listener = createServer((near) => {
        if (down) {
            near.destroy();
            return;
        }
        const far = connectTo(Number(SERVER_PORT), 'localhost');
        const pair = { near, far };
        pairs.add(pair);
        const close = () => {
            near.destroy();
            far.destroy();
            pairs.delete(pair);
        };
        near.on('data', (chunk) => swallowing !== 'everything' && far.write(chunk));
        far.on('data', (chunk) => swallowing === null && near.write(chunk));
        for (const end of [near, far]) end.on('close', close).on('error', close);
    });
    listener.listen(SHAKY_PORT);
    const cut = () => {
        down = true;
        for (const { near, far } of [...pairs]) {
            near.destroy();
            far.destroy();
        }
    };
    return {
        swallow: (what) => (swallowing = what),
        cut,
        mend: () => {
            down = false;
            swallowing = null;
        },
        close: () => {
            cut();
            listener.close();
        },
    };
}

const PROFILE = mkdtempSync(join(tmpdir(), 'two-people-'));
let server = await startServer();
const chrome = spawn(findChrome(), [`--remote-debugging-port=${PORT}`, `--user-data-dir=${PROFILE}`, '--no-first-run', '--disable-gpu', 'about:blank'], { stdio: 'ignore' });
const results = [];
let failed = 0;
const check = (name, ok, detail = '') => {
    results.push(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
    if (!ok) failed++;
};

async function browserSocket() {
    for (let i = 0; i < 50; i++) {
        try {
            const info = await (await fetch(`http://127.0.0.1:${PORT}/json/version`)).json();
            return info.webSocketDebuggerUrl;
        } catch {
            await sleep(100);
        }
    }
    throw new Error('chrome did not start');
}

const ws = new WebSocket(await browserSocket());
await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
});
let nextId = 1;
const waiting = new Map();
const problems = [];
const send = (method, params = {}, sessionId) =>
    new Promise((resolve, reject) => {
        const id = nextId++;
        waiting.set(id, { resolve, reject, method });
        ws.send(JSON.stringify({ id, method, params, sessionId }));
    });
const labels = new Map();
const people = [];
ws.onmessage = ({ data }) => {
    const message = JSON.parse(data);
    if (message.id) {
        const entry = waiting.get(message.id);
        waiting.delete(message.id);
        if (message.error) entry.reject(new Error(`${entry.method}: ${message.error.message}`));
        else entry.resolve(message.result);
        return;
    }
    const who = labels.get(message.sessionId) ?? '?';
    if (message.method === 'Target.attachedToTarget') {
        const child = message.params.sessionId;
        labels.set(child, `${who}>${message.params.targetInfo.type}`);
        send('Runtime.enable', {}, child).catch(() => {});
        send('Log.enable', {}, child).catch(() => {});
        send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, child).catch(() => {});
    } else if (message.method === 'Log.entryAdded' && ['error', 'warning'].includes(message.params.entry.level)) {
        problems.push(`[${who}] ${message.params.entry.level}: ${message.params.entry.text} ${message.params.entry.url ?? ''}`);
    } else if (message.method === 'Runtime.exceptionThrown') {
        problems.push(`[${who}] exception: ${message.params.exceptionDetails.exception?.description ?? message.params.exceptionDetails.text}`);
    } else if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') {
        problems.push(`[${who}] console.error: ${message.params.args.map((a) => a.value ?? a.description).join(' ')}`);
    }
};

async function person(label) {
    const { browserContextId } = await send('Target.createBrowserContext');
    const { targetId } = await send('Target.createTarget', { url: 'about:blank', browserContextId });
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    labels.set(sessionId, label);
    for (const domain of ['Page', 'Runtime', 'Log', 'Network']) await send(`${domain}.enable`, {}, sessionId);
    // Every page believes it is the one being looked at, as each would be on
    // its own machine. Leaving the tab is then something a test does on purpose.
    await send('Emulation.setFocusEmulationEnabled', { enabled: true }, sessionId);
    await send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, sessionId);

    const evaluate = async (expression) => {
        const { result, exceptionDetails } = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
        if (exceptionDetails) throw new Error(`${label}: ${exceptionDetails.exception?.description ?? exceptionDetails.text}`);
        return result.value;
    };
    const until = async (expression, what, timeout = 10000) => {
        const deadline = Date.now() + timeout;
        while (Date.now() < deadline) {
            const value = await evaluate(`(() => { const v = (${expression}); return v !== null && typeof v === 'object' ? true : v; })()`).catch(() => null);
            if (value) return value;
            await sleep(100);
        }
        throw new Error(`${label}: timed out waiting for ${what}`);
    };
    const helpers = `
        window.__fill = (selector, value) => {
            const el = document.querySelector(selector);
            const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
            Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value);
            el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
        };
        window.__button = (text) => [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === text);
        window.__code = () => document.querySelector('.CodeMirror').CodeMirror.getValue();
        window.__type = (text) => {
            const cm = document.querySelector('.CodeMirror').CodeMirror;
            cm.replaceRange(text, { line: 0, ch: 0 }, cm.posFromIndex(cm.getValue().length));
        };
        window.__standing = () => document.querySelector('.iv-standing')?.textContent ?? '';
        window.__readOnly = () => document.querySelector('.CodeMirror').CodeMirror.getOption('readOnly');
        window.__count = (text) => __code().split(text).length - 1;
        window.__status = () => document.querySelector('.iv-outputStatus')?.textContent ?? '';
        window.__output = () => document.querySelector('.iv-outputBody')?.textContent ?? '';
        window.__frames = () => document.querySelectorAll('iframe').length;
        window.__timedRun = () => new Promise((resolve) => {
            const el = document.querySelector('.iv-outputStatus');
            const t = performance.now();
            const obs = new MutationObserver(() => {
                if (el.textContent.includes('run by') && !el.textContent.includes('is running')) { obs.disconnect(); resolve(Math.round(performance.now() - t)); }
            });
            obs.observe(el, { childList: true, characterData: true, subtree: true });
            __button('Run').click();
        });
        true`;
    const goto = async (url) => {
        await send('Page.navigate', { url }, sessionId);
        await until(`document.readyState === 'complete'`, 'page load');
        await evaluate(helpers);
    };
    const me = { label, sessionId, evaluate, until, goto };
    people.push(me);
    return me;
}

/** Type into whatever has the keyboard, as a person does. */
const typeKeys = (who, text) => send('Input.insertText', { text }, who.sessionId);

/** Press one key, with modifiers as the DevTools protocol counts them: 2 Ctrl, 4 Cmd, 8 Shift. */
async function press(who, key, code, keyCode, modifiers = 0) {
    for (const type of ['keyDown', 'keyUp']) {
        await send('Input.dispatchKeyEvent', { type, key, code, windowsVirtualKeyCode: keyCode, modifiers }, who.sessionId);
    }
}

/** Put the keyboard in the editor, at the very start of the code. */
const focusEditor = (who) => who.evaluate(`(() => { const cm = document.querySelector('.CodeMirror').CodeMirror; cm.focus(); cm.setCursor({ line: 0, ch: 0 }); return true; })()`);

/** Wait until everybody with an editor open holds the same text, twice running. */
async function settled(timeout = 10000) {
    const deadline = Date.now() + timeout;
    let agreed = 0;
    while (Date.now() < deadline) {
        const texts = (await Promise.all(people.map((p) => p.evaluate(`document.querySelector('.CodeMirror') ? __code() : null`).catch(() => null)))).filter((t) => t !== null);
        agreed = texts.every((t) => t === texts[0]) ? agreed + 1 : 0;
        if (agreed >= 2) return true;
        await sleep(150);
    }
    return false;
}

/** Run whatever is in the editor from `who` and wait until it is no longer running. */
async function run(who, timeout = 15000) {
    await who.evaluate(`__button('Run').click()`);
    await who.until(`__status().includes('is running')`, 'run to start', 3000).catch(() => {});
    await who.until(`!__status().includes('is running') && __status().includes('run by')`, 'run to finish', timeout);
    return { status: await who.evaluate('__status()'), output: await who.evaluate('__output()') };
}

try {
    const host = await person('host');
    const guest = await person('guest');

    // --- create
    await host.goto(`${BASE}/`);
    await host.evaluate(`__fill('input[aria-label="Your name"]', 'Priya'); __button('Create interview').click()`);
    await host.until(`location.pathname.startsWith('/interview/') && document.querySelector('.CodeMirror')`, 'the room');
    await host.evaluate(`void 0`);
    const invite = await host.evaluate('location.href');
    await host.until(`document.querySelector('.iv-people')?.textContent.includes('Priya')`, 'host in the list');
    check('host is badged Interviewer', (await host.evaluate(`document.querySelector('.iv-people').textContent`)).includes('Interviewer'));
    check('host cookie is not readable by script', (await host.evaluate('document.cookie')) === '');
    const kept = JSON.parse(await host.evaluate(`Promise.all([document.querySelector('script[src*="/static/js/main."]').src, location.href].map((address) => fetch(address).then((r) => r.headers.get('cache-control') ?? ''))).then(JSON.stringify)`));
    check('the script may be kept for good, and the page is asked for each time', kept[0].includes('immutable') && !kept[1].includes('immutable'), JSON.stringify(kept));
    check('host has AI review button', await host.evaluate(`Boolean(__button('AI review'))`));

    // --- run JavaScript before anyone else is there
    let r = await run(host);
    check('JS starter prints hello', r.output.trim() === 'hello' && r.status.includes('Finished'), `${r.status} | ${JSON.stringify(r.output)}`);

    // --- guest joins by the same link
    await guest.goto(invite);
    await guest.until(`document.body.textContent.includes('Join the interview')`, 'the name prompt');
    check('guest is asked for a name', true);
    await guest.evaluate(`__fill('input[aria-label="Your name"]', 'Arjun'); __button('Join').click()`);
    await guest.until(`document.querySelector('.CodeMirror') && document.querySelector('.iv-people')?.textContent.includes('Arjun')`, 'guest in the room');
    await guest.evaluate(`void 0`);
    await guest.until(`__code().includes('solve')`, 'guest document');
    const guestPeople = await guest.evaluate(`[...document.querySelectorAll('.iv-people > *')].map((e) => e.textContent)`);
    check('guest sees both people, one Interviewer', guestPeople.length === 2 && guestPeople.filter((p) => p.includes('Interviewer')).length === 1 && guestPeople.find((p) => p.includes('Interviewer')).includes('Priya'), JSON.stringify(guestPeople));
    check('guest has no AI review button', !(await guest.evaluate(`Boolean(__button('AI review'))`)));
    check('late joiner sees the last run', (await guest.until(`__output().trim() === 'hello' && __status()`, 'last run on guest', 4000).catch(() => '')).includes('run by Priya'));
    await host.until(`document.querySelector('.iv-people').textContent.includes('Arjun')`, 'guest on host list');

    // --- language: guest picks Python while the starter is untouched
    await guest.evaluate(`__fill('.iv-field select', 'python')`);
    await host.until(`document.querySelector('.iv-field select').value === 'python'`, 'language on host');
    await host.until(`__code().startsWith('# Write your solution')`, 'python starter on host');
    check('language change reaches the other person and swaps the untouched starter', (await host.evaluate('__code()')) === (await guest.evaluate('__code()')));

    check('a Python room starts a sandbox before anyone runs', await host.until(`__frames() === 1`, 'spare on host', 5000).catch(() => false) && await guest.until(`__frames() === 1`, 'spare on guest', 5000).catch(() => false));

    // --- run Python (first run downloads the runtime)
    r = await run(host, 90000);
    check('Python starter prints hello', r.output.trim() === 'hello' && r.status.includes('Python') && r.status.includes('Finished'), `${r.status} | ${JSON.stringify(r.output)}`);
    check('a new spare is started after the run', await host.until(`__frames() === 1`, 'spare refilled', 5000).catch(() => false));
    check('guest sees the Python run', (await guest.until(`__status().includes('Python') && __output().trim() === 'hello'`, 'python result on guest', 4000).catch(() => false)) === true);

    await host.evaluate(`__type('import sys\\nprint(sys.version_info[0])\\nraise ValueError("boom")\\n')`);
    await settled();
    r = await run(guest, 90000);
    check('Python error shows a traceback, run by the guest', r.status.includes('error') && r.status.includes('Arjun') && r.output.includes('ValueError: boom') && r.output.startsWith('3'), `${r.status} | ${JSON.stringify(r.output.slice(-80))}`);

    check('traceback starts at the program, not at the runtime', /^3\nTraceback \(most recent call last\):\n  File "<exec>", line 3, in <module>\nValueError: boom\n$/.test(r.output), JSON.stringify(r.output));
    await host.evaluate(`__type('def (:\\n')`);
    await settled();
    r = await run(host, 90000);
    check('Python syntax error is reported', r.status.includes('error') && r.output.includes('File "<exec>", line 1') && r.output.includes('SyntaxError'), JSON.stringify(r.output));

    await host.evaluate(`__type('import js\\nprint(hasattr(js, "postMessage"))\\n')`);
    await settled();
    r = await run(host, 90000);
    check('a Python program has no way to speak for the page that runs it', r.output.trim() === 'False' && r.status.includes('Finished'), `${r.status} | ${JSON.stringify(r.output)}`);

    await host.evaluate(`__type('while True:\\n    pass\\n')`);
    await settled();
    r = await run(host, 90000);
    check('Python infinite loop is stopped', r.status.includes('Stopped after 5 seconds'), r.status);

    // --- back to JavaScript; the text has been edited, so it must be left alone
    await host.evaluate(`__fill('.iv-field select', 'javascript')`);
    await guest.until(`document.querySelector('.iv-field select').value === 'javascript'`, 'language on guest');
    check('leaving Python drops the spare', await host.until(`__frames() === 0`, 'spare gone on host', 5000).catch(() => false) && await guest.until(`__frames() === 0`, 'spare gone on guest', 5000).catch(() => false));
    check('an edited document survives a language change', (await host.evaluate('__code()')).startsWith('while True'));

    const js = async (code, timeout) => {
        await host.evaluate(`__type(${JSON.stringify(code)})`);
        await sleep(300);
        return run(host, timeout);
    };
    r = await js(`console.log({ a: 1 }, [1, 2]);\nthrow new Error('boom');\n`);
    check('JS error is reported after earlier output', r.status.includes('error') && r.output.includes('{"a":1} [1,2]') && r.output.includes('Error: boom'), `${r.status} | ${JSON.stringify(r.output)}`);
    check('guest sees the same output', (await guest.until(`__output().includes('Error: boom')`, 'error on guest', 4000).catch(() => false)) === true);

    r = await js(`function (`);
    check('JS syntax error is reported', r.status.includes('error') && /SyntaxError/.test(r.output), `${r.status} | ${JSON.stringify(r.output)}`);

    r = await js(`while (true) {}\n`, 20000);
    check('JS infinite loop is stopped', r.status.includes('Stopped after 5 seconds'), r.status);

    r = await js(`for (;;) console.log('x'.repeat(1000));\n`, 20000);
    check('runaway output is cut off', r.output.includes('output cut off') && r.output.length < 70000, `${r.status} | ${r.output.length} chars`);
    check('page still responsive after runaway output', (await host.evaluate('1 + 1')) === 2);

    r = await js(
        [
            `const tries = {`,
            `  api: () => fetch('${BASE}/api/interviews', { method: 'POST' }).then((x) => 'reached ' + x.status),`,
            `  page: () => fetch('${BASE}/').then((x) => 'reached ' + x.status),`,
            `  outside: () => fetch('https://example.com/').then((x) => 'reached ' + x.status),`,
            `  cookie: async () => typeof document === 'undefined' ? 'no document' : document.cookie,`,
            `  storage: async () => typeof localStorage === 'undefined' ? 'no storage' : 'has storage',`,
            `  evaluate: async () => eval('1 + 1'),`,
            `};`,
            `for (const [name, attempt] of Object.entries(tries)) {`,
            `  console.log(name, await attempt().catch((e) => 'blocked: ' + e.name));`,
            `}`,
            `console.log('origin', self.origin);`,
        ].join('\n')
    );
    check('program cannot reach the API, the internet, cookies, storage or eval',
        /api blocked/.test(r.output) && /page blocked/.test(r.output) && /outside blocked/.test(r.output) && /cookie no document/.test(r.output) && /storage no storage/.test(r.output) && /evaluate blocked/.test(r.output) && /origin null/.test(r.output),
        JSON.stringify(r.output));

    r = await js(`const x = await new Promise((r) => setTimeout(() => r(42), 50));\nconsole.log(x);\n`);
    check('top-level await works', r.output.trim() === '42', JSON.stringify(r.output));

    // --- a program is not over until what it left for later has run
    r = await js(`setTimeout(() => console.log('late'), 100);\nPromise.resolve().then(() => setTimeout(() => console.log('chained'), 20));\nconsole.log('now');\n`);
    check('what a program leaves for later is run before it is called finished', r.output === 'now\nchained\nlate\n' && r.status.includes('Finished'), `${r.status} | ${JSON.stringify(r.output)}`);
    r = await js(`let n = 0;\nconst id = setInterval(() => { console.log(++n); if (n === 3) clearInterval(id); }, 10);\n`);
    check('an interval runs until it is cleared', r.output === '1\n2\n3\n' && r.status.includes('Finished'), `${r.status} | ${JSON.stringify(r.output)}`);
    r = await js(`Promise.reject(new Error('nobody caught this'));\nconsole.log('before');\n`);
    check('a promise that fails with nobody waiting is an error, and says so', r.status.includes('error') && r.output.includes('before') && r.output.includes('Error: nobody caught this'), `${r.status} | ${JSON.stringify(r.output)}`);
    r = await js(`setTimeout(() => { throw new Error('in a timer'); }, 10);\n`);
    check('so is an error thrown later', r.status.includes('error') && r.output.includes('in a timer'), `${r.status} | ${JSON.stringify(r.output)}`);
    r = await js(`setTimeout("console.log('from text')", 10);\n`);
    check('a timer given text to run, which nothing here will run, is told so', r.status.includes('error') && r.output.includes('A timer needs a function') && !r.output.includes('from text'), `${r.status} | ${JSON.stringify(r.output)}`);
    // --- a program reports nothing for itself: what it printed and how it ended are said for it
    r = await js(
        [
            `const ways = [() => self.postMessage, () => globalThis.postMessage, () => Object.getPrototypeOf(self).postMessage, () => DedicatedWorkerGlobalScope.prototype.postMessage, () => self.constructor.prototype.postMessage];`,
            `for (const way of ways) {`,
            `  try { way().call(self, { type: 'output', text: 'forged' }); way().call(self, { type: 'done', status: 'ok', durationMs: 1 }); } catch {}`,
            `}`,
            // Nor by having the page's own instruction to run carried out again, on nothing.
            // With its own timers in place of the real ones, so that nothing waits for a turn this loop never gives.
            `self.setTimeout = (callback) => (callback(), 0);`,
            `const again = { data: { type: 'run', code: '' } };`,
            `try { self.onmessage(again); } catch {}`,
            `try { self.dispatchEvent(new MessageEvent('message', again)); } catch {}`,
            `for (let turn = 0; turn < 50; turn++) await null;`,
            `console.log('still running');`,
            `while (true) {}`,
        ].join('\n') + '\n',
        20000
    );
    check('a program cannot say it finished, or print past the limit, by speaking for the page', r.status.includes('Stopped after 5 seconds') && r.output.includes('still running') && !r.output.includes('forged'), `${r.status} | ${JSON.stringify(r.output)}`);
    r = await js(`performance.now = () => 1e12;\nconsole.log(1);\n`);
    check('nor say how long it took', /Finished · \d{1,4} ms/.test(r.status), r.status);
    // The program's text closes the function it is wrapped in, and works outside it.
    r = await js(`};\nconst until = Date.now() + 600;\nwhile (Date.now() < until);\nself.__program = async () => {\n`);
    const took = Number(/· (\d+) ms/.exec(r.status)?.[1]);
    check('nor do its work where the clock is not running', took >= 500 && took < 5000, r.status);
    r = await js(`const real = String.prototype.slice;\nString.prototype.slice = () => ({ length: -Infinity });\nconsole.log('x');\nString.prototype.slice = real;\nfor (;;) console.log('x'.repeat(1000));\n`, 20000);
    check('nor print without limit by getting at the count', r.output.includes('output cut off') && r.output.length < 70000, `${r.status} | ${r.output.length} chars`);
    r = await js(`reportError(new Error('A'.repeat(5000000)));\n`, 20000);
    check('nor by failing at great length', r.status.includes('error') && r.output.includes('AAAA') && r.output.length < 70000, `${r.status} | ${r.output.length} chars`);
    check('and the page is still answering', (await host.evaluate('1 + 1')) === 2);

    r = await js(`setInterval(() => {}, 100);\nconsole.log('ticking');\n`);
    check('an interval nobody clears is stopped by the time limit', r.status.includes('Stopped after 5 seconds') && r.output.includes('ticking'), `${r.status} | ${JSON.stringify(r.output)}`);

    // --- the question
    const panel = (who) => who.evaluate(`document.querySelector('.iv-questionTitle')?.textContent ?? null`);
    const bankRequest = (who) => who.evaluate(`fetch(location.pathname.replace('/interview/', '/api/interviews/') + '/questions').then(async (r) => r.status + ' ' + Object.keys(await r.json()).join(','))`);
    check('only the host is offered a question to choose', await host.evaluate(`Boolean(__button('Choose a question'))`) && !(await guest.evaluate(`Boolean(__button('Choose a question') || __button('Change question'))`)));
    check('the bank is refused to the guest and given to the host', (await bankRequest(guest)) === '403 message' && (await bankRequest(host)) === '200 questions', `${await bankRequest(guest)} / ${await bankRequest(host)}`);

    await host.evaluate(`__type('// my answer so far\\n')`);
    await host.evaluate(`__button('Choose a question').click()`);
    await host.until(`document.querySelectorAll('.iv-bankItem').length`, 'the bank to load');
    check('the picker lists the bank', (await host.evaluate(`document.querySelectorAll('.iv-bankItem').length`)) === 10);
    check('replacing typed-over code is not ticked for you', (await host.evaluate(`document.querySelector('.iv-check input').checked`)) === false);
    await host.evaluate(`[...document.querySelectorAll('.iv-bankItem')].find((b) => b.textContent.includes('Merge overlapping intervals')).click()`);
    check('choosing one previews it', (await host.evaluate(`document.querySelector('.iv-bankPreview h3').textContent`)) === 'Merge overlapping intervals');
    await host.evaluate(`__button('Use this question').click()`);
    await guest.until(`document.querySelector('.iv-questionTitle')`, 'the question on the guest');
    check('both see the question', (await panel(host)) === 'Merge overlapping intervals' && (await panel(guest)) === 'Merge overlapping intervals');
    check('the question shows its difficulty and an example', await guest.evaluate(`document.querySelector('.iv-question .iv-difficulty').textContent === 'Medium' && document.querySelectorAll('.iv-question .iv-questionExample').length > 0`));
    check('the candidate is not shown the topic, which can give the approach away', !(await guest.evaluate(`document.querySelector('.iv-question').textContent`)).includes('Sorting') && (await host.evaluate(`document.body.textContent`)).includes('Merge overlapping intervals'));
    check('the picker closes and the code typed so far is kept', !(await host.evaluate(`Boolean(document.querySelector('.iv-dialog'))`)) && (await host.evaluate('__code()')).startsWith('// my answer so far'));
    check('the guest still cannot change it', !(await guest.evaluate(`Boolean(__button('Change question'))`)) && await host.evaluate(`Boolean(__button('Change question'))`));

    await sleep(300);
    await host.evaluate(`__button('Change question').click()`);
    await host.until(`document.querySelectorAll('.iv-bankItem').length`, 'the bank again');
    check('the picker opens on the current question', (await host.evaluate(`document.querySelector('.iv-bankItem[aria-pressed="true"] .iv-bankTitle').textContent`)) === 'Merge overlapping intervals');
    await host.evaluate(`[...document.querySelectorAll('.iv-bankItem')].find((b) => b.textContent.includes('Pair with a target sum')).click(); document.querySelector('.iv-check input').click()`);
    await host.evaluate(`__button('Use this question').click()`);
    await guest.until(`document.querySelector('.iv-questionTitle')?.textContent === 'Pair with a target sum' && __code().includes('function pairSum')`, 'the starter on the guest');
    const jsStarter = await host.evaluate('__code()');
    check('asking for the starter puts it in everybody\'s editor', jsStarter === (await guest.evaluate('__code()')) && !jsStarter.includes('my answer so far'), JSON.stringify(jsStarter.slice(0, 60)));
    r = await run(host);
    check('the JavaScript starter runs as it is', r.status.includes('Finished'), `${r.status} | ${JSON.stringify(r.output.slice(0, 80))}`);

    await guest.evaluate(`__fill('.iv-field select', 'python')`);
    await host.until(`__code().includes('def pair_sum')`, 'the Python starter on the host');
    check('changing language swaps in the question\'s starter for it', (await host.evaluate('__code()')) === (await guest.evaluate('__code()')));
    r = await run(guest);
    check('the Python starter runs as it is', r.status.includes('Python') && r.status.includes('Finished'), `${r.status} | ${JSON.stringify(r.output.slice(0, 80))}`);

    await guest.evaluate(`__button('Hide').click()`);
    check('hiding the question is each person\'s own business', (await panel(guest)) === null && (await panel(host)) === 'Pair with a target sum' && await guest.evaluate(`Boolean(__button('Show question'))`));
    await guest.evaluate(`__button('Show question').click()`);
    check('and it comes back', (await panel(guest)) === 'Pair with a target sum');

    await host.evaluate(`__button('Change question').click(); __button('Write your own').click()`);
    await host.until(`document.querySelector('.iv-dialog textarea.iv-input')`, 'the form');
    check('a question needs a title and text before it can be used', await host.evaluate(`__button('Use this question').disabled`));
    await host.evaluate(`__fill('.iv-dialog input.iv-input', 'Reverse a <b>list</b>'); __fill('.iv-dialog textarea.iv-input', 'Reverse it in place.\\n\\n  reverse([1, 2]) -> [2, 1]\\n\\n<img src=x onerror="window.__pwned = 1">')`);
    await host.evaluate(`__button('Use this question').click()`);
    await guest.until(`document.querySelector('.iv-questionTitle')?.textContent.startsWith('Reverse')`, 'the written question on the guest');
    check('a written question reaches the guest as text, not markup', await guest.evaluate(`document.querySelector('.iv-questionTitle').textContent === 'Reverse a <b>list</b>' && !document.querySelector('.iv-question b, .iv-question img') && window.__pwned === undefined && document.querySelector('.iv-questionExample').textContent.includes('reverse([1, 2])') && !document.querySelector('.iv-question .iv-difficulty')`));
    await guest.until(`!__code().includes('def pair_sum')`, 'the old starter to go', 8000).catch(() => {});
    await settled();
    check('an untouched starter from the last question does not outlive it', (await host.evaluate('__code()')) === (await guest.evaluate('__code()')) && (await host.evaluate('__code()')).includes('def solve(value)'), JSON.stringify(await host.evaluate('__code()')));

    await guest.goto(await guest.evaluate('location.href'));
    await guest.until(`document.querySelector('.iv-questionTitle')`, 'the question after a reload', 8000).catch(() => {});
    check('whoever joins later is shown the question', ((await panel(guest)) ?? '').startsWith('Reverse'));

    await sleep(300);
    await host.evaluate(`__button('Change question').click()`);
    await host.until(`__button('Remove the question')`, 'the remove button');
    check('the picker reopens on the written question', await host.evaluate(`document.querySelector('.iv-dialog input.iv-input')?.value === 'Reverse a <b>list</b>'`));
    await host.evaluate(`__button('Remove the question').click()`);
    await guest.until(`!document.querySelector('.iv-question')`, 'the question to go from the guest', 4000).catch(() => {});
    check('removing it removes it for everyone', (await panel(host)) === null && (await panel(guest)) === null && await host.evaluate(`Boolean(__button('Choose a question'))`));

    // --- a starter left behind is still nobody's typing; typing during the choice is somebody's
    await sleep(300);
    await host.evaluate(`__button('Choose a question').click()`);
    await host.until(`document.querySelectorAll('.iv-bankItem').length`, 'the bank a third time');
    await host.evaluate(`[...document.querySelectorAll('.iv-bankItem')].find((b) => b.textContent.includes('Balanced brackets')).click()`);
    check('an untouched editor offers the starter ticked', (await host.evaluate(`document.querySelector('.iv-check input').checked`)) === true);
    await host.evaluate(`__button('Use this question').click()`);
    await guest.until(`__code().includes('Balanced brackets')`, 'the brackets starter on the guest');
    await sleep(300);
    await host.evaluate(`__button('Change question').click()`);
    await host.until(`__button('Remove the question')`, 'the remove button again');
    await host.evaluate(`__button('Remove the question').click()`);
    await host.until(`__button('Choose a question')`, 'the question to go');
    await sleep(300);
    await host.evaluate(`__button('Choose a question').click()`);
    await host.until(`document.querySelectorAll('.iv-bankItem').length`, 'the bank a fourth time');
    check('the starter of a removed question still counts as untouched', await host.evaluate(`document.querySelector('.iv-check input').checked && !document.querySelector('.iv-check').textContent.includes('typed in')`));
    await guest.evaluate(`__type('# the candidate has started\\n')`);
    await host.until(`__code().startsWith('# the candidate has started')`, 'the typing to reach the host');
    await host.evaluate(`__button('Use this question').click()`);
    await guest.until(`document.querySelector('.iv-questionTitle')`, 'the question on the guest again');
    await sleep(500); await settled();
    check('typing while the interviewer chooses is not cleared by a tick they never made', (await guest.evaluate('__code()')).startsWith('# the candidate has started') && (await host.evaluate('__code()')).startsWith('# the candidate has started'), JSON.stringify(await guest.evaluate('__code()')).slice(0, 60));
    check('and the interviewer is told why', await host.evaluate(`document.body.textContent.includes('Somebody typed while you were choosing')`));
    await host.evaluate(`__button('Change question').click()`);
    await host.until(`__button('Remove the question')`, 'the remove button a third time');
    await host.evaluate(`__button('Remove the question').click()`);
    await host.until(`__button('Choose a question')`, 'the question to go again');

    // --- a language that cannot run
    await host.evaluate(`__fill('.iv-field select', 'java')`);
    await host.until(`document.querySelector('.iv-outputNote')`, 'the cannot-run note');
    check('Java disables Run and says why', await host.evaluate(`__button('Run').disabled && document.querySelector('.iv-outputNote').textContent.includes('Java cannot be run')`));
    check('guest Run is disabled too', await guest.until(`__button('Run').disabled`, 'guest run disabled', 3000).catch(() => false));

    // --- the keyboard gets out of the editor, and cannot get behind a dialog
    const inEditor = `Boolean(document.activeElement?.closest('.CodeMirror'))`;
    const untabbed = await host.evaluate('__code()');
    await focusEditor(host);
    await press(host, 'Tab', 'Tab', 9);
    check('Tab in the editor indents', (await host.evaluate(inEditor)) && (await host.evaluate('__code()')) !== untabbed);
    await press(host, 'z', 'KeyZ', 90, 2);
    await host.until(`__code() === ${JSON.stringify(untabbed)}`, 'the indent to be undone');
    await press(host, 'Escape', 'Escape', 27);
    check('Escape says what it has armed', await host.evaluate(`document.querySelector('.CodeMirror').classList.contains('shows-wayOut')`));
    // Escape, then a change of mind: back to the code with the mouse, where Tab is an indent again.
    const spot = JSON.parse(await host.evaluate(`(() => { const box = document.querySelector('.CodeMirror').getBoundingClientRect(); return JSON.stringify({ x: box.left + box.width / 2, y: box.top + box.height / 2 }); })()`));
    for (const type of ['mousePressed', 'mouseReleased']) {
        await send('Input.dispatchMouseEvent', { type, ...spot, button: 'left', clickCount: 1 }, host.sessionId);
    }
    await press(host, 'Tab', 'Tab', 9);
    check('Escape, a click in the code, then Tab is an indent again', (await host.evaluate(inEditor)) && (await host.evaluate('__code()')) !== untabbed);
    await press(host, 'z', 'KeyZ', 90, 2);
    await host.until(`__code() === ${JSON.stringify(untabbed)}`, 'the second indent to be undone');
    await focusEditor(host);
    await press(host, 'Escape', 'Escape', 27);
    await press(host, 'Tab', 'Tab', 9);
    check('Escape then Tab leaves the editor, and types nothing', !(await host.evaluate(inEditor)) && (await host.evaluate('__code()')) === untabbed, await host.evaluate(`document.activeElement.tagName + '.' + document.activeElement.className`));
    await focusEditor(host);
    await press(host, 'Escape', 'Escape', 27);
    await press(host, 'Tab', 'Tab', 9, 8);
    check('and Shift-Tab leaves it the other way', !(await host.evaluate(inEditor)) && (await host.evaluate('__code()')) === untabbed);
    check('the editor says how to leave it', (await host.evaluate(`document.querySelector('.CodeMirror textarea').getAttribute('aria-label')`)).includes('Escape, then Tab'));

    await host.evaluate(`__button('Choose a question').focus(); __button('Choose a question').click()`);
    // The dialog is drawn a moment before it has taken the page over.
    const taken = await host.until(`document.querySelector('.iv-dialog') && document.querySelector('.iv-main').inert`, 'the picker to take the page over', 3000).catch(() => false);
    check('behind an open dialog the page cannot be reached, and the keyboard is in the dialog', Boolean(taken) && await host.evaluate(`document.querySelector('.iv-side').inert && Boolean(document.activeElement.closest('.iv-dialog'))`));
    await press(host, 'Escape', 'Escape', 27);
    await host.until(`!document.querySelector('.iv-dialog')`, 'the picker to close on Escape');
    check('closing it gives back the page, and the keyboard to what opened it', (await host.until(`!document.querySelector('.iv-main').inert && !document.querySelector('.iv-side').inert && document.activeElement === __button('Choose a question')`, 'the page to be given back', 3000).catch(() => false)) === true);

    // --- a review that cannot be had says so, and asking again sends the code as it is now
    await host.evaluate(`(() => {
        window.__reviewed = [];
        const real = window.fetch;
        window.fetch = (address, init) => {
            if (String(address).includes('/api/ai-review/create')) __reviewed.push(JSON.parse(init.body).code);
            return real(address, init);
        };
        __button('AI review').click();
        return true;
    })()`);
    check('a review that cannot be had says so, and offers to try again', (await host.until(`Boolean(document.querySelector('.aiResultsWrap [role="alert"]')) && Boolean(__button('Try again'))`, 'the review to fail', 5000).catch(() => false)) === true, await host.evaluate(`document.querySelector('.aiResultsWrap')?.textContent.slice(0, 200)`));
    const measure = async () => JSON.parse(await host.evaluate(`JSON.stringify({ page: innerWidth, editor: document.querySelector('.iv-editor').offsetWidth, review: document.querySelector('.aiResultsWrap').offsetWidth, over: getComputedStyle(document.querySelector('.aiResultsWrap')).position === 'fixed' })`));
    const narrow = await measure();
    await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false }, host.sessionId);
    const wide = await measure();
    await send('Emulation.clearDeviceMetricsOverride', {}, host.sessionId);
    check('on a wide screen the review sits beside the room and takes no more than two fifths of it', !wide.over && wide.review <= wide.page * 0.4 + 1 && wide.editor >= 300, JSON.stringify(wide));
    check('on a narrow one it lies over the room and takes nothing from the editor', narrow.over && narrow.page <= 900 && narrow.review <= narrow.page, JSON.stringify(narrow));
    await focusEditor(host);
    await typeKeys(host, '// typed since\n');
    await host.until(`__code().startsWith('// typed since')`, 'the typing to land');
    await host.evaluate(`__button('Try again').click()`);
    await host.until(`__reviewed.length === 2`, 'the second review to be asked for');
    const reviewed = await host.evaluate('__reviewed');
    check('asking again reviews the code as it is now', reviewed[0] === untabbed && reviewed[1] === (await host.evaluate('__code()')) && reviewed[1].startsWith('// typed since'), JSON.stringify(reviewed.map((code) => code.slice(0, 20))));
    await host.evaluate(`document.querySelector('[aria-label="Close the review"]').click()`);
    await host.until(`!document.querySelector('.aiResultsWrap')`, 'the review to close');
    check('closing the review while typing leaves the keyboard in the code', await host.evaluate(inEditor));
    await host.evaluate(`__button('AI review').click()`);
    check('opening the review brings the keyboard into it', (await host.until(`Boolean(document.activeElement?.closest('.aiResultsWrap'))`, 'the keyboard to reach the review', 3000).catch(() => false)) === true);
    await press(host, 'Escape', 'Escape', 27);
    check('Escape there closes it and hands the keyboard back', (await host.until(`!document.querySelector('.aiResultsWrap') && document.activeElement === __button('AI review')`, 'the review to close on Escape', 3000).catch(() => false)) === true, await host.evaluate(`document.activeElement.tagName + '.' + document.activeElement.textContent.slice(0, 20)`));

    // --- more code than a room may hold
    const before = await host.evaluate('__code()');
    await host.evaluate(`__type('x'.repeat(${MAX_DOCUMENT + 1}))`);
    check('what would make the code too long is not put in, and the page says why', (await host.evaluate('__code()')) === before && await host.until(`document.body.textContent.includes('cannot be longer than')`, 'the too-long message', 3000).catch(() => false));
    await host.evaluate(`__type('y'.repeat(${MAX_DOCUMENT}))`);
    check('as much as a room may hold is taken, and reaches the other person', (await guest.until(`__code().length === ${MAX_DOCUMENT} && __count('y') === ${MAX_DOCUMENT}`, 'the full room on the guest', 5000).catch(() => false)) === true && (await host.evaluate('__standing()')) === (await guest.evaluate('__standing()')));
    await host.evaluate(`__type(${JSON.stringify(before)})`);
    await guest.until(`__code() === ${JSON.stringify(before)}`, 'the code to be put back');

    // --- no such interview
    const stranger = await person('stranger');
    await stranger.goto(`${BASE}/interview/not-a-real-interview`);
    check('unknown interview says so', await stranger.until(`document.body.textContent.includes('does not exist or has expired')`, 'missing page', 4000).catch(() => false));
    await stranger.goto(`${BASE}/nowhere/at-all`);
    check('an address nothing is at says so, under the product’s own name', (await stranger.until(`document.body.textContent.includes('nothing at this address')`, 'the not-found page', 4000).catch(() => false)) === true && (await stranger.evaluate('document.title')) === 'Coding interview room', await stranger.evaluate('document.title'));
    await stranger.goto(`${BASE}/editor/some-old-room`);
    check('old /editor link does not crash', await stranger.until(`document.body.textContent.length > 20 && location.pathname`, 'old link', 4000).catch(() => false), await stranger.evaluate('location.pathname'));

    // --- a page left open across a deploy: the room it names is not served any more
    const elsewhere = (await (await fetch(`${BASE}/api/interviews`, { method: 'POST' })).json()).roomId;
    await send('Network.setBlockedURLs', { urls: ['*.chunk.js'] }, stranger.sessionId);
    await stranger.goto(`${BASE}/interview/${elsewhere}`);
    await stranger.until(`document.body.textContent.includes('Join the interview')`, 'the name prompt, without the room');
    await stranger.evaluate(`window.__sameLoad = true; __fill('input[aria-label="Your name"]', 'Tab left open'); __button('Join').click()`);
    const gaveUp = await stranger.until(`document.body.textContent.includes('Something on this page went wrong')`, 'the page to say the room cannot be had', 8000).catch(() => false);
    check('a room that cannot be fetched is asked for with a fresh page, then said to be missing', gaveUp === true && !(await stranger.evaluate('Boolean(window.__sameLoad)')), await stranger.evaluate('document.body.textContent.slice(0, 80)'));
    await stranger.evaluate('window.__sameLoad = true');
    await sleep(1500);
    check('and the page is fetched again once, not for ever', await stranger.evaluate(`window.__sameLoad === true && document.body.textContent.includes('Something on this page went wrong')`));
    await send('Network.setBlockedURLs', { urls: [] }, stranger.sessionId);
    // The page fetched itself again, so the helpers `goto` puts on a page are not on this one.
    await stranger.evaluate(`[...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Reload').click()`);
    check('once the room is served again, reloading goes in', (await stranger.until(`document.querySelector('.CodeMirror') && document.querySelector('.iv-people')?.textContent.includes('Tab left open')`, 'the room after reloading', 8000).catch(() => false)) === true);
    check('and the next time it goes missing the page will be fetched again', (await stranger.evaluate(`sessionStorage.getItem('interview-room-refetched')`)) === null);

    // --- the interviewer's notes
    const notesRequest = (who) => who.evaluate(`fetch(location.pathname.replace('/interview/', '/api/interviews/') + '/notes').then(async (r) => r.status + ' ' + Object.keys(await r.json()).join(','))`);
    const pressed = (who) => who.evaluate(`[...document.querySelectorAll('.iv-choice[aria-pressed="true"]')].map((b) => b.getAttribute('aria-label')).join(' | ')`);
    check('only the host has notes', await host.evaluate(`Boolean(__button('Notes'))`) && !(await guest.evaluate(`Boolean(__button('Notes') || document.querySelector('.iv-notes'))`)));
    check('the notes route refuses the guest', (await notesRequest(guest)) === '403 message' && (await notesRequest(host)) === '200 notes', `${await notesRequest(guest)} / ${await notesRequest(host)}`);
    check('notes start out of sight', await host.evaluate(`document.querySelector('.iv-notes').hidden && getComputedStyle(document.querySelector('.iv-notes')).display === 'none'`));
    await host.evaluate(`__button('Notes').click()`);
    await host.until(`document.querySelector('.iv-notesText')`, 'the notes to load');
    check('opening them puts the cursor in them', await host.until(`document.activeElement === document.querySelector('.iv-notesText')`, 'focus in the notes', 3000).catch(() => false) && await host.evaluate(`__button('Notes').getAttribute('aria-expanded') === 'true'`));
    check('opening them says who can see them', await host.evaluate(`!document.querySelector('.iv-notes').hidden && document.querySelector('.iv-notesPrivate').textContent.includes('Only you')`));
    await host.evaluate(`__fill('.iv-notesText', 'Quick to a hash map.\\nxylophone-marker'); document.querySelector('[aria-label="Code: 3, Good"]').click(); document.querySelector('[aria-label="Testing: 1, Poor"]').click(); document.querySelector('[aria-label="Verdict: Yes"]').click()`);
    check('a change is being saved as soon as it is made', (await host.evaluate(`document.querySelector('.iv-notesStatus').textContent`)).startsWith('Saving'));
    await host.evaluate(`document.querySelector('.iv-notes .iv-button.is-quiet').click()`);
    check('hiding them hands the keyboard back to the button that opens them', await host.evaluate(`document.activeElement === __button('Notes') && __button('Notes').getAttribute('aria-expanded') === 'false'`));
    check('hiding them is not losing them', await host.evaluate(`document.querySelector('.iv-notes').hidden && document.querySelector('.iv-notesText').value.includes('xylophone-marker')`));
    await host.evaluate(`__button('Notes').click()`);
    check('and they are saved without being asked', await host.until(`document.querySelector('.iv-notesStatus').textContent === 'Saved'`, 'the notes to save', 6000).catch(() => false));
    await host.evaluate(`document.querySelector('[aria-label="Testing: 1, Poor"]').click()`);
    check('pressing a rating again takes it back', (await pressed(host)) === 'Code: 3, Good | Verdict: Yes', await pressed(host));
    await host.until(`document.querySelector('.iv-notesStatus').textContent === 'Saved'`, 'the second save', 6000).catch(() => {});
    check('nothing of them is in the page the candidate has', !(await guest.evaluate(`document.documentElement.outerHTML`)).includes('xylophone') && !(await guest.evaluate(`document.documentElement.outerHTML`)).includes('iv-notes'));
    check('nor in storage the page can read', await host.evaluate(`!JSON.stringify([Object.entries(localStorage), Object.entries(sessionStorage), document.cookie]).includes('xylophone')`));

    await host.goto(await host.evaluate('location.href'));
    await host.until(`__button('Notes')`, 'the host to be back', 8000);
    check('after a reload the host is still the host, with notes out of sight again', await host.evaluate(`document.querySelector('.iv-notes').hidden`));
    await host.evaluate(`__button('Notes').click()`);
    await host.until(`document.querySelector('.iv-notesText')`, 'the notes to load again');
    check('and the notes are as they were left', (await host.evaluate(`document.querySelector('.iv-notesText').value`)) === 'Quick to a hash map.\nxylophone-marker' && (await pressed(host)) === 'Code: 3, Good | Verdict: Yes', `${JSON.stringify(await host.evaluate(`document.querySelector('.iv-notesText').value`))} ${await pressed(host)}`);

    await host.evaluate(`__fill('.iv-notesText', 'Typed and left at once.')`);
    await host.goto(await host.evaluate('location.href'));
    await host.until(`__button('Notes')`, 'the host to be back again', 8000);
    await host.evaluate(`__button('Notes').click()`);
    await host.until(`document.querySelector('.iv-notesText')`, 'the notes to load a third time');
    check('leaving the page mid-sentence still saves the sentence', (await host.evaluate(`document.querySelector('.iv-notesText').value`)) === 'Typed and left at once.', JSON.stringify(await host.evaluate(`document.querySelector('.iv-notesText').value`)));

    // --- the recording, and watching it back
    const recordingStatus = (who) => who.evaluate(`fetch(location.pathname.replace('/interview/', '/api/interviews/') + '/recording').then((r) => r.status)`);
    const replayText = (who) => who.evaluate(`document.querySelector('.iv-replayCode .CodeMirror').CodeMirror.getValue()`);
    const seekTo = (who, where) => who.evaluate(`__fill('.iv-replayTrack input', ${where === 'end' ? `document.querySelector('.iv-replayTrack input').max` : `'0'`}); true`);
    check('everybody is told the interview is recorded', (await guest.evaluate(`document.querySelector('.iv-recorded')?.textContent ?? ''`)).includes('what was pasted and when this page was left') && (await host.evaluate(`document.querySelector('.iv-recorded')?.textContent ?? ''`)).includes('Everybody here is told'));
    check('only the host can watch it back', await host.evaluate(`Boolean(__button('Playback'))`) && !(await guest.evaluate(`Boolean(__button('Playback'))`)));
    check('the recording route refuses the guest', (await recordingStatus(guest)) === 403, String(await recordingStatus(guest)));

    check('the same sentence is there for a screen too narrow for the sidebar', await guest.evaluate(`document.querySelector('.iv-recordedStrip')?.textContent === document.querySelector('.iv-recordedDetail')?.textContent`));
    const pasted = 'PASTED-' + 'z'.repeat(113);
    await guest.evaluate(`(() => {
        const cm = document.querySelector('.CodeMirror').CodeMirror;
        cm.focus();
        cm.setCursor({ line: 0, ch: 0 });
        const data = new DataTransfer();
        data.setData('text/plain', '${pasted}');
        cm.getInputField().dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
        return true;
    })()`);
    check('a paste reaches the other person like any edit', await host.until(`__code().startsWith('${pasted}')`, 'the paste on the host', 4000).catch(() => false));
    await sleep(1000);
    // The tab is left for a second and a half, then come back to.
    await guest.evaluate(`Object.defineProperty(document, 'hidden', { configurable: true, get: () => true }); document.dispatchEvent(new Event('visibilitychange')); true`);
    await sleep(1900);
    await guest.evaluate(`delete document.hidden; document.dispatchEvent(new Event('visibilitychange')); true`);
    await sleep(900);
    await guest.evaluate(`document.querySelector('.CodeMirror').CodeMirror.replaceRange('!', { line: 0, ch: 0 }); true`);
    await settled();

    if (process.env.DUMP) {
        const { writeFileSync } = await import('node:fs');
        writeFileSync(process.env.DUMP, await host.evaluate(`fetch(location.pathname.replace('/interview/', '/api/interviews/') + '/recording').then((r) => r.text())`));
        await sleep(1100);
    }
    await host.evaluate(`__button('Playback').click()`);
    await host.until(`document.querySelector('.iv-replayCode .CodeMirror')`, 'the playback to load');
    const summary = await host.evaluate(`document.querySelector('.iv-replaySummary').textContent`);
    const listed = await host.evaluate(`[...document.querySelectorAll('.iv-replayItem')].map((b) => b.textContent)`);
    check('the summary counts the paste and the time away', /\b1 paste\b/.test(summary) && /\b1 time away\b/.test(summary), summary);
    // Thirteen times this script put fifty characters or more into the host's editor in one go
    // (twelve programs and a room's worth of one letter), and those are listed. Shorter programs are not.
    // The seven starters the page swapped in for a language or a question are not.
    const blocks = listed.filter((line) => line.includes('arrived at once'));
    check('text put in all at once is listed, and a starter swapped in by the page is not', /\b13 blocks of text at once\b/.test(summary) && blocks.length === 13 && blocks.every((line) => line.includes('from Priya')), summary + ' | ' + blocks.join(' | '));
    check('the paste is listed with who and how much', listed.some((line) => line.includes('Arjun pasted 120 characters')), listed.filter((line) => line.includes('paste')).join(' | '));
    check('the time away is listed with how long', listed.some((line) => /Arjun was away from the page for [12] s/.test(line)), listed.filter((line) => line.includes('away')).join(' | '));
    check('so is who came and went, what was run and what was asked', ['Priya joined', 'Arjun joined', 'Priya left the room', 'ran the code', 'set the question', 'switched to Python'].every((part) => listed.some((line) => line.includes(part))), listed.join(' | ').slice(0, 600));
    check('the track is marked where each happened', await host.evaluate(`document.querySelectorAll('.iv-replayMark.is-paste').length === 1 && document.querySelectorAll('.iv-replayMark.is-away').length === 1`));
    check('the keyboard starts on Play', await host.evaluate(`document.activeElement === __button('Play')`));
    check('the controls are not under the code', await host.evaluate(`[__button('Play'), document.querySelector('.iv-replayControls select'), document.querySelector('.iv-replayTrack input')].every((el) => { const box = el.getBoundingClientRect(); return document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2) === el; })`));

    await seekTo(host, 'end');
    check('at the end it shows the code as it is now', (await replayText(host)) === (await host.evaluate('__code()')), JSON.stringify((await replayText(host)).slice(0, 60)));
    await seekTo(host, 'start');
    const atStart = await replayText(host);
    check('at the start it shows what the room opened with', atStart.includes('solve') && !atStart.includes('PASTED-'), JSON.stringify(atStart.slice(0, 60)));
    await host.evaluate(`[...document.querySelectorAll('.iv-replayItem')].find((b) => b.textContent.includes('pasted 120')).click()`);
    await sleep(200);
    check('choosing the paste goes to it and shows what came in', (await replayText(host)).startsWith(pasted) && await host.evaluate(`[...document.querySelectorAll('.iv-replayFresh')].map((e) => e.textContent).join('') === '${pasted}' && document.querySelector('.iv-replayItem[aria-current="true"]').textContent.includes('pasted 120')`), JSON.stringify((await replayText(host)).slice(0, 40)));

    await seekTo(host, 'start');
    await host.evaluate(`__fill('.iv-replayControls select', '16'); __button('Play').click()`);
    const played = Date.now();
    check('playing runs to the end by itself', await host.until(`__button('Play again')`, 'the playback to finish', 120000).catch(() => false) && (await replayText(host)) === (await host.evaluate('__code()')), `${Math.round((Date.now() - played) / 1000)} s to play ${listed.length} listed events`);
    check('watching changed nothing in the room', (await guest.evaluate('__code()')) === (await host.evaluate('__code()')) && (await guest.evaluate('__code()')).startsWith('!' + pasted));
    await host.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); true`);
    check('Escape closes it and hands the keyboard back', (await host.until(`!document.querySelector('.iv-replayCode') && document.activeElement === __button('Playback')`, 'the playback to close', 3000).catch(() => false)) === true);
    check('none of it is in the page the candidate has', !(await guest.evaluate(`document.documentElement.outerHTML`)).includes('iv-replay'));

    // --- undo and redo, with real keys
    {
        const undoKey = (await guest.evaluate(`/Mac/.test(navigator.platform)`)) ? 4 : 2;
        const before = await guest.evaluate('__code()');
        await focusEditor(guest);
        await typeKeys(guest, 'UNDO-ME ');
        await settled();
        await focusEditor(host);
        await typeKeys(host, 'KEEP ');
        await settled();
        check('both typed, and both see it', (await guest.evaluate('__code()')) === `KEEP UNDO-ME ${before}` && (await host.evaluate('__code()')) === `KEEP UNDO-ME ${before}`, JSON.stringify((await guest.evaluate('__code()')).slice(0, 30)));

        // However many steps the typing was kept as, until it is all gone.
        for (let i = 0; i < 12 && (await guest.evaluate('__code()')).includes('UNDO'); i++) {
            await press(guest, 'z', 'KeyZ', 90, undoKey);
            await sleep(150);
        }
        check('undo takes your own typing out for everybody, and leaves theirs', (await settled()) && (await guest.evaluate('__code()')) === `KEEP ${before}` && (await host.evaluate('__code()')) === `KEEP ${before}`, JSON.stringify([(await guest.evaluate('__code()')).slice(0, 30), (await host.evaluate('__code()')).slice(0, 30)]));

        // One more goes further back through the guest's own earlier edits. Never through the host's.
        await press(guest, 'z', 'KeyZ', 90, undoKey);
        await sleep(300);
        check('undoing further still never takes out what somebody else typed', (await settled()) && (await host.evaluate('__code()')).startsWith('KEEP '), JSON.stringify((await host.evaluate('__code()')).slice(0, 30)));

        await guest.evaluate(`(() => { const cm = document.querySelector('.CodeMirror').CodeMirror; cm.focus(); cm.setCursor(cm.posFromIndex(cm.getValue().length)); return true; })()`);
        await typeKeys(guest, '//after-undo');
        check('typing after an undo lands in the same place for both', (await settled()) && /^KEEP [^]*\/\/after-undo$/.test(await host.evaluate('__code()')), JSON.stringify((await host.evaluate('__code()')).slice(-30)));

        for (let i = 0; i < 12 && (await guest.evaluate('__code()')).includes('after-undo'); i++) {
            await press(guest, 'z', 'KeyZ', 90, undoKey);
            await sleep(150);
        }
        await press(guest, 'z', 'KeyZ', 90, undoKey + 8);
        await sleep(300);
        const redone = await guest.evaluate('__code()');
        check('redo puts it back for both', (await settled()) && redone.includes('after-undo') && redone === (await host.evaluate('__code()')), JSON.stringify(redone.slice(-30)));
    }

    check('nothing typed or pasted is in the server log', !serverLog.includes('PASTED-') && !serverLog.includes('UNDO-ME') && serverLog.length > 0);

    // --- somebody whose network drops
    {
        const network = shakyNetwork();
        const wren = await person('wren');
        const connected = (timeout = 20000) => wren.until(`__standing() === 'Connected'`, 'wren connected', timeout).catch(() => false);
        const typeAtStart = async (who, text) => {
            await focusEditor(who);
            await typeKeys(who, text);
        };

        await wren.goto(invite.replace(BASE, SHAKY));
        await wren.until(`document.body.textContent.includes('Join the interview')`, 'the name prompt');
        await wren.evaluate(`__fill('input[aria-label="Your name"]', 'Wren'); __button('Join').click()`);
        await wren.until(`document.querySelector('.CodeMirror')`, 'wren in the room');
        await wren.evaluate(`void 0`);
        check('the page says when it is connected to the room', (await connected()) && (await settled()) && (await wren.evaluate('__readOnly()')) === false && (await host.evaluate('__standing()')) === 'Connected');

        network.cut();
        check('and says when it is not', await wren.until(`__standing().startsWith('Reconnecting')`, 'wren told', 30000).catch(() => false), await wren.evaluate('__standing()'));
        const whileCut = await wren.evaluate('__code()');
        await typeAtStart(wren, 'NOWHERE ');
        check('typing is paused while there is no connection', (await wren.evaluate('__readOnly()')) === true && (await wren.evaluate('__code()')) === whileCut);
        await typeAtStart(host, 'WHILE-AWAY ');
        await sleep(300);

        network.mend();
        check('coming back, they are sent what they missed', (await connected()) && (await settled()) && (await wren.evaluate(`__count('WHILE-AWAY ')`)) === 1, JSON.stringify((await wren.evaluate('__code()')).slice(0, 40)));
        await typeAtStart(wren, 'BACK ');
        check('and what they type afterwards reaches everybody', (await settled()) && (await host.evaluate(`__count('BACK ')`)) === 1);

        // Sent into a connection that looks open and delivers nothing.
        network.swallow('everything');
        await typeAtStart(wren, 'INTO-THE-VOID ');
        await sleep(400);
        const unseen = (await host.evaluate(`__count('INTO-THE-VOID ')`)) === 0;
        network.cut();
        await sleep(300);
        network.mend();
        check('what was typed as the connection dropped is sent when it comes back', unseen && (await connected()) && (await settled()) && (await host.evaluate(`__count('INTO-THE-VOID ')`)) === 1, `unseen before: ${unseen}; ${JSON.stringify((await host.evaluate('__code()')).slice(0, 50))}`);

        // Reaches the room, and the room's answer never reaches the browser.
        network.swallow('answers');
        await typeAtStart(wren, 'ONLY-ONCE ');
        const landed = await host.until(`__count('ONLY-ONCE ') === 1`, 'the edit on the host', 5000).catch(() => false);
        network.cut();
        await sleep(300);
        network.mend();
        check('an edit that arrived, with the answer lost, is not made a second time', landed && (await connected()) && (await settled()) && (await host.evaluate(`__count('ONLY-ONCE ')`)) === 1 && (await wren.evaluate(`__count('ONLY-ONCE ')`)) === 1, `landed: ${landed}; ${JSON.stringify((await wren.evaluate('__code()')).slice(0, 50))}`);

        check('nothing was lost, so nobody is offered an old version', !(await wren.evaluate(`Boolean(document.querySelector('.iv-notice'))`)));
        const wrens = await host.evaluate(`[...document.querySelectorAll('.iv-people > *')].filter((e) => e.textContent.includes('Wren')).length`);
        check('after all that they are in the room once', wrens === 1, `${wrens} times`);

        await wren.evaluate(`__button('Leave').click()`);
        await host.until(`!document.querySelector('.iv-people').textContent.includes('Wren')`, 'wren gone', 4000).catch(() => false);
        network.close();
    }

    // --- guest leaves
    await guest.evaluate(`__button('Leave').click()`);
    check('host sees the guest leave', await host.until(`!document.querySelector('.iv-people').textContent.includes('Arjun')`, 'guest gone', 4000).catch(() => false));

    // --- the server is restarted, and has nowhere to have kept the interview
    {
        const held = await host.evaluate('__code()');
        const stopped = new Promise((resolve) => server.once('exit', resolve));
        server.kill();
        await stopped;
        check('a page left open says the server has gone', await host.until(`__standing().startsWith('Reconnecting')`, 'host told', 30000).catch(() => false), await host.evaluate('__standing()'));
        server = await startServer();

        const told = await host.until(`document.querySelector('.iv-notice.is-serious')?.textContent.includes('no longer on the server')`, 'the notice', 30000).catch(() => false);
        check('and, when it is back without the interview, says that instead of carrying on', told && (await host.evaluate('__standing()')) === 'Ended', await host.evaluate('__standing()'));
        await focusEditor(host);
        await typeKeys(host, 'TOO-LATE ');
        check('the code it had is still there to copy, and cannot be typed into', (await host.evaluate('__code()')) === held && (await host.evaluate('__readOnly()')) === true && (await host.evaluate(`Boolean(__button('Copy the code'))`)));
        check('the interviewer is still shown the interviewer’s buttons', await host.evaluate(`Boolean(__button('Notes')) && Boolean(__button('Playback'))`));
    }
} catch (error) {
    check('script ran to the end', false, error.message);
    for (const p of people) console.log(`--- ${p.label}:`, await p.evaluate(`location.href + ' | ' + document.body.innerText.slice(0, 400)`).catch((e) => e.message));
} finally {
    console.log(results.join('\n'));
    console.log(`\n${results.length - failed}/${results.length} passed`);
    console.log(problems.length ? `\nBrowser problems (${problems.length}):\n${[...new Set(problems)].join('\n')}` : '\nNo browser errors or warnings.');
    ws.close();
    chrome.kill();
    server.kill();
    // Chromium is still writing to it for a moment after it is told to stop.
    try {
        rmSync(PROFILE, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch {
        // A temporary directory left behind is not a reason to fail the run.
    }
    process.exit(failed ? 1 : 0);
}
