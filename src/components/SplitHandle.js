import React from 'react';

/** How far an arrow key moves it, and the least either side is left with. */
const STEP = 24;
const LEAST_OUTPUT = 72;
const LEAST_CODE = 120;

/**
 * The line between the code and what it printed, which can be dragged, or
 * moved with the arrow keys, to give one of them more of the room. A double
 * click, or Enter or Home, puts it back.
 *
 * @param {React.RefObject} boxRef  what holds the editor, this and the output
 * @param {number|null} height      how tall the output has been made, if it has
 * @param {(height: number|null) => void} onResize
 */
const SplitHandle = ({ boxRef, height, onResize }) => {
    const within = (wanted) => {
        const most = Math.max(LEAST_OUTPUT, boxRef.current.clientHeight - LEAST_CODE);
        return Math.round(Math.min(Math.max(wanted, LEAST_OUTPUT), most));
    };

    const drag = (event) => {
        if (event.button !== 0) return;
        // Or the drag selects whatever text it passes over.
        event.preventDefault();
        const handle = event.currentTarget;
        // Captured, so it goes on being told as the pointer crosses the editor.
        handle.setPointerCapture(event.pointerId);
        const move = (moved) => onResize(within(boxRef.current.getBoundingClientRect().bottom - moved.clientY));
        // However it ends: let go, taken by the system, or the capture lost.
        const ends = ['pointerup', 'pointercancel', 'lostpointercapture'];
        const stop = () => {
            handle.removeEventListener('pointermove', move);
            for (const end of ends) handle.removeEventListener(end, stop);
        };
        handle.addEventListener('pointermove', move);
        for (const end of ends) handle.addEventListener(end, stop);
    };

    const nudge = (event) => {
        if (event.key === 'Home' || event.key === 'Enter') {
            event.preventDefault();
            onResize(null);
            return;
        }
        const by = { ArrowUp: STEP, ArrowDown: -STEP }[event.key];
        if (!by) return;
        event.preventDefault();
        onResize(within(event.currentTarget.nextElementSibling.offsetHeight + by));
    };

    return (
        <div
            className="iv-split"
            role="separator"
            aria-orientation="horizontal"
            aria-label="Height of the output"
            aria-valuemin={LEAST_OUTPUT}
            aria-valuenow={height ?? undefined}
            aria-valuetext={height === null ? 'Its usual height' : `${height} pixels`}
            tabIndex={0}
            title="Drag, or use the arrow keys, to resize. Double-click or press Enter to reset."
            onPointerDown={drag}
            onKeyDown={nudge}
            onDoubleClick={() => onResize(null)}
        />
    );
};

export default SplitHandle;
