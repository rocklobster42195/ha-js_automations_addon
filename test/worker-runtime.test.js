// Runs real scripts in real worker threads: WorkerManager + worker-wrapper against a fake Home Assistant.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const workerManager = require('../js_automations/core/worker-manager.js');
const StoreManager = require('../js_automations/core/store-manager.js');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsa-runtime-'));
const scriptsDir = path.join(dir, 'scripts');
const storageDir = path.join(scriptsDir, '.storage');
fs.mkdirSync(storageDir, { recursive: true });

const calls = [];
const haConnector = {
  isReady: true,
  states: { 'light.desk': { entity_id: 'light.desk', state: 'off', attributes: { brightness: 0 } } },
  callService: async (domain, service, data, returnResponse) => {
    calls.push([domain, service, data, returnResponse]);
    if (service === 'broken') throw new Error('Entity not found');
    return returnResponse ? { response: { items: 2 } } : undefined;
  },
  subscribeToEvents: () => {},
  fireEvent: async () => {},
  updateState: async () => {},
};

workerManager.setStorageDir(storageDir);
workerManager.setScriptsDir(scriptsDir);
workerManager.haConnector = haConnector; // not setConnector(): that schedules registry syncs a test does not need
const store = new StoreManager(storageDir);
workerManager.setStore(store);

const logs = [];
const events = [];
workerManager.on('log', (l) => logs.push(l));
for (const name of ['script_exit', 'create_entity', 'update_entity_state']) {
  workerManager.on(name, (data) => events.push({ name, data }));
}

after(async () => {
  for (const name of [...workerManager.workers.keys()]) await workerManager.workers.get(name)?.terminate();
  fs.rmSync(dir, { recursive: true, force: true });
  // The WorkerManager singleton keeps timers alive that the test process has no use for.
  setImmediate(() => process.exit(0));
});

const script = (file, code, header = '') => {
  const full = path.join(scriptsDir, file);
  fs.writeFileSync(full, `/**\n * @name ${file.replace('.js', '')}\n${header} */\n${code}\n`);
  return full;
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (condition, what, ms = 8000) => {
  for (let i = 0; i < ms / 20; i++) {
    const found = condition();
    if (found) return found;
    await wait(20);
  }
  throw new Error(
    `timed out waiting for ${what}\n${logs
      .slice(-8)
      .map((l) => `${l.source}: ${l.message}`)
      .join('\n')}`
  );
};
const messagesOf = (source) => logs.filter((l) => l.source === source).map((l) => l.message);
const logged = (source, text) =>
  until(() => messagesOf(source).some((m) => m.includes(text)), `"${text}" from ${source}`);
const exitOf = (file) =>
  until(() => events.find((e) => e.name === 'script_exit' && e.data.filename === file), `exit of ${file}`);
const stop = async (file) => {
  const before = events.filter((e) => e.name === 'script_exit' && e.data.filename === file).length;
  workerManager.stopScript(file);
  await until(
    () => events.filter((e) => e.name === 'script_exit' && e.data.filename === file).length > before,
    `stop of ${file}`
  );
};

test('a script starts with the current states and its header', async () => {
  workerManager.startScript(
    script(
      'start.js',
      "ha.log(`${ha.getHeader('name')}:${ha.getStateValue('light.desk')}`); setInterval(() => {}, 1000);"
    )
  );
  await logged('start', 'start:false');
  assert.ok(workerManager.workers.has('start.js'));
  await stop('start.js');
  assert.equal(workerManager.workers.has('start.js'), false);
  assert.equal((await exitOf('start.js')).data.type, 'success');
});

test('ha.on gets matching state changes only, and the state cache follows', async () => {
  workerManager.startScript(
    script(
      'on.js',
      `ha.on('light.*', (e) => ha.log('changed ' + e.entity_id + ' ' + e.old_state + '>' + e.state + ' cache=' + ha.states[e.entity_id]?.state));
ha.log('ready');`
    )
  );
  await logged('on', 'ready');
  await until(() => workerManager.subscriptions.get('on.js')?.length, 'the subscription');
  workerManager.dispatchStateChange('switch.other', { state: 'on' }, { state: 'off' });
  workerManager.dispatchStateChange('light.desk', { state: 'on' }, { state: 'off' });
  await logged('on', 'changed light.desk');
  const changes = messagesOf('on').filter((m) => m.startsWith('changed'));
  assert.equal(changes.length, 1);
  assert.match(changes[0], /off>on/);
  await stop('on.js');
});

test('a callback that throws is logged and the script keeps running', async () => {
  workerManager.startScript(
    script(
      'throwing.js',
      `ha.on('light.desk', (e) => { if (e.state === 'on') throw new Error('boom in callback'); ha.log('still here'); });
ha.log('ready');`
    )
  );
  await logged('throwing', 'ready');
  await until(() => workerManager.subscriptions.get('throwing.js')?.length, 'the subscription');
  workerManager.dispatchStateChange('light.desk', { state: 'on' }, { state: 'off' });
  await logged('throwing', 'boom in callback');
  workerManager.dispatchStateChange('light.desk', { state: 'off' }, { state: 'on' });
  await logged('throwing', 'still here');
  assert.ok(workerManager.workers.has('throwing.js'));
  await stop('throwing.js');
});

test('ha.call reaches Home Assistant, returns responses and errors', async () => {
  calls.length = 0;
  workerManager.startScript(
    script(
      'call.js',
      `(async () => {
  await ha.call('light.turn_on', { entity_id: 'light.desk' });
  const r = await ha.call('todo.get_items', { entity_id: 'todo.a' }, { returnResponse: true });
  ha.log('response ' + JSON.stringify(r));
  try { await ha.call('light.broken', {}); } catch (e) { ha.log('caught ' + e.message); }
})();
setInterval(() => {}, 1000);`
    )
  );
  await logged('call', 'response');
  await until(() => calls.length >= 3, 'three service calls');
  assert.deepEqual(calls[0].slice(0, 3), ['light', 'turn_on', { entity_id: 'light.desk' }]);
  assert.equal(calls[1][3], true);
  assert.match(messagesOf('call').join('\n'), /"items":2/);
  await stop('call.js');
});

test('ha.register and ha.update are handed to the entity manager', async () => {
  workerManager.startScript(
    script(
      'entity.js',
      `ha.register('sensor.runtime_test', { name: 'Runtime Test' });
ha.update('sensor.runtime_test', 42, { unit: 'x' });
setInterval(() => {}, 1000);`
    )
  );
  const created = await until(() => events.find((e) => e.name === 'create_entity'), 'create_entity');
  assert.equal(created.data.filename, 'entity.js');
  assert.equal(created.data.entityId, 'sensor.runtime_test');
  const updated = await until(
    () => events.find((e) => e.name === 'update_entity_state' && e.data.state === '42'),
    'update_entity_state'
  );
  assert.equal(updated.data.attributes.unit_of_measurement, 'x', '"unit" is accepted as an alias');
  await stop('entity.js');
});

test('a secret written by one script is invisible to another', async () => {
  workerManager.startScript(
    script('owner.js', "ha.store.set('api_key', 's3cret', true); ha.log('written'); setInterval(() => {}, 1000);")
  );
  await logged('owner', 'written');
  await until(() => store.data.api_key, 'the store entry');
  assert.equal(store.data.api_key.isSecret, true);
  workerManager.startScript(
    script('stranger.js', "ha.log('sees ' + String(ha.store.get('api_key'))); setInterval(() => {}, 1000);")
  );
  await logged('stranger', 'sees undefined');
  await stop('owner.js');
  await stop('stranger.js');
});

test('ha.persistent survives a stop, and ha.onStop runs', async () => {
  const code = `const state = ha.persistent('runtime_counter', { n: 0 });
state.n += 1;
ha.log('n=' + state.n);
ha.onStop(() => ha.log('bye'));
setInterval(() => {}, 1000);`;
  const file = script('persist.js', code);
  workerManager.startScript(file);
  await logged('persist', 'n=1');
  await stop('persist.js');
  await logged('persist', 'bye');
  workerManager.startScript(file);
  await logged('persist', 'n=2');
  await stop('persist.js');
});

test('a crashing script ends in the error state with a logged reason', async () => {
  workerManager.startScript(script('crash.js', "throw new Error('intentional crash');"));
  const exit = await exitOf('crash.js');
  assert.equal(exit.data.type, 'error');
  assert.equal(workerManager.lastExitState.get('crash.js'), 'error');
  assert.ok(logs.some((l) => l.message.includes('intentional crash')));
  workerManager.clearErrorState('crash.js');
  assert.equal(workerManager.lastExitState.has('crash.js'), false);
});

test('a script stuck in a loop is killed when it is stopped', async () => {
  workerManager.startScript(script('stuck.js', "ha.log('spinning'); setTimeout(() => { while (true) {} }, 50);"));
  await logged('stuck', 'spinning');
  await wait(200);
  await stop('stuck.js');
  assert.ok(logs.some((l) => l.message.includes('did not stop gracefully')));
  assert.equal(workerManager.workers.has('stuck.js'), false);
});

test('a restart replaces the old worker instead of running both', async () => {
  const file = script('again.js', "ha.on('light.desk', (e) => ha.log('seen ' + e.state)); ha.log('up'); ");
  workerManager.startScript(file);
  await logged('again', 'up');
  const first = workerManager.workers.get('again.js');
  let firstExited = false;
  first.once('exit', () => (firstExited = true));
  workerManager.startScript(file);
  await until(() => firstExited, 'the first worker to end');
  await until(() => messagesOf('again').filter((m) => m === 'up').length === 2, 'the second start');
  await until(() => workerManager.subscriptions.get('again.js')?.length === 1, 'one subscription');
  workerManager.dispatchStateChange('light.desk', { state: 'on' }, { state: 'off' });
  await logged('again', 'seen on');
  await wait(200);
  assert.equal(messagesOf('again').filter((m) => m === 'seen on').length, 1);
  await stop('again.js');
});

test('too many starts in a short time are refused', async () => {
  const file = script('loop.js', "ha.log('run');");
  const results = [];
  for (let i = 0; i < 7; i++) results.push(workerManager.startScript(file));
  assert.equal(results.filter(Boolean).length, 5, 'five starts are allowed');
  assert.equal(workerManager.isRestartBlocked('loop.js'), true);
  assert.equal(workerManager.lastExitState.get('loop.js'), 'error');
  assert.ok(logs.some((l) => l.message.includes('excessive restart rate')));
});
