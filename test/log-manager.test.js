const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const LogManager = require('../js_automations/core/log-manager');

function make(preload) {
  const dir = mkdtempSync(path.join(tmpdir(), 'jsa-log-'));
  if (preload !== undefined) writeFileSync(path.join(dir, 'logs.json'), preload);
  const lm = new LogManager(dir);
  return {
    lm,
    dir,
    file: path.join(dir, 'logs.json'),
    cleanup: () => {
      clearInterval(lm.flushInterval);
      if (lm.urgentFlushTimer) clearTimeout(lm.urgentFlushTimer);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('add stores entries, returns them and emits log_added', () => {
  const t = make();
  try {
    const seen = [];
    t.lm.on('log_added', (e) => seen.push(e));
    const e = t.lm.add('info', 'my.js', 'hello');
    assert.equal(e.message, 'hello');
    assert.equal(e.source, 'my.js');
    assert.deepEqual(t.lm.getHistory(), [e]);
    assert.deepEqual(seen, [e]);
    assert.equal(t.lm.isDirty, true);
  } finally {
    t.cleanup();
  }
});

test('system log level filters only System messages', () => {
  const t = make();
  try {
    assert.equal(t.lm.add('debug', 'System', 'hidden'), null, 'debug below default info');
    assert.ok(t.lm.add('info', 'System', 'shown'));
    assert.ok(t.lm.add('debug', 'script.js', 'script debug is not filtered here'));
    t.lm.setLevel('DEBUG');
    assert.ok(t.lm.add('debug', 'System', 'now shown'));
    t.lm.setLevel('bogus');
    assert.equal(t.lm.systemLogLevel, 'debug', 'unknown level is ignored');
    t.lm.setLevel('error');
    assert.equal(t.lm.add('warn', 'System', 'x'), null);
    assert.ok(t.lm.add('error', 'System', 'y'));
  } finally {
    t.cleanup();
  }
});

test('missing level defaults to info and is filtered like info', () => {
  const t = make();
  try {
    t.lm.setLevel('warn');
    assert.equal(t.lm.add('', 'System', 'x'), null);
  } finally {
    t.cleanup();
  }
});

test('block trace meta is stored only when a blockId is present', () => {
  const t = make();
  try {
    const withMeta = t.lm.add('error', 'b.blocks', 'boom', { blockId: 'b1', scriptId: 's1' });
    const without = t.lm.add('error', 'b.blocks', 'boom', { scriptId: 's1' });
    assert.equal(withMeta.blockId, 'b1');
    assert.equal(withMeta.scriptId, 's1');
    assert.equal('blockId' in without, false);
    assert.equal('scriptId' in without, false);
  } finally {
    t.cleanup();
  }
});

test('the buffer is capped at maxEntries, keeping the newest', () => {
  const t = make();
  try {
    t.lm.maxEntries = 5;
    for (let i = 0; i < 8; i++) t.lm.add('info', 's.js', `m${i}`);
    assert.deepEqual(
      t.lm.getHistory().map((e) => e.message),
      ['m3', 'm4', 'm5', 'm6', 'm7']
    );
  } finally {
    t.cleanup();
  }
});

test('flushSync persists and a new instance loads the history', () => {
  const t = make();
  try {
    t.lm.add('info', 's.js', 'persisted');
    const log = console.log;
    console.log = () => {};
    try {
      t.lm.flushSync();
    } finally {
      console.log = log;
    }
    assert.equal(t.lm.isDirty, false);
    const again = new LogManager(t.dir);
    clearInterval(again.flushInterval);
    assert.deepEqual(
      again.getHistory().map((e) => e.message),
      ['persisted']
    );
  } finally {
    t.cleanup();
  }
});

test('flush does nothing while clean', () => {
  const t = make();
  try {
    t.lm.flush();
    assert.equal(existsSync(t.file), false);
  } finally {
    t.cleanup();
  }
});

test('error and warn are written promptly (debounced), info waits for the periodic flush', async () => {
  const t = make();
  try {
    t.lm.add('info', 's.js', 'quiet');
    await wait(350);
    assert.equal(existsSync(t.file), false, 'info is not urgent');

    t.lm.add('error', 's.js', 'e1');
    t.lm.add('warn', 's.js', 'w1');
    t.lm.add('error', 's.js', 'e2');
    await wait(500);
    const onDisk = JSON.parse(readFileSync(t.file, 'utf8'));
    assert.deepEqual(
      onDisk.map((e) => e.message),
      ['quiet', 'e1', 'w1', 'e2'],
      'a burst coalesces into one write that contains everything'
    );
    assert.equal(t.lm.isDirty, false);
  } finally {
    t.cleanup();
  }
});

test('a corrupt logs.json starts with an empty history', () => {
  const err = console.error;
  console.error = () => {};
  let t;
  try {
    t = make('{broken');
  } finally {
    console.error = err;
  }
  try {
    assert.deepEqual(t.lm.getHistory(), []);
  } finally {
    t.cleanup();
  }
});

test('clear empties the history and persists the empty state', async () => {
  const t = make();
  try {
    t.lm.add('info', 's.js', 'x');
    t.lm.clear();
    assert.deepEqual(t.lm.getHistory(), []);
    await wait(100);
    assert.deepEqual(JSON.parse(readFileSync(t.file, 'utf8')), []);
  } finally {
    t.cleanup();
  }
});

/** Holds every async write back until the test finishes it, so entries can arrive "during" a write. */
function holdWrites(t) {
  const writes = [];
  t.mock.method(require('node:fs'), 'writeFile', (file, data, cb) => writes.push({ file, data, done: cb }));
  return writes;
}

test('an entry added while the log is being written is still saved afterwards', (t) => {
  const m = make();
  t.after(m.cleanup);
  const writes = holdWrites(t);
  m.lm.add('info', 'a.js', 'first');
  m.lm.flush();
  m.lm.add('info', 'a.js', 'second');
  writes[0].done(null);
  assert.equal(m.lm.isDirty, true, 'the second entry is not on disk yet');
  m.lm.flush();
  assert.ok(writes[1].data.includes('second'));
});

test('a flush during a write does not start a second write, but follows up', async (t) => {
  const m = make();
  t.after(m.cleanup);
  const writes = holdWrites(t);
  m.lm.add('info', 'a.js', 'first');
  m.lm.flush();
  m.lm.add('info', 'a.js', 'second');
  m.lm.flush();
  assert.equal(writes.length, 1, 'two writes to one file at the same time can corrupt it');
  writes[0].done(null);
  await wait(350);
  assert.equal(writes.length, 2, 'the skipped flush is made up for');
  assert.ok(writes[1].data.includes('second'));
});

test('a shutdown during a write still saves everything', (t) => {
  const m = make();
  t.after(m.cleanup);
  holdWrites(t);
  m.lm.add('info', 'a.js', 'first');
  m.lm.flush();
  m.lm.flushSync();
  assert.ok(readFileSync(m.file, 'utf8').includes('first'));
});

test('a failed write keeps the entries marked as unsaved', (t) => {
  const m = make();
  t.after(m.cleanup);
  const writes = holdWrites(t);
  t.mock.method(console, 'error', () => {});
  m.lm.add('info', 'a.js', 'first');
  m.lm.flush();
  writes[0].done(new Error('disk full'));
  assert.equal(m.lm.isDirty, true);
});
