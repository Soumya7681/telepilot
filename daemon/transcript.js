const fs = require('fs');

/**
 * Extract the newest assistant text from a Claude Code transcript (JSONL).
 *
 * The transcript schema varies a little by version, so this is best-effort: we
 * scan from the end for the last line whose role/type is "assistant" and pull
 * its text content. `sinceLine` lets the caller avoid re-relaying old turns.
 *
 * Returns { text, lineCount } - text is null if nothing new was found.
 */
function lastAssistantText(transcriptPath, sinceLine = 0) {
  let lines;
  try {
    lines = fs.readFileSync(transcriptPath, 'utf8').split('\n').filter(Boolean);
  } catch (e) {
    return { text: null, lineCount: sinceLine };
  }

  const lineCount = lines.length;
  if (lineCount <= sinceLine) return { text: null, lineCount };

  for (let i = lineCount - 1; i >= sinceLine; i--) {
    let obj;
    try { obj = JSON.parse(lines[i]); } catch (_) { continue; }

    const msg = obj.message || obj;
    const role = msg.role || obj.type;
    if (role !== 'assistant') continue;

    const content = msg.content;
    let text = null;
    if (typeof content === 'string') {
      text = content.trim();
    } else if (Array.isArray(content)) {
      text = content
        .filter((c) => c && (c.type === 'text' || typeof c.text === 'string'))
        .map((c) => c.text)
        .join('\n')
        .trim();
    }
    if (text) return { text, lineCount };
  }

  return { text: null, lineCount };
}

module.exports = { lastAssistantText };
