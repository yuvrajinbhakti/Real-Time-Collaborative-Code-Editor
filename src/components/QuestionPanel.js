import React from 'react';
import QuestionMeta from './QuestionMeta';
import QuestionText from './QuestionText';

/** The question the room has been put, for everybody in it. */
const QuestionPanel = ({ question, onHide }) => (
    <section className="iv-question" aria-label="Question">
        <header className="iv-questionHead">
            <h2 className="iv-questionTitle">{question.title}</h2>
            <button className="iv-button is-quiet" onClick={onHide}>
                Hide
            </button>
        </header>
        {/* Only a question from the bank has one. */}
        {question.difficulty && <QuestionMeta question={question} />}
        <QuestionText prompt={question.prompt} />
    </section>
);

export default QuestionPanel;
