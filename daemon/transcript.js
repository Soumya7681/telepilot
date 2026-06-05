const fs = require('fs');
const os = require('os');
const path = require('path');

/**
 * The Stop hook runs on the host and sends a host-absolute transcript path
 * (e.g. /home/you/.claude/projects/.../x.jsonl). When the daemon runs in Docker
 * the host's ~/.claude is mounted at this process's home (/root/.claude), so the
 * host path does not exist inside the container. If the given path is not
 * readable, remap everything from ".claude/" onward onto this process's home so
 * the mounted file resolves. Native runs read the original path unchanged.
 */
function resolveTranscriptPath(p) {
  if (!p) return p;
  try { fs.accessSync(p, fs.constants.R_OK); return p; } catch (_) {}
  const marker = '/.claude/';
  const idx = p.indexOf(marker);
  if (idx >= 0) {
    const remapped = path.join(os.homedir(), p.slice(idx + 1)); // ".claude/..." onto home
    try { fs.accessSync(remapped, fs.constants.R_OK); return remapped; } catch (_) {}
  }
  return p;
}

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
    lines = fs.readFileSync(resolveTranscriptPath(transcriptPath), 'utf8').split('\n').filter(Boolean);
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

module.exports = { lastAssistantText, resolveTranscriptPath };
