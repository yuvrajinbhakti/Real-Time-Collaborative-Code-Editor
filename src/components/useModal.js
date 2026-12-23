import { useEffect, useRef } from 'react';

const FOCUSABLE = 'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * What makes a dialog the only thing on the page while it is open.
 *
 * `aria-modal` says so and does nothing about it: Tab walked out of the
 * dialog into the page behind, and from there into the editor, where
 * somebody who could not see where they were was now typing into the
 * candidate's code. So everything beside the dialog is made inert for as long
 * as it is open, the keyboard is put inside it, and when it closes the
 * keyboard goes back to whatever opened it. Escape closes it.
 *
 * What opened it is whatever had the keyboard, unless `returnTo` names it.
 * It needs naming where the button was clicked: Safari does not give a
 * clicked button the keyboard, and it would go back to nothing.
 *
 * @param {() => void} onClose
 * @param {React.RefObject} [returnTo]
 * @returns {React.RefObject} for the dialog's outermost element, whose siblings are the page behind
 */
export function useModal(onClose, returnTo) {
    const ref = useRef(null);

    useEffect(() => {
        const dialog = ref.current;
        // Whatever is named was on the page before this was, so it is there to be read now.
        const back = returnTo?.current ?? document.activeElement;
        // Not what is inert already: that is somebody else's to undo.
        const behind = [...dialog.parentElement.children].filter((other) => other !== dialog && !other.inert);
        for (const other of behind) other.inert = true;
        if (!dialog.contains(document.activeElement)) dialog.querySelector(FOCUSABLE)?.focus();
        return () => {
            for (const other of behind) other.inert = false;
            if (back?.isConnected) back.focus();
        };
    }, [returnTo]);

    useEffect(() => {
        const onKey = (event) => {
            if (event.key === 'Escape') onClose();
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, [onClose]);

    return ref;
}
