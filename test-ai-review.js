#!/usr/bin/env node

/**
 * Ask the real provider for one review, with the real key.
 *
 *   node test-ai-review.js
 *
 * The tests in services/aiCodeReview.test.js replace the network, so they
 * cannot say whether the key is good or the model is still served. This can.
 * It reads the key from the environment or from .env, makes one request, and
 * prints either the review or which kind of failure it was: the same kinds
 * the interviewer is told about (see WHY_NOT in review-routes.js).
 */

require('dotenv').config();
const reviewer = require('./services/aiCodeReview');

const CODE = `function total(prices) {
  var sum = 0;
  for (var i = 0; i <= prices.length; i++) sum += prices[i];
  return sum;
}
`;

async function main() {
  const { isEnabled, provider, model } = reviewer.getMetrics();
  if (!isEnabled) {
    console.error('No key. Set GEMINI_API_KEY or OPENAI_API_KEY, here or in .env.');
    process.exit(1);
  }
  console.log(`Asking ${provider} (${model}) for a review…`);
  try {
    const review = await reviewer.analyzeCode(CODE, 'javascript', { userId: 'test-ai-review' });
    console.log(`Score ${review.overall_score}/100. ${review.summary}`);
    for (const issue of review.issues) console.log(`  line ${issue.line} [${issue.severity}] ${issue.message}`);
    console.log('The key and the model are good.');
  } catch (error) {
    console.error(`No review: ${error.code ?? error.name}. ${error.message}`);
    process.exit(1);
  }
}

main();
