// A headless Chromium, driven over the DevTools protocol, for the tests that
// need a real browser. Each `person` is a browser context of their own, so
// two of them share no cookies, as two people on two machines do not.
//
// Needs a Chromium to drive: CHROME_BIN, or the headless shell that
// `npx playwright install chromium-headless-shell` puts in its cache.
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

/**
 * Start a browser, listening for this script on `PORT`.
 *
 * `problems` fills with every error and warning any page logs, for the
 * script to print or to check is empty.
 */
export async function openBrowser(PORT) {
    const PROFILE = mkdtempSync(join(tmpdir(), 'browser-test-'));
    const chrome = spawn(findChrome(), [`--remote-debugging-port=${PORT}`, `--user-data-dir=${PROFILE}`, '--no-first-run', '--disable-gpu', 'about:blank'], { stdio: 'ignore' });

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
    // What each page sent to the room over its socket: which event, and
    // whether it ended by saying which life of the room it was for. Not the
    // message itself, which can be as long as a room's code.
    const sent = [];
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
        } else if (message.method === 'Network.webSocketFrameSent') {
            const frame = message.params.response.payloadData;
            const event = /^42\d*\["([a-z-]+)"/.exec(frame)?.[1];
            if (event) sent.push({ who, event, epoch: /,"epoch":"[^"]+"\}\]$/.test(frame) });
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

    function close() {
        ws.close();
        chrome.kill();
        // Chromium is still writing to it for a moment after it is told to stop.
        try {
            rmSync(PROFILE, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
        } catch {
            // A temporary directory left behind is not a reason to fail the run.
        }
    }

    return { send, person, people, problems, sent, typeKeys, press, close };
}
