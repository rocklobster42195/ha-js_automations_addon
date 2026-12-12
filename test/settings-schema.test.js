const { test } = require('node:test');
const assert = require('node:assert/strict');
const schema = require('../js_automations/core/settings-schema');
const en = require('../js_automations/locales/en/translation.json');
const de = require('../js_automations/locales/de/translation.json');

const items = schema.flatMap((section) => section.items.map((item) => ({ section: section.id, ...item })));
const where = (i) => `${i.section}.${i.key}`;
const lookup = (tree, dotted) =>
  dotted.split('.').reduce((node, part) => (node == null ? undefined : node[part]), tree);

test('section ids are unique and every section has label, icon and items', () => {
  const ids = schema.map((s) => s.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const s of schema) {
    assert.ok(s.label && s.icon && s.items.length > 0, s.id);
  }
});

test('keys are unique within a section', () => {
  for (const s of schema) {
    const keys = s.items.map((i) => i.key);
    assert.deepEqual(
      keys.filter((k, idx) => keys.indexOf(k) !== idx),
      [],
      `duplicate keys in ${s.id}`
    );
  }
});

test('select items have options and a default that is one of them', () => {
  for (const i of items.filter((x) => x.type === 'select')) {
    assert.ok(Array.isArray(i.options) && i.options.length > 0, where(i));
    if (i.default !== undefined) {
      assert.ok(
        i.options.some((o) => o.value === i.default),
        `${where(i)} default "${i.default}" is not an option`
      );
    }
  }
});

test('number items keep their default inside min/max', () => {
  for (const i of items.filter((x) => x.type === 'number' && typeof x.default === 'number')) {
    if (i.min !== undefined) assert.ok(i.default >= i.min, `${where(i)} below min`);
    if (i.max !== undefined) assert.ok(i.default <= i.max, `${where(i)} above max`);
  }
});

test('conditions point at an existing key of the same section', () => {
  for (const s of schema) {
    const keys = new Set(s.items.map((i) => i.key));
    for (const i of s.items.filter((x) => x.condition)) {
      assert.ok(keys.has(i.condition.key), `${s.id}.${i.key} depends on missing "${i.condition.key}"`);
      assert.notEqual(i.condition.key, i.key, `${s.id}.${i.key} depends on itself`);
    }
  }
});

test('password fields are text-like and have an empty default (never a shipped secret)', () => {
  const secrets = items.filter((i) => i.mode === 'password');
  assert.ok(secrets.length > 0);
  for (const i of secrets) {
    assert.ok(i.default === undefined || i.default === '' || i.default === null, `${where(i)} ships a default`);
  }
});

for (const [lang, tree] of [
  ['en', en],
  ['de', de],
]) {
  test(`every schema label/description/text/option resolves in the ${lang} translations`, () => {
    const refs = [];
    for (const s of schema) refs.push([s.id, s.label]);
    for (const i of items) {
      for (const field of ['label', 'description', 'text', 'buttonLabel']) {
        if (typeof i[field] === 'string' && i[field].startsWith('settings.')) refs.push([where(i), i[field]]);
      }
      for (const o of i.options || []) {
        if (typeof o.label === 'string' && o.label.startsWith('settings.')) refs.push([where(i), o.label]);
      }
    }
    const missing = refs.filter(([, key]) => typeof lookup(tree, key) !== 'string').map(([w, k]) => `${w} -> ${k}`);
    assert.deepEqual(missing, []);
  });
}
