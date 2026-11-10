const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, readFileSync, existsSync, rmSync, readdirSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const notes = require('../js_automations/core/script-notes');

const withDir = (fn) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'jsa-notes-'));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

test('notes live next to the script name without extension; libraries get their own folder', () => {
  withDir((d) => {
    assert.equal(notes.notesPath(d, 'lamp.ts', false), path.join(d, 'lamp.md'));
    assert.equal(notes.notesPath(d, 'lamp.js', false), path.join(d, 'lamp.md'), 'js and ts share one note');
    assert.equal(notes.notesPath(d, 'helper.ts', true), path.join(d, 'libraries', 'helper.md'));
    assert.equal(notes.notesPath(d, 'libraries/helper.ts', true), path.join(d, 'libraries', 'helper.md'));
  });
});

test('a path-looking script name cannot escape the notes directory', () => {
  withDir((d) => {
    assert.equal(notes.notesPath(d, '../../etc/passwd.js', false), path.join(d, 'passwd.md'));
  });
});

test('write / read / hasNotes / remove', () => {
  withDir((d) => {
    assert.equal(notes.readNotes(d, 'a.ts', false), null);
    assert.equal(notes.hasNotes(d, 'a.ts', false), false);
    notes.writeNotes(d, 'a.ts', false, 'first  \n\n');
    assert.equal(notes.readNotes(d, 'a.ts', false), 'first\n', 'trailing whitespace is normalised to one newline');
    assert.equal(notes.hasNotes(d, 'a.ts', false), true);
    notes.removeNotes(d, 'a.ts', false);
    assert.equal(notes.readNotes(d, 'a.ts', false), null);
    notes.removeNotes(d, 'a.ts', false); // removing a missing note is fine
  });
});

test('writing blank content deletes the note instead of leaving an empty file', () => {
  withDir((d) => {
    notes.writeNotes(d, 'a.ts', false, 'something');
    notes.writeNotes(d, 'a.ts', false, '   \n ');
    assert.equal(existsSync(notes.notesPath(d, 'a.ts', false)), false);
  });
});

test('write leaves no temp file behind', () => {
  withDir((d) => {
    notes.writeNotes(d, 'a.ts', false, 'x');
    assert.deepEqual(readdirSync(d), ['a.md']);
  });
});

test('hasNotes is false for an empty file', () => {
  withDir((d) => {
    notes.writeNotes(d, 'a.ts', false, 'x');
    require('node:fs').writeFileSync(notes.notesPath(d, 'a.ts', false), '');
    assert.equal(notes.hasNotes(d, 'a.ts', false), false);
  });
});

test('appendNotes adds a paragraph, or starts the note', () => {
  withDir((d) => {
    assert.equal(notes.appendNotes(d, 'a.ts', false, '  first '), 'first');
    assert.equal(notes.appendNotes(d, 'a.ts', false, 'second'), 'first\n\nsecond');
    assert.equal(readFileSync(notes.notesPath(d, 'a.ts', false), 'utf8'), 'first\n\nsecond\n');
  });
});

test('moveNotes renames with the script, but never overwrites an existing note', () => {
  withDir((d) => {
    notes.writeNotes(d, 'old.ts', false, 'old note');
    notes.moveNotes(d, 'old.ts', 'new.ts', false);
    assert.equal(notes.readNotes(d, 'old.ts', false), null);
    assert.equal(notes.readNotes(d, 'new.ts', false), 'old note\n');

    notes.writeNotes(d, 'a.ts', false, 'A');
    notes.writeNotes(d, 'b.ts', false, 'B');
    notes.moveNotes(d, 'a.ts', 'b.ts', false);
    assert.equal(notes.readNotes(d, 'b.ts', false), 'B\n', 'target note is kept');
    assert.equal(notes.readNotes(d, 'a.ts', false), 'A\n', 'source stays when the move is refused');

    notes.moveNotes(d, 'nothing.ts', 'else.ts', false); // missing source: no error
    notes.moveNotes(d, 'b.js', 'b.ts', false); // same note path (js -> ts rename): no-op
    assert.equal(notes.readNotes(d, 'b.ts', false), 'B\n');
  });
});
