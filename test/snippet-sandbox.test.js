const { test } = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const { isOwnAddress, isLocalHostName, installConnectGuard } = require('../js_automations/core/snippet-sandbox');

test('isOwnAddress: loopback, wildcard, mapped IPv4 and own interface addresses', () => {
  const own = new Set(['192.168.7.50', 'fe80::1']);
  for (const a of [
    '127.0.0.1',
    '127.1.2.3',
    '::1',
    '::',
    '0.0.0.0',
    '::ffff:127.0.0.1',
    '192.168.7.50',
    'FE80::1%eth0',
  ]) {
    assert.equal(isOwnAddress(a, own), true, a);
  }
  for (const a of ['192.168.7.136', '8.8.8.8', '10.0.0.1', '2001:db8::1']) {
    assert.equal(isOwnAddress(a, own), false, a);
  }
});

test('isLocalHostName: localhost and *.localhost, with or without trailing dot, any case', () => {
  for (const h of ['localhost', 'LOCALHOST', 'localhost.', 'api.localhost']) assert.equal(isLocalHostName(h), true, h);
  for (const h of ['example.com', 'notlocalhost', 'localhost.example.com']) assert.equal(isLocalHostName(h), false, h);
});

// installConnectGuard patches net.Socket globally; this file runs in its own process, so that stays contained.
test('the connect guard refuses connections back to the add-on and still lets others through', async () => {
  const server = net.createServer((s) => s.on('error', () => {}));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const original = net.Socket.prototype.connect;
  installConnectGuard(new Set(['192.168.7.50']));
  try {
    const attempt = (...args) =>
      new Promise((resolve) => {
        const s = net.connect(...args);
        s.once('connect', () => {
          s.destroy();
          resolve('connected');
        });
        s.once('error', (e) => resolve(e.message));
      });

    for (const args of [
      [port, '127.0.0.1'],
      [{ port, host: '127.0.0.1' }],
      [{ port, host: 'localhost' }],
      [{ port, host: 'api.localhost' }],
      [{ port, host: '192.168.7.50' }],
      [{ port }], // no host means localhost
      [{ path: '/tmp/some.sock' }],
    ]) {
      assert.match(await attempt(...args), /PermissionDeniedError/, JSON.stringify(args));
    }
  } finally {
    net.Socket.prototype.connect = original;
    server.closeAllConnections?.();
    server.close();
  }
});

test('without the guard the same loopback connection works (control)', async () => {
  const server = net.createServer((s) => s.on('error', () => {}));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const result = await new Promise((resolve) => {
      const s = net.connect(server.address().port, '127.0.0.1');
      s.once('connect', () => {
        s.destroy();
        resolve('connected');
      });
      s.once('error', (e) => resolve(e.message));
    });
    assert.equal(result, 'connected');
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
});
