const test = require('node:test');
const assert = require('node:assert/strict');
const { addressKey, UNKNOWN } = require('./address-key');

test('an IPv4 address is counted as itself, however it is written', () => {
  assert.equal(addressKey('203.0.113.7'), '203.0.113.7');
  assert.equal(addressKey('::ffff:203.0.113.7'), '203.0.113.7');
  assert.equal(addressKey('::FFFF:203.0.113.7'), '203.0.113.7');
});

test('every IPv6 address in one /64 is counted as the same caller', () => {
  const one = addressKey('2001:db8:0:1::1');
  assert.equal(one, '2001:db8:0:1::/64');
  assert.equal(addressKey('2001:0db8:0000:0001:ffff:ffff:ffff:ffff'), one);
  assert.equal(addressKey('2001:DB8:0:1:a:b:c:d'), one);
  assert.equal(addressKey('2001:db8:0:1:a:b:c:d%eth0'), one);
});

test('a different /64 is a different caller', () => {
  assert.notEqual(addressKey('2001:db8:0:2::1'), addressKey('2001:db8:0:1::1'));
  assert.equal(addressKey('::1'), '0:0:0:0::/64');
  assert.equal(addressKey('fe80::1'), 'fe80:0:0:0::/64');
  assert.equal(addressKey('2001:db8::'), '2001:db8:0:0::/64');
  assert.equal(addressKey('64:ff9b::192.0.2.1'), '64:ff9b:0:0::/64');
});

test('what is not an address shares one allowance, and is never thrown on', () => {
  for (const odd of [undefined, null, '', 'not an address', '999.1.1.1', '1::2::3', 42, {}]) {
    assert.equal(addressKey(odd), UNKNOWN);
  }
});
