import React from 'react';
import { useModal } from './useModal';

/**
 * Asked before an interview is ended: it ends for everybody in it, and the
 * button that does it sits among ones that copy a link and download a file.
 *
 * Cancel comes first, so it is where the keyboard lands, and the dialog is in
 * the middle of the page, away from the button that opened it: neither Enter
 * pressed twice nor a double click ends anything.
 *
 * @param {boolean} able  whether the room can be told now: not while apart from it
 */
const EndConfirm = ({ able, onEnd, onClose, returnFocusTo }) => {
    const modal = useModal(onClose, returnFocusTo);

    return (
        <div ref={modal} className="iv-dialogBackdrop" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
            <div className="iv-dialog is-small" role="alertdialog" aria-modal="true" aria-labelledby="end-title" aria-describedby="end-what">
                <header className="iv-dialogHead">
                    <h2 id="end-title">End the interview for everybody?</h2>
                </header>
                <p id="end-what" className="iv-dialogNote">
                    Nobody will be able to change the code, the language or the question. The code can still be run,
                    your notes, the playback and the AI review still work, and you can reopen the interview.
                </p>
                <footer className="iv-dialogFoot">
                    <div className="iv-dialogActions">
                        <button className="iv-button" onClick={onClose}>
                            Cancel
                        </button>
                        <button className="iv-button is-danger is-filled" onClick={onEnd} disabled={!able}>
                            End it
                        </button>
                    </div>
                </footer>
            </div>
        </div>
    );
};

export default EndConfirm;
