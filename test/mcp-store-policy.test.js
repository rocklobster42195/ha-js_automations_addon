const test = require('node:test');
const assert = require('node:assert');
const { STORE_POLICY, emptyStoreAnswer } = require('../js_automations/core/mcp-store-policy');

test('emptyStoreAnswer', async (t) => {
  await t.test('filter miss on a non-empty store: no policy lecture', () => {
    const a = emptyStoreAnswer(true, true);
    assert.match(a, /^No matching store entries\./);
    assert.match(a, /Check the key or search text/);
    assert.ok(!a.includes(STORE_POLICY));
  });
  await t.test('empty store or unfiltered call: teaches the policy', () => {
    for (const [filtered, has] of [
      [false, false],
      [true, false],
      [false, true],
    ]) {
      assert.ok(emptyStoreAnswer(filtered, has).includes(STORE_POLICY));
    }
  });
  await t.test('policy states both sides: assistants cannot write, users fill in by hand', () => {
    assert.match(STORE_POLICY, /cannot create or change store entries/);
    assert.match(STORE_POLICY, /Store Explorer/);
    assert.match(STORE_POLICY, /must not assume the key exists before its first start/);
  });
});
