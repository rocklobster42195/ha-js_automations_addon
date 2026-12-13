const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');

const freePort = require('./helpers/free-port');
const MCP_PORT = freePort();
process.env.JSA_MCP_PORT = String(MCP_PORT);
process.env.SUPERVISOR_TOKEN = 'tok';
const hostPorts = require('../js_automations/core/host-ports');
const McpManager = require('../js_automations/core/mcp-manager.js');
const WebhookManager = require('../js_automations/core/webhook-manager.js');

const settingsManager = {
  on() {},
  getSettings: () => ({ mcp: { enabled: false, external_url: '', allowlist: '' }, webhook: { external_url: '' } }),
};
const logManager = { add() {} };

async function applyMapping(network) {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ data: { network } }) });
  try {
    await hostPorts.refresh();
  } finally {
    globalThis.fetch = realFetch;
  }
}

test('MCP status and webhook info report the host ports, not the container ports', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'jsa-hostports-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const mcp = new McpManager(settingsManager, logManager, dir);
  const webhook = new WebhookManager(settingsManager, logManager, dir);
  t.after(() => mcp.stop());

  await applyMapping({ [`${MCP_PORT}/tcp`]: 3333, '3001/tcp': 3101 });
  assert.equal(mcp.getStatus().port, 3333);
  assert.equal(mcp.getStatus().published, true);
  assert.equal(mcp.getPort(), 3333);
  assert.deepEqual(webhook.getPortInfo(), { port: 3101, published: true });
  assert.equal(webhook.getPort(), 3101);

  await applyMapping({ [`${MCP_PORT}/tcp`]: null, '3001/tcp': null });
  assert.equal(mcp.getStatus().published, false);
  assert.equal(mcp.getStatus().port, MCP_PORT, 'the container port is shown when nothing is published');
  assert.deepEqual(webhook.getPortInfo(), { port: 3001, published: false });
});
