import React from 'react';

/**
 * A question's prompt.
 *
 * Plain text, shown as text: it may be the interviewer's own typing, and
 * nothing in it is treated as markup. The one piece of structure is the one
 * people type without thinking about it. A paragraph with an indented line in
 * it is an example, so it keeps its spacing and gets a fixed-width face;
 * everything else wraps to the panel.
 */
const QuestionText = ({ prompt }) => (
    <div className="iv-questionText">
        {prompt.split(/\n{2,}/).map((paragraph, index) =>
            /^ /m.test(paragraph) ? (
                <pre key={index} className="iv-questionExample">
                    {paragraph}
                </pre>
            ) : (
                <p key={index}>{paragraph}</p>
            )
        )}
    </div>
);

export default QuestionText;
