import React from 'react';

// The solution on show, a line to a row and a piece to a pair: what kind of
// word it is (a keyword, a name being called, a number, or nothing special)
// and the text.
const LINES = [
    [['k', 'def'], ['', ' '], ['f', 'two_sum'], ['', '(nums, target):']],
    [['', '    seen = {}']],
    [['', '    '], ['k', 'for'], ['', ' i, n '], ['k', 'in'], ['', ' '], ['f', 'enumerate'], ['', '(nums):']],
    [['', '        '], ['k', 'if'], ['', ' target - n '], ['k', 'in'], ['', ' seen:']],
    [['', '            '], ['k', 'return'], ['', ' [seen[target - n], i]']],
    [['', '        seen[n] = i']],
    [],
];

// The line the candidate is seen typing.
const TYPED = [
    ['f', 'print'],
    ['', '('],
    ['f', 'two_sum'],
    ['', '(['],
    ['n', '2'],
    ['', ', '],
    ['n', '7'],
    ['', ', '],
    ['n', '11'],
    ['', ', '],
    ['n', '15'],
    ['', '], '],
    ['n', '9'],
    ['', '))'],
];

// How far the typing runs, which the stylesheet is told: counted here, a line
// made longer is typed to its end and not cut off where the old one stopped.
const TYPED_LENGTH = TYPED.reduce((length, [, text]) => length + text.length, 0);

const pieces = (line) => line.map(([kind, text], index) => (kind ? <span key={index} className={`rp-${kind}`}>{text}</span> : text));

const Caret = ({ who, name }) => (
    <span className={`rp-caret is-${who}`}>
        <span className="rp-caretName">{name}</span>
    </span>
);

/**
 * The room in small, drawn and not photographed: a picture of it would be a
 * file to keep in step with the room, in one size, and blurred at every other.
 *
 * One picture to a reader that cannot see it, and nothing in it to tab to.
 */
const RoomPreview = () => (
    <div className="rp" role="img" aria-label="The interview room: two people in one editor, a Python solution to Two sum, and what it printed underneath.">
        <div className="rp-bar">
            <span className="rp-question">Two sum</span>
            <span className="rp-easy">Easy</span>
            <span className="rp-recorded">Recorded</span>
            <span className="rp-language">Python</span>
            <span className="rp-run">Run</span>
        </div>
        <ol className="rp-code">
            {LINES.map((line, index) => (
                <li key={index}>
                    {pieces(line)}
                    {/* At the end of the longest line, with the name to the left of it: there is no code under it there, and no edge to run off. */}
                    {index === 4 && <Caret who="host" name="Priya" />}
                </li>
            ))}
            <li>
                <span className="rp-typed" style={{ '--typed': TYPED_LENGTH }}>
                    {pieces(TYPED)}
                </span>
                <Caret who="candidate" name="Arjun" />
            </li>
        </ol>
        <div className="rp-output">
            <span className="rp-outputName">Output</span>
            <span className="rp-printed">[0, 1]</span>
        </div>
    </div>
);

export default RoomPreview;
