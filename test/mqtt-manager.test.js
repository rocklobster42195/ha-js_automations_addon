const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
// mqtt.js exports are read-only, so the manager gets a stand-in module: put it in the require cache first.
const mqtt = { connect: () => {} };
require.cache[require.resolve('mqtt')] = { id: 'mqtt', filename: require.resolve('mqtt'), loaded: true, exports: mqtt };
const MqttManager = require('../js_automations/core/mqtt-manager.js');

/** Stands in for mqtt.js: records what was sent and lets the test play the broker. */
class FakeClient extends EventEmitter {
  constructor(url, options) {
    super();
    Object.assign(this, { url, options, published: [], subscribed: [], unsubscribed: [], connected: false });
    this.disconnecting = false;
  }
  publish(topic, message, options) {
    this.published.push([topic, message, options]);
  }
  subscribe(topic, cb) {
    this.subscribed.push(topic);
    cb?.(null);
  }
  unsubscribe(topic) {
    this.unsubscribed.push(topic);
  }
  end() {
    this.disconnecting = true;
    this.connected = false;
  }
  open() {
    this.connected = true;
    this.emit('connect');
  }
  /** Which topic filters the broker would currently deliver to this client. */
  active() {
    const set = new Set();
    for (const t of this.subscribed) set.add(t);
    for (const t of this.unsubscribed) set.delete(t);
    return [...set];
  }
}

function setup(t, mqttSettings = { enabled: true, host: 'broker', port: 1883, username: 'u', password: 'p' }) {
  const clients = [];
  t.mock.method(mqtt, 'connect', (url, options) => {
    const client = new FakeClient(url, options);
    clients.push(client);
    return client;
  });
  const settings = new EventEmitter();
  let current = mqttSettings;
  settings.getSettings = () => ({ mqtt: current });
  const logs = [];
  const manager = new MqttManager(settings, { add: (level, source, message) => logs.push({ level, message }) }, {});
  const changes = [];
  manager.on('status_change', (s) => changes.push(s.connected));
  t.after(() => manager.disconnect());
  const connect = async () => {
    const done = manager.connect();
    clients.at(-1).open();
    await done;
    return clients.at(-1);
  };
  const change = (next) => {
    current = next;
    settings.emit('settings_updated', { mqtt: next });
  };
  return { manager, clients, logs, changes, connect, change };
}

test('connecting sends the birth message, sets a last will and listens for commands', async (t) => {
  const { manager, clients, changes, connect } = setup(t);
  const client = await connect();

  assert.equal(client.url, 'mqtt://broker:1883');
  assert.equal(client.options.will.topic, 'jsa/status');
  assert.equal(client.options.will.payload, 'offline');
  assert.equal(client.options.will.retain, true);
  assert.deepEqual(client.published[0].slice(0, 2), ['jsa/status', 'online']);
  assert.ok(client.subscribed.includes('jsa/#'));
  assert.equal(manager.isConnected, true);
  assert.deepEqual(changes, [true]);
  assert.equal(clients.length, 1);
});

test('nothing happens while MQTT is switched off', async (t) => {
  const { manager, clients } = setup(t, { enabled: false });
  await manager.connect();
  assert.equal(clients.length, 0);
  manager.publish('a/b', 'x');
});

test('publish turns objects into JSON, empties on null and stays quiet while disconnected', async (t) => {
  const { manager, connect } = setup(t);
  manager.publish('early/topic', 'lost');
  const client = await connect();
  client.published.length = 0;

  manager.publish('a', { n: 1 });
  manager.publish('b', 7);
  manager.publish('c', null, { retain: true });
  assert.deepEqual(
    client.published.map((p) => p.slice(0, 2)),
    [
      ['a', '{"n":1}'],
      ['b', '7'],
      ['c', ''],
    ]
  );
});

test('entity states: one combined JSON, or separate state and attribute topics', async (t) => {
  const { manager, connect } = setup(t);
  const client = await connect();
  client.published.length = 0;

  const unified = { state_topic: 'jsa/switch/x/data', json_attributes_topic: 'jsa/switch/x/data' };
  manager.publishEntityState(unified, true, { icon: 'mdi:play', a: 1 });
  assert.deepEqual(JSON.parse(client.published[0][1]), { state: 'ON', attributes: { a: 1 }, icon: 'mdi:play' });
  manager.publishEntityState(unified, 'off');
  assert.deepEqual(JSON.parse(client.published[1][1]), { state: 'OFF', attributes: {} });

  client.published.length = 0;
  manager.publishEntityState({ state_topic: 's', json_attributes_topic: 'a' }, 21.5, {});
  assert.deepEqual(
    client.published.map((p) => p.slice(0, 2)),
    [
      ['a', ''],
      ['s', '21.5'],
    ]
  );
});

test('command topics and raw subscriptions get their messages', async (t) => {
  const { manager, connect } = setup(t);
  const commands = [];
  manager.on('command', (c) => commands.push(c));
  const got = [];
  manager.subscribeRaw('1', 'shellies/+/status', 'a.js', (topic, payload) => got.push(['plus', topic, payload]));
  manager.subscribeRaw('2', 'tele/#', 'a.js', (topic) => got.push(['hash', topic]));
  const client = await connect();
  assert.ok(client.subscribed.includes('shellies/+/status'), 'subscriptions made before connecting are sent');

  client.emit('message', 'jsa/switch/my_script/set', Buffer.from('ON'));
  client.emit('message', 'shellies/plug1/status', Buffer.from('1'));
  client.emit('message', 'shellies/plug1/status/extra', Buffer.from('1'));
  client.emit('message', 'tele', Buffer.from(''));
  client.emit('message', 'tele/a/b', Buffer.from(''));

  assert.deepEqual(commands, [{ domain: 'switch', scriptId: 'my_script', payload: 'ON' }]);
  assert.deepEqual(got, [
    ['plus', 'shellies/plug1/status', '1'],
    ['hash', 'tele'],
    ['hash', 'tele/a/b'],
  ]);
});

test('a topic is only unsubscribed when the last script stops using it', async (t) => {
  const { manager, connect } = setup(t);
  const client = await connect();
  manager.subscribeRaw('1', 'x/y', 'a.js', () => {});
  manager.subscribeRaw('2', 'x/y', 'b.js', () => {});

  manager.unsubscribeAllRawByScript('a.js');
  assert.deepEqual(client.unsubscribed, []);
  manager.unsubscribeAllRawByScript('b.js');
  assert.deepEqual(client.unsubscribed, ['x/y']);
});

test('a lost broker is reported once, a reconnect subscribes again', async (t) => {
  const { manager, changes, connect, logs } = setup(t);
  manager.subscribeRaw('1', 'x/y', 'a.js', () => {});
  const client = await connect();

  client.connected = false;
  client.emit('offline');
  client.emit('close');
  assert.equal(manager.isConnected, false);
  assert.deepEqual(changes, [true, false]);
  assert.equal(logs.filter((l) => l.level === 'warn').length, 1);

  client.subscribed.length = 0;
  client.open();
  assert.ok(client.subscribed.includes('jsa/#') && client.subscribed.includes('x/y'));
});

test('a client that stays offline is replaced after 15 seconds', async (t) => {
  const { clients, connect } = setup(t);
  const client = await connect();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  client.connected = false;
  client.emit('offline');
  t.mock.timers.tick(14999);
  assert.equal(clients.length, 1);
  t.mock.timers.tick(2);
  assert.equal(clients.length, 2);
});

test('changed settings reconnect, switching MQTT off disconnects', async (t) => {
  const { manager, clients, connect, change } = setup(t);
  const first = await connect();

  change({ enabled: true, host: 'other', port: 1884 });
  assert.equal(first.disconnecting, true);
  assert.equal(clients.at(-1).url, 'mqtt://other:1884');

  change({ enabled: false });
  assert.equal(clients.at(-1).disconnecting, true);
  assert.equal(manager.client, null);
});

test("a script that unsubscribes jsa/# does not take JSA's own command subscription with it", async (t) => {
  const { manager, connect } = setup(t);
  const client = await connect();
  manager.subscribeRaw('1', 'jsa/#', 'spy.js', () => {});
  manager.unsubscribeAllRawByScript('spy.js');
  assert.ok(client.active().includes('jsa/#'), 'commands for exposed switches must keep arriving');
});

test('closing the MQTT monitor keeps a script subscription to "#" alive', async (t) => {
  const { manager, connect } = setup(t);
  const client = await connect();
  manager.subscribeRaw('1', '#', 'logger.js', () => {});
  manager.startMonitoring();
  manager.stopMonitoring();
  assert.ok(client.active().includes('#'));
});

test('a script leaving "#" keeps the open monitor, and the topic goes once nobody needs it', async (t) => {
  const { manager, connect } = setup(t);
  const client = await connect();
  manager.startMonitoring();
  manager.subscribeRaw('1', '#', 'logger.js', () => {});
  manager.unsubscribeAllRawByScript('logger.js');
  assert.ok(client.active().includes('#'), 'the monitor is still open');
  manager.stopMonitoring();
  assert.ok(!client.active().includes('#'));
});
