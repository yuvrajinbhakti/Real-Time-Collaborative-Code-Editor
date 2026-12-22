/**
 * What an interviewer scores a candidate on.
 *
 * CommonJS, and under src/, for the same reason as limits.js: the browser
 * draws the scorecard from this list and the server accepts nothing that is
 * not on it, and one list cannot disagree with itself.
 *
 * Four criteria and four ratings, on purpose. Four ratings have no middle to
 * hide in, and a scorecard longer than this gets filled in after the interview
 * from memory, which is the thing it is there to prevent.
 */
const CRITERIA = [
    { id: 'problem-solving', label: 'Problem solving', hint: 'Understood the problem, found an approach, got unstuck' },
    { id: 'code', label: 'Code', hint: 'Correct, readable, at home in the language' },
    { id: 'testing', label: 'Testing', hint: 'Tried examples, looked for edge cases, fixed what broke' },
    { id: 'communication', label: 'Communication', hint: 'Thought out loud, asked questions, used hints' },
];

const RATINGS = [
    { value: 1, label: 'Poor' },
    { value: 2, label: 'Mixed' },
    { value: 3, label: 'Good' },
    { value: 4, label: 'Excellent' },
];

const VERDICTS = [
    { id: 'strong-no', label: 'Strong no' },
    { id: 'no', label: 'No' },
    { id: 'yes', label: 'Yes' },
    { id: 'strong-yes', label: 'Strong yes' },
];

/** The rating these notes give a criterion, as an entry of RATINGS, or undefined. */
const ratingOf = (notes, criterionId) => RATINGS.find(({ value }) => value === notes.ratings[criterionId]);

/**
 * Notes as text an interviewer can paste wherever the hiring decision is made.
 *
 * Here because it reads the same lists, and because that makes it something a
 * test can call without a browser.
 */
function summary(notes, { question, language } = {}) {
    const verdict = VERDICTS.find(({ id }) => id === notes.verdict);
    const lines = ['Interview notes'];
    if (question) lines.push(`Question: ${question}`);
    if (language) lines.push(`Language: ${language}`);
    lines.push(`Verdict: ${verdict ? verdict.label : 'not given'}`, '');

    for (const { id, label } of CRITERIA) {
        const rating = ratingOf(notes, id);
        lines.push(`${label}: ${rating ? `${rating.value}/${RATINGS.length} ${rating.label}` : 'not rated'}`);
    }
    if (notes.text.trim()) lines.push('', notes.text.trim());
    return `${lines.join('\n')}\n`;
}

module.exports = { CRITERIA, RATINGS, VERDICTS, ratingOf, summary };
