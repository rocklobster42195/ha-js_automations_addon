const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');

// config.ts reads JSA_SCRIPTS_DIR when first loaded, and settings-manager is a singleton: every test file
// runs in its own process, so pointing it at a temp dir here is isolated from the real settings.json.
const scriptsDir = mkdtempSync(path.join(tmpdir(), 'jsa-settings-'));
process.env.JSA_SCRIPTS_DIR = scriptsDir;
const storage = path.join(scriptsDir, '.storage');
const file = path.join(storage, 'settings.json');
mkdirSync(storage, { recursive: true });
writeFileSync(
  file,
  JSON.stringify({
    general: { ui_language: 'de' },
    versioning: { github_enabled: true, github_repo_url: 'https://example.invalid/r.git', github_token: 'tok' },
    obsolete_section: { x: 1 },
  })
);

const manager = require('../js_automations/core/settings-manager');
const schema = require('../js_automations/core/settings-schema');

test.after(() => {
  manager.save(); // clears any pending debounce timer so the process can exit
  rmSync(scriptsDir, { recursive: true, force: true });
});

test('existing values win over schema defaults, new schema keys are filled in', () => {
  const s = manager.getSettings();
  assert.equal(s.general.ui_language, 'de');
  for (const section of schema) {
    for (const item of section.items) {
      assert.ok(item.key in s[section.id], `${section.id}.${item.key} missing after load`);
    }
  }
});

test('unknown sections and keys are removed on load', () => {
  assert.equal(manager.getSettings().obsolete_section, undefined);
  const onDisk = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(onDisk.obsolete_section, undefined, 'init writes the cleaned file back');
});

test('legacy versioning github_* keys are carried over to git_*', () => {
  const v = manager.getSettings().versioning;
  assert.equal(v.git_enabled, true);
  assert.equal(v.git_repo_url, 'https://example.invalid/r.git');
  assert.equal(v.git_token, 'tok');
  assert.equal('github_token' in v, false, 'old keys are dropped once migrated');
});

test('updateSettings merges partially, drops invalid keys, emits settings_updated and debounces the save', () => {
  const emitted = [];
  manager.on('settings_updated', (s) => emitted.push(s));
  const before = JSON.parse(readFileSync(file, 'utf8'));
  const result = manager.updateSettings({ general: { ui_language: 'en', not_in_schema: 1 }, ghost: { a: 1 } });
  assert.equal(result.general.ui_language, 'en');
  assert.equal('not_in_schema' in result.general, false);
  assert.equal(result.ghost, undefined);
  assert.equal(emitted.length, 1);
  assert.deepEqual(
    JSON.parse(readFileSync(file, 'utf8')).general.ui_language,
    before.general.ui_language,
    'not written yet'
  );
  manager.save();
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).general.ui_language, 'en');
});

test('arrays are replaced, not merged', () => {
  const section = schema.find((s) => s.items.some((i) => Array.isArray(i.default)));
  if (!section) return;
  const item = section.items.find((i) => Array.isArray(i.default));
  manager.updateSettings({ [section.id]: { [item.key]: ['only-this'] } });
  assert.deepEqual(manager.getSettings()[section.id][item.key], ['only-this']);
});

test('getSecretPaths lists exactly the password fields', () => {
  const expected = schema.flatMap((s) => s.items.filter((i) => i.mode === 'password').map((i) => [s.id, i.key]));
  assert.deepEqual(manager.getSecretPaths(), expected);
  assert.ok(expected.length > 0);
});

test('settings.json is created from the schema when it does not exist', () => {
  rmSync(file);
  manager.init();
  assert.ok(existsSync(file));
  const s = manager.getSettings();
  assert.equal(
    s.general.ui_language,
    schema.find((x) => x.id === 'general').items.find((i) => i.key === 'ui_language').default
  );
});

test('a corrupt settings.json falls back to defaults instead of crashing', () => {
  writeFileSync(file, '{broken');
  const err = console.error;
  console.error = () => {};
  try {
    manager.init();
  } finally {
    console.error = err;
  }
  assert.ok(manager.getSettings().general, 'defaults are in place');
});
