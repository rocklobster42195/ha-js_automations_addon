const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { isValidScriptName, missingScriptMessage, resolveScript } = require('../js_automations/core/mcp-script-files');

test('isValidScriptName accepts plain js/ts names and libraries/ prefix', () => {
  for (const n of ['a.js', 'my script.ts', 'x-y_z.1.ts', 'libraries/helper.ts', 'libraries\\helper.js']) {
    assert.equal(isValidScriptName(n), true, n);
  }
});

test('isValidScriptName rejects traversal, nested paths, other extensions and typings', () => {
  for (const n of [
    '../a.js',
    'sub/a.js',
    'libraries/sub/a.ts',
    '..\\a.js',
    '/etc/passwd.js',
    'a.json',
    'a',
    '.js',
    'ha-api.d.ts',
    'a.js\n',
    '',
  ]) {
    assert.equal(isValidScriptName(n), false, JSON.stringify(n));
  }
});

test('missingScriptMessage explains an invalid name but keeps the fallback for a valid one', () => {
  assert.equal(missingScriptMessage('a.js', 'Script not found'), 'Script not found');
  assert.match(missingScriptMessage('../a.js', 'Script not found'), /Invalid file name "\.\.\/a\.js"/);
});

test('resolveScript finds scripts first, libraries by prefix, and nothing for bad names', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'jsa-resolve-'));
  try {
    const scriptsDir = path.join(root, 'scripts');
    const librariesDir = path.join(scriptsDir, 'libraries');
    mkdirSync(librariesDir, { recursive: true });
    writeFileSync(path.join(scriptsDir, 'a.ts'), '1');
    writeFileSync(path.join(scriptsDir, 'both.ts'), '1');
    writeFileSync(path.join(librariesDir, 'both.ts'), '2');
    writeFileSync(path.join(librariesDir, 'lib.ts'), '3');
    const dirs = { scriptsDir, librariesDir };

    assert.deepEqual(resolveScript(dirs, 'a.ts'), { fullPath: path.join(scriptsDir, 'a.ts'), isLibrary: false });
    assert.deepEqual(resolveScript(dirs, 'both.ts'), { fullPath: path.join(scriptsDir, 'both.ts'), isLibrary: false });
    assert.deepEqual(resolveScript(dirs, 'libraries/both.ts'), {
      fullPath: path.join(librariesDir, 'both.ts'),
      isLibrary: true,
    });
    assert.deepEqual(resolveScript(dirs, 'lib.ts'), { fullPath: path.join(librariesDir, 'lib.ts'), isLibrary: true });
    assert.equal(resolveScript(dirs, 'missing.ts'), null);
    assert.equal(resolveScript(dirs, '../scripts/a.ts'), null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
