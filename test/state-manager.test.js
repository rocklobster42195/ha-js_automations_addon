const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const StateManager = require('../js_automations/core/state-manager');

const tmp = () => mkdtempSync(path.join(tmpdir(), 'jsa-state-'));

test('enabled scripts persist across instances', () => {
  const dir = tmp();
  try {
    const a = new StateManager(dir);
    assert.deepEqual(a.getEnabledScripts(), []);
    a.saveScriptStarted('a.js');
    a.saveScriptStarted('a.js');
    a.saveScriptStarted('b.ts');
    assert.deepEqual(a.getEnabledScripts(), ['a.js', 'b.ts'], 'no duplicates');
    a.saveScriptStopped('a.js');
    assert.deepEqual(new StateManager(dir).getEnabledScripts(), ['b.ts']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a corrupt state.json starts fresh instead of throwing', () => {
  const dir = tmp();
  try {
    writeFileSync(path.join(dir, 'state.json'), '{not json');
    const origErr = console.error;
    console.error = () => {};
    try {
      assert.deepEqual(new StateManager(dir).getEnabledScripts(), []);
    } finally {
      console.error = origErr;
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('no state file is created until something is saved', () => {
  const dir = tmp();
  try {
    new StateManager(dir);
    assert.equal(existsSync(path.join(dir, 'state.json')), false);
    const s = new StateManager(dir);
    s.saveScriptStarted('x.js');
    assert.deepEqual(JSON.parse(readFileSync(path.join(dir, 'state.json'), 'utf8')), { enabledScripts: ['x.js'] });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('entity registry: live states and script mapping', () => {
  const dir = tmp();
  try {
    const s = new StateManager(dir);
    s.set('switch.a', 'on');
    assert.equal(s.get('switch.a'), 'on');
    s.registerEntity('switch.a', '/s/one.js');
    s.registerEntity('sensor.b', '/s/one.js');
    s.registerEntity('sensor.c', '/s/two.js');
    assert.equal(s.getScriptNameForEntity('switch.a'), '/s/one.js');
    s.unregisterEntity('switch.a');
    assert.equal(s.get('switch.a'), undefined);
    assert.equal(s.getScriptNameForEntity('switch.a'), undefined);
    s.unregisterScript('/s/one.js');
    assert.equal(s.getScriptNameForEntity('sensor.b'), undefined);
    assert.equal(s.getScriptNameForEntity('sensor.c'), '/s/two.js', 'other scripts keep their entities');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
