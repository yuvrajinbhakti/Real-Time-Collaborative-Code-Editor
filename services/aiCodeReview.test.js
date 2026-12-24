/**
 * What the review service actually sends to Gemini.
 *
 * Run with `npm run test:server`. No key and no network: `fetch` is replaced, so
 * this checks the request this service builds, not whether Google accepts it.
 * `node test-ai-review.js` with a real GEMINI_API_KEY is the check for that.
 *
 * It exists because reviews were returning a 500 in production with nothing
 * red anywhere, while the model ID was a string literal inside a URL naming a
 * model Google no longer lists.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const SERVICE = require.resolve('./aiCodeReview');
const KEY = 'test-key-not-real';

function loadService(env = {}) {
  delete process.env.GEMINI_MODEL;
  delete process.env.GEMINI_THINKING_LEVEL;
  delete process.env.OPENAI_API_KEY;
  process.env.GEMINI_API_KEY = KEY;
  Object.assign(process.env, env);
  delete require.cache[SERVICE];
  return require(SERVICE);
}

function stubFetch(reply) {
  const calls = [];
  global.fetch = async (url, init) => {
    calls.push({ url: String(url), init, body: JSON.parse(init.body) });
    return reply;
  };
  return calls;
}

const answer = (parts) => ({
  ok: true,
  json: async () => ({ candidates: [{ content: { parts } }] }),
});

test('asks for a model Google still serves, unless told otherwise', async () => {
  let calls = stubFetch(answer([{ text: '{}' }]));
  await loadService().callGeminiAPI('review this');
  assert.match(calls[0].url, /\/models\/gemini-3\.8-flash:generateContent$/);

  calls = stubFetch(answer([{ text: '{}' }]));
  await loadService({ GEMINI_MODEL: 'gemini-next' }).callGeminiAPI('review this');
  assert.match(calls[0].url, /\/models\/gemini-next:generateContent$/);
});

test('sends the key as a header, never in the URL', async () => {
  const calls = stubFetch(answer([{ text: '{}' }]));
  await loadService().callGeminiAPI('review this');

  assert.equal(calls[0].init.headers['x-goog-api-key'], KEY);
  assert.ok(!calls[0].url.includes(KEY), 'the key is in the URL');
  assert.ok(!calls[0].url.includes('key='), 'the URL carries a key parameter');
});

test('leaves out the sampling settings current models have deprecated', async () => {
  const calls = stubFetch(answer([{ text: '{}' }]));
  await loadService().callGeminiAPI('review this');

  const config = calls[0].body.generationConfig;
  for (const retired of ['temperature', 'topK', 'topP']) {
    assert.ok(!(retired in config), `${retired} is still being sent`);
  }
  assert.equal(config.responseMimeType, 'application/json');
});

test('asks the model to think only a little, unless told otherwise, and can leave the setting out', async () => {
  const sent = async (env) => {
    const calls = stubFetch(answer([{ text: '{}' }]));
    await loadService(env).callGeminiAPI('review this');
    return calls[0].body.generationConfig;
  };
  assert.deepEqual((await sent()).thinkingConfig, { thinkingLevel: 'LOW' });
  assert.deepEqual((await sent({ GEMINI_THINKING_LEVEL: ' High ' })).thinkingConfig, { thinkingLevel: 'HIGH' });
  // What is not a level is not passed on to be refused by the provider.
  assert.deepEqual((await sent({ GEMINI_THINKING_LEVEL: 'lots' })).thinkingConfig, { thinkingLevel: 'LOW' });
  // A model from before the setting existed refuses a request that has it.
  assert.ok(!('thinkingConfig' in (await sent({ GEMINI_THINKING_LEVEL: 'off' }))));
});

test('asks for a review short enough to arrive: a limited number of issues', () => {
  const prompt = loadService().buildAnalysisPrompt('let a = 1;', 'javascript', {});
  assert.match(prompt, /List at most \d+ issues/);
});

test('a provider that never answers is given up on, and the error is the kind the page is told is slow', async () => {
  global.fetch = async (url, init) => {
    assert.ok(init.signal, 'the request can be given up on');
    throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
  };
  await assert.rejects(loadService().callGeminiAPI('review this'), { name: 'TimeoutError' });
});

test('returns the answer and skips the model thinking out loud', async () => {
  stubFetch(answer([{ text: 'weighing it up', thought: true }, { text: '{"overall' }, { text: '_score":90}' }]));
  const text = await loadService().callGeminiAPI('review this');
  assert.equal(text, '{"overall_score":90}');
});

test("reports Google's reason when the request is refused", async () => {
  stubFetch({
    ok: false,
    statusText: 'Not Found',
    json: async () => ({ error: { message: 'models/gemini-old is not found' } }),
  });
  await assert.rejects(
    loadService().callGeminiAPI('review this'),
    /Gemini API error: models\/gemini-old is not found/
  );
});

test('a refusal for being out of allowance is told apart from any other', async () => {
  const refusal = (status) => ({ ok: false, status, statusText: 'No', json: async () => ({ error: { message: 'no' } }) });

  stubFetch(refusal(429));
  await assert.rejects(loadService().callGeminiAPI('review this'), { code: 'provider-busy' });
  stubFetch(refusal(404));
  await assert.rejects(loadService().callGeminiAPI('review this'), { code: 'provider' });
  // Google's own trouble is not a refusal of this request, and asking again may work.
  stubFetch(refusal(503));
  await assert.rejects(loadService().callGeminiAPI('review this'), { code: 'provider-down' });
  // A refusal that is not JSON is still a refusal, not a crash while reading it.
  stubFetch({ ok: false, status: 502, statusText: 'Bad Gateway', json: async () => JSON.parse('<html>') });
  await assert.rejects(loadService().callGeminiAPI('review this'), /Gemini API error: Bad Gateway/);
});

test('a review being made, or already made, is not asked for or counted a second time', async () => {
  const service = loadService();
  const reply = answer([{ text: JSON.stringify({ overall_score: 70, summary: 'fine', issues: [] }) }]);
  let waiting;
  const calls = [];
  global.fetch = (url) => {
    calls.push(String(url));
    return new Promise((resolve) => {
      waiting = () => resolve(reply);
    });
  };
  const asker = { userId: 'one-interview' };

  const first = service.analyzeCode('x = 1', 'python', asker);
  const second = service.analyzeCode('x = 1', 'python', asker);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.length, 1, 'the same review was asked for twice while the first was under way');
  waiting();
  assert.equal(await first, await second);

  assert.equal(await service.analyzeCode('x = 1', 'python', asker), await first);
  assert.equal(calls.length, 1, 'a review already made was asked for again');
  assert.equal(service.rateLimitTracker.get('one-interview').length, 1, 'only the review that was made is counted');

  // Different code is a different review.
  const other = service.analyzeCode('x = 2', 'python', asker);
  await new Promise((resolve) => setImmediate(resolve));
  waiting();
  await other;
  assert.equal(calls.length, 2);

  // And one that failed is not remembered as under way: asking again asks again.
  global.fetch = async () => ({ ok: false, status: 503, statusText: 'Down', json: async () => ({}) });
  await assert.rejects(service.analyzeCode('x = 3', 'python', asker), { code: 'provider-down' });
  assert.equal(service.underWay.size, 0);
  stubFetch(reply);
  assert.equal((await service.analyzeCode('x = 3', 'python', asker)).overall_score, 70);
});

test('a reply that is not a review is an error, not a review made up in its place', () => {
  const service = loadService();
  for (const reply of ['I could not review this.', '', '[]', '{"overall_score": 80', 'null']) {
    assert.throws(() => service.parseAIResponse(reply, 'x = 1', 'python'), { code: 'unreadable' }, reply);
  }
});

test('each part of a review is what the page will treat it as, whatever the model sent', () => {
  const review = loadService().parseAIResponse(
    '```json\n' +
      JSON.stringify({
        overall_score: 'high',
        summary: { text: 'fine' },
        issues: [
          { type: 'bugs', severity: 'high', line: 3, column: 4, message: 'off by one', suggestion: 'use <=', code_snippet: 'i < n' },
          { type: ['bugs'], severity: 5, line: 'three', message: { text: 'x' }, suggestion: null },
          'an issue that is only a sentence',
          null,
        ],
        positive_aspects: 'clear names',
        recommendations: ['add tests', { text: 'x' }, 7],
        complexity_analysis: { cyclomatic_complexity: 4, maintainability_index: 'good' },
      }) +
      '\n```',
    'a\nb',
    'python'
  );

  assert.equal(review.overall_score, 0);
  assert.equal(review.summary, 'No summary provided');
  assert.equal(review.issues.length, 2);
  assert.deepEqual(
    review.issues.map(({ type, severity, line, message, suggestion }) => ({ type, severity, line, message, suggestion })),
    [
      { type: 'bugs', severity: 'high', line: 3, message: 'off by one', suggestion: 'use <=' },
      { type: 'general', severity: 'medium', line: 1, message: 'No message provided', suggestion: 'No suggestion provided' },
    ]
  );
  assert.deepEqual(review.positive_aspects, []);
  assert.deepEqual(review.recommendations, ['add tests']);
  assert.equal(review.metadata.line_count, 2);
  assert.deepEqual(
    review.issues.map(({ column, code_snippet }) => [column, typeof code_snippet]),
    [[4, 'string'], [0, 'string']]
  );
  assert.equal(review.complexity_analysis.cyclomatic_complexity, 4);
  assert.equal(review.complexity_analysis.maintainability_index, 0);

  const scored = (overall_score) =>
    loadService().parseAIResponse(JSON.stringify({ overall_score, issues: [] }), 'a', 'python').overall_score;
  assert.deepEqual([scored(250), scored(-3), scored(64)], [100, 0, 64]);
});
