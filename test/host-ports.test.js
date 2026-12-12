const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const hostPorts = require('../js_automations/core/host-ports');

const realFetch = globalThis.fetch;
const realToken = process.env.SUPERVISOR_TOKEN;
let calls;
let response;

beforeEach(() => {
  calls = [];
  response = { ok: true, status: 200, json: async () => ({ data: { network: {} } }) };
  process.env.SUPERVISOR_TOKEN = 'tok';
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), auth: init?.headers?.Authorization });
    if (response instanceof Error) throw response;
    return response;
  };
});

afterEach(() => {
  globalThis.fetch = realFetch;
  if (realToken === undefined) delete process.env.SUPERVISOR_TOKEN;
  else process.env.SUPERVISOR_TOKEN = realToken;
});

const reply = (network) => {
  response = { ok: true, status: 200, json: async () => ({ data: { network } }) };
};

test('before any refresh the container port is used and counted as published', () => {
  assert.deepEqual(hostPorts.get(3001), { port: 3001, published: true });
});

test('a changed host port is returned for that container port only', async () => {
  reply({ '3001/tcp': 3101, '3002/tcp': 3002 });
  await hostPorts.refresh();
  assert.deepEqual(hostPorts.get(3001), { port: 3101, published: true });
  assert.deepEqual(hostPorts.get(3002), { port: 3002, published: true });
  assert.deepEqual(hostPorts.get(4000), { port: 4000, published: true }, 'unknown ports fall back to themselves');
  assert.equal(calls[0].url, 'http://supervisor/addons/self/info');
  assert.equal(calls[0].auth, 'Bearer tok');
});

test('a port switched off in Home Assistant (null) is reported as not published', async () => {
  reply({ '3001/tcp': 3001, '3002/tcp': null });
  await hostPorts.refresh();
  assert.deepEqual(hostPorts.get(3002), { port: 3002, published: false });
  assert.deepEqual(hostPorts.get(3001), { port: 3001, published: true });
});

test('a later refresh replaces the mapping', async () => {
  reply({ '3002/tcp': null });
  await hostPorts.refresh();
  assert.equal(hostPorts.get(3002).published, false);
  reply({ '3002/tcp': 3222 });
  await hostPorts.refresh();
  assert.deepEqual(hostPorts.get(3002), { port: 3222, published: true });
});

test('garbage entries are ignored, valid ones kept', async () => {
  reply({ '3001/tcp': 'abc', 'x/tcp': 5, '3002/tcp': 70000, '3003/tcp': 3333, '3004/udp': 3444 });
  await hostPorts.refresh();
  assert.deepEqual(hostPorts.get(3001), { port: 3001, published: true });
  assert.deepEqual(hostPorts.get(3002), { port: 3002, published: true });
  assert.deepEqual(hostPorts.get(3003), { port: 3333, published: true });
  assert.deepEqual(hostPorts.get(3004), { port: 3444, published: true }, 'protocol suffix does not matter');
});

test('Supervisor problems keep the last known mapping and never throw', async () => {
  reply({ '3002/tcp': 3222 });
  await hostPorts.refresh();

  response = { ok: false, status: 502, json: async () => ({}) };
  await hostPorts.refresh();
  assert.equal(hostPorts.get(3002).port, 3222, 'HTTP error');

  response = new Error('ECONNREFUSED');
  await hostPorts.refresh();
  assert.equal(hostPorts.get(3002).port, 3222, 'network error');

  response = { ok: true, status: 200, json: async () => ({ data: {} }) };
  await hostPorts.refresh();
  assert.equal(hostPorts.get(3002).port, 3222, 'answer without a network field');
});

test('without SUPERVISOR_TOKEN (local development) nothing is requested', async () => {
  delete process.env.SUPERVISOR_TOKEN;
  await hostPorts.refresh();
  assert.equal(calls.length, 0);
});
