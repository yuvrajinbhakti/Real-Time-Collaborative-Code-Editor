import React, { useCallback, useEffect, useRef, useState } from 'react';
import reviewScore from '../reviewScore';

const { SCORE_PARTS, MOST_FOR_A_PART } = reviewScore;

// The review being made for each room, kept outside the panel: closing the
// panel does not stop the review, so one opened again waits for that review
// and does not put a second call on the key.
const beingMade = new Map();

// The server gives a review 45 seconds. Past this nothing is coming, and
// since every panel for the room waits on the one request, it has to end.
const GIVEN_UP_AFTER_MS = 60 * 1000;

/**
 * Ask the server to review the room. What came of it: `{ review }` or
 * `{ problem }`, and never a rejection. A problem is `calm` when the server
 * says there is nothing to review yet, which is nobody's failure.
 */
async function askForReview(roomId, language) {
    try {
        const response = await fetch('/api/ai-review/create', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ roomId, language }),
            // A browser too old to have this waits as long as it always did.
            signal: AbortSignal.timeout?.(GIVEN_UP_AFTER_MS),
        });
        // Not JSON when something in front of the server answered instead of it.
        const data = await response.json().catch(() => null);
        if (response.ok && data?.success && data.data?.analysis) return { review: data.data.analysis };
        return { problem: data?.message || 'The review could not be made.', calm: data?.nothingYet === true };
    } catch (error) {
        console.error('Review failed:', error);
        return { problem: 'The server could not be reached.' };
    }
}

/**
 * The interviewer's AI review of the code, asked for when this opens and
 * again from the button here or the one that opened it.
 *
 * `asked` counts the presses of the button that opened it: a review is made
 * for each, so pressing it with the panel already open is not a press that
 * does nothing. A press while a review is being made waits for that one.
 *
 * `getCode` is asked each time, only to know whether there is anything to
 * review. The code itself is not sent: the server reviews the room's text as
 * it holds it, so that what is reviewed is the interview and nothing a
 * request chose to send in its place.
 *
 * It is a panel and not a dialog: the room beside it stays in use. But on a
 * narrow screen it lies over the room, so the keyboard is brought into it
 * when it opens, Escape closes it from inside, and the keyboard goes back to
 * `returnFocusTo`, the button that opened it.
 */
const SimpleAIReview = ({ roomId, getCode, language = 'javascript', asked = 0, onClose, returnFocusTo }) => {
    const closeRef = useRef(null);
    useEffect(() => {
        const back = returnFocusTo?.current;
        closeRef.current?.focus();
        return () => {
            // Only if the keyboard was in here, which by now has left it
            // nowhere. Somebody typing in the editor keeps their place.
            if (back?.isConnected && document.activeElement === document.body) back.focus();
        };
    }, [returnFocusTo]);

    const [review, setReview] = useState(null);
    const [loading, setLoading] = useState(false);
    // Why there is no review, when one was asked for and did not come:
    // `{ text, calm }`.
    const [problem, setProblem] = useState(null);

    const reviewCode = useCallback(async () => {
        if (!beingMade.has(roomId)) {
            if (!getCode().trim()) {
                setReview(null);
                setProblem({ text: 'There is no code to review yet.', calm: true });
                return;
            }
            const asking = askForReview(roomId, language);
            beingMade.set(roomId, asking);
            asking.then(() => beingMade.delete(roomId));
        }

        setLoading(true);
        setProblem(null);
        const outcome = await beingMade.get(roomId);
        if (outcome.review) setReview(outcome.review);
        else setProblem({ text: outcome.problem, calm: Boolean(outcome.calm) });
        // After a failure the last review stays: it is still a review of what
        // it reviewed. With nothing to review there is no review to show.
        if (outcome.calm) setReview(null);
        setLoading(false);
    }, [getCode, roomId, language]);

    // Once for each time it was asked for. Not when the language changes
    // under it: that would be a review nobody asked for, on somebody else's key.
    const answered = useRef(null);
    useEffect(() => {
        if (answered.current === asked) return;
        answered.current = asked;
        reviewCode();
    }, [asked, reviewCode]);

    // Only from inside: Escape in the editor is the way out of the editor.
    const closeOnEscape = (event) => {
        if (event.key === 'Escape') onClose();
    };

    const issues = review?.issues ?? [];
    const good = review?.positive_aspects ?? [];
    const advice = review?.recommendations ?? [];

    return (
        <div className="iv-review" onKeyDown={closeOnEscape}>
            <header className="iv-notesHead">
                <div>
                    <h2 className="iv-notesTitle">AI review</h2>
                    {/* Said plainly: the model reads what the candidate typed, comments and all. */}
                    <p className="iv-reviewNote">A model's reading of the code. What the code says can influence it.</p>
                </div>
                <div className="iv-reviewActions">
                    <button className="iv-button iv-reviewAgain" onClick={reviewCode} disabled={loading}>
                        Review again
                    </button>
                    <button ref={closeRef} className="iv-button is-quiet" onClick={onClose} aria-label="Close the review">
                        Close
                    </button>
                </div>
            </header>

            {/* Announced as it comes: a review takes a while, and arrives with no other sign. */}
            <div role="status" className="iv-reviewBody">
                {loading && <p className="iv-reviewWorking">Reviewing the code…</p>}

                {!loading && problem && (
                    // Only a failure interrupts: the rest is said in turn, as the status it sits in.
                    <div className={problem.calm ? 'iv-notice' : 'iv-notice is-serious'} role={problem.calm ? undefined : 'alert'}>
                        <p>{problem.text}</p>
                        {/* Nothing to try again when there is nothing to review: that waits on the candidate. */}
                        {!problem.calm && (
                            <div className="iv-noticeActions">
                                <button className="iv-button" onClick={reviewCode}>
                                    Try again
                                </button>
                            </div>
                        )}
                    </div>
                )}

                {review && (
                    // The last review, while the next is being made: still there to read, and plainly not the new one.
                    <div className={loading ? 'iv-reviewResult is-stale' : 'iv-reviewResult'}>
                        <section className="iv-score">
                            <p className="iv-scoreTotal">
                                <span className="iv-scoreLabel">Score</span>
                                <strong>{review.overall_score}</strong>
                                <span className="iv-scoreOf">/ 100</span>
                            </p>
                            {review.scores && (
                                <dl className="iv-scoreParts">
                                    {Object.entries(SCORE_PARTS).map(([part, name]) => (
                                        <div key={part} className="iv-scorePart">
                                            <dt>{name}</dt>
                                            <dd>
                                                <span className="iv-scoreBar" aria-hidden="true">
                                                    <span style={{ width: `${(review.scores[part] / MOST_FOR_A_PART) * 100}%` }} />
                                                </span>
                                                <span className="iv-scoreOutOf">
                                                    {review.scores[part]}/{MOST_FOR_A_PART}
                                                </span>
                                            </dd>
                                        </div>
                                    ))}
                                </dl>
                            )}
                            <p className="iv-reviewSummary">{review.summary}</p>
                        </section>

                        <section>
                            <h3 className="iv-reviewHeading">
                                Issues <span className="iv-reviewCount">{issues.length}</span>
                            </h3>
                            {issues.length === 0 && <p className="iv-reviewNone">No issues were found.</p>}
                            <ul className="iv-issues">
                                {issues.map((issue, index) => (
                                    <li key={index} className={`iv-issue is-${issue.severity}`}>
                                        <p className="iv-issueHead">
                                            <span className="iv-issueType">{issue.type}</span>
                                            <span className="iv-issueLine">Line {issue.line}</span>
                                            <span className={`iv-severity is-${issue.severity}`}>{issue.severity}</span>
                                        </p>
                                        <p className="iv-issueMessage">{issue.message}</p>
                                        {issue.suggestion && <p className="iv-issueFix">Fix: {issue.suggestion}</p>}
                                    </li>
                                ))}
                            </ul>
                        </section>

                        {good.length > 0 && (
                            <section>
                                <h3 className="iv-reviewHeading">What is good</h3>
                                <ul className="iv-reviewList">
                                    {good.map((aspect, index) => (
                                        <li key={index}>{aspect}</li>
                                    ))}
                                </ul>
                            </section>
                        )}

                        {advice.length > 0 && (
                            <section>
                                <h3 className="iv-reviewHeading">Recommendations</h3>
                                <ul className="iv-reviewList">
                                    {advice.map((recommendation, index) => (
                                        <li key={index}>{recommendation}</li>
                                    ))}
                                </ul>
                            </section>
                        )}
                    </div>
                )}
            </div>
        </div>
    );
};

export default SimpleAIReview;
