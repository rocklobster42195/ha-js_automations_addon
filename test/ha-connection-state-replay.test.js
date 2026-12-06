const { test } = require('node:test');
const assert = require('node:assert/strict');

const HAConnector = require('../js_automations/core/ha-connection.js');

const st = (entity_id, state, last_updated, attributes = {}) => ({ entity_id, state, last_updated, attributes });

function connector() {
  const ha = new HAConnector('http://localhost:8123', 'token', '/tmp');
  ha.events = [];
  ha.eventListeners.push((e) => ha.events.push(e));
  return ha;
}

test('first snapshot fills the cache without emitting events', async () => {
  const ha = connector();
  await ha._applyFetchedStates([st('binary_sensor.dunkel', 'on', 't1')]);
  assert.equal(ha.states['binary_sensor.dunkel'].state, 'on');
  assert.equal(ha.events.length, 0);
});

test('reconnect replays changed and new entities as marked state_changed events', async () => {
  const ha = connector();
  await ha._applyFetchedStates([
    st('binary_sensor.dunkel', 'on', 't1'),
    st('light.same', 'on', 't1'),
    st('light.gone', 'on', 't1'),
  ]);

  await ha._applyFetchedStates([
    st('binary_sensor.dunkel', 'off', 't2'), // changed while disconnected
    st('light.same', 'on', 't1'), // untouched
    st('light.new', 'on', 't2'), // appeared
  ]);

  const byId = Object.fromEntries(ha.events.map((e) => [e.data.entity_id, e]));
  // An entity missing from the snapshot is NOT replayed as removed (the snapshot can be incomplete after a restart)
  assert.deepEqual(Object.keys(byId).sort(), ['binary_sensor.dunkel', 'light.new']);
  const e = byId['binary_sensor.dunkel'];
  assert.equal(e.event_type, 'state_changed');
  assert.equal(e.synthetic, true);
  assert.equal(e.origin, 'LOCAL');
  assert.ok(e.time_fired);
  assert.equal(e.data.old_state.state, 'on');
  assert.equal(e.data.new_state.state, 'off');
  assert.equal(byId['light.new'].data.old_state, null);
  assert.equal(ha.states['binary_sensor.dunkel'].state, 'off');
});

test('a new last_updated with the same state and attributes is not replayed', async () => {
  const ha = connector();
  await ha._applyFetchedStates([st('sensor.a', '1', 't1', { u: 'W' }), st('sensor.b', '1', 't1', { u: 'W' })]);
  await ha._applyFetchedStates([st('sensor.a', '1', 't2', { u: 'W' }), st('sensor.b', '1', 't2', { u: 'kW' })]);
  assert.deepEqual(
    ha.events.map((e) => e.data.entity_id),
    ['sensor.b']
  );
});

test('a large replay is delivered completely, in batches', async () => {
  const ha = connector();
  const make = (v) => Array.from({ length: 500 }, (_, i) => st('sensor.s' + i, v, 't' + v));
  await ha._applyFetchedStates(make('1'));
  await ha._applyFetchedStates(make('2'));
  assert.equal(ha.events.length, 500);
});

test('a live event that arrives during the replay is not overwritten by the older snapshot entry', async () => {
  const ha = connector();
  const make = (v) => Array.from({ length: 200 }, (_, i) => st('sensor.s' + i, v, 't' + v));
  await ha._applyFetchedStates(make('1'));
  const p = ha._applyFetchedStates(make('2'));
  // live event for an entity of a later batch, before the replay got there
  const live = st('sensor.s199', '3', 't3');
  ha.states['sensor.s199'] = live;
  await p;
  assert.equal(ha.events.filter((e) => e.data.entity_id === 'sensor.s199').length, 0);
  assert.equal(ha.states['sensor.s199'].state, '3');
});

test('a throwing listener does not stop the replay for the others', async () => {
  const ha = connector();
  ha.eventListeners.unshift(() => {
    throw new Error('boom');
  });
  await ha._applyFetchedStates([st('a.x', 'on', 't1')]);
  await ha._applyFetchedStates([st('a.x', 'off', 't2')]);
  assert.equal(ha.events.length, 1);
});

test('entries without an entity_id are ignored instead of breaking the snapshot', async () => {
  const ha = connector();
  await ha._applyFetchedStates([st('a.x', 'on', 't1'), { state: 'on' }, null]);
  assert.deepEqual(Object.keys(ha.states), ['a.x']);
});
