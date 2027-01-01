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
import { createServer as createHttpServer } from 'node:http';
import { connect as connectTo, createServer } from 'node:net';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import limits from '../src/limits.js';
import { openBrowser, sleep } from './browser.mjs';

const { MAX_DOCUMENT } = limits;

const REPO = dirname(dirname(fileURLToPath(import.meta.url)));
const SERVER = process.argv[2] ?? 'server.js';
const SERVER_PORT = process.env.PORT ?? '5055';
const BASE = `http://localhost:${SERVER_PORT}`;
const PORT = 9334;
// The same server, reached through a network this script can break.
const SHAKY_PORT = Number(SERVER_PORT) + 1;
const SHAKY = `http://localhost:${SHAKY_PORT}`;

/**
 * A stand-in for the compiler service that Java, C++ and Go are run by, so
 * that nothing here leaves the machine. It notes what it was sent, and
 * answers in the shapes godbolt.org does.
 */
const compiled = [];
const standInCompiler = createHttpServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
        const asked = JSON.parse(body);
        compiled.push({ method: req.method, url: req.url, headers: req.headers, asked });
        const answer = asked.source.includes('DOES_NOT_COMPILE')
            ? { code: 1, didExecute: false, stdout: [], stderr: [{ text: '<source>:1: error: the stand-in says no' }], buildResult: { code: 1, stderr: [{ text: '<source>:1: error: the stand-in says no' }] } }
            : { code: 0, didExecute: true, timedOut: false, truncated: false, execTime: 42, stdout: [{ text: 'hello from the stand-in' }], stderr: [], buildResult: { code: 0, stderr: [] } };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(answer));
    });
});
await new Promise((resolve) => standInCompiler.listen(0, '127.0.0.1', resolve));
const RUNNER_PORT = standInCompiler.address().port;

/** Everything the server printed, to check what it did not. */
let serverLog = '';

/** Start the server and resolve once it answers. */
async function startServer() {
    const child = spawn('node', [SERVER], { cwd: REPO, env: { ...process.env, PORT: SERVER_PORT, GEMINI_API_KEY: '', OPENAI_API_KEY: '', REDIS_URL: '', REDIS_HOST: '', RUNNER_URL: `http://127.0.0.1:${RUNNER_PORT}` }, stdio: ['ignore', 'pipe', 'pipe'] });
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

let server = await startServer();
const { send, person, people, problems, sent, typeKeys, press, close: closeBrowser } = await openBrowser(PORT);
const results = [];
let failed = 0;
const check = (name, ok, detail = '') => {
    results.push(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
    if (!ok) failed++;
};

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
    await host.until(`document.querySelector('footer')`, 'the first page', 5000).catch(() => false);
    // Asked of the server once it has said whether it makes reviews: before that the list is the same either way.
    await host.until(`performance.getEntriesByType('resource').some((entry) => entry.name.includes('/api/ai-review/status'))`, 'the first page to ask about reviews', 5000).catch(() => false);
    const firstPage = async (width, height) => {
        await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false }, host.sessionId);
        return JSON.parse(await host.evaluate(`(() => {
            const box = (element) => element?.getBoundingClientRect() ?? {};
            const [name, create, foot] = [box(document.querySelector('input[aria-label="Your name"]')), box(__button('Create interview')), box(document.querySelector('footer'))];
            return JSON.stringify({
                says: document.querySelector('h1')?.textContent,
                above: name.top >= 0 && create.bottom <= innerHeight,
                under: box([...document.querySelectorAll('.home-what dd')].at(-1)).bottom <= foot.top,
                atFoot: Math.abs(foot.bottom - innerHeight) <= 1,
                over: document.documentElement.scrollWidth - document.documentElement.clientWidth,
                listed: [...document.querySelectorAll('.home-what dt')].map((what) => what.textContent),
            });
        })()`));
    };
    // Taller than the page, where the footer has to be pushed down to the foot; and as narrow as a phone gets.
    const [tall, narrowest] = [await firstPage(1440, 1400), await firstPage(320, 640)];
    await send('Emulation.clearDeviceMetricsOverride', {}, host.sessionId);
    check('the first page says what this is, with the name and the button to start in view', tall.says === 'Run a coding interview from one link.' && tall.above && narrowest.above, JSON.stringify({ tall, narrowest }));
    check('it lists what the room has, and no AI review where this server makes none', tall.listed.length === 6 && tall.listed.includes('Playback') && !tall.listed.some((what) => what.includes('AI')), JSON.stringify(tall.listed));
    check('its footer is under everything, at the foot of a window taller than the page, and no size of it is wider than the window', tall.under && tall.atFoot && narrowest.under && tall.over === 0 && narrowest.over === 0, JSON.stringify({ tall, narrowest }));
    const runs = await host.evaluate(`document.querySelector('.home-what').textContent`);
    check('it says that code in every language here runs', runs.includes('JavaScript and Python run') && runs.includes('Java, C++ and Go') && !runs.includes('do not run'), runs);
    // The same page on a server that does make them: told so, and drawn again as it is on arriving.
    await host.evaluate(`(() => {
        const real = window.fetch;
        window.fetch = (address, init) => (String(address).includes('/api/ai-review/status') ? Promise.resolve(new Response(JSON.stringify({ success: true, data: { enabled: true } }), { status: 200, headers: { 'Content-Type': 'application/json' } })) : real(address, init));
        const go = (path) => { history.pushState({}, '', path); dispatchEvent(new PopStateEvent('popstate')); };
        go('/nothing-here');
        setTimeout(() => go('/'), 100);
        window.__realFetch = real;
        return true;
    })()`);
    const withReviews = await host.until(`document.querySelectorAll('.home-what dt').length === 7`, 'the first page to list the AI review', 5000).catch(() => false);
    check('and lists the AI review where the server says it makes them', withReviews === true && await host.evaluate(`[...document.querySelectorAll('.home-what dt')].at(-1).textContent.includes('AI')`));
    await host.evaluate(`window.fetch = window.__realFetch; true`);
    await host.evaluate(`__fill('input[aria-label="Your name"]', 'Priya'); __button('Create interview').click()`);
    await host.until(`location.pathname.startsWith('/interview/') && document.querySelector('.CodeMirror')`, 'the room');
    await host.evaluate(`void 0`);
    const invite = await host.evaluate('location.href');
    await host.until(`document.querySelector('.iv-standing.is-live') && document.querySelector('.iv-people')?.textContent.includes('Priya')`, 'host in the list');
    check('host is badged Interviewer', (await host.evaluate(`document.querySelector('.iv-people').textContent`)).includes('Interviewer'));
    check('host cookie is not readable by script', (await host.evaluate('document.cookie')) === '');
    const kept = JSON.parse(await host.evaluate(`Promise.all([document.querySelector('script[src*="/static/js/main."]').src, location.href].map((address) => fetch(address).then((r) => r.headers.get('cache-control') ?? ''))).then(JSON.stringify)`));
    check('the script may be kept for good, and the page is asked for each time', kept[0].includes('immutable') && !kept[1].includes('immutable'), JSON.stringify(kept));
    check('host has AI review button', await host.evaluate(`Boolean(__button('AI review'))`));
    const asked = JSON.parse(await host.evaluate(`Promise.all(['/llms.txt', '/.well-known/ard.json', '/no-such-file.txt'].map((address) => fetch(address).then(async (r) => [r.status, r.headers.get('content-type') ?? '', (await r.text()).slice(0, 2)]))).then(JSON.stringify)`));
    check('an address that is a file\'s is the file or a 404, and never the page in its place', asked[0][0] === 200 && asked[0][1].startsWith('text/plain') && asked[0][2] === '# ' && asked[1][0] === 404 && asked[2][0] === 404, JSON.stringify(asked));

    const inviting = () => host.evaluate(`JSON.stringify([document.querySelector('.iv-inviteWait')?.textContent ?? null, __button('Copy invite link').classList.contains('is-primary'), [...document.querySelectorAll('button')].filter((button) => button.textContent.trim() === 'Copy invite link').length])`);
    const alone = JSON.parse(await inviting());
    check('a host who is alone is told who they are waiting for, by the button that copies the link', alone[0]?.startsWith('Waiting for your candidate') && alone[1] && alone[2] === 1, JSON.stringify(alone));

    // --- run JavaScript before anyone else is there
    let r = await run(host);
    check('JS starter prints hello', r.output.trim() === 'hello' && r.status.includes('Finished'), `${r.status} | ${JSON.stringify(r.output)}`);

    // --- guest joins by the same link
    await guest.goto(invite);
    await guest.until(`document.body.textContent.includes('Join the interview')`, 'the name prompt');
    check('guest is asked for a name', true);
    const early = JSON.parse(await guest.evaluate(`JSON.stringify({
        run: document.querySelectorAll('script[src*="/static/js/"]').length,
        hinted: document.querySelectorAll('link[rel="prefetch"][as="script"]').length,
        linked: document.querySelectorAll('link[rel="stylesheet"]').length,
        styled: getComputedStyle(document.querySelector('.iv-gate')).display,
    })`));
    check('before there is a name the room\'s script is asked for and not run, and the page\'s styles came in the page', early.run === 1 && early.hinted >= 1 && early.linked === 0 && early.styled === 'flex', JSON.stringify(early));
    await guest.evaluate(`__fill('input[aria-label="Your name"]', 'Arjun'); __button('Join').click()`);
    await guest.until(`document.querySelector('.iv-standing.is-live') && document.querySelector('.iv-people')?.textContent.includes('Arjun')`, 'guest in the room');
    await guest.evaluate(`void 0`);
    await guest.until(`__code().includes('solve')`, 'guest document');
    const guestPeople = await guest.evaluate(`[...document.querySelectorAll('.iv-people > *')].map((e) => e.textContent)`);
    check('guest sees both people, one Interviewer', guestPeople.length === 2 && guestPeople.filter((p) => p.includes('Interviewer')).length === 1 && guestPeople.find((p) => p.includes('Interviewer')).includes('Priya'), JSON.stringify(guestPeople));
    const faces = await guest.evaluate(`JSON.stringify([...document.querySelectorAll('.iv-people .client-initials')].map((face) => [face.textContent, getComputedStyle(face).backgroundColor, face.offsetWidth === face.offsetHeight]))`);
    check('each person\'s picture is their initial, on the colour that goes with their name', faces === JSON.stringify([['P', 'rgb(126, 55, 148)', true], ['A', 'rgb(103, 174, 63)', true]]), faces);
    check('guest has no AI review button', !(await guest.evaluate(`Boolean(__button('AI review'))`)));
    check('late joiner sees the last run', (await guest.until(`__output().trim() === 'hello' && __status()`, 'last run on guest', 4000).catch(() => '')).includes('run by Priya'));
    await host.until(`document.querySelector('.iv-people').textContent.includes('Arjun')`, 'guest on host list');
    const joined = JSON.parse(await inviting());
    check('and no longer once somebody has come, with the link still there to copy', joined[0] === null && !joined[1] && joined[2] === 1, JSON.stringify(joined));
    check('a guest is not told to send the link, and can copy it', await guest.evaluate(`!document.querySelector('.iv-inviteWait') && Boolean(__button('Copy invite link'))`));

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

    // On a screen wide enough that the question is beside the editor, which is where it used to push it from.
    await send('Emulation.setDeviceMetricsOverride', { width: 1350, height: 940, deviceScaleFactor: 1, mobile: false }, guest.sessionId);
    // Whether the place for the question was there the first time the room
    // was drawn, and the question not yet. Asked as well as what moved,
    // because here the server answers within a frame or two, and a room
    // drawn twice in one frame is seen to move nothing.
    const { identifier: watchingTheFirstDraw } = await send('Page.addScriptToEvaluateOnNewDocument', { source: `new MutationObserver((changes, watching) => { if (!document.querySelector('.iv-work')) return; window.__askedAtFirst = [Boolean(document.querySelector('.iv-question')), Boolean(document.querySelector('.iv-questionTitle'))].join(); watching.disconnect(); }).observe(document, { childList: true, subtree: true });` }, guest.sessionId);
    await guest.goto(await guest.evaluate('location.href'));
    await send('Page.removeScriptToEvaluateOnNewDocument', { identifier: watchingTheFirstDraw }, guest.sessionId);
    await guest.until(`document.querySelector('.iv-questionTitle')`, 'the question after a reload', 8000).catch(() => {});
    check('whoever joins later is shown the question', ((await panel(guest)) ?? '').startsWith('Reverse'));
    await guest.until(`document.querySelectorAll('.iv-people .client').length === 2 && __code().length > 0`, 'the room to fill', 8000).catch(() => {});
    const moved = await guest.evaluate(`new Promise((resolve) => {
        let total = 0;
        new PerformanceObserver((list) => { for (const shift of list.getEntries()) if (!shift.hadRecentInput) total += shift.value; }).observe({ type: 'layout-shift', buffered: true });
        setTimeout(() => resolve(total), 500);
    })`);
    const askedAtFirst = await guest.evaluate('window.__askedAtFirst');
    const toldEarly = await guest.evaluate(`fetch(location.pathname.replace('/interview/', '/api/interviews/')).then((r) => r.text())`);
    check('and the room is drawn with the place for it from the start: nothing on the page is moved when the question comes', askedAtFirst === 'true,false' && moved < 0.02, JSON.stringify({ askedAtFirst, moved }));
    check('the question itself is told only to somebody let into the room', toldEarly.includes('"hasQuestion":true') && !toldEarly.includes('Reverse'), toldEarly);
    await send('Emulation.clearDeviceMetricsOverride', {}, guest.sessionId);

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

    // --- a language the browser has no compiler for, which the server asks a compiler service to run
    await host.evaluate(`__fill('.iv-field select', 'java')`);
    await host.until(`document.querySelector('.iv-outputNote')`, 'the note that Java is run elsewhere');
    check('Java says, to both, that running it sends the code to a compiler service',
        (await host.evaluate(`document.querySelector('.iv-outputNote').textContent`)).includes('Pressing Run sends the code there')
        && await guest.until(`document.querySelector('.iv-outputNote')?.textContent.includes('Java is compiled and run by a compiler service')`, 'the note on the guest', 3000).catch(() => false));
    // Both programs are short: fifty characters put in at once is listed in the recording, and what is listed is counted further down.
    const JAVA = 'public class Main {\n    // nothing yet\n}\n';
    const heldBeforeJava = await host.evaluate('__code()');
    await host.evaluate(`__type(${JSON.stringify(JAVA)})`);
    await sleep(300);
    r = await run(host);
    check('Java is run, and what it printed is shown', r.status.startsWith('Java · run by Priya · Finished · 42 ms') && r.output === 'hello from the stand-in\n', `${r.status} | ${JSON.stringify(r.output)}`);
    check('to the guest as well', await guest.until(`__output().includes('hello from the stand-in') && __status().startsWith('Java · run by Priya')`, 'the run on the guest', 4000).catch(() => false));
    {
        const sentOut = compiled.at(-1);
        const all = JSON.stringify(sentOut ?? null);
        const interview = (await host.evaluate('location.pathname')).split('/').pop();
        check('the service is sent the program, fit for a file of any name, and nothing about who ran it or where',
            compiled.length === 1 && sentOut.method === 'POST' && sentOut.url === '/api/compiler/java2502/compile'
            && sentOut.asked.source === JAVA.replace('public class', '       class')
            && !sentOut.headers.cookie && !sentOut.headers.origin && !sentOut.headers['x-forwarded-for']
            && !all.includes('Priya') && !all.includes(interview),
            all.slice(0, 300));
    }
    await guest.evaluate(`__type('public class Main { DOES_NOT_COMPILE }\\n')`);
    await sleep(300);
    r = await run(guest);
    check('a program that does not compile is an error that says what the compiler said', r.status.startsWith('Java · run by Arjun · Ended with an error') && r.output.includes('error: the stand-in says no'), `${r.status} | ${JSON.stringify(r.output)}`);
    // Back to what the room held before these runs, which the rest of this script was written against.
    await host.evaluate(`__type(${JSON.stringify(heldBeforeJava)})`);
    await guest.until(`__code() === ${JSON.stringify(heldBeforeJava)}`, 'the code from before the Java runs to be put back');
    check('the editor ends where the output begins, and the heading of the output is not under it', await host.evaluate(`(() => {
        const code = document.querySelector('.iv-editor .CodeMirror').getBoundingClientRect();
        const output = document.querySelector('.iv-output').getBoundingClientRect();
        const title = document.querySelector('.iv-outputTitle').getBoundingClientRect();
        return code.bottom <= output.top + 1 && Boolean(document.elementFromPoint(title.left + 2, title.top + 2)?.closest('.iv-output'));
    })()`));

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
    check('the foot of a dialog is in the dialog, and not pinned to the window', await host.evaluate(`(() => { const foot = document.querySelector('.iv-dialog footer'); return Boolean(foot) && getComputedStyle(foot).position !== 'fixed'; })()`));
    await press(host, 'Escape', 'Escape', 27);
    await host.until(`!document.querySelector('.iv-dialog')`, 'the picker to close on Escape');
    check('closing it gives back the page, and the keyboard to what opened it', (await host.until(`!document.querySelector('.iv-main').inert && !document.querySelector('.iv-side').inert && document.activeElement === __button('Choose a question')`, 'the page to be given back', 3000).catch(() => false)) === true);

    // --- a review that cannot be had says so, and asking again asks the server again
    // How many times a review was asked for, and no more: the page names the
    // room and the server reviews the text it holds, which its own tests check.
    await host.evaluate(`(() => {
        window.__reviewsAsked = 0;
        window.__heldReviews = [];
        window.__letReviewsGo = () => __heldReviews.splice(0).forEach((go) => go());
        const real = window.fetch;
        window.fetch = (address, init) => {
            if (!String(address).includes('/api/ai-review/create')) return real(address, init);
            __reviewsAsked += 1;
            window.__reviewHasDeadline = init?.signal instanceof AbortSignal;
            // This server has no key and makes no review, so one is handed back here to see how it is shown.
            const answer = (status, body) => Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }));
            if (window.__reviewToShow) return answer(200, { success: true, data: { analysis: __reviewToShow } });
            if (window.__reviewRefused) return answer(400, { success: false, message: __reviewRefused, nothingYet: true });
            // Held back when asked to be, until let go, so that a review can be found still being made.
            return new Promise((resolve) => (window.__holdReviews ? __heldReviews.push(resolve) : resolve())).then(() => real(address, init));
        };
        __button('AI review').click();
        return true;
    })()`);
    check('a review that cannot be had says so, and offers to try again', (await host.until(`Boolean(document.querySelector('.aiResultsWrap [role="alert"]')) && Boolean(__button('Try again'))`, 'the review to fail', 5000).catch(() => false)) === true, await host.evaluate(`document.querySelector('.aiResultsWrap')?.textContent.slice(0, 200)`));
    const measure = async () => JSON.parse(await host.evaluate(`JSON.stringify({ page: innerWidth, editor: document.querySelector('.iv-editor').offsetWidth, review: document.querySelector('.aiResultsWrap').offsetWidth, over: getComputedStyle(document.querySelector('.aiResultsWrap')).position === 'fixed', inside: document.querySelector('.aiResultsWrap').scrollWidth <= document.querySelector('.aiResultsWrap').clientWidth && document.querySelector('[aria-label="Close the review"]').getBoundingClientRect().right <= innerWidth })`));
    const narrow = await measure();
    await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false }, host.sessionId);
    const wide = await measure();
    await send('Emulation.clearDeviceMetricsOverride', {}, host.sessionId);
    check('on a wide screen the review sits beside the room and takes no more than two fifths of it', !wide.over && wide.review <= wide.page * 0.4 + 1 && wide.editor >= 300, JSON.stringify(wide));
    check('the review is no wider than its place, and the button that closes it is on the page', wide.inside && narrow.inside, JSON.stringify({ wide, narrow }));
    check('on a narrow one it lies over the room and takes nothing from the editor', narrow.over && narrow.page <= 900 && narrow.review <= narrow.page, JSON.stringify(narrow));
    await focusEditor(host);
    await typeKeys(host, '// typed since\n');
    await host.until(`__code().startsWith('// typed since')`, 'the typing to land');
    await host.evaluate(`__button('Try again').click()`);
    const askedAgain = await host.until(`__reviewsAsked === 2`, 'the second review to be asked for', 5000).catch(() => false);
    check('trying again asks the server for a review again, once', askedAgain === true, `asked ${await host.evaluate('__reviewsAsked')} times`);
    // A review is not asked for while one is being made, so wait for it to end.
    const answered = `!document.querySelector('.iv-reviewAgain').disabled && Boolean(__button('Try again'))`;
    await host.until(answered, 'the second review to fail');
    await host.evaluate(`__button('AI review').click()`);
    const askedFromTheRoom = await host.until(`__reviewsAsked === 3`, 'the third review to be asked for', 5000).catch(() => false);
    await host.until(answered, 'the third review to fail');
    check('the button that opened the review asks for another while it is open, once', askedFromTheRoom === true && (await host.evaluate('__reviewsAsked')) === 3 && await host.evaluate(`Boolean(document.querySelector('.aiResultsWrap'))`), `asked ${await host.evaluate('__reviewsAsked')} times`);
    await host.evaluate(`(() => { window.__holdReviews = true; __button('AI review').click(); __button('AI review').click(); return true; })()`);
    await host.until(`__reviewsAsked >= 4`, 'the fourth review to be asked for', 3000).catch(() => false);
    await host.evaluate(`__letReviewsGo(); true`);
    await host.until(answered, 'the fourth review to fail');
    check('pressing it while a review is being made asks for no second one', (await host.evaluate('__reviewsAsked')) === 4, `asked ${await host.evaluate('__reviewsAsked')} times`);
    await host.evaluate(`__button('AI review').click()`);
    await host.until(`__reviewsAsked >= 5`, 'the fifth review to be asked for', 3000).catch(() => false);
    await host.evaluate(`document.querySelector('[aria-label="Close the review"]').click()`);
    await host.until(`!document.querySelector('.aiResultsWrap')`, 'the review to close while it is being made');
    await host.evaluate(`__button('AI review').click()`);
    const waitedFor = await host.until(`Boolean(document.querySelector('.aiResultsWrap')) && document.querySelector('.aiResultsWrap').textContent.includes('Reviewing the code')`, 'the reopened review to wait', 3000).catch(() => false);
    await host.evaluate(`window.__holdReviews = false; __letReviewsGo(); true`);
    await host.until(answered, 'the fifth review to fail');
    check('a review closed while it is being made and opened again waits for that one, and shows what came of it', waitedFor === true && (await host.evaluate('__reviewsAsked')) === 5, `asked ${await host.evaluate('__reviewsAsked')} times`);
    check('a review is asked for with a time after which it is given up', await host.evaluate('__reviewHasDeadline'));
    // Opening the review took the keyboard; what follows is about closing it while typing.
    await focusEditor(host);
    await host.evaluate(`document.querySelector('[aria-label="Close the review"]').click()`);
    await host.until(`!document.querySelector('.aiResultsWrap')`, 'the review to close');
    check('closing the review while typing leaves the keyboard in the code', await host.evaluate(inEditor));
    await host.evaluate(`__button('AI review').click()`);
    check('opening the review brings the keyboard into it', (await host.until(`Boolean(document.activeElement?.closest('.aiResultsWrap'))`, 'the keyboard to reach the review', 3000).catch(() => false)) === true);
    await press(host, 'Escape', 'Escape', 27);
    check('Escape there closes it and hands the keyboard back', (await host.until(`!document.querySelector('.aiResultsWrap') && document.activeElement === __button('AI review')`, 'the review to close on Escape', 3000).catch(() => false)) === true, await host.evaluate(`document.activeElement.tagName + '.' + document.activeElement.textContent.slice(0, 20)`));

    // --- a review that was made: the score, its four parts, and what was found
    const long = 'a'.repeat(300);
    // The review asked for just above may still be on its way, and one asked for now would wait for that one.
    await host.evaluate(`__button('AI review').click()`);
    await host.until(answered, 'the review before this one to fail');
    await host.evaluate(`(() => {
        window.__reviewToShow = ${JSON.stringify({
            overall_score: 62,
            scores: { correctness: 20, completeness: 15, readability: 22, robustness: 5 },
            summary: `Works for the usual case. ${long}`,
            issues: [
                { type: 'bug', severity: 'critical', line: 3, message: `Fails on an empty list. ${long}`, suggestion: 'Return early when there is nothing to add.' },
                { type: 'style', severity: 'low', line: 9, message: 'The name says little.', suggestion: '' },
            ],
            positive_aspects: ['Short and direct.'],
            recommendations: ['Add a test for the empty list.'],
        })};
        document.querySelector('.iv-reviewAgain').click();
        return true;
    })()`);
    const shown = await host.until(`Boolean(document.querySelector('.aiResultsWrap .iv-scoreTotal strong'))`, 'the review to be shown', 5000).catch(() => false);
    const review = JSON.parse(await host.evaluate(`(() => {
        const body = document.querySelector('.iv-reviewBody');
        const inside = document.querySelector('.aiResultsWrap').scrollWidth <= document.querySelector('.aiResultsWrap').clientWidth && body.scrollWidth <= body.clientWidth;
        // Scrolled to its end, the way to close it is still where it was.
        body.scrollTop = body.scrollHeight;
        const close = document.querySelector('[aria-label="Close the review"]').getBoundingClientRect();
        return JSON.stringify({
        inside,
        scrolls: body.scrollTop > 0 && close.top >= 0 && close.bottom <= innerHeight,
        total: document.querySelector('.iv-scoreTotal strong')?.textContent,
        parts: [...document.querySelectorAll('.iv-scorePart')].map((part) => part.textContent),
        bars: [...document.querySelectorAll('.iv-scoreBar span')].map((bar) => bar.style.width),
        issues: [...document.querySelectorAll('.iv-issue')].map((issue) => issue.querySelector('.iv-severity').textContent + ' ' + issue.querySelector('.iv-issueLine').textContent),
        text: document.querySelector('.aiResultsWrap').textContent,
        alert: Boolean(document.querySelector('.aiResultsWrap [role="alert"]')),
        });
    })()`));
    check('a review shows its score and the four parts it is the sum of', shown === true && review.total === '62' && review.parts.join('|') === 'Correctness20/25|Completeness15/25|Readability22/25|Edge cases and tests5/25' && review.bars.join() === '80%,60%,88%,20%' && !review.alert, JSON.stringify({ ...review, text: undefined }));
    check('it lists what was found, each with how serious it is and where', review.issues.join('|') === 'critical Line 3|low Line 9' && review.text.includes('Fails on an empty list.') && review.text.includes('Fix: Return early when there is nothing to add.') && review.text.includes('Short and direct.') && review.text.includes('Add a test for the empty list.'), JSON.stringify(review.issues));
    check('a long review scrolls inside its panel and is no wider than it', review.inside && review.scrolls, JSON.stringify({ inside: review.inside, scrolls: review.scrolls }));
    await host.evaluate(`(() => { __reviewToShow.scores = null; __reviewToShow.overall_score = 40; __reviewToShow.issues = []; document.querySelector('.iv-reviewAgain').click(); return true; })()`);
    const plain = await host.until(`document.querySelector('.iv-scoreTotal strong')?.textContent === '40' && !document.querySelector('.iv-reviewResult.is-stale')`, 'the second review to be shown', 5000).catch(() => false);
    check('a review with a total and no parts shows the total alone, and says so when nothing was found', plain === true && await host.evaluate(`!document.querySelector('.iv-scorePart') && document.querySelector('.aiResultsWrap').textContent.includes('No issues were found.')`));
    await host.evaluate(`(() => { window.__reviewToShow = null; window.__reviewRefused = 'Nothing has been written yet.'; document.querySelector('.iv-reviewAgain').click(); return true; })()`);
    const refused = await host.until(`Boolean(document.querySelector('.aiResultsWrap .iv-notice')?.textContent.includes('Nothing has been written yet.'))`, 'the review to be refused', 5000).catch(() => false);
    check('with nothing to review it says so calmly: no failure, nothing to try again, and no review left over from before', refused === true && await host.evaluate(`!document.querySelector('.aiResultsWrap [role="alert"]') && !__button('Try again') && !document.querySelector('.iv-scoreTotal')`), await host.evaluate(`document.querySelector('.iv-reviewBody').textContent.slice(0, 120)`));
    await host.evaluate(`window.__reviewRefused = null; document.querySelector('[aria-label="Close the review"]').click(); true`);
    await host.until(`!document.querySelector('.aiResultsWrap')`, 'the review to close');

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
    check('once the room is served again, reloading goes in', (await stranger.until(`document.querySelector('.iv-standing.is-live') && document.querySelector('.iv-people')?.textContent.includes('Tab left open')`, 'the room after reloading', 8000).catch(() => false)) === true);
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
    check('nothing of them is in the page the candidate has', !(await guest.evaluate(`document.documentElement.outerHTML`)).includes('xylophone') && !(await guest.evaluate(`document.body.outerHTML`)).includes('iv-notes'));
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
    check('none of it is in the page the candidate has', !(await guest.evaluate(`document.body.outerHTML`)).includes('iv-replay'));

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

    // --- one key that changes several places at once
    {
        const editor = `document.querySelector('.CodeMirror').CodeMirror`;
        const select = (who, ...ranges) => who.evaluate(`(() => { const cm = ${editor}; cm.focus(); cm.setSelections(${JSON.stringify(ranges.map(([from, to = from]) => ({ anchor: { line: from[0], ch: from[1] }, head: { line: to[0], ch: to[1] } })))}); return true; })()`);
        const both = async () => [await host.evaluate('__code()'), await guest.evaluate('__code()')];
        // Characters that are two to the editor and one to the room, on every line.
        const lines = ['one 😀', 'two 😀', 'three 😀'];
        await host.evaluate(`__type(${JSON.stringify(lines.join('\n') + '\n')})`);
        await settled();
        check('the editor is told what ends a line, so the text it holds is the room’s', (await host.evaluate(`${editor}.getOption('lineSeparator')`)) === '\n' && (await guest.evaluate(`${editor}.getOption('lineSeparator')`)) === '\n');

        await select(host, [[0, 0], [2, 3]]);
        await press(host, 'Tab', 'Tab', 9);
        let agreed = await settled();
        let [hosts, guests] = await both();
        check('Tab over three lines indents the three of them, for both', agreed && hosts === guests && lines.every((line, at) => hosts.split('\n')[at] !== line && hosts.split('\n')[at].trimStart() === line), JSON.stringify([hosts, guests]));
        await press(host, 'Tab', 'Tab', 9, 8);
        agreed = await settled();
        [hosts, guests] = await both();
        check('and Shift-Tab over them leaves both with the same text', agreed && hosts === guests && !(await host.evaluate(`Boolean(document.querySelector('.iv-notice'))`)), JSON.stringify([hosts, guests]));

        await host.evaluate(`__type(${JSON.stringify(lines.join('\n') + '\n')})`);
        await settled();
        await select(host, [[0, 0]], [[1, 0]], [[2, 0]]);
        await typeKeys(host, '3C');
        agreed = await settled();
        [hosts, guests] = await both();
        check('typing at three cursors puts it in three places, for both', agreed && hosts === guests && hosts === lines.map((line) => `3C${line}\n`).join(''), JSON.stringify([hosts, guests]));
        await press(host, 'z', 'KeyZ', 90, 2);
        agreed = await settled();
        [hosts, guests] = await both();
        check('and one undo takes all three out, for both', agreed && hosts === guests && hosts === lines.join('\n') + '\n', JSON.stringify([hosts, guests]));

        // --- undo takes back what a person thinks of as one thing
        const untouched = hosts;
        await focusEditor(guest);
        for (const key of ['G', 'R', 'P']) await typeKeys(guest, key);
        agreed = await settled();
        check('three keys, one after another', agreed && (await host.evaluate('__code()')) === `GRP${untouched}`, JSON.stringify((await host.evaluate('__code()')).slice(0, 20)));
        await press(guest, 'z', 'KeyZ', 90, 2);
        agreed = await settled();
        [hosts, guests] = await both();
        check('are undone by one press', agreed && hosts === untouched && guests === untouched, JSON.stringify([hosts, guests]));
        await select(guest, [[0, 0], [0, 3]]);
        await typeKeys(guest, 'OVER');
        agreed = await settled();
        check('typing over a selection', agreed && (await host.evaluate('__code()')) === untouched.replace('one', 'OVER'), JSON.stringify((await host.evaluate('__code()')).slice(0, 20)));
        await press(guest, 'z', 'KeyZ', 90, 2);
        agreed = await settled();
        [hosts, guests] = await both();
        check('is undone by one press too', agreed && hosts === untouched && guests === untouched, JSON.stringify([hosts, guests]));

        // --- where somebody else's cursor is drawn
        const drawnAt = (name) => `(() => { const cm = ${editor}; const mark = cm.getAllMarks().find((m) => m.replacedWith?.textContent === ${JSON.stringify(name)}); return mark ? cm.indexFromPos(mark.find()) : -1; })()`;
        await focusEditor(guest);
        await typeKeys(guest, 'CARET');
        await settled();
        const drawn = await host.until(`${drawnAt('Arjun')} === 5`, 'the guest’s cursor on the host', 3000).catch(() => false);
        await sleep(300);
        check('somebody who has just typed has their cursor drawn after what they typed, not further on', drawn && (await host.evaluate(drawnAt('Arjun'))) === 5, `drawn at ${await host.evaluate(drawnAt('Arjun'))}, and is at 5`);

        check('every edit a page sends says which life of the room it is for', sent.some((frame) => frame.event === 'ot-op') && sent.every((frame) => frame.event !== 'ot-op' || frame.epoch), `${sent.filter((frame) => frame.event === 'ot-op' && !frame.epoch).length} of ${sent.filter((frame) => frame.event === 'ot-op').length} did not`);
    }

    // --- somebody else running the code
    {
        await host.evaluate(`__fill('.iv-field select', 'javascript')`);
        await guest.until(`document.querySelector('.iv-field select').value === 'javascript'`, 'language on guest');
        await host.evaluate(`__type(${JSON.stringify(`console.log('LOOPING');\nwhile (true) {}\n`)})`);
        await settled();
        await guest.evaluate(`__button('Run').click()`);
        const told = await host.until(`__status().includes('Arjun is running')`, 'the guest’s run on the host', 3000).catch(() => false);
        check('while somebody else runs the code this page says so, and can still run its own', told && await host.evaluate(`!__button('Run').disabled && __button('Run').textContent.trim() === 'Run'`), await host.evaluate('__status()'));

        // Two seconds into theirs, so that theirs ends while this one is going.
        await sleep(2000);
        await host.evaluate(`__button('Run').click()`);
        const started = await host.until(`__status().includes('Priya is running') && __button('Running…')?.disabled`, 'the host’s own run', 3000).catch(() => false);
        const theirs = await host.until(`__output().includes('LOOPING')`, 'the guest’s result on the host', 8000).catch(() => false);
        check('their result arriving does not end this page’s own run', started && theirs && await host.evaluate(`__status().includes('Priya is running') && Boolean(__button('Running…')?.disabled)`), await host.evaluate('__status()'));
        const ended = await host.until(`__status().includes('run by Priya')`, 'the host’s run to end', 10000).catch(() => false);
        check('which ends when it ends', ended && (await host.evaluate('__status()')).includes('Stopped after 5 seconds') && await host.evaluate(`!__button('Run').disabled`), await host.evaluate('__status()'));
        await guest.until(`!__status().includes('is running')`, 'the guest to hear of it', 4000).catch(() => false);

        const rae = await person('rae');
        await rae.goto(invite);
        await rae.until(`document.body.textContent.includes('Join the interview')`, 'the name prompt');
        await rae.evaluate(`__fill('input[aria-label="Your name"]', 'Rae'); __button('Join').click()`);
        await rae.until(`document.querySelector('.CodeMirror') && __standing() === 'Connected' && __code().includes('LOOPING')`, 'rae in the room');
        check('somebody arriving is added to the list everybody has, once', (await host.until(`document.querySelector('.iv-people').textContent.includes('Rae')`, 'rae on the host’s list', 4000).catch(() => false)) && (await guest.evaluate(`[...document.querySelectorAll('.iv-people > *')].map((e) => e.textContent).filter((text) => text.includes('Rae')).length`)) === 1 && (await guest.evaluate(`document.querySelectorAll('.iv-people > *').length`)) === 3);
        await rae.evaluate(`__button('Run').click()`);
        const running = await host.until(`__status().includes('Rae is running')`, 'rae’s run on the host', 3000).catch(() => false);
        await rae.goto('about:blank');
        // The program is a loop that would have run for five seconds, and its page is gone.
        check('somebody who leaves while running the code is no longer said to be running it', running && await host.until(`!__status().includes('is running')`, 'the run to be forgotten', 3000).catch(() => false), await host.evaluate('__status()'));
        await host.until(`!document.querySelector('.iv-people').textContent.includes('Rae')`, 'rae gone', 4000).catch(() => false);
    }

    // --- Python that does not end its last line
    {
        await host.evaluate(`__fill('.iv-field select', 'python')`);
        await guest.until(`document.querySelector('.iv-field select').value === 'python'`, 'language on guest');
        const python = async (...program) => {
            await host.evaluate(`__type(${JSON.stringify(program.join('\n') + '\n')})`);
            await settled();
            return run(host, 90000);
        };
        r = await python('import sys', 'print("no newline", end="")', 'print(" and none here", end="", file=sys.stderr)');
        check('what Python prints without ending the line is shown, from both streams, in order', r.output === 'no newline and none here' && r.status.includes('Finished'), `${r.status} | ${JSON.stringify(r.output)}`);
        check('and reaches the other person', (await guest.until(`__output() === 'no newline and none here'`, 'the output on the guest', 4000).catch(() => false)) === true);
        r = await python('print("so far", end="")', 'raise ValueError("boom")');
        check('a Python program that fails has said what it said first, and the traceback starts its own line', r.output === 'so far\nTraceback (most recent call last):\n  File "<exec>", line 2, in <module>\nValueError: boom\n' && r.status.includes('error'), `${r.status} | ${JSON.stringify(r.output)}`);
        r = await python('print("thinking...", end="")', 'while True:', '    pass');
        check('and so has one stopped by the time limit', r.output === 'thinking...' && r.status.includes('Stopped after 5 seconds'), `${r.status} | ${JSON.stringify(r.output)}`);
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
        const asked = sent.filter((frame) => frame.who === 'wren' && frame.event === 'ot-resync');
        check('and asking for it says which life of the room they were in', asked.length > 0 && asked.every((frame) => frame.epoch), `${asked.filter((frame) => !frame.epoch).length} of ${asked.length} did not`);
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

    // --- the room gets out of the way of the code
    {
        const names = (who) => who.evaluate(`JSON.stringify([...document.querySelectorAll('.remote-cursor-label')].map((label) => getComputedStyle(label).opacity))`);
        const moveTo = (who, line, ch) => who.evaluate(`(() => { const cm = document.querySelector('.CodeMirror').CodeMirror; cm.focus(); cm.setCursor({ line: ${line}, ch: ${ch} }); return true; })()`);
        await settled();
        await moveTo(guest, 0, 3);
        const shown = await host.until(`[...document.querySelectorAll('.remote-cursor-label')].some((label) => getComputedStyle(label).opacity === '1')`, 'the guest’s name over their cursor', 3000).catch(() => false);
        await sleep(3200);
        const after = await names(host);
        // Typed by the host in front of the guest's cursor, which moves it along without the guest moving it.
        await host.evaluate(`document.querySelector('.CodeMirror').CodeMirror.replaceRange('NUDGE ', { line: 0, ch: 0 }, { line: 0, ch: 0 }, '+input'); true`);
        await settled();
        await sleep(400);
        check('somebody’s name is over their cursor when it moves, and gone again soon after, whoever types beside it', shown === true && after === '["0"]' && (await names(host)) === '["0"]', JSON.stringify({ shown, after, afterTyping: await names(host) }));
        // At the very place the guest's cursor is: it stays put on the host's
        // page and moves on the guest's, so where it lands looks like a move.
        await host.evaluate(`(() => { const cm = document.querySelector('.CodeMirror').CodeMirror; cm.replaceRange('AT', { line: 0, ch: 9 }, { line: 0, ch: 9 }, '+input'); return true; })()`);
        await settled();
        await sleep(400);
        const typedAt = await names(host);
        // Past what pushes a cursor along being taken for the push it was.
        await sleep(1100);
        await guest.evaluate(`(() => { const cm = document.querySelector('.CodeMirror').CodeMirror; const at = cm.getCursor(); cm.replaceRange('', { line: at.line, ch: at.ch - 1 }, at, '+delete'); return true; })()`);
        const onDeleting = await host.until(`[...document.querySelectorAll('.remote-cursor-label')].some((label) => getComputedStyle(label).opacity === '1')`, 'the guest’s name as they delete', 3000).catch(() => false);
        check('typing where somebody’s cursor is does not bring their name back, and their own deleting does', typedAt === '["0"]' && onDeleting === true, JSON.stringify({ typedAt, onDeleting }));
        const rings = JSON.parse(await host.evaluate(`JSON.stringify({
            people: document.querySelectorAll('.iv-people .client').length,
            ringed: [...document.querySelectorAll('.client-face.is-ringed')].map((face) => getComputedStyle(face).outlineColor),
            cursors: [...document.querySelectorAll('.remote-cursor')].map((cursor) => getComputedStyle(cursor).borderLeftColor),
        })`));
        check('everybody else’s picture is ringed in the colour of their cursor, and nobody’s own is',
            rings.people === 2 && rings.ringed.length === 1 && rings.cursors.length === 1 && rings.ringed[0] === rings.cursors[0], JSON.stringify(rings));
        const firstLine = JSON.parse(await host.evaluate(`(() => {
            const cm = document.querySelector('.CodeMirror').CodeMirror;
            const label = document.querySelector('.remote-cursor-label').getBoundingClientRect();
            const scroller = cm.getScrollerElement().getBoundingClientRect();
            return JSON.stringify({ line: cm.posFromIndex(0).line, label: Math.round(label.top), scroller: Math.round(scroller.top), bottom: Math.round(label.bottom), text: Math.round(cm.charCoords({ line: 0, ch: 0 }, 'page').top) });
        })()`));
        check('a name over a cursor on the first line has room above the code, and is not cut off', firstLine.label >= firstLine.scroller && firstLine.bottom <= firstLine.text + 4, JSON.stringify(firstLine));

        const sizes = async (width, height) => {
            await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false }, host.sessionId);
            await sleep(300);
            return JSON.parse(await host.evaluate(`(() => {
                const wide = (selector) => Math.round(document.querySelector(selector)?.getBoundingClientRect().width ?? 0);
                return JSON.stringify({
                    editor: wide('.iv-editor'),
                    question: wide('.iv-question'),
                    notes: wide('.iv-notes:not([hidden])'),
                    tall: Math.round(document.querySelector('.iv-editor').getBoundingClientRect().height),
                    over: document.documentElement.scrollWidth - document.documentElement.clientWidth,
                });
            })()`));
        };
        if (await host.evaluate(`Boolean(__button('Show question'))`)) await host.evaluate(`__button('Show question').click()`);
        if (await host.evaluate(`Boolean(__button('Choose a question'))`)) {
            await host.evaluate(`__button('Choose a question').click()`);
            await host.until(`document.querySelectorAll('.iv-bankItem').length`, 'the questions to choose from', 5000);
            await host.evaluate(`document.querySelector('.iv-bankItem').click()`);
            await host.until(`__button('Use this question').disabled === false`, 'one of them to be chosen', 3000);
            await host.evaluate(`__button('Use this question').click()`);
        }
        await host.until(`Boolean(document.querySelector('.iv-question'))`, 'a question beside the editor', 5000).catch(() => false);
        await settled();
        if (await host.evaluate(`__button('Notes').getAttribute('aria-expanded') !== 'true'`)) await host.evaluate(`__button('Notes').click()`);
        const laptop = await sizes(1440, 900);
        // A third thing beside the editor: the question gives way to it.
        await host.evaluate(`__button('AI review').click()`);
        await host.until(`Boolean(document.querySelector('.aiResultsWrap'))`, 'the review beside the editor', 3000).catch(() => false);
        const threeAsked = await sizes(1440, 900);
        await host.evaluate(`document.querySelector('[aria-label="Close the review"]').click()`);
        await host.until(`!document.querySelector('.aiResultsWrap')`, 'the review to close', 3000).catch(() => false);
        const broughtBack = await sizes(1440, 900);
        check('opening the review beside the question and the notes on a laptop hides the question, and closing it brings the question back',
            threeAsked.question === 0 && threeAsked.notes > 0 && threeAsked.editor >= 540 && broughtBack.question === laptop.question, JSON.stringify({ threeAsked, broughtBack }));
        // The other way out of it: the notes are closed, and the review stays.
        await host.evaluate(`__button('AI review').click()`);
        await host.until(`Boolean(document.querySelector('.aiResultsWrap'))`, 'the review again', 3000).catch(() => false);
        const askedAgain = await sizes(1440, 900);
        await host.evaluate(`__button('Notes').click()`);
        const notesGone = await sizes(1440, 900);
        // Hidden by hand, it is nobody's to bring back.
        await host.evaluate(`document.querySelector('.iv-questionHead button').click()`);
        await host.evaluate(`__button('Notes').click()`);
        await host.evaluate(`document.querySelector('[aria-label="Close the review"]').click()`);
        await host.until(`!document.querySelector('.aiResultsWrap')`, 'the review to close again', 3000).catch(() => false);
        const byHand = await sizes(1440, 900);
        const offered = await host.evaluate(`Boolean(__button('Show question'))`);
        if (offered) await host.evaluate(`__button('Show question').click()`);
        check('closing the notes brings it back too, and one hidden by hand stays hidden until it is asked for',
            askedAgain.question === 0 && notesGone.question > 0 && notesGone.notes === 0 && byHand.question === 0 && offered && (await sizes(1440, 900)).question > 0,
            JSON.stringify({ askedAgain, notesGone, byHand, offered }));
        const tablet = await sizes(820, 1180);
        const phone = await sizes(390, 844);
        // On a phone the output is under the code. The guest's own page is the
        // same size, and is not moved by somebody else's run.
        await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: false }, guest.sessionId);
        await sleep(300);
        const seen = (who) => who.evaluate(`(() => { const box = document.querySelector('.iv-output').getBoundingClientRect(); return JSON.stringify({ top: Math.round(box.top), bottom: Math.round(box.bottom), bar: Math.round(document.querySelector('.iv-bar').getBoundingClientRect().bottom), high: innerHeight, at: Math.round(scrollY) }); })()`).then(JSON.parse);
        await host.evaluate(`__type(${JSON.stringify("for line in range(60):\n    print(line)\n")}); scrollTo(0, 0); true`);
        await guest.evaluate(`scrollTo(0, 0); true`);
        await settled();
        const beforeRun = await seen(host);
        const ranOnPhone = await run(host);
        await sleep(300);
        const [afterRun, elsewhere] = [await seen(host), await seen(guest)];
        check('pressing Run on a phone brings the output into view, on the page of whoever pressed it and no other',
            beforeRun.bottom > beforeRun.high && ranOnPhone.output.includes('59') && afterRun.top >= afterRun.bar && afterRun.bottom <= afterRun.high && afterRun.bottom - afterRun.top > beforeRun.bottom - beforeRun.top && elsewhere.at === 0, JSON.stringify({ beforeRun, afterRun, elsewhere }));
        // From under it, where the notes are: what is brought back is not left under the bar.
        await host.evaluate(`scrollTo(0, document.documentElement.scrollHeight); true`);
        await sleep(200);
        const below = await seen(host);
        await run(host);
        await sleep(300);
        const fromBelow = await seen(host);
        // Gone elsewhere before the answer came, and left there.
        await host.evaluate(`__type(${JSON.stringify("import time\nend = time.time() + 1.5\nwhile time.time() < end:\n    pass\nprint('late')\n")}); true`);
        await settled();
        await host.evaluate(`__button('Run').click()`);
        await host.until(`__button('Running…')`, 'the slow run', 3000).catch(() => false);
        await sleep(300);
        const taken = await seen(host);
        await host.evaluate(`scrollTo(0, 0); true`);
        const late = await host.until(`__output().includes('late')`, 'its output', 10000).catch(() => false);
        await sleep(300);
        const leftAlone = await seen(host);
        check('so does pressing it from the notes under the output, and somebody who has scrolled away before it ends is left where they are',
            below.top < below.bar && fromBelow.top >= fromBelow.bar && fromBelow.bottom <= fromBelow.high && taken.at > 0 && late === true && leftAlone.at === 0, JSON.stringify({ below, fromBelow, taken, late, leftAlone }));
        await send('Emulation.clearDeviceMetricsOverride', {}, guest.sessionId);
        await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false }, host.sessionId);
        await host.evaluate(`__button('Notes').click()`);
        check('with the question and the notes open beside it on a laptop, the editor still has room for a line of code', laptop.question > 0 && laptop.notes > 0 && laptop.editor >= 540 && laptop.over === 0, JSON.stringify(laptop));
        check('nothing runs off the side of a tablet or a phone, and a phone’s editor is more than a few lines tall', tablet.over === 0 && phone.over === 0 && phone.tall >= 300, JSON.stringify({ tablet, phone }));

        const tall = () => host.evaluate(`document.querySelector('.iv-output').offsetHeight`);
        const asItComes = await tall();
        await host.evaluate(`document.querySelector('.iv-split').focus(); true`);
        await press(host, 'ArrowUp', 'ArrowUp', 38);
        await sleep(200);
        const raised = await tall();
        await host.evaluate(`document.querySelector('.iv-split').dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); true`);
        await sleep(200);
        check('the output is made taller from the keyboard, and put back by a double click', raised === asItComes + 24 && (await tall()) === asItComes, JSON.stringify({ asItComes, raised, back: await tall() }));
        // As tall as it goes, and then the window gets shorter under it.
        await host.evaluate(`document.querySelector('.iv-split').focus(); true`);
        for (let times = 0; times < 30; times++) await press(host, 'ArrowUp', 'ArrowUp', 38);
        await sleep(200);
        const tallest = await tall();
        const short = await sizes(1440, 520);
        await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false }, host.sessionId);
        await sleep(200);
        await host.evaluate(`document.querySelector('.iv-split').focus(); true`);
        await press(host, 'Enter', 'Enter', 13);
        await sleep(200);
        check('an output dragged tall still leaves the code some room when the window gets shorter, and Enter puts it back',
            tallest > asItComes + 200 && short.tall >= 90 && (await tall()) === asItComes, JSON.stringify({ asItComes, tallest, short, back: await tall() }));
        check('the button that runs the code shows the keys that do', /↵/.test(await host.evaluate(`__button('Run').dataset.keys ?? ''`)) && (await host.evaluate(`__button('Run').textContent`)) === 'Run');
        await send('Emulation.clearDeviceMetricsOverride', {}, host.sessionId);
    }

    // --- the interviewer ends the interview, and reopens it
    {
        const ended = (who) => who.evaluate(`document.querySelector('.iv-ended')?.textContent ?? null`);
        const locked = (who) => who.evaluate(`__readOnly() === true && document.querySelector('.iv-field select').disabled`);
        check('only the host is offered to end it', await host.evaluate(`Boolean(__button('End interview'))`) && !(await guest.evaluate(`Boolean(__button('End interview') || __button('Reopen interview'))`)));
        await settled();
        const left = await host.evaluate('__code()');

        // Asked first: pressed twice, as a double click is, the button ends nothing.
        await host.evaluate(`__button('End interview').click(); __button('End interview')?.click(); true`);
        const asked = await host.until(`Boolean(document.querySelector('[role="alertdialog"]'))`, 'to be asked whether to end it', 3000).catch(() => false);
        await sleep(300);
        const onCancel = await host.evaluate(`document.activeElement?.textContent`);
        await host.evaluate(`__button('Cancel').click()`);
        await sleep(300);
        check('ending it is asked about first, with the keyboard on the way out, and saying no ends nothing',
            asked === true && onCancel === 'Cancel' && (await ended(host)) === null && (await ended(guest)) === null
            && await host.evaluate(`!document.querySelector('[role="alertdialog"]') && document.activeElement?.textContent === 'End interview'`),
            JSON.stringify({ asked, onCancel, ended: await ended(host) }));
        // Said yes to twice: the second used to be refused for coming too
        // soon, and the host told the interview had not ended.
        await host.evaluate(`__button('End interview').click()`);
        await host.until(`Boolean(__button('End it'))`, 'to be asked again', 3000).catch(() => false);
        await host.evaluate(`__button('End it').click(); __button('End it')?.click(); true`);
        await guest.until(`Boolean(document.querySelector('.iv-ended'))`, 'the guest to be told it has ended', 5000).catch(() => false);
        await host.until(`Boolean(document.querySelector('.iv-ended'))`, 'the host to be told it has ended', 5000).catch(() => false);
        const [toHost, toGuest] = [await ended(host), await ended(guest)];
        check('both are told it has ended, each in words for them', Boolean(toHost?.startsWith('You ended this interview') && toGuest?.startsWith('The interviewer ended this interview') && !toGuest.includes('notes')), JSON.stringify({ toHost, toGuest }));
        await sleep(300);
        check('and the host, who pressed twice, is not told it failed', !(await host.evaluate(`document.body.textContent.includes('The interview was not')`)));
        check('the question is gone and the keyboard is on what says it ended, not nowhere',
            await host.evaluate(`!document.querySelector('[role="alertdialog"]') && document.activeElement === document.querySelector('.iv-ended')`),
            await host.evaluate(`document.activeElement.tagName + '.' + document.activeElement.className`));
        check('nobody can type or change the language, the host cannot change the question, and the way back is the host’s alone',
            (await locked(host)) && (await locked(guest))
            && await host.evaluate(`(__button('Change question') || __button('Choose a question')).disabled && Boolean(__button('Reopen interview')) && !__button('End interview')`)
            && !(await guest.evaluate(`Boolean(__button('Reopen interview'))`)));

        await focusEditor(guest);
        await typeKeys(guest, 'TOO-LATE ');
        await focusEditor(host);
        await typeKeys(host, 'TIDYING ');
        await sleep(400);
        check('keys pressed after the end change nothing, for either of them', (await guest.evaluate('__code()')) === left && (await host.evaluate('__code()')) === left);

        // Put in without the keyboard's leave, as an edit already on its way
        // when the interview ended is: the server is what refuses it.
        await guest.evaluate(`document.querySelector('.CodeMirror').CodeMirror.replaceRange('SNEAKED ', { line: 0, ch: 0 }, { line: 0, ch: 0 }, '+input'); true`);
        const offered = await guest.until(`[...document.querySelectorAll('.iv-notice')].some((notice) => notice.textContent.includes('The interview ended before'))`, 'the guest to be handed back what they typed', 8000).catch(() => false);
        await guest.until(`__standing() === 'Connected' && __count('SNEAKED ') === 0`, 'the guest to hold the room’s code again', 8000).catch(() => false);
        check('an edit the server refuses is taken out again, and whoever made it is handed their version and cannot put it back',
            offered && (await host.evaluate('__code()')) === left && (await guest.evaluate('__code()')) === left
            && (await guest.evaluate(`__button('Put my version back').disabled`)) && (await locked(guest)),
            JSON.stringify({ offered, host: (await host.evaluate('__code()')).slice(0, 20), guest: (await guest.evaluate('__code()')).slice(0, 20) }));
        await guest.evaluate(`__button('Dismiss').click()`);

        const ran = await run(guest, 60000).catch((error) => ({ status: String(error) }));
        check('the code as it was left can still be run', ran.status.includes('run by Arjun'), ran.status);

        const late = await person('late');
        await late.goto(await host.evaluate('location.href'));
        await late.until(`Boolean(document.querySelector('input[aria-label="Your name"]'))`, 'the way in', 20000);
        const wayIn = await late.evaluate(`document.querySelector('.iv-gate').textContent`);
        check('the way in says what is behind it, and that this one has ended', wayIn.includes('Nothing to install') && wayIn.includes('This interview has ended') && wayIn.includes('recorded'), wayIn);
        await late.evaluate(`__fill('input[aria-label="Your name"]', 'Lee'); __button('Join').click()`);
        const arrived = await late.until(`Boolean(document.querySelector('.iv-ended')) && __standing() === 'Connected'`, 'somebody arriving afterwards to be told', 20000).catch(() => false);
        check('somebody who arrives afterwards is told, is shown the code as it was left, and cannot type', arrived && (await locked(late)) && (await late.evaluate('__code()')) === left);
        await late.evaluate(`__button('Leave').click()`);
        await host.until(`!document.querySelector('.iv-people').textContent.includes('Lee')`, 'lee gone', 4000).catch(() => false);

        await host.evaluate(`__button('Reopen interview').click()`);
        await guest.until(`!document.querySelector('.iv-ended') && __readOnly() === false`, 'the guest to be told it is open again', 5000).catch(() => false);
        // By the one whose edit was refused, who has taken the room's text
        // again since: what they typed next used to be dropped as sent twice.
        await focusEditor(guest);
        await typeKeys(guest, 'REOPENED ');
        check('reopened, it is typed in again by everybody and can be ended again',
            (await settled()) && (await host.evaluate(`__count('REOPENED ')`)) === 1 && (await ended(host)) === null && (await ended(guest)) === null
            && await host.evaluate(`Boolean(__button('End interview')) && !document.querySelector('.iv-field select').disabled && __readOnly() === false`),
            JSON.stringify({ host: (await host.evaluate('__code()')).slice(0, 20), ended: await ended(host) }));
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
        check('and, when it is back without the interview, says that instead of carrying on', told && (await host.evaluate('__standing()')) === 'No longer here', await host.evaluate('__standing()'));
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
    closeBrowser();
    server.kill();
    process.exit(failed ? 1 : 0);
}
