const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync, utimesSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const yauzl = require('yauzl');
const BackupManager = require('../js_automations/core/backup-manager');

function setup(backupSettings = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'jsa-backup-'));
  const scripts = path.join(root, 'scripts');
  const backups = path.join(root, 'backups');
  const preRestore = path.join(backups, 'pre-restore');
  mkdirSync(path.join(scripts, '.storage'), { recursive: true });
  mkdirSync(path.join(scripts, 'node_modules', 'x'), { recursive: true });
  mkdirSync(path.join(scripts, '.git'), { recursive: true });
  mkdirSync(preRestore, { recursive: true });
  writeFileSync(path.join(scripts, 'a.js'), 'ha.log(1)');
  writeFileSync(path.join(scripts, '.storage', 'settings.json'), '{}');
  writeFileSync(path.join(scripts, 'node_modules', 'x', 'i.js'), 'x');
  writeFileSync(path.join(scripts, '.git', 'HEAD'), 'ref');

  const settingsManager = new EventEmitter();
  const state = { backup: backupSettings };
  settingsManager.getSettings = () => state;
  const logs = [];
  const logManager = { add: (level, source, message) => logs.push({ level, message }) };
  const bm = new BackupManager(settingsManager, logManager, {
    SCRIPTS_DIR: scripts,
    BACKUP_DIR: backups,
    PRE_RESTORE_BACKUP_DIR: preRestore,
  });
  return {
    bm,
    logs,
    state,
    settingsManager,
    scripts,
    backups,
    preRestore,
    cleanup: () => {
      bm.stop();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

function zipEntries(file) {
  return new Promise((resolve, reject) => {
    const names = [];
    yauzl.open(file, { lazyEntries: true }, (err, zip) => {
      if (err) return reject(err);
      zip.on('entry', (e) => {
        names.push(e.fileName);
        zip.readEntry();
      });
      zip.on('end', () => resolve(names));
      zip.on('error', reject);
      zip.readEntry();
    });
  });
}

test('createBackup: zip holds .storage (dot dirs) but not node_modules or .git', async () => {
  const s = setup();
  try {
    const events = [];
    s.bm.on('backup_created', (e) => events.push(e));
    const { path: file, filename } = await s.bm.createBackup('manual');
    assert.match(filename, /^js-automations-backup-\d{8}-\d{6}\.zip$/);
    const names = await zipEntries(file);
    assert.ok(names.includes('a.js'));
    assert.ok(names.includes('.storage/settings.json'), 'dot-prefixed .storage must be in the backup');
    assert.ok(!names.some((n) => n.includes('node_modules')));
    assert.ok(!names.some((n) => n.startsWith('.git/')));
    assert.deepEqual(events, [{ filename, reason: 'manual' }]);
  } finally {
    s.cleanup();
  }
});

test('scheduled backups get an -auto suffix', async () => {
  const s = setup();
  try {
    const { filename } = await s.bm.createBackup('scheduled');
    assert.match(filename, /-auto\.zip$/);
  } finally {
    s.cleanup();
  }
});

test('retention keeps the newest N backups and pre-restore has its own fixed limit', async () => {
  const s = setup({ retention_count: 2 });
  try {
    const now = Date.now() / 1000;
    for (let i = 0; i < 4; i++) {
      const f = path.join(s.backups, `old-${i}.zip`);
      writeFileSync(f, 'z');
      utimesSync(f, now - 1000 + i, now - 1000 + i); // old-3 newest
    }
    for (let i = 0; i < 7; i++) {
      const f = path.join(s.preRestore, `pre-${i}.zip`);
      writeFileSync(f, 'z');
      utimesSync(f, now - 1000 + i, now - 1000 + i);
    }
    writeFileSync(path.join(s.backups, 'notes.txt'), 'keep: not a zip');
    await s.bm.applyRetention();
    assert.deepEqual(
      s.bm.listBackups().map((b) => b.filename),
      ['old-3.zip', 'old-2.zip']
    );
    assert.equal(s.bm.listPreRestoreSnapshots().length, 5);
    assert.ok(existsSync(path.join(s.backups, 'notes.txt')), 'non-zip files are never touched');
  } finally {
    s.cleanup();
  }
});

test('invalid retention_count falls back to 14', async () => {
  const s = setup({ retention_count: -3 });
  try {
    for (let i = 0; i < 16; i++) writeFileSync(path.join(s.backups, `b-${i}.zip`), 'z');
    await s.bm.applyRetention();
    assert.equal(s.bm.listBackups().length, 14);
  } finally {
    s.cleanup();
  }
});

test('createPreRestoreSnapshot writes into the pre-restore bucket', async () => {
  const s = setup();
  try {
    const { path: file, filename } = await s.bm.createPreRestoreSnapshot();
    assert.match(filename, /^pre-restore-\d+\.zip$/);
    assert.equal(path.dirname(file), s.preRestore);
    assert.equal(s.bm.listPreRestoreSnapshots().length, 1);
    assert.equal(s.bm.listBackups().length, 0, 'not listed among normal backups');
  } finally {
    s.cleanup();
  }
});

test('listBackups on a missing directory returns an empty list', () => {
  const s = setup();
  try {
    rmSync(s.backups, { recursive: true, force: true });
    assert.deepEqual(s.bm.listBackups(), []);
  } finally {
    s.cleanup();
  }
});

test('deleteBackup rejects path traversal and non-zip names', () => {
  const s = setup();
  try {
    writeFileSync(path.join(s.backups, 'x.zip'), 'z');
    writeFileSync(path.join(s.backups, 'keep.txt'), 't');
    writeFileSync(path.join(s.scripts, 'victim.zip'), 'z');
    assert.equal(s.bm.deleteBackup('../scripts/victim.zip'), false);
    assert.equal(s.bm.deleteBackup('..\\scripts\\victim.zip'), false);
    assert.equal(s.bm.deleteBackup('keep.txt'), false);
    assert.equal(s.bm.deleteBackup(''), false);
    assert.equal(s.bm.deleteBackup('missing.zip'), false);
    assert.ok(existsSync(path.join(s.scripts, 'victim.zip')));
    assert.equal(s.bm.deleteBackup('x.zip'), true);
    assert.ok(!existsSync(path.join(s.backups, 'x.zip')));
  } finally {
    s.cleanup();
  }
});

test('schedule: valid settings create a task, invalid time warns, disabled clears it', () => {
  const s = setup({
    schedule_enabled: true,
    schedule_time: '04:30',
    schedule_frequency: 'weekly',
    schedule_weekday: 'wed',
  });
  try {
    s.bm.start();
    assert.ok(s.bm.task, 'task scheduled');
    assert.ok(
      s.logs.some((l) => l.message.includes('"30 4 * * 3"')),
      'weekly Wednesday 04:30'
    );

    s.settingsManager.emit('settings_updated', { backup: { schedule_enabled: true, schedule_time: '25:99' } });
    assert.equal(s.bm.task, null, 'invalid time removes the old schedule');
    assert.ok(s.logs.some((l) => l.level === 'warn' && l.message.includes('Invalid schedule_time')));

    s.settingsManager.emit('settings_updated', { backup: { schedule_enabled: true } });
    assert.ok(s.bm.task);
    assert.ok(
      s.logs.some((l) => l.message.includes('"0 3 * * *"')),
      'default 03:00 daily'
    );

    s.settingsManager.emit('settings_updated', { backup: { schedule_enabled: false } });
    assert.equal(s.bm.task, null);
  } finally {
    s.cleanup();
  }
});

test('WebDAV: no URL configured is a soft failure', async () => {
  const s = setup({ webdav_enabled: true });
  try {
    assert.deepEqual(await s.bm.uploadToWebDav('whatever.zip'), { success: false, error: 'No WebDAV URL configured' });
    // a failing upload must not fail the backup itself
    const { filename } = await s.bm.createBackup('manual');
    assert.ok(existsSync(path.join(s.backups, filename)));
    assert.ok(s.logs.some((l) => l.level === 'warn' && l.message.includes('local copy stays authoritative')));
  } finally {
    s.cleanup();
  }
});
