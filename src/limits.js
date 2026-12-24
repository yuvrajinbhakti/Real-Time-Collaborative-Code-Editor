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
 *
 * MAX_REVIEWED_CODE is how much code one AI review is sent: every character
 * is paid for, by whoever's key the deployment runs on. As much as a room
 * holds, so that whatever is in the editor can be reviewed.
 *
 * MAX_DOCUMENT is how long the code in a room may be, in the units a string
 * is measured in. Over a thousand lines: far more than an interview produces,
 * and little enough to send whole. With no limit the room's text was
 * whatever anybody chose to paste, held in memory and sent to each arrival.
 * It is also the most one edit can add, and that is why it is no higher: the
 * library applies an insertion as one argument per character, which Node
 * gives up on a little past 100,000 and Safari at 65,536.
 *
 * MAX_ROOM_PEOPLE is how many connections one room takes. An interview is
 * two people, or a panel of a few; the list of who is in a room is sent to
 * everybody in it each time somebody arrives, so with no limit a room a
 * thousand connections had been opened into cost a million entries a join.
 *
 * MAX_SOCKETS_PER_CALLER is how many connections one address may hold open
 * at once, across every room. A whole office behind one address is well
 * under it, and a program opening them in a loop is stopped at it. What
 * counts as one address is `address-key.js`'s to say.
 *
 * MAX_REMEMBERED is how many names a room keeps of the people who have been
 * in it, where there is a store to keep them in.
 *
 * MAX_MESSAGE_BYTES is the largest message a server takes over a socket,
 * half Socket.IO's default. The biggest things a browser sends are an edit as
 * long as a document may be and a program's output, and either fits several
 * times over whatever it is written in.
 */
const MAX_DOCUMENT = 50000;

module.exports = {
    MAX_ROOM_ID: 128,
    MAX_NAME: 40,
    MAX_ROOM_PEOPLE: 50,
    MAX_SOCKETS_PER_CALLER: 100,
    MAX_REMEMBERED: 50,
    MAX_MESSAGE_BYTES: 512 * 1024,
    MAX_RUN_OUTPUT: 64 * 1024,
    RUN_STATUSES: ['ok', 'error', 'timeout'],
    MAX_QUESTION_TITLE: 120,
    MAX_QUESTION_PROMPT: 8000,
    MAX_NOTES: 10000,
    MAX_REVIEWED_CODE: MAX_DOCUMENT,
    MAX_DOCUMENT,
};
