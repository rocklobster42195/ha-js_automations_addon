const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Router = require('../js_automations/core/script-command-router');

function setup(entityMap = {}, native = []) {
  const calls = [];
  const wm = {
    workers: new Map(),
    nativeEntities: new Map(native.map((id) => [id, {}])),
    startScript: (n) => calls.push(['start', n]),
    stopScript: (n) => calls.push(['stop', n]),
    emit: () => {},
    broadcastToWorkers: (p) => calls.push(['broadcast', p]),
  };
  const sm = { getScriptNameForEntity: (id) => entityMap[id] };
  let haHandler;
  let mqttHandler;
  new Router(wm, sm, { subscribeToEvents: (h) => (haHandler = h) }, { on: (_e, h) => (mqttHandler = h) });
  const ha = (service, entity_id, domain = 'switch') =>
    haHandler({ event_type: 'call_service', data: { domain, service, service_data: { entity_id } } });
  return { calls, wm, ha, haRaw: (e) => haHandler(e), mqtt: (c) => mqttHandler(c) };
}

const P = path.join('x', 'scripts', 'lamp.js');

test('HA service calls on exposed jsa_ entities control the script lifecycle', async (t) => {
  await t.test('turn_on and press start, turn_off stops', () => {
    const r = setup({ 'switch.jsa_lamp': P, 'button.jsa_lamp': P });
    r.ha('turn_on', 'switch.jsa_lamp');
    r.ha('press', 'button.jsa_lamp', 'button');
    r.ha('turn_off', 'switch.jsa_lamp');
    assert.deepEqual(r.calls, [
      ['start', 'lamp.js'],
      ['start', 'lamp.js'],
      ['stop', 'lamp.js'],
    ]);
  });
  await t.test('toggle follows the worker state', () => {
    const r = setup({ 'switch.jsa_lamp': P });
    r.ha('toggle', 'switch.jsa_lamp');
    r.wm.workers.set('lamp.js', {});
    r.ha('toggle', 'switch.jsa_lamp');
    assert.deepEqual(r.calls, [
      ['start', 'lamp.js'],
      ['stop', 'lamp.js'],
    ]);
  });
  await t.test('entity ids are matched case-insensitively and accept lists', () => {
    const r = setup({ 'switch.jsa_lamp': P });
    r.ha('turn_on', ['SWITCH.JSA_LAMP', 'switch.unknown']);
    assert.deepEqual(r.calls, [['start', 'lamp.js']]);
  });
  await t.test('homeassistant.turn_on works too', () => {
    const r = setup({ 'switch.jsa_lamp': P });
    r.ha('turn_on', 'switch.jsa_lamp', 'homeassistant');
    assert.deepEqual(r.calls, [['start', 'lamp.js']]);
  });
});

test('HA events that must be ignored', async (t) => {
  const r = setup({ 'switch.jsa_lamp': P, 'switch.dynamic': P });
  await t.test('other event types, domains, services', () => {
    r.haRaw({ event_type: 'state_changed', data: {} });
    r.ha('turn_on', 'switch.jsa_lamp', 'light');
    r.ha('set_value', 'switch.jsa_lamp');
    assert.deepEqual(r.calls, []);
  });
  await t.test('missing entity_id, unmapped entity, non-exposed (dynamic) entity', () => {
    r.haRaw({ event_type: 'call_service', data: { domain: 'switch', service: 'turn_on' } });
    r.ha('turn_on', 'switch.nobody');
    r.ha('turn_on', 'switch.dynamic');
    assert.deepEqual(r.calls, []);
  });
});

test('MQTT commands', async (t) => {
  await t.test('exposed entity: ON/OFF and button PRESS control the lifecycle', () => {
    const r = setup({ 'switch.jsa_lamp': P, 'button.jsa_lamp': P }, ['switch.jsa_lamp', 'button.jsa_lamp']);
    r.mqtt({ domain: 'switch', scriptId: 'lamp', payload: 'ON' });
    r.mqtt({ domain: 'switch', scriptId: 'lamp', payload: 'OFF' });
    r.mqtt({ domain: 'button', scriptId: 'lamp', payload: 'PRESS' });
    r.mqtt({ domain: 'switch', scriptId: 'lamp', payload: 'PRESS' });
    assert.deepEqual(r.calls, [
      ['start', 'lamp.js'],
      ['stop', 'lamp.js'],
      ['start', 'lamp.js'],
    ]);
  });
  await t.test('dynamic entity: payload is forwarded to workers', () => {
    const r = setup({ 'switch.fan': P }, ['switch.fan']);
    r.mqtt({ domain: 'switch', scriptId: 'fan', payload: 'ON' });
    assert.deepEqual(r.calls, [
      ['broadcast', { type: 'mqtt_command', entityId: 'switch.fan', domain: 'switch', payload: 'ON' }],
    ]);
  });
  await t.test('unknown entity or missing script mapping does nothing', () => {
    const r = setup({}, ['switch.jsa_lamp']);
    r.mqtt({ domain: 'switch', scriptId: 'nope', payload: 'ON' });
    r.mqtt({ domain: 'switch', scriptId: 'lamp', payload: 'ON' });
    assert.deepEqual(r.calls, []);
  });
});
