const ACTIONS = {
    JOIN: 'join',
    JOINED: 'joined',
    DISCONNECTED: 'disconnected',

    // Operational transform. Clients send edits, not documents.
    //
    // CODE_CHANGE and SYNC_CODE used to carry the whole file in both directions,
    // which meant concurrent edits overwrote each other rather than merging and
    // a joiner had to be sent the text by a peer. They are gone; the server owns
    // the document now. See ot-rooms.js.
    //
    // `epoch` names one life of a room on the server: a room that is let go
    // of and opened again is a new history whose revisions start over, so a
    // revision means something only together with the epoch it was counted
    // in. The server says which it is with the text, and a client says it
    // back with everything it sends about that text.
    SYNC: 'ot-sync', // client -> server: I am ready, send me the document
    INIT: 'ot-init', // server -> client: the document, its revision and the room's epoch
    OPERATION: 'ot-op', // client -> server, with the epoch, and server -> everyone else
    ACK: 'ot-ack', // server -> author: your edit landed, at this revision
    RESYNC: 'ot-resync', // client -> server: I am at revision N of this epoch, what did I miss?
    MISSED: 'ot-missed', // server -> client: the operations after N, and the epoch, so it can rebase what it was holding
    OT_ERROR: 'ot-error', // server -> client: rejected, with a reason
    CURSOR: 'ot-cursor', // presence, deliberately off the operation channel

    // The interview around the document. None of these touch the text.
    LANGUAGE: 'language', // either direction: the room's language changed
    RUN_STARTED: 'run-started', // somebody pressed Run, in their own browser
    RUN_RESULT: 'run-result', // what that run printed, as text, for everyone else
    RUN_ELSEWHERE: 'run-elsewhere', // client -> server: compile and run this, in a language a browser cannot; answered with what it printed
    QUESTION: 'question', // host -> server: put this question to the room, answered yes or no; server -> everyone: it is
    ENDED: 'ended', // host -> server: end the interview, or reopen it, answered yes or no; server -> everyone: when it ended, or null

    // What a browser says about itself, for the recording the interviewer can
    // watch back. Client -> server only: nobody else in the room is sent them.
    PASTE: 'paste', // text was pasted into the editor, and how much
    ATTENTION: 'attention', // the tab or window was left, or come back to
};

module.exports = ACTIONS;
