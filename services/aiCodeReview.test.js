/**
 * What the review service actually sends to Gemini.
 *
 * Run with `npm run test:services`. No key and no network: `fetch` is replaced, so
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
