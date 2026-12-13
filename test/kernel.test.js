// The kernel's own decisions (reconnecting, what happens when a script ends, routing of HA events), with all
// managers replaced. The module exports one instance; its class is taken from it so every test gets a fresh one.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');

const Kernel = require('../js_automations/core/kernel.js').constructor;

after(() => setImmediate(() => process.exit(0))); // singletons loaded by the kernel keep timers alive

function make({ ready = false, connect = async () => {} } = {}) {
  const k = new Kernel();
  const calls = [];
  const note = (...c) => calls.push(c);
  const logs = [];
  k.logManager = { add: (level, source, message) => logs.push({ level, source, message }) };
  k.haConnector = {
    isReady: ready,
    connect: async () => {
      note('connect');
      await connect();
    },
    getHAConfig: async () => ({ language: 'de' }),
    subscribeToEvents: (cb) => (k.emitHaEvent = cb),
    fireEvent: async (type, data) => note('fireEvent', type, data),
  };
  k.workerManager = {
    on: () => {},
    broadcastToWorkers: (m) => note('broadcast', m.connected),
    setSystemLanguage: (l) => note('language', l),
    republishNativeEntities: async () => note('republish'),
    startScript: (file) => (note('start', file), file !== 'looping.js'),
    dispatchStateChange: (id) => note('stateChange', id),
    dispatchCustomEvent: (e) => note('customEvent', e.event_type),
    callAction: async (file, action) => {
      note('callAction', file, action);
      if (action === 'fail') throw new Error('no such action');
      return { done: true };
    },
  };
  k.entityManager = { createExposedEntities: async () => note('exposed') };
  k.mqttManager = { ensureConnected: () => note('mqtt'), on: () => {} };
  k.stateManager = {
    saveScriptStarted: (f) => note('savedStarted', f),
    saveScriptStopped: (f) => note('savedStopped', f),
  };
  k.systemService = { on: () => {} };
  k.mcpManager = { isEnabled: () => false };
  k.getSystemStatus = async () => ({});
  k._finishStartup = async () => note('finishStartup');
  k._startupCompleted = true;
  const did = (name) => calls.filter((c) => c[0] === name);
  return { k, calls, did, logs };
}

const quiet = (t) => {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'error', () => {});
};

test('nothing to do while connected', async () => {
  const s = make({ ready: true });
  await s.k.handleReconnection();
  assert.deepEqual(s.calls, []);
});

test('a lost connection is announced once and everything is refreshed after it is back', async (t) => {
  quiet(t);
  const s = make();
  await s.k.handleReconnection();
  assert.deepEqual(
    s.did('broadcast').map((c) => c[1]),
    [false, true]
  );
  assert.equal(s.did('exposed').length, 1);
  assert.equal(s.did('republish').length, 1);
  assert.equal(s.did('mqtt').length, 1);
  assert.deepEqual(s.did('language'), [['language', 'de']]);
  assert.ok(s.logs.some((l) => l.message.includes('HA Reconnected')));
  assert.equal(s.k._reconnectState, null);
});

test('a longer outage does not fill the log: first and every sixth failure', async (t) => {
  quiet(t);
  const s = make({
    connect: async () => {
      throw new Error('502');
    },
  });
  for (let i = 0; i < 13; i++) await s.k.handleReconnection();
  assert.equal(s.logs.filter((l) => l.message.includes('HA Connection lost')).length, 1);
  assert.equal(s.logs.filter((l) => l.message.includes('Reconnection failed')).length, 3, 'attempts 1, 6 and 12');
  assert.equal(s.did('broadcast').length, 1);
});

test('a planned restart is a warning, and turns into an error once it takes too long', async (t) => {
  quiet(t);
  t.mock.timers.enable({ apis: ['Date'], now: 1000000 });
  const s = make({
    connect: async () => {
      throw new Error('502');
    },
  });
  s.k._expectedRestartSignal = { detectedAt: Date.now() };
  await s.k.handleReconnection();
  assert.equal(s.logs.at(-1).level, 'warn');
  t.mock.timers.tick(3 * 60 * 1000 + 1);
  await s.k.handleReconnection();
  await s.k.handleReconnection();
  const escalations = s.logs.filter((l) => l.level === 'error' && l.message.includes('planned-restart window'));
  assert.equal(escalations.length, 1);
});

test('if the first connect failed, the deferred startup runs instead of a refresh', async (t) => {
  quiet(t);
  const s = make();
  s.k._startupCompleted = false;
  await s.k.handleReconnection();
  assert.equal(s.did('finishStartup').length, 1);
  assert.equal(s.did('republish').length, 0);
});

test('script exit: what stays in the autostart list', () => {
  const s = make();
  const exit = (filename, reason, type = 'success', meta = {}) => s.k._onScriptExit({ filename, reason, type, meta });

  exit('stopped.js', 'stopped by user');
  exit('finished.js', 'finished');
  exit('restarted.js', 'restarting');
  exit('shutdown.js', 'system shutdown');
  exit('button.js', 'finished', 'success', { expose: 'button' });
  assert.deepEqual(
    s.did('savedStopped').map((c) => c[1]),
    ['stopped.js', 'finished.js']
  );

  exit('crashed.js', 'crashed (Code 1)', 'error');
  assert.deepEqual(s.did('start'), [['start', 'crashed.js']], 'a crash is retried');
  assert.ok(!s.did('savedStopped').some((c) => c[1] === 'crashed.js'));

  exit('looping.js', 'crashed (Code 1)', 'error'); // refused by the restart protection
  assert.ok(s.did('savedStopped').some((c) => c[1] === 'looping.js'));
});

test('HA events: state changes go to scripts, a restart request is remembered, card errors are logged', () => {
  const s = make();
  s.k._setupSystemEventListeners();
  const event = (event_type, data) => s.k.emitHaEvent({ event_type, data });

  event('state_changed', { entity_id: 'light.a', new_state: {}, old_state: {} });
  assert.deepEqual(s.did('stateChange'), [['stateChange', 'light.a']]);
  assert.deepEqual(s.did('customEvent'), []);

  event('call_service', { domain: 'homeassistant', service: 'stop' });
  assert.equal(s.k._expectedRestartSignal, null, 'a stop has no known end');
  event('call_service', { domain: 'homeassistant', service: 'restart' });
  assert.ok(s.k._expectedRestartSignal);

  event('jsa_card_error', { script: 'card.js', message: 'x is undefined', line: 3 });
  assert.ok(s.logs.some((l) => l.source === 'card.js' && l.message === '[Card] x is undefined (line 3)'));
});

test('a card action reaches its script once and the answer goes back', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const s = make();
  s.k._setupSystemEventListeners();
  const action = (name, id) =>
    s.k.emitHaEvent({ event_type: 'jsa_action', data: { script: 'my.ts', action: name, correlation_id: id } });

  action('refresh', 'c1');
  action('refresh', 'c1'); // the same event delivered twice around a reconnect
  action('fail', 'c2');
  await new Promise((r) => setImmediate(r));

  assert.equal(s.did('callAction').length, 2);
  assert.deepEqual(s.did('callAction')[0], ['callAction', 'my', 'refresh']);
  const answers = s.did('fireEvent').map((c) => c[2]);
  assert.deepEqual(answers, [
    { correlation_id: 'c1', result: { done: true } },
    { correlation_id: 'c2', error: 'no such action' },
  ]);
});
