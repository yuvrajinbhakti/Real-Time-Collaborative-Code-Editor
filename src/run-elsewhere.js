/**
 * Run a program in a language the browser has no compiler for, and resolve
 * with what it printed.
 *
 * The server is asked, over the socket this page is already in the room on,
 * and it asks a compiler service: see compiler-service.js. What comes back
 * has the shape a run in this browser has (runner.js), so the room is told
 * about either the same way.
 *
 * Like that one it never rejects. A run that did not happen says why as its
 * output, which is where whoever pressed Run is looking.
 */

import ACTIONS from './Actions';
import limits from './limits';

const { MAX_RUN_OUTPUT, RUN_STATUSES } = limits;

/** A little longer than the server gives the service, so its word for a slow one arrives before this page's. */
const ANSWER_WITHIN_MS = 65 * 1000;

const notRun = (why) => ({ status: 'error', output: `${why}\n`, truncated: false, durationMs: 0 });

/** @returns {Promise<{ status: string, output: string, truncated: boolean, durationMs: number }>} */
export function runElsewhere(socket, roomId, language, code) {
    // Said now: a message sent while disconnected waits for the connection,
    // and the program run when it came back would be one typed a while ago.
    if (!socket?.connected) return Promise.resolve(notRun('Not connected, so the code was not run. Run it again once the room says Connected.'));

    return new Promise((resolve) => {
        socket.timeout(ANSWER_WITHIN_MS).emit(ACTIONS.RUN_ELSEWHERE, { roomId, language, code }, (lost, result) => {
            if (lost) {
                resolve(notRun('The server did not answer, so there is no output. Run it again.'));
            } else if (!RUN_STATUSES.includes(result?.status) || typeof result.output !== 'string') {
                resolve(notRun('The server would not run this. Run it again, and reload the page if it says so a second time.'));
            } else {
                resolve({
                    status: result.status,
                    output: result.output.slice(0, MAX_RUN_OUTPUT),
                    truncated: result.truncated === true,
                    durationMs: Number.isFinite(result.durationMs) ? result.durationMs : 0,
                });
            }
        });
    });
}
