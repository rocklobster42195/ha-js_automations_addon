const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  HEALTH_ENTITIES,
  UPDATE_ENTITY,
  discoveryOf,
  entityIdOf,
  fetchAddonUpdate,
  healthStates,
  updateState,
} = require('../js_automations/core/health-entities');
const EntityManager = require('../js_automations/core/entity-manager');

const healthy = {
  running: ['b.ts', 'a.ts'],
  failed: [],
  safeMode: false,
  haConnected: true,
  ramPercent: 42,
  ramOfContainerLimit: true,
};
const asMap = (messages) => new Map(messages.map((m) => [m.topic, m.payload]));

test('every health entity is protected from the orphan cleanup and belongs to the system device', () => {
  const device = { identifiers: ['jsa_system_device'] };
  for (const entity of [...HEALTH_ENTITIES, UPDATE_ENTITY]) {
    const { topic, entityId, payload } = discoveryOf(entity, device);
    assert.ok(payload.unique_id.includes('_system_'), `${payload.unique_id} must contain _system_`);
    assert.equal(topic, `homeassistant/${entity.domain}/jsa_${entity.slug}/config`);
    assert.equal(entityId, entityIdOf(entity));
    assert.equal(payload.default_entity_id, entityId);
    assert.equal(payload.availability_topic, 'jsa/status', 'a stopped add-on shows unavailable');
    assert.deepEqual(payload.device, device);
    assert.equal(payload.command_topic, undefined, 'health entities are read-only');
  }
});

test('states of a healthy add-on', () => {
  const states = asMap(healthStates(healthy));
  assert.equal(states.get('jsa/sensor/system_scripts_running/state'), '2');
  assert.deepEqual(JSON.parse(states.get('jsa/sensor/system_scripts_running/attributes')).scripts, ['a.ts', 'b.ts']);
  assert.equal(states.get('jsa/sensor/system_scripts_error/state'), '0');
  assert.equal(states.get('jsa/sensor/system_mem_percent/state'), '42');
  assert.equal(states.get('jsa/binary_sensor/system_problem/state'), 'OFF');
  assert.equal(states.get('jsa/binary_sensor/system_ha_connection/state'), 'ON');
});

test('problem is on for a failed script and in safe mode', () => {
  const failed = asMap(healthStates({ ...healthy, failed: ['broken.ts'] }));
  assert.equal(failed.get('jsa/binary_sensor/system_problem/state'), 'ON');
  assert.equal(failed.get('jsa/sensor/system_scripts_error/state'), '1');
  assert.deepEqual(JSON.parse(failed.get('jsa/binary_sensor/system_problem/attributes')).failed_scripts, ['broken.ts']);
  const safe = asMap(healthStates({ ...healthy, safeMode: true }));
  assert.equal(safe.get('jsa/binary_sensor/system_problem/state'), 'ON');
});

test('unknown RAM is not reported as zero, and the basis of the percentage is named', () => {
  const states = asMap(healthStates({ ...healthy, ramPercent: null, ramOfContainerLimit: false }));
  assert.equal(states.get('jsa/sensor/system_mem_percent/state'), 'None');
  assert.equal(JSON.parse(states.get('jsa/sensor/system_mem_percent/attributes')).of, 'host memory');
});

test('update state names installed and latest version, the channel and the release notes', () => {
  const beta = JSON.parse(updateState({ installed: '3.3.0-beta.1', latest: '3.3.0-beta.2' }).payload);
  assert.equal(beta.installed_version, '3.3.0-beta.1');
  assert.equal(beta.latest_version, '3.3.0-beta.2');
  assert.equal(beta.title, 'JS Automations (Beta)');
  assert.match(beta.release_url, /releases\/tag\/v3\.3\.0-beta\.2$/);
  assert.equal(JSON.parse(updateState({ installed: '3.3.0', latest: '3.3.0' }).payload).title, 'JS Automations');
});

test('fetchAddonUpdate reads the Supervisor and gives up quietly', async (t) => {
  const token = process.env.SUPERVISOR_TOKEN;
  const realFetch = global.fetch;
  t.after(() => {
    global.fetch = realFetch;
    if (token === undefined) delete process.env.SUPERVISOR_TOKEN;
    else process.env.SUPERVISOR_TOKEN = token;
  });

  delete process.env.SUPERVISOR_TOKEN;
  assert.equal(await fetchAddonUpdate(), null, 'not inside the add-on');

  process.env.SUPERVISOR_TOKEN = 't';
  const answer =
    (body, ok = true) =>
    async () => ({ ok, json: async () => body });
  global.fetch = answer({ data: { version: '3.3.0', version_latest: '3.3.1' } });
  assert.deepEqual(await fetchAddonUpdate(), { installed: '3.3.0', latest: '3.3.1' });
  global.fetch = answer({ data: { version: '3.3.0' } });
  assert.deepEqual(await fetchAddonUpdate(), { installed: '3.3.0', latest: '3.3.0' });
  global.fetch = answer({}, false);
  assert.equal(await fetchAddonUpdate(), null);
  global.fetch = async () => {
    throw new Error('unreachable');
  };
  assert.equal(await fetchAddonUpdate(), null);
});

test('EntityManager announces the entities and publishes states only when they change', async (t) => {
  const token = process.env.SUPERVISOR_TOKEN;
  delete process.env.SUPERVISOR_TOKEN;
  t.after(() => {
    if (token !== undefined) process.env.SUPERVISOR_TOKEN = token;
  });

  const published = [];
  const registered = [];
  const em = Object.create(EntityManager.prototype);
  em._healthPublished = new Map();
  em._updateCheckedAt = 0;
  em.mqttManager = { isConnected: true, publish: (topic, payload) => published.push([topic, payload]) };
  em.haConnection = { isReady: true };
  em.systemService = { isSafeMode: false };
  em.workerManager = {
    workers: new Map([['a.ts', {}]]),
    lastExitState: new Map(),
    registerEntity: (_script, entityId) => registered.push(entityId),
  };

  await em.createSystemEntities();
  assert.ok(registered.includes('binary_sensor.jsa_system_problem'));
  assert.ok(registered.includes('sensor.jsa_system_scripts_running'));
  assert.ok(!registered.includes('update.jsa_system_update'), 'no update entity without a Supervisor');

  const stats = { cpu: 1, app_ram: 100, ram_used_pct: 10, container_mem_limit: 512 };
  const healthTopics = () => published.filter(([topic]) => /system_(scripts|mem_percent|problem|ha_)/.test(topic));
  published.length = 0;
  await em.updateSystemStates(stats);
  assert.ok(healthTopics().length > 0);

  published.length = 0;
  await em.updateSystemStates(stats);
  assert.equal(healthTopics().length, 0, 'nothing changed, nothing published');

  em.workerManager.lastExitState.set('broken.ts', 'error');
  published.length = 0;
  await em.updateSystemStates(stats);
  assert.ok(healthTopics().some(([topic, payload]) => topic.endsWith('system_problem/state') && payload === 'ON'));
});
