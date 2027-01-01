const { test } = require('node:test');
const assert = require('node:assert/strict');
const EntityManager = require('../js_automations/core/entity-manager');

// EntityManager's constructor starts a file watcher and wires up half the kernel; the methods under test only
// need their collaborators, so build the object without running it.
function make({ registry = [], devices = [], states = {} } = {}) {
  const em = Object.create(EntityManager.prototype);
  const removed = [];
  const published = [];
  const logs = [];
  const removedScripts = [];
  let readyReads = 0;

  em.haConnection = {
    // handleDynamicEntity re-reads isReady after the audit to start a polling loop; only the first read is true,
    // so no timers outlive the test.
    get isReady() {
      return readyReads++ === 0;
    },
    states,
    getEntityRegistry: async () => registry,
    getDeviceRegistry: async () => devices,
    getHAMetadata: async () => ({ areas: [], labels: [] }),
    removeEntity: async (id) => removed.push(id),
    deleteState: async () => {},
  };
  em.mqttManager = {
    isConnected: true,
    publish: (topic, payload) => published.push([topic, payload]),
    publishEntityState: () => {},
  };
  em.workerManager = {
    scriptsDir: '/nonexistent-scripts-dir',
    nativeEntities: new Map(),
    scriptEntityMap: new Map(),
    lastPublishedEntityState: new Map(),
    emit: (_event, data) => logs.push(data),
    registerEntity: () => {},
    saveRegistry: () => {},
    removeScriptEntities: async (file) => removedScripts.push(file),
  };
  em.stateManager = { registerEntity: () => {} };
  em.createExposedEntities = async () => {};
  return { em, removed, published, logs, removedScripts };
}

test('registering an entity never removes a different script’s entity that happens to sit at the name-slug id', async () => {
  const t = make({
    registry: [{ entity_id: 'sensor.temperature', unique_id: 'jsa_b_temperature', platform: 'mqtt' }],
  });
  await t.em.handleDynamicEntity({
    filename: 'a.ts',
    entityId: 'sensor.foo',
    config: { name: 'Temperature' },
  });
  assert.deepEqual(t.removed, [], 'script B’s sensor.temperature must survive');
});

test('registering still clears this script’s own stale name-slug entity', async () => {
  const t = make({
    registry: [{ entity_id: 'sensor.temperature', unique_id: 'jsa_a_legacy_temperature', platform: 'mqtt' }],
  });
  await t.em.handleDynamicEntity({
    filename: 'a.ts',
    entityId: 'sensor.foo',
    config: { name: 'Temperature' },
  });
  assert.deepEqual(t.removed, ['sensor.temperature']);
});

test('registering protects a live entity of the same script that sits at the name-slug id', async () => {
  const t = make({
    registry: [{ entity_id: 'sensor.temperature', unique_id: 'jsa_a_temperature', platform: 'mqtt' }],
  });
  t.em.workerManager.nativeEntities.set('sensor.temperature', {});
  await t.em.handleDynamicEntity({
    filename: 'a.ts',
    entityId: 'sensor.foo',
    config: { name: 'Temperature' },
  });
  assert.deepEqual(t.removed, []);
});

test('ghost purge only touches the legacy integration, not any entity with js_automations_ in its id', async () => {
  const t = make({
    registry: [
      { entity_id: 'sensor.js_automations_backup_status', unique_id: 'custom-1', platform: 'template' },
      { entity_id: 'sensor.js_automations_old', unique_id: 'js_automations_sensor_old', platform: 'js_automations' },
    ],
  });
  await t.em.cleanupOrphanedEntities(['demo']);
  assert.ok(!t.removed.includes('sensor.js_automations_backup_status'), 'foreign entity must survive');
  assert.ok(t.removed.includes('sensor.js_automations_old'), 'legacy integration entity is still purged');
});

test('orphan cleanup keeps entities of active scripts whose file names are not plain slugs', async () => {
  for (const [file, slug] of [
    ['my-script', 'myscript'],
    ['my script', 'my_script'],
    ['My_Script', 'my_script'],
  ]) {
    const t = make({
      registry: [{ entity_id: 'sensor.x', unique_id: `jsa_${slug}_x`, platform: 'mqtt', device_id: 'd1' }],
      devices: [{ id: 'd1', manufacturer: 'JS Automations', identifiers: [['mqtt', `jsa_script_${slug}`]] }],
    });
    await t.em.cleanupOrphanedEntities([file]);
    assert.deepEqual(t.removed, [], `script "${file}" is active, its entity must stay`);
  }
});

test('orphan cleanup still removes entities of scripts that no longer exist', async () => {
  const t = make({
    registry: [{ entity_id: 'sensor.x', unique_id: 'jsa_gone_x', platform: 'mqtt', device_id: 'd1' }],
    devices: [{ id: 'd1', manufacturer: 'JS Automations', identifiers: [['mqtt', 'jsa_script_gone']] }],
  });
  await t.em.cleanupOrphanedEntities(['other']);
  assert.deepEqual(t.removed, ['sensor.x']);
});

test('on MQTT connect the steps run in order, once each, and a failure is logged instead of rejecting', async () => {
  const calls = [];
  const t = make();
  const em = t.em;
  em.workerManager.getScripts = () => ['/s/a.ts', '/s/b.js'];
  em.startupAudit = async () => {
    await new Promise((r) => setTimeout(r, 20));
    calls.push('audit');
  };
  em.createSystemEntities = async () => calls.push('system');
  em.cleanupOrphanedEntities = async (active) => {
    calls.push(`cleanup:${active.join(',')}`);
    return true;
  };
  em.createExposedEntities = async () => calls.push('exposed');

  await em.onMqttConnected();
  assert.deepEqual(calls, ['audit', 'cleanup:a,b'], 'cleanup already creates system + exposed entities itself');

  // cleanup skipped (HA not ready): the exposed entities must still be created
  calls.length = 0;
  em.cleanupOrphanedEntities = async () => {
    calls.push('cleanup');
    return false;
  };
  await em.onMqttConnected();
  assert.deepEqual(calls, ['audit', 'cleanup', 'exposed']);

  // a failing step does not escape as an unhandled rejection
  em.startupAudit = async () => {
    throw new Error('boom');
  };
  await em.onMqttConnected();
  assert.ok(t.logs.some((l) => l.level === 'warn' && /boom/.test(l.message)));
});

test('cleanupOrphanedDevices copes with identifiers given as plain strings or incomplete pairs', async () => {
  const t = make({
    devices: [
      { id: 'd1', name: 'A', manufacturer: 'JS Automations', identifiers: ['jsa_script_a'] },
      { id: 'd2', name: 'B', manufacturer: 'JS Automations', identifiers: [['mqtt']] },
      { id: 'd3', name: 'C', manufacturer: 'JS Automations', identifiers: [['mqtt', 'jsa_script_c']] },
    ],
    registry: [],
  });
  await t.em.cleanupOrphanedDevices();
  assert.ok(
    t.logs.some((l) => /Device C will be auto-removed/.test(l.message)),
    'the well-formed device is still reported'
  );
});

test('registration still publishes the entity when the area lookup fails', async () => {
  const t = make();
  t.em.haConnection.getHAMetadata = async () => {
    throw new Error('websocket down');
  };
  await t.em.handleDynamicEntity({
    filename: 'a.ts',
    entityId: 'sensor.foo',
    config: { name: 'Foo', device: true, area: 'Kitchen' },
  });
  const configs = t.published.filter(([topic, payload]) => topic === 'homeassistant/sensor/foo/config' && payload);
  assert.equal(configs.length, 1, 'discovery config is published');
  assert.equal(configs[0][1].device.suggested_area, undefined, 'area hint is skipped, not guessed');
  assert.ok(t.em.workerManager.registerEntity, 'entity registration is not aborted');
});

test('after an MQTT (re)connect every running script is announced as online again', async () => {
  const t = make();
  const em = t.em;
  em.workerManager.workers = new Map([
    ['a.ts', {}],
    ['My Script.js', {}],
  ]);
  em.workerManager.getScripts = () => [];
  em.startupAudit = async () => {};
  em.cleanupOrphanedEntities = async () => true;
  await em.onMqttConnected();
  const status = t.published.filter(([topic]) => topic.startsWith('jsa/script/'));
  assert.deepEqual(status, [
    ['jsa/script/a/status', 'online'],
    ['jsa/script/my_script/status', 'online'],
  ]);
});

test('an entity id changed in Home Assistant is set back with a visible note', async () => {
  const t = make({
    registry: [{ entity_id: 'sensor.renamed_by_user', unique_id: 'jsa_a_foo', platform: 'mqtt' }],
  });
  await t.em.handleDynamicEntity({ filename: 'a.ts', entityId: 'sensor.foo', config: { name: 'Foo' } });
  assert.deepEqual(t.removed, ['sensor.renamed_by_user']);
  const note = t.logs.find((l) => l.level === 'info' && l.message.includes('sensor.renamed_by_user'));
  assert.ok(note, 'the user must be able to see why the id changed back');
  assert.match(note.message, /sensor\.foo/);
  assert.match(note.message, /in the script/);
});

test('removing another kind of leftover does not claim the id was changed', async () => {
  const t = make({
    registry: [{ entity_id: 'sensor.temperature', unique_id: 'jsa_a_legacy_temperature', platform: 'mqtt' }],
  });
  await t.em.handleDynamicEntity({ filename: 'a.ts', entityId: 'sensor.foo', config: { name: 'Temperature' } });
  assert.ok(!t.logs.some((l) => l.level === 'info' && l.message.includes('in the script')));
});

test('the startup audit says so when it sets the id of a ha.register entity back', async () => {
  const t = make({
    registry: [
      { entity_id: 'sensor.my_name', unique_id: 'jsa_a_foo', platform: 'mqtt' },
      { entity_id: 'switch.matter', unique_id: 'jsa_switch_matter', platform: 'mqtt' },
      { entity_id: 'binary_sensor.my_problem', unique_id: 'jsa_system_problem', platform: 'mqtt' },
    ],
  });
  t.em.workerManager.nativeEntities.set('sensor.foo', {
    unique_id: 'jsa_a_foo',
    default_entity_id: 'sensor.foo',
  });
  // an @expose switch: HA keeps its own id for it, so no claim that it was set back
  t.em.workerManager.nativeEntities.set('switch.jsa_matter', { unique_id: 'jsa_switch_matter' });
  t.em.workerManager.nativeEntities.set('binary_sensor.jsa_system_problem', {
    unique_id: 'jsa_system_problem',
    default_entity_id: 'binary_sensor.jsa_system_problem',
  });

  await t.em.startupAudit();

  const notes = t.logs.filter((l) => l.level === 'info' && l.message.includes('set back to'));
  assert.equal(notes.length, 1);
  assert.match(notes[0].message, /sensor\.my_name.*sensor\.foo/);
  assert.ok(!t.removed.includes('binary_sensor.my_problem'), 'a renamed system entity stays as the user named it');
});

// @expose switches announce no id of their own: Home Assistant derives it from the device name, and the
// "switch.jsa_<slug>" key JSA keeps internally is not an id anybody asked for.
const exposedSwitch = () => ({
  registry: [
    { entity_id: 'switch.matter_anlernen', unique_id: 'jsa_switch_matter', platform: 'mqtt' },
    { entity_id: 'switch.jsa_matter', unique_id: 'someone_elses', platform: 'other' },
  ],
});

test('the startup audit leaves an @expose switch and whatever sits at its internal key alone', async () => {
  const t = make(exposedSwitch());
  t.em.workerManager.nativeEntities.set('switch.jsa_matter', { unique_id: 'jsa_switch_matter' });
  await t.em.startupAudit();
  assert.deepEqual(t.removed, []);
});

test('the orphan cleanup does not remove an @expose switch of an existing script for its id', async () => {
  const t = make({
    registry: [{ ...exposedSwitch().registry[0], device_id: 'd1' }],
    devices: [{ id: 'd1', identifiers: [['mqtt', 'jsa_script_matter']] }],
  });
  t.em.workerManager.nativeEntities.set('switch.jsa_matter', { unique_id: 'jsa_switch_matter' });
  t.em.workerManager.scriptEntityMap.set('matter.js', new Set(['switch.jsa_matter']));
  await t.em.cleanupOrphanedEntities(['matter']);
  assert.deepEqual(t.removed, []);
});

// Registers sensor.foo of a.ts against a registry that fails the first `failures` times and reports what was done to it.
async function registerWithFailingRegistry({ failures, known = true, registry = [], states = {}, config = {} }) {
  const t = make({ states });
  let calls = 0;
  const deleted = [];
  const published = [];
  t.em.haConnection.getEntityRegistry = async () => {
    if (calls++ < failures) throw new Error('Entity registry not available: no answer within 5000 ms');
    return registry;
  };
  t.em.haConnection.deleteState = async (id) => deleted.push(id);
  t.em.mqttManager.publishEntityState = (_config, state) => published.push(state);
  if (known) t.em.workerManager.nativeEntities.set('sensor.foo', {});
  await t.em.handleDynamicEntity({ filename: 'a.ts', entityId: 'sensor.foo', config: { name: 'Foo', ...config } });
  const discovery = t.published.filter(([topic]) => topic === 'homeassistant/sensor/foo/config').map(([, p]) => p);
  return { calls, deleted, removed: t.removed, discovery, states: published };
}

test('a registration without an answer from Home Assistant keeps the entity and its value', async () => {
  const r = await registerWithFailingRegistry({ failures: Infinity, states: { 'sensor.foo': { state: '30' } } });
  assert.equal(r.calls, 2, 'asked once more before giving up');
  assert.deepEqual(r.deleted, [], 'the state is not deleted');
  assert.deepEqual(r.removed, []);
  assert.equal(r.discovery.length, 1, 'only the config is published');
  assert.ok(r.discovery[0], 'the discovery topic is not cleared');
  assert.deepEqual(r.states, [], 'the retained value is not overwritten');
});

test('the retry sees that the entity is already correct', async () => {
  const r = await registerWithFailingRegistry({
    failures: 1,
    registry: [{ entity_id: 'sensor.foo', unique_id: 'jsa_a_foo', platform: 'mqtt' }],
    states: { 'sensor.foo': { state: '30' } },
  });
  assert.equal(r.calls, 2);
  assert.deepEqual([r.deleted, r.states], [[], []]);
});

test('without an answer a new entity still gets its first state, and an explicit initial_state is published', async () => {
  const [fresh, explicit] = await Promise.all([
    registerWithFailingRegistry({ failures: Infinity, known: false }),
    registerWithFailingRegistry({ failures: Infinity, config: { initial_state: '5' } }),
  ]);
  assert.deepEqual(fresh.states, ['unknown']);
  assert.ok(fresh.discovery.every(Boolean), 'nothing is cleared');
  assert.deepEqual(explicit.states, ['5']);
});

test('with an answer a real orphaned state is still deleted', async () => {
  const r = await registerWithFailingRegistry({ failures: 0, states: { 'sensor.foo': { state: '30' } } });
  assert.deepEqual(r.deleted, ['sensor.foo']);
  assert.deepEqual(r.states, ['unknown']);
});

test('the orphan cleanup is skipped without an answer, and reports that it did not run', async () => {
  const t = make();
  t.em.workerManager.scriptEntityMap.set('gone.ts', new Set(['sensor.x']));
  t.em.haConnection.getEntityRegistry = async () => {
    throw new Error('Entity registry not available: no answer within 5000 ms');
  };
  assert.equal(await t.em.cleanupOrphanedEntities(['demo']), false);
  assert.deepEqual([t.removed, t.removedScripts], [[], []]);
  assert.ok(t.logs.some((l) => l.level === 'warn' && /cleanup skipped/.test(l.message)));
});
