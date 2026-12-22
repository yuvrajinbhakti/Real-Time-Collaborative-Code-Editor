/**
 * Run a program in the sandbox and resolve with what it printed.
 *
 * Each run gets a new sandboxed frame and that frame is removed afterwards, so
 * one run cannot leave anything behind for the next. The frame has an origin of
 * its own and a policy that keeps it off the network; see page-policies.js for
 * what that buys and public/run-frame.js for what happens inside.
 *
 * Being off the network, the frame cannot fetch Python for itself. This page
 * does, once, and hands the files in with each run.
 *
 * Whatever comes back is treated as text. The frame is running code written by
 * whoever is in the room, so nothing it says is believed beyond its type.
 */

import limits from './limits';

const { MAX_RUN_OUTPUT, RUN_STATUSES } = limits;

const RUN_TIMEOUT_MS = 5000;
/** Long, because a first Python run downloads the runtime. */
const START_TIMEOUT_MS = 60000;

export const RUN_TIMEOUT_SECONDS = RUN_TIMEOUT_MS / 1000;

const PYTHON_FILES = ['pyodide.mjs', 'pyodide.asm.mjs', 'pyodide.asm.wasm', 'python_stdlib.zip', 'pyodide-lock.json'];
let pythonFiles = null;

/**
 * Pyodide's files, by name, as Blobs. Fetched on the first Python run and kept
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

/** @returns {Promise<{ status: string, output: string, truncated: boolean, durationMs: number }>} */
export function runCode(language, code) {
    return new Promise((resolve) => {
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

        const settle = (result) => {
            clearTimeout(watchdog);
            window.removeEventListener('message', onMessage);
            frame.remove();
            resolve({ output, truncated, ...result });
        };

        // The frame has its own timer. This one is for a frame that never
        // loads, or stops answering: removing it ends whatever it was doing.
        const giveUpAfter = (ms, result) => {
            clearTimeout(watchdog);
            watchdog = setTimeout(() => settle(result), ms);
        };

        function onMessage(event) {
            if (event.source !== frame.contentWindow) return;
            const message = event.data;
            if (message === null || typeof message !== 'object') return;

            if (message.type === 'frame-ready') {
                runtime.then(
                    (files) =>
                        // '*' because a sandboxed frame's origin is opaque and cannot be named.
                        frame.contentWindow?.postMessage(
                            { type: 'run', language, code, timeoutMs: RUN_TIMEOUT_MS, maxOutput: MAX_RUN_OUTPUT, runtime: files },
                            '*'
                        ),
                    (error) => {
                        console.error('Could not load Python:', error);
                        settle({ status: 'error', durationMs: 0, output: 'Could not load Python. Check the connection and run again.\n' });
                    }
                );
            } else if (message.type === 'started') {
                giveUpAfter(RUN_TIMEOUT_MS + 2000, { status: 'timeout', durationMs: RUN_TIMEOUT_MS });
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
    });
}
