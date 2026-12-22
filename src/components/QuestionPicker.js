import React, { useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import limits from '../limits';
import QuestionMeta from './QuestionMeta';
import QuestionText from './QuestionText';

const { MAX_QUESTION_TITLE, MAX_QUESTION_PROMPT } = limits;

/**
 * Where the interviewer chooses what to ask.
 *
 * The bank is fetched when this opens and is not kept anywhere else in the
 * page: the server sends it to the interviewer only, and a candidate's browser
 * never has more than the question it was put.
 *
 * `isUntouched` says whether nobody has typed over the starter. It decides
 * whether replacing the code is offered ticked, because replacing a starter
 * loses nothing and replacing somebody's answer loses the answer. It is asked
 * again when the question is used: a candidate can start typing while this is
 * open, and a tick the interviewer never made must not clear what they typed.
 */
const QuestionPicker = ({ roomId, current, isUntouched, onChoose, onClose }) => {
    const currentOwn = current && !current.id ? current : null;
    // undefined while asking, null when it could not be had.
    const [bank, setBank] = useState(undefined);
    const [writing, setWriting] = useState(Boolean(currentOwn));
    const [pickedId, setPickedId] = useState(current?.id ?? null);
    const [title, setTitle] = useState(currentOwn?.title ?? '');
    const [prompt, setPrompt] = useState(currentOwn?.prompt ?? '');
    // null until the interviewer ticks or unticks the box themselves.
    const [replaceAsked, setReplaceAsked] = useState(null);
    const untouched = isUntouched();

    useEffect(() => {
        let cancelled = false;
        fetch(`/api/interviews/${encodeURIComponent(roomId)}/questions`)
            .then((response) => (response.ok ? response.json() : null))
            .catch(() => null)
            .then((found) => {
                if (!cancelled) setBank(found?.questions ?? null);
            });
        return () => {
            cancelled = true;
        };
    }, [roomId]);

    useEffect(() => {
        const onKey = (event) => {
            if (event.key === 'Escape') onClose();
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, [onClose]);

    const picked = bank?.find((question) => question.id === pickedId) ?? bank?.[0];
    let choice = null;
    if (writing) {
        if (title.trim() && prompt.trim()) choice = { title, prompt };
    } else if (picked) {
        choice = { id: picked.id };
    }

    const use = () => {
        const stillUntouched = isUntouched();
        if (replaceAsked === null && untouched && !stillUntouched) {
            toast('Somebody typed while you were choosing, so the code was left as it is.');
        }
        onChoose(choice, replaceAsked ?? stillUntouched);
    };

    return (
        <div className="iv-dialogBackdrop" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
            <div className="iv-dialog" role="dialog" aria-modal="true" aria-labelledby="question-picker-title">
                <header className="iv-dialogHead">
                    <h2 id="question-picker-title">Choose a question</h2>
                    <div className="iv-tabs">
                        <button className="iv-button" aria-pressed={!writing} onClick={() => setWriting(false)}>
                            From the bank
                        </button>
                        <button className="iv-button" aria-pressed={writing} onClick={() => setWriting(true)}>
                            Write your own
                        </button>
                    </div>
                </header>

                {writing ? (
                    <div className="iv-dialogBody is-writing">
                        <label className="iv-labelled">
                            <span>Title</span>
                            <input
                                className="iv-input"
                                value={title}
                                maxLength={MAX_QUESTION_TITLE}
                                onChange={(event) => setTitle(event.target.value)}
                                autoFocus
                            />
                        </label>
                        <label className="iv-labelled is-growing">
                            <span>Question. Indent a block to show it as an example.</span>
                            <textarea
                                className="iv-input"
                                value={prompt}
                                maxLength={MAX_QUESTION_PROMPT}
                                onChange={(event) => setPrompt(event.target.value)}
                            />
                        </label>
                    </div>
                ) : (
                    <div className="iv-dialogBody">
                        {bank === undefined && <p className="iv-dialogNote">Loading the questions…</p>}
                        {bank === null && (
                            <p className="iv-dialogNote">
                                Could not load the questions. Reload the page, or write your own.
                            </p>
                        )}
                        {bank && (
                            <>
                                <ul className="iv-bank" aria-label="Questions">
                                    {bank.map((question) => (
                                        <li key={question.id}>
                                            <button
                                                className="iv-bankItem"
                                                aria-pressed={question.id === picked?.id}
                                                onClick={() => setPickedId(question.id)}
                                            >
                                                <span className="iv-bankTitle">{question.title}</span>
                                                <QuestionMeta question={question} />
                                            </button>
                                        </li>
                                    ))}
                                </ul>
                                {picked && (
                                    <div className="iv-bankPreview">
                                        <h3>{picked.title}</h3>
                                        <QuestionText prompt={picked.prompt} />
                                    </div>
                                )}
                            </>
                        )}
                    </div>
                )}

                {/* Not a <footer>: App.css pins every one of those to the bottom of the window. */}
                <div className="iv-dialogFoot">
                    <label className="iv-check">
                        <input
                            type="checkbox"
                            checked={replaceAsked ?? untouched}
                            onChange={(event) => setReplaceAsked(event.target.checked)}
                        />
                        <span>
                            Replace the code in the editor with this question&rsquo;s starter
                            {!untouched && ' (the editor has been typed in; this clears it for everyone)'}
                        </span>
                    </label>
                    <div className="iv-dialogActions">
                        {current && (
                            <button className="iv-button is-quiet" onClick={() => onChoose(null, false)}>
                                Remove the question
                            </button>
                        )}
                        <button className="iv-button" onClick={onClose}>
                            Cancel
                        </button>
                        <button
                            className="iv-button is-primary"
                            disabled={!choice}
                            onClick={use}
                        >
                            Use this question
                        </button>
                    </div>
                </div>
            </div>
        </div>
    );
};

export default QuestionPicker;
