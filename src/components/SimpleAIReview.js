import React, { useCallback, useEffect, useRef, useState } from 'react';

// The review being made for each room, kept outside the panel: closing the
// panel does not stop the review, so one opened again waits for that review
// and does not put a second call on the key.
const beingMade = new Map();

// The server gives a review 45 seconds. Past this nothing is coming, and
// since every panel for the room waits on the one request, it has to end.
const GIVEN_UP_AFTER_MS = 60 * 1000;

/**
 * Ask the server to review the room. What came of it: `{ review }` or
 * `{ problem }`, and never a rejection.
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
        return { problem: data?.message || 'The review could not be made.' };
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
    // Why there is no review, when one was asked for and did not come.
    const [problem, setProblem] = useState(null);

    const reviewCode = useCallback(async () => {
        if (!beingMade.has(roomId)) {
            if (!getCode().trim()) {
                setReview(null);
                setProblem('There is no code to review yet.');
                return;
            }
            const asking = askForReview(roomId, language);
            beingMade.set(roomId, asking);
            asking.then(() => beingMade.delete(roomId));
        }

        setLoading(true);
        setProblem(null);
        const outcome = await beingMade.get(roomId);
        // On a problem the last review stays: it is still a review of what it reviewed.
        if (outcome.review) setReview(outcome.review);
        else setProblem(outcome.problem);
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

    const getSeverityColor = (severity) => {
        switch (severity) {
            case 'critical': return '#ff4757';
            case 'high': return '#ff6b6b';
            case 'medium': return '#ffa502';
            case 'low': return '#26de81';
            default: return '#747d8c';
        }
    };

    // Only from inside: Escape in the editor is the way out of the editor.
    const closeOnEscape = (event) => {
        if (event.key === 'Escape') onClose();
    };

    return (
        <div onKeyDown={closeOnEscape} style={{
            // The padding is inside the width: outside it, the panel was wider
            // than its place and the button that closes it was half off the page.
            boxSizing: 'border-box',
            width: '100%',
            height: '100%',
            display: 'flex',
            flexDirection: 'column',
            backgroundColor: '#1e1e1e',
            color: 'white',
            padding: '16px'
        }}>
          {/* Header with close button */}
          <div style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              marginBottom: '16px',
              borderBottom: '1px solid #333',
              paddingBottom: '12px'
          }}>
              <h3 style={{ margin: 0, fontSize: '18px' }}>🤖 AI Code Review</h3>
              <div style={{ display: 'flex', gap: '8px' }}>
                  <button
                      onClick={reviewCode}
                      disabled={loading}
                      aria-label="Review the code again"
                      style={{
                backgroundColor: loading ? '#555' : '#2ed573',
                color: 'white',
                border: 'none',
                padding: '6px 12px',
                borderRadius: '4px',
                cursor: loading ? 'not-allowed' : 'pointer',
                          fontSize: '12px'
                      }}
                  >
                      {loading ? '🔄' : '🔍'}
                  </button>
                  <button
                      ref={closeRef}
                      onClick={onClose}
                      aria-label="Close the review"
                      style={{
                          backgroundColor: '#666',
                          color: 'white',
                          border: 'none',
                          padding: '6px 12px',
                          borderRadius: '4px',
                          cursor: 'pointer',
                          fontSize: '12px'
                      }}
                  >
                      ✕
                  </button>
              </div>
          </div>

          {/* Results. Announced as they come: a review takes a while, and arrives with no other sign. */}
          <div role="status" style={{ flex: 1, overflow: 'auto' }}>
              {loading && (
                  <div style={{
                      textAlign: 'center',
                      padding: '40px',
                      color: '#888'
                  }}>
                      <div style={{ fontSize: '24px', marginBottom: '8px' }}>🔄</div>
                      <div>Reviewing the code…</div>
                  </div>
              )}

              {!loading && problem && (
                  <div className="iv-notice is-serious" role="alert">
                      <p>{problem}</p>
                      <div className="iv-noticeActions">
                          <button className="iv-button" onClick={reviewCode}>
                              Try again
                          </button>
                      </div>
                  </div>
              )}

              {review && (
                  <div>
                      {/* Score */}
                      <div style={{
                          backgroundColor: '#2a2a2a',
                          padding: '16px',
                          borderRadius: '8px',
                          marginBottom: '16px'
                      }}>
                          <div style={{
                              fontSize: '24px',
                              fontWeight: 'bold',
                              marginBottom: '8px'
                          }}>
                              Score: {review.overall_score}/100
                          </div>
                          <div style={{ color: '#bbb' }}>
                              {review.summary}
                          </div>
                          {/* Said plainly: the model reads what the candidate typed, comments and all. */}
                          <div style={{ color: '#888', fontSize: '12px', marginTop: '8px' }}>
                              A model's reading of the candidate's code. What the code says can influence it.
                          </div>
                      </div>

                      {/* Issues */}
                      {review.issues && review.issues.length > 0 && (
                          <div style={{ marginBottom: '16px' }}>
                              <h4 style={{
                                  fontSize: '16px',
                                  marginBottom: '12px',
                                  color: '#ff6b6b'
                              }}>
                                  🔍 Issues Found ({review.issues.length})
                              </h4>
                              {review.issues.map((issue, index) => (
                                  <div key={index} style={{
                                      backgroundColor: '#2a2a2a',
                                      padding: '12px',
                                      borderRadius: '6px',
                                      marginBottom: '8px',
                                      borderLeft: `4px solid ${getSeverityColor(issue.severity)}`
                                  }}>
                                      <div style={{
                                          display: 'flex',
                                          justifyContent: 'space-between',
                                          marginBottom: '4px'
                                      }}>
                                          <span style={{ fontWeight: 'bold' }}>
                                              {issue.type}
                                          </span>
                                          <span style={{
                                              backgroundColor: getSeverityColor(issue.severity),
                                              color: 'white',
                                              padding: '2px 8px',
                                              borderRadius: '12px',
                                              fontSize: '12px'
                                          }}>
                                              {issue.severity}
                                          </span>
                                      </div>
                                      <div style={{ marginBottom: '4px' }}>
                                          Line {issue.line}: {issue.message}
                                      </div>
                                      {issue.suggestion && (
                                          <div style={{
                                              color: '#4CAF50',
                                              fontSize: '14px',
                                              fontStyle: 'italic'
                                          }}>
                                              💡 {issue.suggestion}
                                          </div>
                                      )}
                                  </div>
                              ))}
                          </div>
                      )}

                      {/* Positive Aspects */}
                      {review.positive_aspects && review.positive_aspects.length > 0 && (
                          <div style={{ marginBottom: '16px' }}>
                              <h4 style={{
                                  fontSize: '16px',
                                  marginBottom: '12px',
                                  color: '#4CAF50'
                              }}>
                                  ✅ What's Good
                              </h4>
                              <ul style={{ paddingLeft: '20px', color: '#bbb' }}>
                                  {review.positive_aspects.map((aspect, index) => (
                                      <li key={index} style={{ marginBottom: '4px' }}>
                                          {aspect}
                                      </li>
                                  ))}
                              </ul>
                          </div>
                      )}

                      {/* Recommendations */}
                      {review.recommendations && review.recommendations.length > 0 && (
                          <div>
                              <h4 style={{
                                  fontSize: '16px',
                                  marginBottom: '12px',
                                  color: '#ffa502'
                              }}>
                                  💡 Recommendations
                              </h4>
                              <ul style={{ paddingLeft: '20px', color: '#bbb' }}>
                                  {review.recommendations.map((rec, index) => (
                                      <li key={index} style={{ marginBottom: '4px' }}>
                                          {rec}
                                      </li>
                                  ))}
                              </ul>
                          </div>
                      )}
                  </div>
              )}
          </div>
      </div>
  );
};

export default SimpleAIReview; 