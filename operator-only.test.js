/**
 * What only whoever runs this may read: who is let through, and what
 * everybody else is told.
 *
 * Run with `npm run test:server`.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const express = require('express');
const { operatorOnly, usable, SHORTEST_TOKEN } = require('./operator-only');

const TOKEN = 'a-token-long-enough-to-be-one';

async function serving(t, token) {
  const app = express();
  app.get('/figures', operatorOnly(token), (req, res) => res.json({ rooms: 3 }));
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, resolve));
  t.after(() => server.close());
  const address = `http://localhost:${server.address().port}/figures`;
  return (authorization) => fetch(address, authorization === undefined ? {} : { headers: { authorization } });
}

test('with no token set there is nothing there, whatever is sent', async (t) => {
  for (const unset of [undefined, '', 'short', 'x'.repeat(SHORTEST_TOKEN - 1)]) {
    assert.equal(usable(unset), false);
    const ask = await serving(t, unset);
    for (const sent of [undefined, 'Bearer ', `Bearer ${unset}`, 'Bearer undefined', 'Bearer null', `Bearer ${TOKEN}`]) {
      const response = await ask(sent);
      assert.equal(response.status, 404, `${JSON.stringify(unset)} set, ${JSON.stringify(sent)} sent`);
      assert.ok(!(await response.text()).includes('rooms'));
    }
  }
});

test('with a token set, only the token is let through', async (t) => {
  const ask = await serving(t, TOKEN);

  const let_in = await ask(`Bearer ${TOKEN}`);
  assert.equal(let_in.status, 200);
  assert.deepEqual(await let_in.json(), { rooms: 3 });
  assert.equal(let_in.headers.get('cache-control'), 'no-store');
  assert.equal((await ask(`bearer ${TOKEN}`)).status, 200);

  for (const sent of [
    undefined,
    '',
    TOKEN,
    'Bearer',
    'Bearer ',
    `Basic ${TOKEN}`,
    `Bearer ${TOKEN.slice(0, -1)}`,
    `Bearer ${TOKEN}x`,
    `Bearer ${TOKEN.toUpperCase()}`,
    `Bearer ${TOKEN} and more`,
    `Bearer x ${TOKEN}`,
  ]) {
    const response = await ask(sent);
    assert.equal(response.status, 401, `${JSON.stringify(sent)} was let in`);
    assert.equal(response.headers.get('www-authenticate'), 'Bearer');
    const said = await response.text();
    assert.ok(!said.includes('rooms') && !said.includes(TOKEN));
  }
});
