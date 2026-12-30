// Signing in, in a real browser, with a real Postgres behind the server.
//
// Starts a database, the server and a headless Chromium, and checks what
// somebody sees from asking for a link to being signed out again, and then
// what signing in is for: an interview that is kept, across a restart and
// from another browser, until its owner deletes it. The link is read from
// the directory the server writes mail to in place of sending it
// (MAIL_OUTBOX).
//
//   npm run build && npm run test:accounts
//
// Needs a Chromium (see browser.mjs) and a Postgres (see test-postgres.js).
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openBrowser, sleep } from './browser.mjs';

const { needsPostgres, startDatabase } = createRequire(import.meta.url)('../test-postgres.js');
const { Client } = createRequire(import.meta.url)('pg');
if (needsPostgres.skip) {
    console.log(`Skipped: ${needsPostgres.skip}`);
    process.exit(0);
}

const REPO = dirname(dirname(fileURLToPath(import.meta.url)));
const SERVER = process.argv[2] ?? 'server.js';
const SERVER_PORT = process.env.PORT ?? '5058';
const BASE = `http://localhost:${SERVER_PORT}`;
const SCRATCH = mkdtempSync(join(tmpdir(), 'accounts-e2e-'));
const OUTBOX = join(SCRATCH, 'outbox');

const database = await startDatabase();
const DATA_KEY = randomBytes(32).toString('base64');
let serverLog = '';
let server = null;

/** Start the server and resolve once it answers. No Redis: what lasts, lasts in the database. */
async function startServer() {
    server = spawn('node', [SERVER], {
        cwd: REPO,
        env: { ...process.env, PORT: SERVER_PORT, GEMINI_API_KEY: '', OPENAI_API_KEY: '', REDIS_URL: '', REDIS_HOST: '', NODE_ENV: 'development', DATABASE_URL: database.url, PUBLIC_URL: BASE, MAIL_OUTBOX: OUTBOX, DATA_KEY },
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    server.stdout.on('data', (chunk) => (serverLog += chunk));
    server.stderr.on('data', (chunk) => (serverLog += chunk));
    for (let tries = 0; ; tries++) {
        if (await fetch(`${BASE}/`).then((r) => r.ok).catch(() => false)) return;
        if (tries > 150) throw new Error(`${SERVER} did not start: ${serverLog.slice(-400)}`);
        await sleep(100);
    }
}

async function stopServer() {
    const stopped = new Promise((resolve) => server.once('exit', resolve));
    server.kill();
    await stopped;
}

const results = [];
let failed = 0;
const check = (name, ok, detail = '') => {
    results.push(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
    if (!ok) failed++;
};

/** Every message the server has "sent", oldest first. A file with nothing in it yet is one still being written. */
const mail = () =>
    (existsSync(OUTBOX) ? readdirSync(OUTBOX) : [])
        .sort()
        .filter((file) => statSync(join(OUTBOX, file)).size > 0)
        .map((file) => JSON.parse(readFileSync(join(OUTBOX, file), 'utf8')));
const linkIn = (message) => message.text.match(/https?:\/\/\S+/)[0];
/** The message after the first `already`. Waited for: the page is answered before the mail has gone. */
async function mailAfter(already) {
    for (let waited = 0; waited < 100 && mail().length <= already; waited++) await sleep(50);
    if (mail().length !== already + 1) throw new Error(`expected message ${already + 1}, and there are ${mail().length}`);
    return mail().at(-1);
}

let browser = null;
try {
    await startServer();
    browser = await openBrowser(9336);
    const { person, problems } = browser;
    const text = (who) => who.evaluate('document.body.innerText');
    const says = (who, words, what = words) => who.until(`document.body.innerText.includes(${JSON.stringify(words)})`, what, 8000).then(() => true, () => false);
    const signedInAs = (who) => who.evaluate(`fetch('/api/account').then((r) => r.json()).then((a) => a.account?.email ?? null)`);
    const link = (who, label) => who.evaluate(`[...document.querySelectorAll('a')].find((a) => a.textContent.trim() === ${JSON.stringify(label)})?.click() ?? 'none'`);
    // By text and not with the helpers a page is given when it is navigated to: some of these pages reload themselves.
    const pressButton = (who, label) => who.evaluate(`[...document.querySelectorAll('button')].find((b) => b.textContent.trim() === ${JSON.stringify(label)}).click()`);
    const hasButton = (who, label) => who.until(`[...document.querySelectorAll('button')].some((b) => b.textContent.trim() === ${JSON.stringify(label)})`, `the button "${label}"`, 8000).then(() => true, () => false);
    const about = (who, roomId) => who.evaluate(`fetch('/api/interviews/${roomId}').then((r) => r.json())`);
    const code = (who) => who.evaluate(`document.querySelector('.CodeMirror').CodeMirror.getValue()`);
    // The browser's own account of its cookies. `document.cookie` shows none
    // of the ones that matter here, which is the point of them, so asking the
    // page proves nothing about whether one is there.
    const cookies = async (who) => (await browser.send('Network.getCookies', { urls: [BASE] }, who.sessionId)).cookies;
    const cookieNamed = async (who, name) => (await cookies(who)).find((cookie) => cookie.name === name) ?? null;

    /** Ask for a link as this browser and sign in with it, in this browser. */
    async function signIn(who, email) {
        const already = mail().length;
        await who.goto(`${BASE}/sign-in`);
        await who.until(`document.querySelector('input[type="email"]')`, 'the form');
        await who.evaluate(`__fill('input[type="email"]', ${JSON.stringify(email)}); __button('Send me a link').click()`);
        await who.goto(linkIn(await mailAfter(already)));
        await hasButton(who, `Sign in as ${email}`);
        await pressButton(who, `Sign in as ${email}`);
        await who.until(`location.pathname === '/' && document.querySelector('.accountBar-who')`, 'the first page, signed in');
    }

    /** Start an interview from the first page and resolve to its id once the room is open. */
    async function startInterview(who, name) {
        await who.goto(`${BASE}/`);
        await who.until(`document.querySelector('input[aria-label="Your name"]')`, 'the first page');
        await who.evaluate(`__fill('input[aria-label="Your name"]', ${JSON.stringify(name)}); __button('Create interview').click()`);
        await who.until(`location.pathname.startsWith('/interview/') && document.querySelector('.CodeMirror') && __standing() !== undefined`, 'the room', 15000);
        await who.until(`document.querySelector('.CodeMirror').CodeMirror.getValue().length > 0`, 'the text', 15000);
        return who.evaluate(`location.pathname.split('/').pop()`);
    }

    const desk = await person('desk');
    const phone = await person('phone');
    // The size the room is laid out for. In the narrow window a browser with
    // no screen opens, the sidebar is a strip that leaves out the sentences
    // these checks read, such as which account an interview would be kept on.
    for (const who of [desk, phone]) {
        await browser.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false }, who.sessionId);
    }

    // --- asking for a link
    await desk.goto(`${BASE}/`);
    check('the first page offers to sign in', await desk.until(`[...document.querySelectorAll('a')].some((a) => a.textContent.trim() === 'Sign in')`, 'the link', 5000).catch(() => false));
    await link(desk, 'Sign in');
    await desk.until(`location.pathname === '/sign-in' && document.querySelector('input[type="email"]')`, 'the form');
    await desk.evaluate(`__fill('input[type="email"]', 'Priya@Example.com'); __button('Send me a link').click()`);
    check('asking says to look at the email, whoever asked', await says(desk, 'Check your email'), await text(desk));
    check('and signs nobody in', (await signedInAs(desk)) === null);

    const message = await mailAfter(0);
    const address = linkIn(message);
    check('one message, to the address, with a link to this site and nothing else of note', mail().length === 1 && message.to === 'priya@example.com' && address.startsWith(`${BASE}/sign-in#token=`) && !/priya/i.test(message.text), JSON.stringify({ ...message, text: message.text.replace(/token=\S+/, 'token=…') }));

    // --- arriving with it, in another browser than the one that asked
    await phone.goto(address);
    check('the page says whose link it is before it offers to use it', await hasButton(phone, 'Sign in as priya@example.com'), await text(phone));
    check('opening the link does not use it: the page waits to be told', (await signedInAs(phone)) === null && (await text(phone)).includes('Finish signing in'));
    check('the token is gone from the address bar, and was never sent in an address', (await phone.evaluate(`location.href`)) === `${BASE}/sign-in` && !serverLog.includes(address.split('=')[1]));
    await pressButton(phone, 'Sign in as priya@example.com');
    await phone.until(`location.pathname === '/' && document.querySelector('.accountBar-who')`, 'the first page, signed in');
    check('pressing the button signs in, and the first page says as whom', (await phone.evaluate(`document.querySelector('.accountBar-who').textContent`)) === 'priya@example.com');
    const session = await cookieNamed(phone, '__Host-ivs');
    check('the cookie that says so is one the page cannot read, sent to this site alone and never to another site\'s request', session?.httpOnly === true && session.secure === true && session.sameSite === 'Strict' && session.path === '/' && (await phone.evaluate('document.cookie')) === '', JSON.stringify({ ...session, value: '…' }));
    check('the browser that only asked is not signed in', (await signedInAs(desk)) === null);

    // --- the same link again
    await desk.goto(address);
    check('a link works once: the second arrival is told so and offered another', (await says(desk, 'already been used')) && (await hasButton(desk, 'Send me a link')), await text(desk));
    check('and signs nobody in', (await signedInAs(desk)) === null);

    // --- somebody else's link, opened by somebody who is signed in
    await desk.goto(`${BASE}/sign-in`);
    await desk.until(`document.querySelector('input[type="email"]')`, 'the form');
    await desk.evaluate(`__fill('input[type="email"]', 'rival@example.com'); __button('Send me a link').click()`);
    await phone.goto(linkIn(await mailAfter(1)));
    check('a link for another account says so, and what carrying on would do', (await hasButton(phone, 'Sign in as rival@example.com')) && (await says(phone, 'You are signed in as priya@example.com')), await text(phone));
    check('and has changed nothing by being opened', (await signedInAs(phone)) === 'priya@example.com');

    // --- coming back
    await phone.goto(`${BASE}/sign-in`);
    check('the sign-in page says who is already signed in', (await says(phone, 'You are signed in')) && (await says(phone, 'priya@example.com')));

    // --- what signing in is for: an interview that is kept
    const keptId = await startInterview(phone, 'Priya');
    check('an interview started while signed in is kept, and says so to its host', await says(phone, 'Kept on your account'), await text(phone));
    const asOwner = await about(phone, keptId);
    check('the account is its host, with no secret in a cookie', asOwner.role === 'host' && asOwner.kept === true && (await cookieNamed(phone, `ivh_${keptId}`)) === null, JSON.stringify(asOwner));
    await phone.evaluate(`__type('kept across a restart\\n')`);
    await sleep(600);

    await desk.goto(`${BASE}/interview/${keptId}`);
    check('anybody else is a guest, and the owner arriving signed out is shown the way in', (await says(desk, 'Your interview?')) && (await about(desk, keptId)).role === 'guest', await text(desk));

    await phone.goto(`${BASE}/interviews`);
    check('the account lists it', (await says(phone, 'No question set')) && (await says(phone, 'JavaScript')) && (await phone.evaluate(`document.querySelectorAll('.iv-listRow').length`)) === 1, await text(phone));
    check('what is said under the list is under it, and not pinned over it', await phone.evaluate(`(() => { const foot = document.querySelector('.iv-listFoot'); const last = [...document.querySelectorAll('.iv-listRow')].pop(); return getComputedStyle(foot).position !== 'fixed' && foot.getBoundingClientRect().top >= last.getBoundingClientRect().bottom; })()`));
    await sleep(600);

    // --- the server stops and starts again, with no Redis to remember anything
    await stopServer();
    await startServer();
    await phone.goto(`${BASE}/interview/${keptId}`);
    await phone.until(`document.querySelector('.CodeMirror')?.CodeMirror.getValue().length > 0`, 'the room again', 15000);
    check('after a restart the interview is there, with its code, and its owner is still signed in and still its host', (await code(phone)).includes('kept across a restart') && (await about(phone, keptId)).role === 'host' && (await says(phone, 'Kept on your account')), await code(phone));
    const peek = new Client({ connectionString: database.url });
    await peek.connect();
    const { rows: stored } = await peek.query('SELECT document, recording FROM interviews WHERE room_id = $1', [keptId]);
    await peek.end();
    check('what the database holds of it is sealed', [stored[0].document, stored[0].recording].every((sealed) => /^v1\./.test(sealed) && !sealed.includes('restart')), JSON.stringify(stored[0]).slice(0, 120));

    // --- an interview begun without signing in, kept afterwards
    const laterId = await startInterview(desk, 'Sam');
    check('an interview nobody signed in for offers to be kept', await says(desk, 'Sign in to keep this interview'), await text(desk));
    check('and its host is the browser that holds its secret', (await cookieNamed(desk, `ivh_${laterId}`))?.httpOnly === true);
    await desk.evaluate(`__type('written before signing in\\n')`);
    await sleep(600);
    await signIn(desk, 'sam@example.com');
    await desk.goto(`${BASE}/interview/${laterId}`);
    check('signed in, its host is offered to keep it on their account', (await hasButton(desk, 'Keep this interview')) && (await says(desk, 'On sam@example.com')), await text(desk));
    await pressButton(desk, 'Keep this interview');
    check('keeping it makes the account its host, and the code is still there', (await says(desk, 'Kept on your account')) && (await desk.until(`document.querySelector('.CodeMirror')?.CodeMirror.getValue().includes('written before signing in')`, 'the code', 15000).catch(() => false)), await text(desk));
    const afterKeeping = await about(desk, laterId);
    check('and the browser secret that made them its host is gone', afterKeeping.role === 'host' && afterKeeping.kept === true && (await cookieNamed(desk, `ivh_${laterId}`)) === null, JSON.stringify(afterKeeping));

    // --- somebody is in it when its owner deletes it
    // Signed in, but to another account, and so a guest here. The browser remembers what to call them.
    await phone.goto(`${BASE}/interview/${laterId}`);
    await phone.until(`document.querySelector('.CodeMirror') && __standing() === 'Connected'`, 'the room, as a guest', 15000);
    check('somebody signed in to another account is a guest in it', (await about(phone, laterId)).role === 'guest');

    // --- deleting an interview, and then the account
    await desk.goto(`${BASE}/interviews`);
    await desk.until(`document.querySelectorAll('.iv-listRow').length === 1`, 'the list');
    await sleep(600);
    await pressButton(desk, 'Delete');
    await pressButton(desk, 'Delete for good?');
    check('an interview is deleted by its owner, after being asked twice', await says(desk, 'None yet'), await text(desk));
    check('and its link opens nothing', (await fetch(`${BASE}/api/interviews/${laterId}`)).status === 404);
    check('whoever was in it is put out, and their page says it is no longer here', await phone.until(`__standing() === 'No longer here'`, 'the guest told', 20000).catch(() => false), await phone.evaluate('__standing()'));

    await pressButton(desk, 'Delete my account');
    await pressButton(desk, 'Delete the account and every interview on it, for good?');
    await desk.until(`location.pathname === '/'`, 'the first page');
    check('an account is deleted by whoever is signed in to it, and they are then signed out', (await desk.until(`[...document.querySelectorAll('a')].some((a) => a.textContent.trim() === 'Sign in')`, 'signed out', 5000).catch(() => false)) && (await signedInAs(desk)) === null);

    // --- leaving
    await phone.goto(`${BASE}/`);
    await phone.until(`Boolean(__button('Sign out'))`, 'the way out');
    await phone.evaluate(`__button('Sign out').click()`);
    check('signing out shows the way back in', await phone.until(`[...document.querySelectorAll('a')].some((a) => a.textContent.trim() === 'Sign in')`, 'signed out', 5000).catch(() => false));
    check('and is the end of it on the server', (await signedInAs(phone)) === null);
    check('and of being the host of what the account keeps', (await about(phone, keptId)).role === 'guest');

    // --- what is not an address
    const sentSoFar = mail().length;
    await desk.goto(`${BASE}/sign-in`);
    await desk.until(`document.querySelector('input[type="email"]')`, 'the form');
    await desk.evaluate(`document.querySelector('form').noValidate = true; __fill('input[type="email"]', 'not an address'); __button('Send me a link').click()`);
    check('what is not an address is said to be, and nothing is sent', (await desk.until(`document.querySelector('[role="alert"]')?.textContent.includes('not an email address')`, 'the refusal', 5000).catch(() => false)) && mail().length === sentSoFar);

    check('nothing the server printed names an address or a token', !/priya|rival|sam@|example\.com|token=/i.test(serverLog), serverLog.split('\n').filter((line) => /priya|rival|sam@|example\.com|token=/i.test(line)).join(' | '));
    // The refusals above are answers the browser notes as failed requests. Nothing else is expected.
    const unexpected = problems.filter((problem) => !/status of 400 .*\/api\/sign-in(\/finish|\/check)?$/.test(problem));
    check('no page logged an error of its own', unexpected.length === 0, [...new Set(unexpected)].join(' | '));
} catch (error) {
    check('script ran to the end', false, error.message);
} finally {
    console.log(results.join('\n'));
    console.log(`\n${results.length - failed}/${results.length} passed`);
    browser?.close();
    await stopServer();
    await database.stop();
    rmSync(SCRATCH, { recursive: true, force: true });
    process.exit(failed ? 1 : 0);
}
