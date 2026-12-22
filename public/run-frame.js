/*
 * The inside of the sandbox.
 *
 * This page is loaded in a sandboxed <iframe> with an origin of its own, and
 * its only job is to run one program and report what it printed. The program
 * runs in a Worker rather than here, because a Worker can be terminated: an
 * infinite loop in this page's own thread could not be interrupted by anything.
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

        // Said when the program itself is about to run, which is when the
        // clock on it starts: loading Python first can take seconds.
        let began = performance.now();
        const started = () => {
            began = performance.now();
            self.postMessage({ type: 'started' });
        };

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
            started();
            await self.__program();
        }

        /*
         * `runtime` is Pyodide's files, by name, as Blobs. This page is not
         * allowed a network connection, so nothing is fetched here: the two
         * scripts are imported from the Blobs, and when Pyodide asks for its
         * binary, its standard library and its package list by address it is
         * answered from the same place. The address it is given is never
         * contacted. Python code that tries the network gets the same refusal.
         */
        async function runPython(code, runtime) {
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
            started();
            await pyodide.runPythonAsync(code);
        }

        // Pyodide's traceback opens with the frames of its own loader, which
        // mean nothing to the person whose program failed. Theirs start at the
        // first "<exec>" frame; a syntax error has only that one.
        const ownFrames = (traceback) => {
            const lines = traceback.trimEnd().split('\n');
            const first = lines.findIndex((line) => line.startsWith('  File "<exec>"'));
            return first > 1 ? [lines[0], ...lines.slice(first)].join('\n') : lines.join('\n');
        };

        self.onmessage = async ({ data }) => {
            let status = 'ok';
            maxOutput = data.maxOutput;
            try {
                if (data.language === 'python') await runPython(data.code, data.runtime);
                else await runJavaScript(data.code);
            } catch (error) {
                status = 'error';
                // A Python error's message is already the whole traceback.
                emit(`${error?.name === 'PythonError' ? ownFrames(error.message) : show(error)}\n`);
            }
            self.postMessage({ type: 'done', status, durationMs: performance.now() - began });
        };
    }

    const tell = (message) => window.parent.postMessage(message, '*');
    let worker = null;

    window.addEventListener('message', (event) => {
        if (event.source !== window.parent || event.data?.type !== 'run') return;
        const { language, code, timeoutMs, maxOutput, runtime } = event.data;

        worker?.terminate();
        const source = URL.createObjectURL(
            new Blob([`(${workerMain.toString()})()`], { type: 'text/javascript' })
        );
        worker = new Worker(source);

        let timer = null;
        const finish = (message) => {
            clearTimeout(timer);
            URL.revokeObjectURL(source);
            worker?.terminate();
            worker = null;
            tell(message);
        };

        worker.onmessage = ({ data }) => {
            if (data.type === 'done') {
                finish(data);
                return;
            }
            if (data.type === 'started') {
                timer = setTimeout(
                    () => finish({ type: 'done', status: 'timeout', durationMs: timeoutMs }),
                    timeoutMs
                );
            }
            tell(data);
        };

        worker.onerror = (failure) => {
            failure.preventDefault();
            tell({ type: 'output', text: `${failure.message}\n` });
            finish({ type: 'done', status: 'error', durationMs: 0 });
        };

        worker.postMessage({ language, code, maxOutput, runtime });
    });

    tell({ type: 'frame-ready' });
})();
