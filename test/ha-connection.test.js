const { test } = require('node:test');
const assert = require('node:assert/strict');
const { WebSocketServer } = require('ws');

const HAConnector = require('../js_automations/core/ha-connection.js');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (condition, ms = 2000) => {
  for (let i = 0; i < ms / 10; i++) {
    if (condition()) return;
    await wait(10);
  }
  throw new Error('condition not met in time');
};

/**
 * A Home Assistant websocket that speaks just enough of the protocol. `reply(msg, send)` may answer a command;
 * returning false lets the default behaviour run (get_states, subscribe_events), anything else stays silent.
 */
async function fakeHa(t, { token = 'good', states = [], reply = () => false, onConnect } = {}) {
  const server = new WebSocketServer({ port: 0 });
  await new Promise((r) => server.once('listening', r));
  const received = [];
  const sockets = [];
  server.on('connection', (socket) => {
    sockets.push(socket);
    const send = (obj) => socket.send(JSON.stringify(obj));
    socket.on('message', (data) => {
      const msg = JSON.parse(data.toString());
      received.push(msg);
      if (msg.type === 'auth') {
        if (msg.access_token === token) send({ type: 'auth_ok' });
        else {
          send({ type: 'auth_invalid', message: 'Invalid access token' });
          socket.close();
        }
        return;
      }
      if (reply(msg, send) !== false) return;
      if (msg.type === 'get_states') send({ id: msg.id, type: 'result', success: true, result: states });
      if (msg.type === 'subscribe_events') send({ id: msg.id, type: 'result', success: true });
    });
    if (onConnect) onConnect(socket, send);
    else send({ type: 'auth_required' });
  });

  const quiet = { log: console.log, warn: console.warn, error: console.error };
  console.log = console.warn = console.error = () => {};
  const clients = [];
  const connector = (accessToken = token) => {
    const ha = new HAConnector(`http://127.0.0.1:${server.address().port}`, accessToken, '/tmp');
    clients.push(ha);
    return ha;
  };
  t.after(() => {
    Object.assign(console, quiet);
    for (const ha of clients) {
      ha._stopWatchdog();
      ha.ws?.removeAllListeners();
      ha.ws?.on('error', () => {});
      ha.ws?.terminate();
    }
    for (const s of sockets) s.terminate();
    server.close();
  });
  const sendAll = (obj) => sockets.at(-1).send(JSON.stringify(obj));
  return { connector, received, sockets, sendAll };
}

const event = (entity_id, state) => ({
  type: 'event',
  event: {
    event_type: 'state_changed',
    data: { entity_id, new_state: state === null ? null : { entity_id, state } },
  },
});

test('connect authenticates, subscribes once and loads the states', async (t) => {
  const ha = await fakeHa(t, { states: [{ entity_id: 'light.a', state: 'on' }] });
  const client = ha.connector();
  await client.connect();
  await until(() => client.states['light.a']);

  assert.equal(client.isReady, true);
  assert.equal(ha.received.filter((m) => m.type === 'subscribe_events').length, 1);
  assert.equal(ha.received[0].type, 'auth');
  const ids = ha.received.filter((m) => m.id).map((m) => m.id);
  assert.equal(new Set(ids).size, ids.length, 'every command has its own id');
});

test('state_changed events keep the cache current and reach the listeners', async (t) => {
  const ha = await fakeHa(t);
  const client = ha.connector();
  const seen = [];
  client.subscribeToEvents((e) => seen.push(e.data.entity_id));
  await client.connect();

  ha.sendAll(event('sensor.x', '1'));
  await until(() => client.states['sensor.x']?.state === '1');
  ha.sendAll(event('sensor.x', null));
  await until(() => !client.states['sensor.x']);
  assert.deepEqual(seen, ['sensor.x', 'sensor.x']);
});

test('a lost connection makes the connector not ready, and commands say so', async (t) => {
  const ha = await fakeHa(t);
  const client = ha.connector();
  await client.connect();

  ha.sockets[0].close();
  await until(() => !client.isReady);

  await assert.rejects(client.callService('light', 'turn_on', {}), /not connected/);
  assert.deepEqual(await client.sendCommand('x'), { success: false, error: 'not_ready' });
  await assert.rejects(client.getEntityRegistry(), /not connected/);
  assert.deepEqual(await client.getServices(), {});
  assert.deepEqual(await client.getHAMetadata(), { areas: [], labels: [], language: 'en' });
});

test('reconnecting replaces the old socket, so no event arrives twice', async (t) => {
  const ha = await fakeHa(t);
  const client = ha.connector();
  const seen = [];
  client.subscribeToEvents((e) => seen.push(e.data.entity_id));
  await client.connect();
  await client.connect();
  await until(() => ha.sockets[0].readyState !== 1);

  ha.sendAll(event('sensor.once', '1'));
  await wait(50);
  assert.deepEqual(seen, ['sensor.once']);
  assert.equal(ha.received.filter((m) => m.type === 'subscribe_events').length, 2, 'one subscription per connection');
});

test('callService sends data and target, returns the result and passes errors on', async (t) => {
  const ha = await fakeHa(t, {
    reply: (msg, send) => {
      if (msg.type !== 'call_service') return false;
      if (msg.service === 'fail') send({ id: msg.id, success: false, error: { message: 'Entity not found' } });
      else send({ id: msg.id, success: true, result: { response: { items: 1 } } });
    },
  });
  const client = ha.connector();
  await client.connect();

  assert.deepEqual(await client.callService('todo', 'get_items', { entity_id: 'todo.a' }, true), {
    response: { items: 1 },
  });
  await client.callService('light', 'turn_on', { entity_id: 'light.a' });
  const [withResponse, plain] = ha.received.filter((m) => m.type === 'call_service');
  assert.equal(withResponse.return_response, true);
  assert.deepEqual(withResponse.target, { entity_id: 'todo.a' }, 'response services need a target selector');
  assert.equal(plain.target, undefined);
  assert.deepEqual(plain.service_data, { entity_id: 'light.a' });

  await assert.rejects(client.callService('light', 'fail', {}), /Entity not found/);
});

test('a service without answer times out after 5 seconds', async (t) => {
  const ha = await fakeHa(t, { reply: (msg) => (msg.type === 'call_service' ? undefined : false) });
  const client = ha.connector();
  await client.connect();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const call = client.callService('music_assistant', 'play_announcement', {});
  t.mock.timers.tick(5001);
  await assert.rejects(call, /Service Call Timeout/);
});

test('sendCommand: arrays, objects, errors and timeouts', async (t) => {
  const ha = await fakeHa(t, {
    reply: (msg, send) => {
      if (msg.type === 'list') send({ id: msg.id, success: true, result: [1, 2] });
      else if (msg.type === 'object') send({ id: msg.id, success: true, result: { a: 1 } });
      else if (msg.type === 'denied') send({ id: msg.id, success: false, error: { code: 'unauthorized' } });
      else if (msg.type !== 'silent') return false;
    },
  });
  const client = ha.connector();
  await client.connect();

  assert.deepEqual(await client.sendCommand('list'), [1, 2]);
  assert.deepEqual(await client.sendCommand('object'), { success: true, a: 1 });
  assert.deepEqual(await client.sendCommand('denied'), { success: false, error: 'unauthorized' });
  assert.deepEqual(await client.sendCommand('silent', {}, 30), { success: false, error: 'timeout' });
});

test('parallel registry requests share one command; the next one asks again', async (t) => {
  const ha = await fakeHa(t, {
    reply: (msg, send) => {
      if (msg.type !== 'config/entity_registry/list') return false;
      setTimeout(() => send({ id: msg.id, success: true, result: [{ entity_id: 'light.a' }] }), 20);
    },
  });
  const client = ha.connector();
  await client.connect();
  const asked = () => ha.received.filter((m) => m.type === 'config/entity_registry/list').length;

  const [a, b] = await Promise.all([client.getEntityRegistry(), client.getEntityRegistry()]);
  assert.deepEqual(a, b);
  assert.equal(asked(), 1);
  await client.getEntityRegistry();
  assert.equal(asked(), 2);
});

test('a missing or failed registry answer is an error, not an empty registry', async (t) => {
  let answer = null;
  const ha = await fakeHa(t, {
    reply: (msg, send) => {
      if (msg.type !== 'config/entity_registry/list') return false;
      if (answer) send({ id: msg.id, type: 'result', ...answer });
    },
  });
  const client = ha.connector();
  await client.connect();
  const listeners = client.ws.listenerCount('message');

  await assert.rejects(client.getEntityRegistry(30), /no answer within 30 ms/);
  answer = { success: false, error: { code: 'unknown_error', message: 'still starting' } };
  await assert.rejects(client.getEntityRegistry(), /still starting/);
  answer = { success: true, result: [] };
  assert.deepEqual(await client.getEntityRegistry(), [], 'a really empty registry is still valid');
  assert.equal(client.ws.listenerCount('message'), listeners, 'no listener is left behind');
});

test('metadata combines areas, labels and the language', async (t) => {
  const ha = await fakeHa(t, {
    reply: (msg, send) => {
      const results = {
        'config/area_registry/list': [{ area_id: 'bad' }],
        'config/label_registry/list': [{ label_id: 'alarm' }],
        get_config: { language: 'de-DE' },
      };
      if (!results[msg.type]) return false;
      send({ id: msg.id, success: true, result: results[msg.type] });
    },
  });
  const client = ha.connector();
  await client.connect();
  assert.deepEqual(await client.getHAMetadata(), {
    areas: [{ area_id: 'bad' }],
    labels: [{ label_id: 'alarm' }],
    language: 'de',
  });
});

test('the watchdog drops a connection that has gone silent', async (t) => {
  const ha = await fakeHa(t);
  t.mock.timers.enable({ apis: ['setInterval', 'Date'] });
  const client = ha.connector();
  await client.connect();

  t.mock.timers.tick(30000);
  assert.equal(client.isReady, true, 'still within the tolerance: only a ping is sent');
  client._lastMessageAt = Date.now() - 80000;
  t.mock.timers.tick(30000);
  assert.equal(client.isReady, false);
});

const outcomeOf = (promise) =>
  Promise.race([
    promise.then(
      () => 'resolved',
      (e) => e.message
    ),
    wait(300).then(() => 'pending'),
  ]);

test('connect fails when Home Assistant rejects the token, and says so', async (t) => {
  const ha = await fakeHa(t);
  const client = ha.connector('wrong');
  assert.match(await outcomeOf(client.connect()), /rejected the access token: Invalid access token/);
  assert.equal(client.isReady, false);
});

test('connect fails when the socket is closed before authentication', async (t) => {
  const ha = await fakeHa(t, { onConnect: (socket) => socket.close() });
  assert.match(await outcomeOf(ha.connector().connect()), /closed the connection before it was established/);
});

test('connect fails when the socket is closed after authentication but before the states arrive', async (t) => {
  const ha = await fakeHa(t, {
    reply: (msg) => {
      if (msg.type !== 'get_states') return false;
      setTimeout(() => ha.sockets.at(-1).close(), 10);
    },
  });
  assert.match(await outcomeOf(ha.connector().connect()), /closed the connection/);
});

test('a listener that throws does not keep a live event from the other listeners', async (t) => {
  const ha = await fakeHa(t);
  const client = ha.connector();
  let reached = false;
  client.subscribeToEvents(() => {
    throw new Error('boom');
  });
  client.subscribeToEvents(() => (reached = true));
  await client.connect();
  ha.sendAll(event('sensor.x', '1'));
  await until(() => reached);
});

test('invalid JSON does not break commands that are waiting for their reply', async (t) => {
  const answers = {
    'config/entity_registry/list': [{ id: 'entity' }],
    'config/device_registry/list': [{ id: 'device' }],
    'config/config_entries/list': [{ id: 'entry' }],
    'config/entity_registry/update': {},
    'config/entity_registry/remove': null,
    'config/area_registry/list': [{ id: 'area' }],
    'config/label_registry/list': [{ id: 'label' }],
    get_config: { language: 'de-DE' },
    get_services: { light: {} },
  };
  const ha = await fakeHa(t, {
    reply: (msg, send) => {
      if (!(msg.type in answers)) return false;
      ha.sockets.at(-1).send('{"id": 1, "trunc');
      ha.sockets.at(-1).send('null');
      send({ id: msg.id, type: 'result', success: true, result: answers[msg.type] });
    },
  });
  const client = ha.connector();
  await client.connect();
  assert.deepEqual(await client.getEntityRegistry(), [{ id: 'entity' }]);
  assert.deepEqual(await client.getDeviceRegistry(), [{ id: 'device' }]);
  assert.deepEqual(await client.getConfigEntries(), [{ id: 'entry' }]);
  assert.deepEqual(await client.updateEntityRegistry('light.x', {}), { success: true });
  assert.equal(await client.removeEntity('light.x'), true);
  assert.deepEqual(await client.getHAMetadata(), {
    areas: [{ id: 'area' }],
    labels: [{ id: 'label' }],
    language: 'de',
  });
  assert.deepEqual(await client.getServices(), { light: {} });
});

test('invalid JSON instead of the states fails connect, and the next attempt works', async (t) => {
  let broken = true;
  const ha = await fakeHa(t, {
    states: [{ entity_id: 'sensor.x', state: '1', attributes: {} }],
    reply: (msg) => {
      if (msg.type !== 'get_states' || !broken) return false;
      ha.sockets.at(-1).send('[{"entity_id": "sens');
    },
  });
  const client = ha.connector();
  assert.match(await outcomeOf(client.connect()), /closed the connection/);
  assert.equal(client.isReady, false);
  broken = false;
  await client.connect();
  assert.equal(client.states['sensor.x'].state, '1');
});
