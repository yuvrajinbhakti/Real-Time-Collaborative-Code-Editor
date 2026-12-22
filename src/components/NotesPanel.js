import React, { useCallback, useEffect, useRef, useState } from 'react';
import toast from 'react-hot-toast';
import { interviewAddress, jsonOrNull } from '../api';
import limits from '../limits';
import scorecard from '../scorecard';

const { MAX_NOTES } = limits;
const { CRITERIA, RATINGS, VERDICTS, ratingOf, summary } = scorecard;

export const NOTES_PANEL_ID = 'interviewer-notes';

// Long enough that a sentence is one save, short enough that closing the lid
// mid-thought loses a word and not a paragraph.
const SAVE_AFTER_MS = 800;
// A save that has not come back by now is not going to.
const SAVE_PATIENCE_MS = 15 * 1000;
// A save that failed is tried again by itself, less and less often.
const RETRY_AFTER_MS = [5, 15, 60].map((seconds) => seconds * 1000);

const STATUS = {
    untouched: '',
    saving: 'Saving…',
    saved: 'Saved',
    failed: 'Not saved yet. Still trying; copy your notes before you leave this page.',
    refused: 'This browser is no longer the interviewer here, so these notes cannot be saved. Copy them now.',
};
const UNSAVED = new Set(['failed', 'refused']);

const saveRequest = (notes) => ({
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(notes),
});

/** One of a row of choices; pressing the chosen one again takes it back. */
const Choice = ({ chosen, onChoose, label, children }) => (
    <button className="iv-choice" aria-pressed={chosen} aria-label={label} title={label} onClick={onChoose}>
        {children}
    </button>
);

/**
 * What the interviewer writes down, for the interviewer alone.
 *
 * Rendered only in the host's page, and filled from a route that answers only
 * the host's cookie; nothing here is ever put on the socket. It is not kept in
 * the browser's storage either: what is typed lives in this component and on
 * the server, where it is encrypted under a key only this browser's cookie
 * can derive.
 *
 * `shown` hides the panel without unmounting it, so closing it mid-sentence
 * loses nothing. It starts closed: an interviewer sharing their screen should
 * have to ask for their notes to be on it.
 */
const NotesPanel = ({ roomId, shown, question, language, onHide }) => {
    const address = interviewAddress(roomId, '/notes');
    // undefined while asking, null when they could not be had.
    const [notes, setNotes] = useState(undefined);
    const [status, setStatus] = useState('untouched');
    const textRef = useRef(null);

    // What is on screen, and what the server has been sent and has accepted.
    // Each change makes a new object, so "is there anything to save" is
    // whether these two are the same one.
    const latest = useRef(null);
    const stored = useRef(null);
    // The save waiting for the typing to stop or for its next try, the one on
    // its way, and how many in a row have failed.
    const timer = useRef(null);
    const inFlight = useRef(null);
    const failures = useRef(0);

    useEffect(() => {
        let cancelled = false;
        jsonOrNull(address).then((found) => {
            if (cancelled) return;
            latest.current = found?.notes ?? null;
            stored.current = latest.current;
            setNotes(latest.current);
        });
        return () => {
            cancelled = true;
        };
    }, [address]);

    const pushAfter = useCallback((delay, push) => {
        clearTimeout(timer.current);
        timer.current = setTimeout(() => {
            timer.current = null;
            push();
        }, delay);
    }, []);

    // One save at a time from here, always of the newest text.
    const push = useCallback(async () => {
        if (inFlight.current || latest.current === stored.current) return;
        const sent = latest.current;
        const request = new AbortController();
        inFlight.current = request;
        setStatus('saving');

        const patience = setTimeout(() => request.abort(), SAVE_PATIENCE_MS);
        const answer = await fetch(address, { ...saveRequest(sent), signal: request.signal })
            .then((response) => response.status)
            .catch(() => null);
        clearTimeout(patience);
        if (inFlight.current !== request) return; // the page is going; `flush` has taken over
        inFlight.current = null;

        if (answer === 204) {
            failures.current = 0;
            stored.current = sent;
            // More was typed meanwhile. If the typing is still going its own
            // timer will save it; otherwise nothing else will.
            if (latest.current === sent) setStatus('saved');
            else if (timer.current === null) push();
            return;
        }
        // Said once, and where it will be seen: the panel may well be closed.
        failures.current += 1;
        if (failures.current === 1) toast.error('Your interview notes are not being saved');
        if (answer === 403 || answer === 404) {
            // Not the interviewer any more, or no interview. Asking again
            // will be answered the same way.
            setStatus('refused');
            return;
        }
        setStatus('failed');
        if (timer.current === null) {
            pushAfter(RETRY_AFTER_MS[Math.min(failures.current, RETRY_AFTER_MS.length) - 1], push);
        }
    }, [address, pushAfter]);

    // Leaving with something unsaved: send it on the way out. `keepalive` lets
    // the request outlive the page. A save already on its way is dropped
    // first, since it is older than this one and could otherwise land after
    // it; one that has already left this machine can still do that.
    useEffect(() => {
        const flush = () => {
            clearTimeout(timer.current);
            timer.current = null;
            if (latest.current === stored.current) return;
            inFlight.current?.abort();
            inFlight.current = null;
            stored.current = latest.current;
            fetch(address, { ...saveRequest(latest.current), keepalive: true }).catch(() => {});
        };
        window.addEventListener('pagehide', flush);
        return () => {
            window.removeEventListener('pagehide', flush);
            flush();
        };
    }, [address]);

    // Opened to be written in.
    const loaded = Boolean(notes);
    useEffect(() => {
        if (shown && loaded) textRef.current?.focus();
    }, [shown, loaded]);

    const change = (patch) => {
        latest.current = { ...latest.current, ...patch };
        setNotes(latest.current);
        if (status !== 'refused') setStatus('saving');
        pushAfter(SAVE_AFTER_MS, push);
    };

    const rate = (id, value) => {
        const { [id]: was, ...others } = notes.ratings;
        change({ ratings: was === value ? others : { ...others, [id]: value } });
    };

    const copySummary = async () => {
        try {
            await navigator.clipboard.writeText(summary(notes, { question, language }));
            toast.success('Notes copied');
        } catch {
            toast.error('Could not copy the notes');
        }
    };

    return (
        <aside id={NOTES_PANEL_ID} className="iv-notes" aria-label="Your notes" hidden={!shown}>
            <header className="iv-notesHead">
                <div>
                    <h2 className="iv-notesTitle">Your notes</h2>
                    <p className="iv-notesPrivate">Only you can see these.</p>
                </div>
                <button className="iv-button is-quiet" onClick={onHide}>
                    Hide
                </button>
            </header>

            {notes === undefined && <p className="iv-notesMessage">Loading your notes…</p>}
            {notes === null && (
                <p className="iv-notesMessage">
                    Could not load your notes. Reload the page; they are not shown until they load, so that
                    nothing you already wrote is saved over.
                </p>
            )}
            {notes && (
                <>
                    <div className="iv-notesBody">
                        <textarea
                            ref={textRef}
                            className="iv-input iv-notesText"
                            aria-label="Notes"
                            placeholder="What happened, as it happens."
                            value={notes.text}
                            maxLength={MAX_NOTES}
                            onChange={(event) => change({ text: event.target.value })}
                        />

                        {CRITERIA.map(({ id, label, hint }) => {
                            const given = ratingOf(notes, id);
                            return (
                                <div className="iv-criterion" key={id} role="group" aria-label={label}>
                                    <div className="iv-criterionName">
                                        <span>{label}</span>
                                        <span className="iv-criterionGiven">{given ? given.label : hint}</span>
                                    </div>
                                    <div className="iv-choices">
                                        {RATINGS.map((rating) => (
                                            <Choice
                                                key={rating.value}
                                                chosen={given === rating}
                                                label={`${label}: ${rating.value}, ${rating.label}`}
                                                onChoose={() => rate(id, rating.value)}
                                            >
                                                {rating.value}
                                            </Choice>
                                        ))}
                                    </div>
                                </div>
                            );
                        })}

                        <div className="iv-criterion is-verdict" role="group" aria-label="Verdict">
                            <div className="iv-criterionName">
                                <span>Verdict</span>
                            </div>
                            <div className="iv-choices">
                                {VERDICTS.map((verdict) => (
                                    <Choice
                                        key={verdict.id}
                                        chosen={notes.verdict === verdict.id}
                                        label={`Verdict: ${verdict.label}`}
                                        onChoose={() => change({ verdict: notes.verdict === verdict.id ? null : verdict.id })}
                                    >
                                        {verdict.label}
                                    </Choice>
                                ))}
                            </div>
                        </div>
                    </div>

                    {/* Not a <footer>: App.css pins every one of those to the bottom of the window. */}
                    <div className="iv-notesFoot">
                        {/* Announced only when it is bad news: "Saved" after
                            every pause would be read out all interview long. */}
                        <span className={`iv-notesStatus is-${status}`} role={UNSAVED.has(status) ? 'alert' : undefined}>
                            {STATUS[status]}
                        </span>
                        <button className="iv-button" onClick={copySummary}>
                            Copy summary
                        </button>
                    </div>
                </>
            )}
        </aside>
    );
};

export default NotesPanel;
