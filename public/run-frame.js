/*
 * The inside of the sandbox.
 *
 * This page is loaded in a sandboxed <iframe> with an origin of its own, and
 * its only job is to run one program and report what it printed. The program
 * runs in a Worker rather than here, because a Worker can be terminated: an
 * infinite loop in this page's own thread could not be interrupted by anything.
 *
 * It is told twice. `prepare` names the language, and the Worker gets as far
 * as it can without a program, which for Python is the several seconds of
 * starting the interpreter. `run` hands over the program. The application
 * sends the first early, so that by the time somebody presses Run the wait is
 * already over.
 *
 * Nothing here is trusted by the application. The application treats every
 * message from this frame as text to display, and the server checks it again.
 */
(() => {
    'use strict';

    /* Everything in this function runs inside the Worker. It is turned into
       source text below, so it can refer to nothing outside itself. */
    function workerMain() {
        let maxOutput = 0;
        let sent = 0;

        // Counted here, in the program's own thread, because a loop that
        // prints forever never yields: a limit applied anywhere else would be
        // applied after the messages had already been queued.
        const emit = (text) => {
            if (sent >= maxOutput) return;
            const piece = text.slice(0, maxOutput - sent);
            sent += piece.length;
            self.postMessage({ type: 'output', text: piece });
            if (sent >= maxOutput) self.postMessage({ type: 'truncated' });
        };

        const show = (value) => {
            if (typeof value === 'string') return value;
            if (value instanceof Error) return `${value.name}: ${value.message}`;
            try {
                return JSON.stringify(value) ?? String(value);
            } catch {
                return String(value);
            }
        };

        for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
            console[level] = (...values) => emit(`${values.map(show).join(' ')}\n`);
        }

        // When the program itself began, which is what its duration is
        // measured from: not the parsing, and not starting Python.
        let began = 0;

        /*
         * No eval. The program becomes a script of its own and is loaded like
         * one, which is what lets this page's policy forbid eval outright. It is
         * wrapped in an async function so that `await` works at the top level
         * and so a syntax error is thrown here, by importScripts, where it can
         * be reported, rather than killing the Worker before it has said
         * anything.
         */
        async function runJavaScript(code) {
            const url = URL.createObjectURL(
                new Blob([`self.__program = async () => {\n${code}\n};`], { type: 'text/javascript' })
            );
            try {
                importScripts(url);
            } finally {
                URL.revokeObjectURL(url);
            }
            // A promise that failed with nobody waiting for it. It used to
            // fail in silence, and the program was reported as having finished.
            // Listened for from here, so that it is only this program's.
            self.addEventListener('unhandledrejection', (event) => {
                event.preventDefault();
                report(event.reason);
                done('error');
            });
            const idle = countTimers();
            began = performance.now();
            await self.__program();
            await idle();
        }

        /*
         * A program is not over when its last line has run: what it left for
         * later is part of it. Returning from the top level used to be the
         * end, so `setTimeout(() => console.log('late'), 100)` printed
         * nothing and was reported as finished.
         *
         * So the program's timers are counted, and it has finished when none
         * is left to run. An interval nobody clears never is, and is stopped
         * by the time limit like any other program that does not end. Timers
         * are all that is counted: something else left running with nobody
         * awaiting it, a file being read, say, is still cut off.
         *
         * @returns {() => Promise<void>} resolves once nothing is waiting
         */
        function countTimers() {
            const { setTimeout: later, setInterval: every, clearTimeout: forget } = self;
            const waiting = new Set();
            let nothingLeft = null;
            let looking = false;
            // Not at once, but two turns on, and only if nothing was set in
            // them. One turn lets the promises a callback left behind run
            // and set their own timers; the browser reports a promise that
            // failed with nobody waiting in a turn of its own, queued behind
            // the first of these, and the second lets it be heard first.
            const settle = () => {
                if (waiting.size > 0 || !nothingLeft || looking) return;
                looking = true;
                later(() => later(() => {
                    looking = false;
                    if (waiting.size === 0) nothingLeft();
                }, 0), 0);
            };
            const callable = (callback) => {
                // The browser would take a string and evaluate it. Nothing is evaluated here.
                if (typeof callback !== 'function') throw new TypeError('A timer needs a function to call');
                return callback;
            };
            // Settled even when the callback throws: the Worker reports the
            // error, which ends the program first unless the program has
            // said it will handle its own.
            self.setTimeout = (callback, delay, ...values) => {
                callable(callback);
                const id = later(() => {
                    waiting.delete(id);
                    try {
                        callback(...values);
                    } finally {
                        settle();
                    }
                }, delay);
                waiting.add(id);
                return id;
            };
            self.setInterval = (callback, delay, ...values) => {
                callable(callback);
                const id = every(() => {
                    try {
                        callback(...values);
                    } finally {
                        settle();
                    }
                }, delay);
                waiting.add(id);
                return id;
            };
            // Either clears either: the two kinds share their numbers.
            self.clearTimeout = self.clearInterval = (id) => {
                forget(id);
                if (waiting.delete(id)) settle();
            };
            return () =>
                new Promise((resolve) => {
                    nothingLeft = resolve;
                    settle();
                });
        }

        /*
         * `runtime` is Pyodide's files, by name, as Blobs. This page is not
         * allowed a network connection, so nothing is fetched here: the two
         * scripts are imported from the Blobs, and when Pyodide asks for its
         * binary, its standard library and its package list by address it is
         * answered from the same place. The address it is given is never
         * contacted. Python code that tries the network gets the same refusal.
         */
        async function startPython(runtime) {
            self.fetch = async (resource) => {
                const file = runtime[String(resource).split('/').pop()];
                if (!file) throw new TypeError('This program cannot use the network');
                return new Response(file);
            };
            const load = async (name) => {
                const address = URL.createObjectURL(runtime[name]);
                try {
                    return await import(address);
                } finally {
                    URL.revokeObjectURL(address);
                }
            };
            const [{ loadPyodide }, { default: createPyodideModule }] = await Promise.all([
                load('pyodide.mjs'),
                load('pyodide.asm.mjs'),
            ]);
            const pyodide = await loadPyodide({
                indexURL: 'https://runtime.invalid/',
                createPyodideModule,
                stdout: (line) => emit(`${line}\n`),
                stderr: (line) => emit(`${line}\n`),
            });
            return async (code) => {
                began = performance.now();
                await pyodide.runPythonAsync(code);
            };
        }

        // Pyodide's traceback opens with the frames of its own loader, which
        // mean nothing to the person whose program failed. Theirs start at the
        // first "<exec>" frame; a syntax error has only that one.
        const ownFrames = (traceback) => {
            const lines = traceback.trimEnd().split('\n');
            const first = lines.findIndex((line) => line.startsWith('  File "<exec>"'));
            return first > 1 ? [lines[0], ...lines.slice(first)].join('\n') : lines.join('\n');
        };

        // A Python error's message is already the whole traceback.
        const report = (error) =>
            emit(`${error?.name === 'PythonError' ? ownFrames(error.message) : show(error)}\n`);
        const done = (status) =>
            self.postMessage({ type: 'done', status, durationMs: began ? performance.now() - began : 0 });

        let run = null;
        self.onmessage = async ({ data }) => {
            if (data.type === 'prepare') {
                maxOutput = data.maxOutput;
                try {
                    run = data.language === 'python' ? await startPython(data.runtime) : runJavaScript;
                    self.postMessage({ type: 'prepared' });
                } catch (error) {
                    // There will be no program now, so this is how it ends.
                    report(error);
                    done('error');
                }
            } else if (data.type === 'run') {
                try {
                    await run(data.code);
                    done('ok');
                } catch (error) {
                    report(error);
                    done('error');
                }
            }
        };
    }

    const tell = (message) => window.parent.postMessage(message, '*');
    let worker = null;
    let source = null;
    let timer = null;

    // 'loaded', then 'waiting' from being told the language until being handed
    // a program, then 'running', then 'finished'. One of each: this page is
    // not used twice.
    let stage = 'loaded';

    const finish = (message) => {
        stage = 'finished';
        clearTimeout(timer);
        URL.revokeObjectURL(source);
        worker?.terminate();
        worker = null;
        tell(message);
    };

    function prepare({ language, maxOutput, runtime }) {
        source = URL.createObjectURL(new Blob([`(${workerMain.toString()})()`], { type: 'text/javascript' }));
        worker = new Worker(source);

        worker.onmessage = ({ data }) => {
            if (data.type === 'done') finish(data);
            else tell(data);
        };

        worker.onerror = (failure) => {
            failure.preventDefault();
            tell({ type: 'output', text: `${failure.message}\n` });
            finish({ type: 'done', status: 'error', durationMs: 0 });
        };

        worker.postMessage({ type: 'prepare', language, maxOutput, runtime });
    }

    function run({ code, timeoutMs }) {
        timer = setTimeout(() => finish({ type: 'done', status: 'timeout', durationMs: timeoutMs }), timeoutMs);
        worker.postMessage({ type: 'run', code });
    }

    window.addEventListener('message', (event) => {
        if (event.source !== window.parent) return;
        const type = event.data?.type;
        if (type === 'prepare' && stage === 'loaded') {
            stage = 'waiting';
            prepare(event.data);
        } else if (type === 'run' && stage === 'waiting') {
            stage = 'running';
            run(event.data);
        }
    });

    tell({ type: 'frame-ready' });
})();
