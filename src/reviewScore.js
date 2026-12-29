/**
 * What the score of an AI review is the sum of: each part by the name the
 * model is asked for it under, with the name the interviewer reads.
 *
 * CommonJS, and under src/, for the same reason as languages.js: the server
 * asks for these parts and adds them up, and the browser draws a bar for
 * each. With a list on each side, a part renamed on one would leave the
 * other showing a total with nothing under it.
 */
const SCORE_PARTS = {
    correctness: 'Correctness',
    completeness: 'Completeness',
    readability: 'Readability',
    robustness: 'Edge cases and tests',
};

const MOST_FOR_A_PART = 25;

module.exports = { SCORE_PARTS, MOST_FOR_A_PART };
