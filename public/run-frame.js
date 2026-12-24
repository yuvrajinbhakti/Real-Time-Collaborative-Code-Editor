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
        /*
         * A program runs in here beside this code, and can change anything
         * this code looks up after it has started: a method of String, the
         * timers, the clock. So nothing that has to be true is decided here.
         * How long a program took, how much it may print and when it is
         * stopped are the page's to say, outside, where no program runs.
         * This code says only what was printed and whether the program
         * ended, which a program can say for itself by printing and ending.
         *
         * What is done here is so that it says them in one way only. The way
         * out is taken before there is a program and removed from everything
         * a program can reach it from, and each message carries a key the
         * page made and told only this code. Not strict mode: where the
         * function cannot be removed that fails quietly, and the key is what
         * is left.
         */
        const post = self.postMessage.bind(self);
        const slice = Function.prototype.call.bind(String.prototype.slice);
        for (let scope = self; scope; scope = Object.getPrototypeOf(scope)) delete scope.postMessage;
        let key = null;
        const say = (type, rest) => post({ ...rest, type, key });

        let maxOutput = 0;
        let sent = 0;
        // Whether the last thing printed left its line unfinished.
        let midLine = false;

        // Counted here as well as by the page, in the program's own thread,
        // because a loop that prints forever never yields: a limit applied
        // only outside would be applied after the messages had been queued.
        // `slice` is String's own, from before the program could replace it.
        const emit = (text) => {
            if (sent >= maxOutput) return;
            const piece = slice(text, 0, maxOutput - sent);
            if (piece.length === 0) return;
            sent += piece.length;
            midLine = slice(piece, -1) !== '\n';
            say('output', { text: piece });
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

        /*
         * No eval. The program becomes a script of its own and is loaded like
         * one, which is what lets this page's policy forbid eval outright. It is
         * wrapped in an async function so that `await` works at the top level
         * and so a syntax error is thrown here, by importScripts, where it can
         * be reported, rather than killing the Worker before it has said
         * anything.
         */
        async function runJavaScript(code) {
            // A promise that failed with nobody waiting for it. It used to
            // fail in silence, and the program was reported as having finished.
            // Listened for from here, so that it is only this program's.
            self.addEventListener('unhandledrejection', (event) => {
                event.preventDefault();
                report(event.reason);
                done('error');
            });
            // Both before the program is loaded, not after: its text can close
            // the function it is wrapped in, and what follows runs as it loads.
            const idle = countTimers();
            const url = URL.createObjectURL(
                new Blob([`self.__program = async () => {\n${code}\n};`], { type: 'text/javascript' })
            );
            try {
                importScripts(url);
            } finally {
                URL.revokeObjectURL(url);
            }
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
            const pyodide = await loadPyodide({ indexURL: 'https://runtime.invalid/', createPyodideModule });
            const flush = printAsWritten(pyodide);
            // Flushed before the error is reported, so that what the program
            // said before it failed comes before the traceback.
            return async (code) => {
                try {
                    await pyodide.runPythonAsync(code);
                } finally {
                    flush();
                }
            };
        }

        /*
         * Python's output, passed on as it is written and not a line at a
         * time. Pyodide can call back with each finished line, which is how
         * this used to be done, and a line never finished was never passed
         * on: `print("Enter a number: ", end="")` printed nothing, and a
         * program stopped by the time limit lost the last thing it said. The
         * line was held in two places, so two things are changed. Pyodide is
         * given the bytes as they reach it, and Python's own two streams are
         * replaced with ones that keep nothing back, so that they reach it at
         * once and in the order they were written: nothing is left to be
         * handed over when the Worker is stopped.
         *
         * The streams Python started with are left where they are, under
         * `sys.__stdout__` and `sys.__stderr__`. Let go of, they would close
         * the output on their way out.
         *
         * @returns {() => void} hands over what is still held: by a stream
         *   the program made for itself, or by the two just mentioned
         */
        function printAsWritten(pyodide) {
            for (const set of ['setStdout', 'setStderr']) {
                // One each, because a character can arrive in two halves.
                const decoder = new TextDecoder();
                pyodide[set]({
                    write: (bytes) => {
                        emit(decoder.decode(bytes, { stream: true }));
                        return bytes.length;
                    },
                });
            }
            // In a namespace of its own, so the program's is as it would be.
            const own = pyodide.globals.get('dict')();
            pyodide.runPython(
                [
                    'import io, sys',
                    'def unbuffered(fd, was):',
                    '    raw = io.FileIO(fd, "w", closefd=False)',
                    '    return io.TextIOWrapper(raw, encoding="utf-8", errors=was.errors, write_through=True)',
                    'sys.stdout = unbuffered(1, sys.stdout)',
                    'sys.stderr = unbuffered(2, sys.stderr)',
                    'def flush():',
                    '    for name in ("stdout", "stderr", "__stdout__", "__stderr__"):',
                    '        try:',
                    '            getattr(sys, name).flush()',
                    '        except Exception:',
                    '            pass',
                ].join('\n'),
                { globals: own }
            );
            const flush = own.get('flush');
            return () => {
                // A program can leave Python in no state to be asked anything.
                try {
                    flush();
                } catch {}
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

        // A Python error's message is already the whole traceback. On a line
        // of its own, whatever the program had left unfinished.
        const report = (error) =>
            emit(`${midLine ? '\n' : ''}${error?.name === 'PythonError' ? ownFrames(error.message) : show(error)}\n`);
        const done = (status) => say('done', { status });

        /*
         * Told twice, each once. This used to be `self.onmessage`, which a
         * program could call: handed an empty program, it reported a clean
         * finish while the real one was still running. A listener cannot be
         * called from outside, an event made to look like the page's can
         * still be sent to it, and by then both have been heard.
         */
        let run = null;
        let told = false;
        let handed = false;
        self.addEventListener('message', async ({ data }) => {
            if (data.type === 'prepare' && !told) {
                told = true;
                key = data.key;
                maxOutput = data.maxOutput;
                try {
                    run = data.language === 'python' ? await startPython(data.runtime) : runJavaScript;
                    say('prepared');
                } catch (error) {
                    // There will be no program now, so this is how it ends.
                    report(error);
                    done('error');
                }
            } else if (data.type === 'run' && !handed) {
                handed = true;
                try {
                    await run(data.code);
                    done('ok');
                } catch (error) {
                    report(error);
                    done('error');
                }
            }
        });
    }

    const tell = (message) => window.parent.postMessage(message, '*');
    let worker = null;
    let source = null;
    let timer = null;

    // 'loaded', then 'waiting' from being told the language until being handed
    // a program, then 'running', then 'finished'. One of each: this page is
    // not used twice.
    let stage = 'loaded';

    // Kept here, where no program runs: how much may be printed, how much
    // has been, and when the program was handed over.
    let limit = 0;
    let printed = 0;
    let handedOver = 0;

    const finish = (status, durationMs = handedOver ? performance.now() - handedOver : 0) => {
        stage = 'finished';
        clearTimeout(timer);
        URL.revokeObjectURL(source);
        worker?.terminate();
        worker = null;
        tell({ type: 'done', status, durationMs });
    };

    /** Pass on what was printed, as far as the limit. False when there was room for none of it. */
    const print = (text) => {
        if (printed >= limit) return false;
        const piece = text.slice(0, limit - printed);
        printed += piece.length;
        tell({ type: 'output', text: piece });
        if (printed >= limit) tell({ type: 'truncated' });
        return true;
    };

    function prepare({ language, maxOutput, runtime }) {
        limit = maxOutput;
        source = URL.createObjectURL(new Blob([`(${workerMain.toString()})()`], { type: 'text/javascript' }));
        worker = new Worker(source);

        // Known to this page and to the Worker's own code, and to no program: see `workerMain`.
        const key = Array.from(crypto.getRandomValues(new Uint32Array(4)), (part) => part.toString(36)).join('-');

        // Passed on as what each is allowed to be, and never as it came.
        worker.onmessage = ({ data }) => {
            if (data?.key !== key) return;
            if (data.type === 'done') {
                finish(data.status === 'ok' ? 'ok' : 'error');
            } else if (data.type === 'output' && typeof data.text === 'string') {
                // The Worker stops at the same limit. More is a program that has got at its count.
                if (!print(data.text)) finish('error');
            } else if (data.type === 'prepared') {
                tell({ type: 'prepared' });
            }
        };

        worker.onerror = (failure) => {
            failure.preventDefault();
            print(`${failure.message}\n`);
            finish('error');
        };

        worker.postMessage({ type: 'prepare', language, maxOutput, runtime, key });
    }

    function run({ code, timeoutMs }) {
        timer = setTimeout(() => finish('timeout', timeoutMs), timeoutMs);
        handedOver = performance.now();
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
