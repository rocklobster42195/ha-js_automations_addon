const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const BlocklyCompiler = require('../js_automations/core/blockly-compiler.js');

const setup = (t, content) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jsa-blockly-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, 'demo.blocks');
  fs.writeFileSync(source, content);
  const compiler = new BlocklyCompiler(root, path.join(root, 'dist'));
  const signals = [];
  compiler.on('compiler_signal', (s) => signals.push(s.type));
  return { compiler, source, signals, output: path.join(root, 'dist', 'demo.js') };
};

test('a .blocks file is compiled to JavaScript that can run', async (t) => {
  // if (true), with an "else" added through the block's mutator state
  const workspace = {
    blocks: {
      languageVersion: 0,
      blocks: [
        {
          type: 'controls_if',
          id: 'if1',
          extraState: { hasElse: true },
          inputs: { IF0: { block: { type: 'logic_boolean', id: 'bool1', fields: { BOOL: 'TRUE' } } } },
        },
      ],
    },
  };
  const { compiler, source, signals, output } = setup(t, JSON.stringify(workspace));
  assert.equal(await compiler.compile(source), true);
  assert.deepEqual(signals, ['BLOCKLY_OK']);
  const code = fs.readFileSync(output, 'utf8');
  assert.match(code, /if \(true\)/);
  assert.match(code, /else/);
  assert.doesNotThrow(() => new Function(code));
});

test('a broken .blocks file is reported and writes nothing', async (t) => {
  const { compiler, source, signals, output } = setup(t, '{"blocks":');
  assert.equal(await compiler.compile(source), false);
  assert.deepEqual(signals, ['BLOCKLY_ERR']);
  assert.equal(fs.existsSync(output), false);
});
