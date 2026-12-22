/**
 * The sizes both sides hold to.
 *
 * CommonJS, and under src/, for the same reason as Actions.js: the browser
 * stops at these so nobody is surprised, and the server stops at them because
 * a browser is not the only thing that can send it a message. One list, so the
 * two cannot drift.
 *
 * MAX_RUN_OUTPUT is how much of a program's output is kept. The output is
 * whatever a participant's program printed, so its size is theirs to choose.
 * 64K characters is more than anybody reads in an interview and small enough
 * to send to every socket in the room without a second thought. The rest is
 * cut, and the panel says so.
 *
 * The question limits are for one an interviewer writes themselves: a title
 * that fits on a line, and a prompt as long as a long question is.
 *
 * MAX_NOTES is what an interviewer can write about one candidate: several
 * pages, and small enough to send whole each time it is saved.
 */
module.exports = {
    MAX_ROOM_ID: 128,
    MAX_NAME: 40,
    MAX_RUN_OUTPUT: 64 * 1024,
    RUN_STATUSES: ['ok', 'error', 'timeout'],
    MAX_QUESTION_TITLE: 120,
    MAX_QUESTION_PROMPT: 8000,
    MAX_NOTES: 10000,
};
