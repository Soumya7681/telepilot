'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { lastAssistantText, resolveTranscriptPath } = require('../daemon/transcript.js');

// Write a JSONL transcript to a unique temp file and return its path.
let seq = 0;
function writeTranscript(lines) {
  const file = path.join(os.tmpdir(), `telepilot-transcript-${process.pid}-${seq++}.jsonl`);
  fs.writeFileSync(file, lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n'));
  return file;
}

test('returns null text for a missing file', () => {
  const res = lastAssistantText(path.join(os.tmpdir(), 'does-not-exist-telepilot.jsonl'));
  assert.equal(res.text, null);
});

test('extracts the newest assistant text with string content', () => {
  const file = writeTranscript([
    { type: 'user', message: { role: 'user', content: 'hi' } },
    { type: 'assistant', message: { role: 'assistant', content: 'hello there' } }
  ]);
  assert.equal(lastAssistantText(file).text, 'hello there');
});

test('handles array content, joining text blocks', () => {
  const file = writeTranscript([
    {
      type: 'assistant',
      message: {
        role: 'assistant',
        content: [
          { type: 'text', text: 'line one' },
          { type: 'tool_use', name: 'Bash', input: {} },
          { type: 'text', text: 'line two' }
        ]
      }
    }
  ]);
  assert.equal(lastAssistantText(file).text, 'line one\nline two');
});

test('scans from the end and returns the LAST assistant message', () => {
  const file = writeTranscript([
    { role: 'assistant', content: 'first turn' },
    { role: 'user', content: 'reply' },
    { role: 'assistant', content: 'second turn' }
  ]);
  assert.equal(lastAssistantText(file).text, 'second turn');
});

test('sinceLine avoids re-relaying earlier turns', () => {
  const lines = [
    { role: 'assistant', content: 'old' },
    { role: 'user', content: 'x' }
  ];
  const file = writeTranscript(lines);
  const first = lastAssistantText(file, 0);
  assert.equal(first.text, 'old');
  assert.equal(first.lineCount, 2);
  // Nothing new past the recorded cursor.
  const second = lastAssistantText(file, first.lineCount);
  assert.equal(second.text, null);
});

test('returns null when the last turn has no assistant text', () => {
  const file = writeTranscript([
    { role: 'assistant', content: [{ type: 'tool_use', name: 'Bash', input: {} }] }
  ]);
  assert.equal(lastAssistantText(file).text, null);
});

test('skips malformed JSON lines without throwing', () => {
  const file = writeTranscript([
    'not json at all',
    { role: 'assistant', content: 'survived' }
  ]);
  assert.equal(lastAssistantText(file).text, 'survived');
});

test('resolveTranscriptPath returns the original path when it is readable', () => {
  const file = writeTranscript([{ role: 'assistant', content: 'x' }]);
  assert.equal(resolveTranscriptPath(file), file);
});
