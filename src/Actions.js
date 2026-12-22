const ACTIONS = {
    JOIN: 'join',
    JOINED: 'joined',
    DISCONNECTED: 'disconnected',
    LEAVE: 'leave',
    AI_REVIEW_CREATED: 'ai_review_created',
    REVIEW_COMMENT_ADDED: 'review_comment_added',

    // Operational transform. Clients send edits, not documents.
    //
    // CODE_CHANGE and SYNC_CODE used to carry the whole file in both directions,
    // which meant concurrent edits overwrote each other rather than merging and
    // a joiner had to be sent the text by a peer. They are gone; the server owns
    // the document now. See ot-rooms.js.
    SYNC: 'ot-sync', // client -> server: I am ready, send me the document
    INIT: 'ot-init', // server -> client: the document and its revision
    OPERATION: 'ot-op', // client -> server, and server -> everyone else
    ACK: 'ot-ack', // server -> author: your edit landed, at this revision
    RESYNC: 'ot-resync', // client -> server: I am at revision N, what did I miss?
    MISSED: 'ot-missed', // server -> client: the operations after N, so it can rebase what it was holding
    OT_ERROR: 'ot-error', // server -> client: rejected, with a reason
    CURSOR: 'ot-cursor', // presence, deliberately off the operation channel

    // The interview around the document. None of these touch the text.
    LANGUAGE: 'language', // either direction: the room's language changed
    RUN_STARTED: 'run-started', // somebody pressed Run, in their own browser
    RUN_RESULT: 'run-result', // what that run printed, as text, for everyone else
    QUESTION: 'question', // host -> server: put this question to the room, answered yes or no; server -> everyone: it is

    // What a browser says about itself, for the recording the interviewer can
    // watch back. Client -> server only: nobody else in the room is sent them.
    PASTE: 'paste', // text was pasted into the editor, and how much
    ATTENTION: 'attention', // the tab or window was left, or come back to
};

module.exports = ACTIONS;
