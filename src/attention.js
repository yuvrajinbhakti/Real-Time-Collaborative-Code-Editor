import ACTIONS from './Actions';

/**
 * How long the answer has to hold before it is sent.
 *
 * Focus flickers: a click on the browser's own chrome, a permission prompt, a
 * second monitor. Waiting this long before saying anything means a flicker
 * says nothing, and it keeps two reports further apart than the server
 * insists they are.
 */
const SETTLE_MS = 400;

const isAway = () => document.hidden || !document.hasFocus();

/**
 * Tell the server when this tab or window is left and when it is come back to.
 *
 * For the recording the interviewer can watch, and said on the page to
 * everybody it applies to. Only changes are sent. The server starts each
 * connection believing the tab is being looked at, and takes no report until
 * it has finished letting the socket in, so the first is sent when it says it
 * has: on JOINED, which also follows every reconnect.
 *
 * @returns {() => void} stop
 */
export function reportAttention(socket, roomId) {
    let told = false;
    let timer = null;

    const tell = () => {
        timer = null;
        const away = isAway();
        if (away === told) return;
        told = away;
        socket.emit(ACTIONS.ATTENTION, { roomId, away });
    };
    const changed = () => {
        if (timer === null) timer = setTimeout(tell, SETTLE_MS);
    };
    const onJoined = ({ socketId }) => {
        if (socketId !== socket.id) return;
        told = false;
        changed();
    };

    socket.on(ACTIONS.JOINED, onJoined);
    document.addEventListener('visibilitychange', changed);
    window.addEventListener('blur', changed);
    window.addEventListener('focus', changed);

    return () => {
        clearTimeout(timer);
        socket.off(ACTIONS.JOINED, onJoined);
        document.removeEventListener('visibilitychange', changed);
        window.removeEventListener('blur', changed);
        window.removeEventListener('focus', changed);
    };
}
