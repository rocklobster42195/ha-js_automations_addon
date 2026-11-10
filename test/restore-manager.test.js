const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { ZipArchive } = require('archiver');
const BackupManager = require('../js_automations/core/backup-manager');
const RestoreManager = require('../js_automations/core/restore-manager');

function zipOf(files) {
  return new Promise((resolve, reject) => {
    const archive = new ZipArchive();
    const chunks = [];
    archive.on('data', (c) => chunks.push(c));
    archive.on('end', () => resolve(Buffer.concat(chunks)));
    archive.on('error', reject);
    for (const [name, content] of Object.entries(files)) archive.append(content, { name });
    archive.finalize();
  });
}

// Hand-built stored zip: archiver sanitises "../" in entry names, so it cannot produce a malicious one.
function rawZip(entries) {
  const crc32 = (buf) => {
    let c,
      crc = ~0;
    for (const b of buf) {
      c = (crc ^ b) & 0xff;
      for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1;
      crc = (crc >>> 8) ^ c;
    }
    return ~crc >>> 0;
  };
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, content] of Object.entries(entries)) {
    const n = Buffer.from(name);
    const d = Buffer.from(content);
    const crc = crc32(d);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(d.length, 18);
    lh.writeUInt32LE(d.length, 22);
    lh.writeUInt16LE(n.length, 26);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(d.length, 20);
    ch.writeUInt32LE(d.length, 24);
    ch.writeUInt16LE(n.length, 28);
    ch.writeUInt32LE(offset, 42);
    locals.push(lh, n, d);
    centrals.push(ch, n);
    offset += 30 + n.length + d.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(Object.keys(entries).length, 8);
  eocd.writeUInt16LE(Object.keys(entries).length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

function setup() {
  const root = mkdtempSync(path.join(tmpdir(), 'jsa-restore-'));
  const scripts = path.join(root, 'scripts');
  const backups = path.join(root, 'backups');
  const preRestore = path.join(backups, 'pre-restore');
  mkdirSync(path.join(scripts, '.storage'), { recursive: true });
  mkdirSync(preRestore, { recursive: true });

  const logs = [];
  const logManager = { add: (level, source, message) => logs.push({ level, message }) };
  const settingsEmitter = new EventEmitter();
  settingsEmitter.getSettings = () => ({ backup: {} });
  const backupManager = new BackupManager(settingsEmitter, logManager, {
    SCRIPTS_DIR: scripts,
    BACKUP_DIR: backups,
    PRE_RESTORE_BACKUP_DIR: preRestore,
  });

  const events = [];
  const workers = new Map();
  const wm = new EventEmitter();
  wm.workers = workers;
  wm.getScripts = () => ['a.js'];
  wm.stopScript = (f) => {
    events.push(`stop:${f}`);
    workers.delete(f);
    setImmediate(() => wm.emit('script_exit', { filename: f }));
  };
  wm.startScript = (f) => events.push(`start:${f}`);

  const watcher = { setPaused: (p) => events.push(`watcher:${p}`) };
  const manager = new RestoreManager(
    logManager,
    { init: () => events.push('settings:init') },
    { getEnabledScripts: () => ['a.js', 'gone.js'] },
    { install: async () => {} },
    wm,
    {
      performStartupCleanup: async () => events.push('cards:cleanup'),
      knownCardNames: () => [],
    },
    backupManager,
    watcher,
    { SCRIPTS_DIR: scripts }
  );
  return {
    manager,
    scripts,
    preRestore,
    events,
    logs,
    workers,
    cleanup: () => {
      for (const id of [...manager.pending.keys()]) manager.discardPending(id);
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test('unpackToTemp: diff reports added, changed and deleted files', async () => {
  const s = setup();
  try {
    writeFileSync(path.join(s.scripts, 'same.js'), 'same');
    writeFileSync(path.join(s.scripts, 'changed.js'), 'new on disk');
    writeFileSync(path.join(s.scripts, 'extra.js'), 'only on disk');
    const zip = await zipOf({
      'same.js': 'same',
      'changed.js': 'from backup',
      'missing.js': 'only in zip',
      '.storage/settings.json': '{}',
    });
    const { restoreId, diff } = await s.manager.unpackToTemp(zip);
    assert.deepEqual(diff, {
      added: ['.storage/settings.json', 'missing.js'],
      changed: ['changed.js'],
      deleted: ['extra.js'],
    });
    assert.deepEqual(s.manager.getPendingDiff(restoreId), diff);
    s.manager.discardPending(restoreId);
    assert.equal(s.manager.getPendingDiff(restoreId), undefined);
  } finally {
    s.cleanup();
  }
});

test('derived artifacts and node_modules never show up as deleted', async () => {
  const s = setup();
  try {
    mkdirSync(path.join(s.scripts, 'node_modules', 'x'), { recursive: true });
    writeFileSync(path.join(s.scripts, 'node_modules', 'x', 'i.js'), 'x');
    writeFileSync(path.join(s.scripts, '.storage', 'store.key'), 'secret');
    const { diff } = await s.manager.unpackToTemp(await zipOf({ 'a.js': '1' }));
    assert.deepEqual(diff.deleted, []);
  } finally {
    s.cleanup();
  }
});

test('an invalid zip is rejected and leaves no scratch directory behind', async () => {
  const s = setup();
  try {
    const tmpRoot = path.join(tmpdir(), '.restore-tmp');
    const before = existsSync(tmpRoot) ? readdirSync(tmpRoot).length : 0;
    await assert.rejects(s.manager.unpackToTemp(Buffer.from('not a zip')), /Invalid zip file/);
    const after = existsSync(tmpRoot) ? readdirSync(tmpRoot).length : 0;
    assert.equal(after, before);
  } finally {
    s.cleanup();
  }
});

test('zip-slip: an entry escaping the scratch directory is never extracted', async () => {
  const s = setup();
  const evil = path.join(tmpdir(), 'jsa-zipslip-evil.txt');
  try {
    const tmpRoot = path.join(tmpdir(), '.restore-tmp');
    const before = existsSync(tmpRoot) ? readdirSync(tmpRoot).length : 0;
    const zip = rawZip({ '../../jsa-zipslip-evil.txt': 'pwned', 'ok.js': '1' });
    let result;
    try {
      result = await s.manager.unpackToTemp(zip);
    } catch (e) {
      assert.match(e.message, /invalid relative path/); // yauzl strict names reject it outright
    }
    if (result) assert.deepEqual(result.diff.added, ['ok.js']);
    if (!result)
      assert.equal(
        existsSync(tmpRoot) ? readdirSync(tmpRoot).length : 0,
        before,
        'failed extraction leaves no scratch dir'
      );
    assert.equal(existsSync(evil), false);
    assert.equal(existsSync(path.join(s.scripts, '..', 'jsa-zipslip-evil.txt')), false);
  } finally {
    rmSync(evil, { force: true });
    s.cleanup();
  }
});

test('runFullRestore applies only the selected paths, in the documented order', async () => {
  const s = setup();
  try {
    writeFileSync(path.join(s.scripts, 'a.js'), 'old a');
    writeFileSync(path.join(s.scripts, 'b.js'), 'old b');
    writeFileSync(path.join(s.scripts, 'extra.js'), 'only on disk');
    writeFileSync(path.join(s.scripts, 'keep-extra.js'), 'only on disk too');
    s.workers.set('a.js', {});

    const zip = await zipOf({ 'a.js': 'new a', 'b.js': 'new b', 'fresh.js': 'fresh' });
    const { restoreId } = await s.manager.unpackToTemp(zip);

    const result = await s.manager.runFullRestore(restoreId, ['a.js', 'fresh.js', 'extra.js']);

    assert.equal(result.filesApplied, 3);
    assert.match(result.preRestoreSnapshot, /^pre-restore-\d+\.zip$/);
    assert.ok(existsSync(path.join(s.preRestore, result.preRestoreSnapshot)), 'snapshot written before applying');
    assert.equal(readFileSync(path.join(s.scripts, 'a.js'), 'utf8'), 'new a');
    assert.equal(readFileSync(path.join(s.scripts, 'b.js'), 'utf8'), 'old b', 'unselected change is left alone');
    assert.equal(readFileSync(path.join(s.scripts, 'fresh.js'), 'utf8'), 'fresh');
    assert.equal(existsSync(path.join(s.scripts, 'extra.js')), false, 'selected deletion applied');
    assert.equal(existsSync(path.join(s.scripts, 'keep-extra.js')), true, 'unselected deletion kept');

    // order: pause watcher, stop workers, reload settings, restart only existing enabled scripts, cards, resume
    assert.deepEqual(s.events, [
      'watcher:true',
      'stop:a.js',
      'settings:init',
      'start:a.js',
      'cards:cleanup',
      'watcher:false',
    ]);
    assert.equal(s.manager.getPendingDiff(restoreId), undefined, 'session is consumed');
  } finally {
    s.cleanup();
  }
});

test('unknown or already-used restore session is rejected before anything is touched', async () => {
  const s = setup();
  try {
    await assert.rejects(s.manager.runFullRestore('nope', []), /Unknown or expired restore session/);
    assert.deepEqual(s.events, []);
    assert.equal(readdirSync(s.preRestore).length, 0, 'no snapshot for a rejected session');

    const { restoreId } = await s.manager.unpackToTemp(await zipOf({ 'a.js': '1' }));
    await s.manager.runFullRestore(restoreId, []);
    await assert.rejects(s.manager.runFullRestore(restoreId, []), /Unknown or expired restore session/);
  } finally {
    s.cleanup();
  }
});

test('the watcher is resumed even when applying fails', async () => {
  const s = setup();
  try {
    const { restoreId } = await s.manager.unpackToTemp(await zipOf({ 'a.js': '1' }));
    s.manager.settingsManager.init = () => {
      throw new Error('settings broke');
    };
    await assert.rejects(s.manager.runFullRestore(restoreId, ['a.js']), /settings broke/);
    assert.equal(s.events.at(-1), 'watcher:false');
    assert.equal(s.manager.getPendingDiff(restoreId), undefined, 'scratch session is cleaned up on failure');
  } finally {
    s.cleanup();
  }
});
