const { test, mock, after } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const workerManager = require('../js_automations/core/worker-manager.js');

function fakeWorker({ exitsOnStop }) {
  const w = new EventEmitter();
  w.terminated = false;
  w.postMessage = (m) => {
    if (m.type === 'stop_request' && exitsOnStop) setImmediate(() => w.emit('exit', 0));
  };
  w.terminate = () => {
    w.terminated = true;
    w.emit('exit', 1);
    return Promise.resolve(1);
  };
  return w;
}

test('a worker that ignores stop_request is force-killed even after a restart replaced it in the map', () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const old = fakeWorker({ exitsOnStop: false });
    workerManager.workers.set('force_kill_test.ts', old);
    workerManager.stopScript('force_kill_test.ts', 'restarting');
    // the restart registers the new worker before the old one is gone
    const fresh = fakeWorker({ exitsOnStop: true });
    workerManager.workers.set('force_kill_test.ts', fresh);

    mock.timers.tick(2000);
    mock.timers.tick(200);
    assert.equal(old.terminated, true);
    assert.equal(fresh.terminated, false);
  } finally {
    workerManager.workers.delete('force_kill_test.ts');
    mock.timers.reset();
  }
});

test('a worker that exits on its own is not terminated again', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const w = fakeWorker({ exitsOnStop: true });
    workerManager.workers.set('force_kill_test2.ts', w);
    workerManager.stopScript('force_kill_test2.ts');
    await new Promise((r) => setImmediate(r));
    mock.timers.tick(2200);
    assert.equal(w.terminated, false);
  } finally {
    workerManager.workers.delete('force_kill_test2.ts');
    mock.timers.reset();
  }
});

// The WorkerManager singleton keeps timers alive that the test process has no use for.
after(() => setImmediate(() => process.exit(0)));
