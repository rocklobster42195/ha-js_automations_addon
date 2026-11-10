const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync, mkdirSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { resolvePath, buildHaFs } = require('../js_automations/core/fs-service');

function make(opts = {}) {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'jsa-fs-'));
  const fs = buildHaFs({ dataDir, capabilityEnforcement: false, permissions: [], ...opts });
  return { fs, dataDir, cleanup: () => rmSync(dataDir, { recursive: true, force: true }) };
}

// shared:// and media:// map to /share and /media, which only exist (and only resolve consistently) on the Linux add-on.
const posixOnly = { skip: process.platform === 'win32' && 'fixed roots are POSIX paths' };
const DATA = path.resolve('/data');

test('resolvePath maps the internal root', () => {
  assert.equal(resolvePath('internal://a/b.txt', DATA).absPath, path.resolve(DATA, 'a/b.txt'));
  assert.equal(resolvePath('internal://', DATA).absPath, DATA, 'the root itself is allowed');
});

test('resolvePath maps shared and media', posixOnly, () => {
  assert.equal(resolvePath('shared://x', DATA).rootDir, '/share');
  assert.equal(resolvePath('media://x', DATA).rootDir, '/media');
});

test('resolvePath rejects unknown schemes and bare paths', () => {
  for (const p of ['/etc/passwd', 'file:///etc/passwd', 'other://x', 'internal:/x', '']) {
    assert.throws(() => resolvePath(p, DATA), /Invalid path/, p);
  }
});

test('resolvePath blocks traversal out of every root', () => {
  for (const p of [
    'internal://../etc/passwd',
    'internal://a/../../etc',
    'internal://../data-evil/x', // sibling sharing the root as a name prefix
    'internal:///etc/passwd', // absolute path after the scheme
    'shared://../etc',
    'media://sub/../../x',
  ]) {
    assert.throws(() => resolvePath(p, DATA), /traversal/, p);
  }
});

test('resolvePath allows .. that stays inside the root', () => {
  assert.equal(resolvePath('internal://a/../b.txt', DATA).absPath, path.resolve(DATA, 'b.txt'));
});

test('write / read / append / exists / list / stat / delete round trip', async () => {
  const t = make();
  try {
    await t.fs.write('internal://sub/dir/a.txt', 'hello');
    assert.equal(await t.fs.read('internal://sub/dir/a.txt'), 'hello', 'parent directories are created');
    await t.fs.append('internal://sub/dir/a.txt', ' world');
    assert.equal(await t.fs.read('internal://sub/dir/a.txt'), 'hello world');
    assert.deepEqual(await t.fs.read('internal://sub/dir/a.txt', 'binary'), Buffer.from('hello world'));
    assert.equal(await t.fs.exists('internal://sub/dir/a.txt'), true);
    assert.equal(await t.fs.exists('internal://nope'), false);
    assert.deepEqual((await t.fs.list('internal://sub')).sort(), ['dir/']);
    const st = await t.fs.stat('internal://sub/dir/a.txt');
    assert.equal(st.size, 11);
    assert.equal(st.isDirectory, false);
    await t.fs.delete('internal://sub');
    assert.equal(await t.fs.exists('internal://sub'), false, 'directories are deleted recursively');
  } finally {
    t.cleanup();
  }
});

test('append creates a missing file', async () => {
  const t = make();
  try {
    await t.fs.append('internal://new/log.txt', 'line');
    assert.equal(readFileSync(path.join(t.dataDir, 'new', 'log.txt'), 'utf8'), 'line');
  } finally {
    t.cleanup();
  }
});

test('move renames within a root and refuses to cross roots', async () => {
  const t = make();
  try {
    await t.fs.write('internal://a.txt', 'x');
    await t.fs.move('internal://a.txt', 'internal://moved/b.txt');
    assert.equal(await t.fs.exists('internal://a.txt'), false);
    assert.equal(await t.fs.read('internal://moved/b.txt'), 'x');
    if (process.platform !== 'win32') {
      await assert.rejects(t.fs.move('internal://moved/b.txt', 'shared://b.txt'), /same virtual root/);
    }
    await assert.rejects(t.fs.move('internal://moved/b.txt', 'internal://../escape.txt'), /traversal/);
  } finally {
    t.cleanup();
  }
});

test('capability enforcement: read needs fs:read or fs:write, write needs fs:write', async () => {
  const none = make({ capabilityEnforcement: true, permissions: [] });
  const read = make({ capabilityEnforcement: true, permissions: ['fs:read'] });
  const write = make({ capabilityEnforcement: true, permissions: ['fs:write'] });
  try {
    await assert.rejects(none.fs.read('internal://x'), /PermissionDeniedError/);
    await assert.rejects(none.fs.exists('internal://x'), /PermissionDeniedError/);
    await assert.rejects(none.fs.write('internal://x', '1'), /PermissionDeniedError/);

    assert.equal(await read.fs.exists('internal://x'), false);
    await assert.rejects(read.fs.write('internal://x', '1'), /fs:write/);
    await assert.rejects(read.fs.delete('internal://x'), /fs:write/);
    await assert.rejects(read.fs.move('internal://x', 'internal://y'), /fs:write/);
    await assert.rejects(read.fs.rotate('internal://x'), /fs:write/);

    await write.fs.write('internal://x', '1');
    assert.equal(await write.fs.read('internal://x'), '1', 'fs:write implies read');
  } finally {
    none.cleanup();
    read.cleanup();
    write.cleanup();
  }
});

test('with enforcement off, no permissions are needed', async () => {
  const t = make({ capabilityEnforcement: false, permissions: [] });
  try {
    await t.fs.write('internal://x', '1');
    assert.equal(await t.fs.read('internal://x'), '1');
  } finally {
    t.cleanup();
  }
});

test('quota: writes beyond the limit are rejected, overwrites only count the delta', async () => {
  const t = make({ quotas: { internal: 100 } });
  try {
    await t.fs.write('internal://a.txt', 'x'.repeat(60));
    await assert.rejects(t.fs.write('internal://b.txt', 'x'.repeat(60)), /quota exceeded/);
    assert.equal(await t.fs.exists('internal://b.txt'), false, 'rejected write leaves nothing behind');
    await t.fs.write('internal://a.txt', 'y'.repeat(100)); // overwrite: 100 - 60 + 60... fits exactly
    await assert.rejects(t.fs.append('internal://a.txt', 'z'), /quota exceeded/);
  } finally {
    t.cleanup();
  }
});

test('quota 0 or missing means unlimited', async () => {
  const t = make({ quotas: { internal: 0 } });
  try {
    await t.fs.write('internal://big.txt', 'x'.repeat(100000));
    assert.equal((await t.fs.stat('internal://big.txt')).size, 100000);
  } finally {
    t.cleanup();
  }
});

test('rotate: no-op when small or missing, shifts numbered backups when large', async () => {
  const t = make();
  try {
    await t.fs.rotate('internal://app.log', { maxSize: 10 }); // missing file
    await t.fs.write('internal://app.log', 'small');
    await t.fs.rotate('internal://app.log', { maxSize: 10 });
    assert.equal(await t.fs.exists('internal://app.1.log'), false);

    const rotateWith = async (content) => {
      await t.fs.write('internal://app.log', content);
      await t.fs.rotate('internal://app.log', { maxSize: 10, keep: 2 });
    };
    await rotateWith('first-first-first');
    await rotateWith('second-second');
    await rotateWith('third-third-third');
    await rotateWith('fourth-fourth');
    assert.equal(existsSync(path.join(t.dataDir, 'app.log')), false, 'current file moved away');
    assert.equal(readFileSync(path.join(t.dataDir, 'app.1.log'), 'utf8'), 'fourth-fourth');
    assert.equal(readFileSync(path.join(t.dataDir, 'app.2.log'), 'utf8'), 'third-third-third');
    assert.equal(existsSync(path.join(t.dataDir, 'app.3.log')), false, 'only `keep` backups survive');
  } finally {
    t.cleanup();
  }
});

test('rotate accepts size strings and falls back to 5MB for garbage', async () => {
  const t = make();
  try {
    await t.fs.write('internal://a.log', 'x'.repeat(2048));
    await t.fs.rotate('internal://a.log', { maxSize: '1KB' });
    assert.equal(await t.fs.exists('internal://a.1.log'), true);

    await t.fs.write('internal://b.log', 'x'.repeat(2048));
    await t.fs.rotate('internal://b.log', { maxSize: 'huge' });
    assert.equal(await t.fs.exists('internal://b.1.log'), false, '2KB is far below the 5MB fallback');
  } finally {
    t.cleanup();
  }
});

test('watch reports changes and the returned function stops it', async () => {
  const t = make();
  try {
    mkdirSync(path.join(t.dataDir, 'w'));
    const events = [];
    const stop = t.fs.watch('internal://w', (event, filename) => events.push([event, filename]));
    writeFileSync(path.join(t.dataDir, 'w', 'f.txt'), '1');
    await new Promise((r) => setTimeout(r, 300));
    stop();
    assert.ok(
      events.some(([, f]) => f === 'f.txt'),
      JSON.stringify(events)
    );
  } finally {
    t.cleanup();
  }
});
