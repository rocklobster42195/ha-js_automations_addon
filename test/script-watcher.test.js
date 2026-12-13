const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ScriptWatcher = require('../js_automations/core/script-watcher.js');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function setup(t, { mqttConnected = true, compiles = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsa-watcher-'));
  fs.mkdirSync(path.join(dir, 'libraries'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const calls = [];
  const note = (...c) => calls.push(c);
  const published = [];
  const logs = [];
  const workerManager = {
    scriptsDir: dir,
    workers: new Map(),
    emit: (_e, data) => logs.push(data),
    stopScript: (file) => note('stop', file),
    startScript: (file) => note('start', file),
    removeScriptEntities: async (file) => note('removeEntities', file),
    setProtectedEntities: (file, ids) => note('protect', file, ids),
    registerEntity: (file, id) => note('register', file, id),
  };
  const watcher = new ScriptWatcher(
    workerManager,
    {
      unregisterScript: (p) => note('unregister', path.basename(p)),
      registerEntity: (id) => note('stateEntity', id),
      set: (id, value) => note('state', id, value),
    },
    {
      isConnected: mqttConnected,
      publish: (topic, payload) => published.push([topic, payload]),
      publishEntityState: (_config, state) => note('publishState', state),
    },
    { getHAMetadata: async () => ({ areas: [{ area_id: 'kitchen', name: 'Kitchen' }] }) },
    { transpile: async () => compiles, cleanup: (p) => note('tsCleanup', path.basename(p)) },
    { compile: async () => compiles, cleanup: (p) => note('blocksCleanup', path.basename(p)) },
    {
      resolveId: (name) => (name === 'Kitchen' ? 'kitchen' : undefined),
      checkDeviceCleanup: async (slug) => note('deviceCleanup', slug),
      warnIconConflict: () => {},
      onTypingsNeeded: () => note('typings'),
    }
  );
  const write = (file, header = '', body = "ha.log('x');") => {
    const full = path.join(dir, file);
    fs.writeFileSync(full, `/**\n${header} */\n${body}\n`);
    return full;
  };
  const did = (name) => calls.filter((c) => c[0] === name);
  return { dir, watcher, workerManager, calls, did, published, logs, write };
}

test('a deleted script is stopped and everything it created is removed', async (t) => {
  const s = setup(t);
  await s.watcher.processScript(path.join(s.dir, 'gone.ts'));
  assert.deepEqual(s.did('stop'), [['stop', 'gone.ts']]);
  assert.deepEqual(s.did('removeEntities'), [['removeEntities', 'gone.ts']]);
  assert.deepEqual(s.did('unregister'), [['unregister', 'gone.ts']]);
  assert.deepEqual(s.did('tsCleanup'), [['tsCleanup', 'gone.ts']]);
  assert.equal(s.did('typings').length, 1);
});

test('a script that does not compile changes nothing in Home Assistant', async (t) => {
  const s = setup(t, { compiles: false });
  await s.watcher.processScript(s.write('broken.ts', ' * @expose switch\n'));
  assert.deepEqual(s.calls, []);
  assert.deepEqual(s.published, []);
});

test('@expose switch: discovery, state and protection; running means ON', async (t) => {
  const s = setup(t);
  const file = s.write('Living Room.js', ' * @name Living\n * @expose switch\n * @area Kitchen\n');
  s.workerManager.workers.set('Living Room.js', {});
  await s.watcher.processScript(file);

  const [topic, payload] = s.published.find(([t2, p]) => p !== '');
  assert.equal(topic, 'homeassistant/switch/jsa_switch_living_room/config');
  assert.equal(payload.command_topic, 'jsa/switch/living_room/set');
  assert.equal(payload.device.name, 'Living');
  assert.equal(payload.device.suggested_area, 'Kitchen');
  assert.deepEqual(s.did('publishState'), [['publishState', 'ON']]);
  assert.deepEqual(s.did('register'), [['register', 'Living Room.js', 'switch.jsa_living_room']]);
  assert.deepEqual(s.did('protect'), [['protect', 'Living Room.js', ['switch.jsa_living_room']]]);
});

test('changing a switch into a button clears the old discovery topic', async (t) => {
  const s = setup(t);
  await s.watcher.processScript(s.write('mode.js', ' * @expose button\n'));
  assert.ok(s.published.some(([topic, p]) => topic === 'homeassistant/switch/jsa_switch_mode/config' && p === ''));
  assert.ok(s.published.some(([topic, p]) => topic === 'homeassistant/button/jsa_button_mode/config' && p !== ''));
});

test('without @expose both discovery topics are cleared and the device is checked', async (t) => {
  const s = setup(t);
  await s.watcher.processScript(s.write('plain.js', ' * @name Plain\n'));
  const cleared = s.published.filter(([, p]) => p === '').map(([topic]) => topic);
  assert.ok(cleared.includes('homeassistant/switch/jsa_switch_plain/config'));
  assert.ok(cleared.includes('homeassistant/button/jsa_button_plain/config'));
  assert.ok(!s.published.some(([, p]) => p !== ''));
  assert.deepEqual(s.did('deviceCleanup'), [['deviceCleanup', 'plain']]);
  assert.deepEqual(s.did('protect'), [['protect', 'plain.js', []]]);
});

test('without MQTT an @expose script only gets a warning', async (t) => {
  const s = setup(t, { mqttConnected: false });
  await s.watcher.processScript(s.write('door.js', ' * @expose switch\n'));
  assert.deepEqual(s.published, []);
  assert.ok(s.logs.some((l) => l.level === 'warn' && l.message.includes('MQTT is not connected')));
});

test('a changed library restarts exactly the running scripts that include it', async (t) => {
  const s = setup(t);
  s.write('uses_plain.js', ' * @include helpers\n');
  s.write('uses_ext.js', ' * @include helpers.js\n');
  s.write('other.js', ' * @include something_else\n');
  s.write('stopped.js', ' * @include helpers\n');
  for (const running of ['uses_plain.js', 'uses_ext.js', 'other.js']) s.workerManager.workers.set(running, {});
  const library = s.write(path.join('libraries', 'helpers.js'));

  await s.watcher.processScript(library);
  assert.deepEqual(
    s.did('start').map((c) => c[1]),
    ['uses_plain.js', 'uses_ext.js']
  );
  assert.deepEqual(s.published, [], 'a library has no entity of its own');
});

test('nothing happens while the watcher is paused (bulk restore)', async (t) => {
  const s = setup(t);
  s.watcher.setPaused(true);
  await s.watcher.processScript(path.join(s.dir, 'gone.js'));
  assert.deepEqual(s.calls, []);
});

test('start() reacts to file changes once, also in libraries/, and ignores other files', async (t) => {
  const s = setup(t);
  const seen = [];
  s.watcher.processScript = async (p) => seen.push(path.relative(s.dir, p).split(path.sep).join('/'));
  // the watcher has no stop(): collect its handles so the test process can end
  const watch = fs.watch;
  const handles = [];
  t.mock.method(fs, 'watch', (...args) => handles[handles.push(watch(...args)) - 1]);
  t.after(() => handles.forEach((h) => h.close()));
  s.watcher.start();
  await wait(100);
  for (let i = 0; i < 3; i++) s.write('burst.js');
  s.write(path.join('libraries', 'lib.ts'));
  fs.writeFileSync(path.join(s.dir, 'notes.txt'), 'x');
  await wait(1200);
  assert.deepEqual([...seen].sort(), ['burst.js', 'libraries/lib.ts']);
});
