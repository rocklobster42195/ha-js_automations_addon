const { test } = require('node:test');
const assert = require('node:assert/strict');
const CapabilityAnalyzer = require('../js_automations/core/capability-analyzer');

const detect = (src) => CapabilityAnalyzer.analyze(src).detected;

test('analyze detects each capability', async (t) => {
  await t.test('network: fetch, ha.http, wrapped packages', () => {
    assert.deepEqual(detect("await fetch('x')"), ['network']);
    assert.deepEqual(detect('ha.http.get(url)'), ['network']);
    assert.deepEqual(detect("const u = require('node-unifi')"), ['network']);
    assert.deepEqual(detect('await ha.frontend.cacheAsset(url)'), ['network']);
  });
  await t.test('webhook and mqtt', () => {
    assert.deepEqual(detect("ha.onWebhook('x', () => {})"), ['webhook']);
    assert.deepEqual(detect("ha.mqtt.publish('t', 'v')"), ['mqtt']);
    assert.deepEqual(detect("ha.mqtt.subscribe('t', cb)"), ['mqtt']);
  });
  await t.test('exec', () => {
    assert.deepEqual(detect("require('child_process')"), ['exec']);
    assert.deepEqual(detect("execSync('ls')"), ['exec']);
  });
  await t.test('plain script has no capabilities', () => {
    assert.deepEqual(detect("ha.log('hi'); ha.update('x', 1)"), []);
  });
  await t.test('word boundary: myfetch( and ha.httpx are not network', () => {
    assert.deepEqual(detect('myfetch(1)'), []);
    assert.deepEqual(detect('ha.httpx.get()'), []);
  });
});

test('fs: write implies read, so only one token is reported', () => {
  assert.deepEqual(detect("ha.fs.read('a')"), ['fs:read']);
  assert.deepEqual(detect("ha.fs.write('a', 'b')"), ['fs:write']);
  assert.deepEqual(detect("ha.fs.read('a'); ha.fs.delete('b')"), ['fs:write']);
});

test('comments and the leading JSDoc header are ignored', () => {
  const src = '/**\n * @name x\n * @description uses fetch( and ha.fs.write(\n */\n// fetch(1)\nha.log(1)';
  assert.deepEqual(detect(src), []);
});

test('// inside a string (URL) does not hide the rest of the line', () => {
  assert.deepEqual(detect("const u = 'http://x'; ha.fs.write('a', 'b');"), ['fs:write']);
  assert.deepEqual(detect('const u = `http://x/${id}`; execSync(u);'), ['exec']);
  assert.deepEqual(detect("ha.log('a'); // execSync('x')"), [], 'a real trailing comment is still removed');
});

test('multiple capabilities keep a stable order', () => {
  assert.deepEqual(detect("fetch(1); ha.mqtt.publish('a','b'); ha.fs.write('a','b'); execSync('x')"), [
    'network',
    'mqtt',
    'fs:write',
    'exec',
  ]);
});

test('diff', async (t) => {
  await t.test('undeclared and unused', () => {
    assert.deepEqual(CapabilityAnalyzer.diff(['network'], ['network', 'exec']), { undeclared: ['exec'], unused: [] });
    assert.deepEqual(CapabilityAnalyzer.diff(['network', 'exec'], ['network']), { undeclared: [], unused: ['exec'] });
  });
  await t.test("'fs' alias expands to read and write", () => {
    assert.deepEqual(CapabilityAnalyzer.diff(['fs'], ['fs:write']), { undeclared: [], unused: ['fs:read'] });
    assert.deepEqual(CapabilityAnalyzer.diff(['fs'], ['fs:read', 'fs:write']), { undeclared: [], unused: [] });
  });
  await t.test('duplicates in declared do not produce duplicate output', () => {
    assert.deepEqual(CapabilityAnalyzer.diff(['network', 'network'], []), { undeclared: [], unused: ['network'] });
  });
});
