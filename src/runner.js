/**
 * Run a program in the sandbox and resolve with what it printed.
 *
 * Each run gets a new sandboxed frame and that frame is removed afterwards, so
 * one run cannot leave anything behind for the next. The frame has an origin of
 * its own and a policy that keeps it off the network; see page-policies.js for
 * what that buys and public/run-frame.js for what happens inside.
 *
 * Being off the network, the frame cannot fetch Python for itself. This page
 * does, once, and hands the files to each sandbox as it starts.
 *
 * Starting Python takes seconds, so while a room is in it one sandbox is kept
 * started ahead of the next run; see `keepWarm`.
 *
 * Whatever comes back is treated as text. The frame is running code written by
 * whoever is in the room, so nothing it says is believed beyond its type.
 */

import languages from './languages';
import limits from './limits';

const { LANGUAGES } = languages;
const { MAX_RUN_OUTPUT, RUN_STATUSES } = limits;

const RUN_TIMEOUT_MS = 5000;
/** Long, because the first Python sandbox downloads the runtime. */
const START_TIMEOUT_MS = 60000;

export const RUN_TIMEOUT_SECONDS = RUN_TIMEOUT_MS / 1000;

const PYTHON_FILES = ['pyodide.mjs', 'pyodide.asm.mjs', 'pyodide.asm.wasm', 'python_stdlib.zip', 'pyodide-lock.json'];
let pythonFiles = null;

/**
 * Pyodide's files, by name, as Blobs. Fetched for the first Python sandbox and kept
 * for the life of the page; the browser's cache covers the next visit. A failed
 * download is forgotten, so the next run tries again.
 */
function python() {
    pythonFiles ??= Promise.all(
        PYTHON_FILES.map(async (name) => {
            const response = await fetch(`/vendor/pyodide/${name}`);
            if (!response.ok) throw new Error(`${name}: status ${response.status}`);
            return [name, await response.blob()];
        })
    )
        .then(Object.fromEntries)
        .catch((error) => {
            pythonFiles = null;
            throw error;
        });
    return pythonFiles;
}

/**
 * A sandbox for one program in `language`, starting up now.
 *
 * `run(code)` waits for it to be ready, hands over the program, and resolves
 * with what happened. It never rejects: a sandbox that could not start says so
 * as the program's output.
 */
function open(language) {
    // Started now, so it downloads while the frame loads.
    const runtime = language === 'python' ? python() : Promise.resolve();

    const frame = document.createElement('iframe');
    frame.setAttribute('sandbox', 'allow-scripts');
    frame.setAttribute('aria-hidden', 'true');
    frame.style.display = 'none';
    frame.src = '/run-frame.html';

    let output = '';
    let truncated = false;
    let watchdog = null;
    let prepared;
    let finished;
    const ready = new Promise((resolve) => (prepared = resolve));
    const result = new Promise((resolve) => (finished = resolve));

    const sandbox = {
        language,
        /** False once it has run, failed or been closed. */
        usable: true,
        close() {
            sandbox.usable = false;
            clearTimeout(watchdog);
            window.removeEventListener('message', onMessage);
            frame.remove();
        },
        async run(code) {
            // Whichever comes first: it can take a program, or it has already failed.
            await Promise.race([ready, result]);
            if (sandbox.usable) {
                sandbox.usable = false;
                giveUpAfter(RUN_TIMEOUT_MS + 2000, { status: 'timeout', durationMs: RUN_TIMEOUT_MS });
                // '*' because a sandboxed frame's origin is opaque and cannot be named.
                frame.contentWindow.postMessage({ type: 'run', code, timeoutMs: RUN_TIMEOUT_MS }, '*');
            }
            return result;
        },
    };

    const settle = (outcome) => {
        sandbox.close();
        finished({ output, truncated, ...outcome });
    };

    // The frame has its own timer. This one is for a frame that never loads,
    // or stops answering: removing it ends whatever it was doing.
    function giveUpAfter(ms, outcome) {
        clearTimeout(watchdog);
        watchdog = setTimeout(() => settle(outcome), ms);
    }

    function onMessage(event) {
        if (event.source !== frame.contentWindow) return;
        const message = event.data;
        if (message === null || typeof message !== 'object') return;

        if (message.type === 'frame-ready') {
            runtime.then(
                (files) =>
                    frame.contentWindow?.postMessage(
                        { type: 'prepare', language, maxOutput: MAX_RUN_OUTPUT, runtime: files },
                        '*'
                    ),
                (error) => {
                    console.error('Could not load Python:', error);
                    settle({ status: 'error', durationMs: 0, output: 'Could not load Python. Check the connection and run again.\n' });
                }
            );
        } else if (message.type === 'prepared' && sandbox.usable) {
            // Nothing is timed while it waits for a program. Not once it has
            // one, though: the program shares the Worker and could say this too.
            clearTimeout(watchdog);
            prepared();
        } else if (message.type === 'output' && typeof message.text === 'string') {
            output += message.text.slice(0, MAX_RUN_OUTPUT - output.length);
        } else if (message.type === 'truncated') {
            truncated = true;
        } else if (message.type === 'done') {
            settle({
                status: RUN_STATUSES.includes(message.status) ? message.status : 'error',
                durationMs: Number.isFinite(message.durationMs) ? message.durationMs : 0,
            });
        }
    }

    window.addEventListener('message', onMessage);
    giveUpAfter(START_TIMEOUT_MS, { status: 'error', durationMs: 0, output: 'The code runner did not start.\n' });
    document.body.appendChild(frame);
    return sandbox;
}

/*
 * One sandbox may be kept started ahead of time. Python takes seconds to
 * start, every run needs a fresh one, and nobody wants that wait to come after
 * pressing Run. So while a room is in such a language there is a spare, already
 * started, and using it is what causes the next one to be made.
 */
let wanted = null;
let spare = null;
let running = false;
let settling = null;
const spareFits = (language) => Boolean(spare?.usable) && spare.language === language;

/**
 * Long enough that passing through a language is not being in it: arrowing
 * down the picker from JavaScript to Java goes by way of Python, for everybody
 * in the room, and that should not start thirteen megabytes moving.
 */
const WARM_DELAY_MS = 400;

/** Keep a sandbox started for `language`, if it is one that is slow to start. Pass null to stop. */
export function keepWarm(language) {
    wanted = LANGUAGES[language]?.prewarm ? language : null;
    clearTimeout(settling);
    settling = setTimeout(() => {
        if (spare && !spareFits(wanted)) {
            spare.close();
            spare = null;
        }
        // Not during a run: starting the next one would take from this one.
        // The run asks again when it ends.
        if (wanted && !spare && !running) spare = open(wanted);
    }, WARM_DELAY_MS);
}

/** @returns {Promise<{ status: string, output: string, truncated: boolean, durationMs: number }>} */
export async function runCode(language, code) {
    let sandbox;
    if (spareFits(language)) {
        sandbox = spare;
        spare = null;
    } else {
        sandbox = open(language);
    }
    running = true;
    try {
        return await sandbox.run(code);
    } finally {
        running = false;
        keepWarm(wanted);
    }
}
