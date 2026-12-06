const { test } = require('node:test');
const assert = require('node:assert/strict');

const HAConnector = require('../js_automations/core/ha-connection.js');

const st = (entity_id, state, last_updated) => ({ entity_id, state, last_updated, attributes: {} });

function connector() {
  const ha = new HAConnector('http://localhost:8123', 'token', '/tmp');
  ha.events = [];
  ha.eventListeners.push((e) => ha.events.push(e));
  return ha;
}

test('first snapshot fills the cache without emitting events', () => {
  const ha = connector();
  ha._applyFetchedStates([st('binary_sensor.dunkel', 'on', 't1')]);
  assert.equal(ha.states['binary_sensor.dunkel'].state, 'on');
  assert.equal(ha.events.length, 0);
});

test('reconnect replays changed, new and removed entities as state_changed events', () => {
  const ha = connector();
  ha._applyFetchedStates([
    st('binary_sensor.dunkel', 'on', 't1'),
    st('light.same', 'on', 't1'),
    st('light.gone', 'on', 't1'),
  ]);

  ha._applyFetchedStates([
    st('binary_sensor.dunkel', 'off', 't2'), // changed while disconnected
    st('light.same', 'on', 't1'), // untouched
    st('light.new', 'on', 't2'), // appeared
  ]);

  const byId = Object.fromEntries(ha.events.map((e) => [e.data.entity_id, e]));
  assert.deepEqual(Object.keys(byId).sort(), ['binary_sensor.dunkel', 'light.gone', 'light.new']);
  assert.equal(byId['binary_sensor.dunkel'].event_type, 'state_changed');
  assert.equal(byId['binary_sensor.dunkel'].data.old_state.state, 'on');
  assert.equal(byId['binary_sensor.dunkel'].data.new_state.state, 'off');
  assert.equal(byId['light.new'].data.old_state, null);
  assert.equal(byId['light.gone'].data.new_state, null);
  assert.equal(ha.states['binary_sensor.dunkel'].state, 'off');
});

test('a throwing listener does not stop the replay for the others', () => {
  const ha = connector();
  ha.eventListeners.unshift(() => {
    throw new Error('boom');
  });
  ha._applyFetchedStates([st('a.x', 'on', 't1')]);
  ha._applyFetchedStates([st('a.x', 'off', 't2')]);
  assert.equal(ha.events.length, 1);
});
