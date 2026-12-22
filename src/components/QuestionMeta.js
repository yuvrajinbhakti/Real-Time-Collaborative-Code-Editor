import React from 'react';

const DIFFICULTY = { easy: 'Easy', medium: 'Medium', hard: 'Hard' };

/**
 * How hard a question from the bank is and, for whoever was sent it, what it
 * is about. A span, because the picker puts it inside a button.
 */
const QuestionMeta = ({ question }) => (
    <span className="iv-questionMeta">
        <span className={`iv-difficulty is-${question.difficulty}`}>{DIFFICULTY[question.difficulty]}</span>
        {question.topic}
    </span>
);

export default QuestionMeta;
