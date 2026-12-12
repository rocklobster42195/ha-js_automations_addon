const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const guard = require('../js_automations/core/sibling-guard');

const realFetch = globalThis.fetch;
let routes;
beforeEach(() => {
  routes = {};
  guard.token = 'tok';
  guard.ownSlug = null;
  guard.siblingSlug = null;
  guard.siblingName = null;
  guard.isBeta = false;
  globalThis.fetch = async (url) => {
    const p = String(url).replace('http://supervisor', '');
    const r = routes[p];
    if (r === undefined) return { ok: false, status: 404 };
    if (r instanceof Error) throw r;
    return { ok: true, status: 200, json: async () => ({ data: r }) };
  };
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

test('no SUPERVISOR_TOKEN (local dev): never blocks, never calls the API', async () => {
  guard.token = undefined;
  globalThis.fetch = async () => assert.fail('must not fetch');
  assert.deepEqual(await guard.check(), { blocked: false, siblingName: null, isBeta: false });
});

test('stable addon blocked by a running beta sibling, repository prefix is kept', async () => {
  routes['/addons/self/info'] = { slug: 'a1b2c3d4_js_automations' };
  routes['/addons/a1b2c3d4_js_automations_beta/info'] = { name: 'JS Automations Beta', state: 'started' };
  assert.deepEqual(await guard.check(), { blocked: true, siblingName: 'JS Automations Beta', isBeta: false });
});

test('beta addon resolves the stable sibling', async () => {
  routes['/addons/self/info'] = { slug: 'a1b2c3d4_js_automations_beta' };
  routes['/addons/a1b2c3d4_js_automations/info'] = { name: 'JS Automations', state: 'started' };
  const r = await guard.check();
  assert.equal(r.blocked, true);
  assert.equal(r.isBeta, true);
});

test('stopped sibling does not block', async () => {
  routes['/addons/self/info'] = { slug: 'js_automations' };
  routes['/addons/js_automations_beta/info'] = { name: 'Beta', state: 'stopped' };
  assert.equal((await guard.check()).blocked, false);
});

test('sibling not installed (404) fails open', async () => {
  routes['/addons/self/info'] = { slug: 'js_automations' };
  assert.equal((await guard.check()).blocked, false);
});

test('unexpected own slug: no guard possible', async () => {
  routes['/addons/self/info'] = { slug: 'my_custom_dev' };
  assert.deepEqual(await guard.check(), { blocked: false, siblingName: null, isBeta: false });
});

test('Supervisor errors never throw out of check()', async () => {
  const warn = console.warn;
  console.warn = () => {};
  try {
    routes['/addons/self/info'] = new Error('ECONNREFUSED');
    assert.equal((await guard.check()).blocked, false);
  } finally {
    console.warn = warn;
  }
});

test('sibling name falls back to the slug', async () => {
  routes['/addons/self/info'] = { slug: 'js_automations' };
  routes['/addons/js_automations_beta/info'] = { state: 'started' };
  assert.equal((await guard.check()).siblingName, 'js_automations_beta');
});
