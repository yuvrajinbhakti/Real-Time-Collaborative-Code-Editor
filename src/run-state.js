/**
 * Who is running the code, as one page knows it.
 *
 * CommonJS, and under src/, for the same reason as editor-binding.js: the
 * test at the top of the repository loads it without a browser.
 *
 * A program runs in the browser of whoever pressed Run, so there are two
 * kinds of run and they have nothing to do with each other. This page's own
 * is over when this page says so. Somebody else's is only heard about: that
 * it started, and later what it printed.
 *
 * The two used to be one value. Hearing that somebody had started put this
 * page's Run button out of use until they finished, which was seventy
 * seconds if they had closed the tab instead; and hearing that they had
 * finished said this page's own run was over while it was still going, so a
 * second could be started beside it.
 */

/** If somebody else's run never reports back, stop saying they are running. */
const REMOTE_RUN_PATIENCE_MS = 70 * 1000;

const NOBODY = { mine: false, theirs: [] };

// By connection when the server says which, and by name when it does not.
const isRunner = (runner, { socketId, username }) =>
    runner.socketId && socketId ? runner.socketId === socketId : runner.by === username;

/**
 * @param {{ mine: boolean, theirs: Array<{ by: string, socketId?: string, at: number }> }} state
 * @param {{ type: string, by?: string, socketId?: string, username?: string, at?: number }} event
 *   `started` and `finished` are this page's own run. `theirs-started`,
 *   `theirs-finished`: somebody else's, as the server passed it on. `left`:
 *   somebody has gone, running or not. `waited`: it is now `at`, and a run
 *   heard of longer ago than can be believed is no longer waited for.
 */
function reduce(state, event) {
    switch (event.type) {
        case 'started':
            return { ...state, mine: true };
        case 'finished':
            return { ...state, mine: false };
        case 'theirs-started': {
            const runner = { by: event.by, socketId: event.socketId, at: event.at };
            const others = state.theirs.filter((known) => !isRunner(known, { socketId: event.socketId, username: event.by }));
            return { ...state, theirs: [...others, runner] };
        }
        case 'theirs-finished': {
            // A result says whose it is by name only. One run of that name is over.
            const index = state.theirs.findIndex((runner) => runner.by === event.by);
            if (index === -1) return state;
            return { ...state, theirs: state.theirs.filter((runner, at) => at !== index) };
        }
        case 'left': {
            const theirs = state.theirs.filter((runner) => !isRunner(runner, event));
            return theirs.length === state.theirs.length ? state : { ...state, theirs };
        }
        case 'waited': {
            const theirs = state.theirs.filter((runner) => event.at - runner.at < REMOTE_RUN_PATIENCE_MS);
            return theirs.length === state.theirs.length ? state : { ...state, theirs };
        }
        default:
            return state;
    }
}

/**
 * Whose run the page says is going on: its own first, then the one heard of
 * most lately.
 *
 * @param {string} me  this page's own name in the room
 * @returns {{ by: string } | null}
 */
function shownRunning(state, me) {
    if (state.mine) return { by: me };
    const latest = state.theirs[state.theirs.length - 1];
    return latest ? { by: latest.by } : null;
}

module.exports = { REMOTE_RUN_PATIENCE_MS, NOBODY, reduce, shownRunning };
