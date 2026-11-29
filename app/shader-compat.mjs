// GLES shader generators sometimes retain signed literals in an unsigned
// array index. Remove only the observed identity `(name & maskU) * 1 + 0`.
// The mask establishes unsigned arithmetic; no variable type is inferred.
function codeMask(source) {
  const chars = source.split('');
  const hide = (start, end, fill = ' ') => {
    for (let n = start; n < end; n++) if (chars[n] !== '\n' && chars[n] !== '\r') chars[n] = fill;
  };
  const lineEnd = (text, start) => {
    let end = start;
    while (end < text.length) {
      if (text[end] === '\n' || text[end] === '\r') {
        if (text[end - 1] !== '\\') break;
        if (text[end] === '\r' && text[end + 1] === '\n') end++;
      }
      end++;
    }
    return end;
  };
  // Mask comments first, including ones that begin inside a directive and
  // continue onto another line. Their contents must never become code.
  for (let i = 0; i < source.length;) {
    if (source.startsWith('//', i)) {
      const end = lineEnd(source, i + 2);
      hide(i, end);
      i = end;
      continue;
    }
    if (source.startsWith('/*', i)) {
      const close = source.indexOf('*/', i + 2);
      const end = close < 0 ? source.length : close + 2;
      hide(i, end);
      i = end;
      continue;
    }
    i++;
  }
  const code = chars.join('');
  let lineStart = true;
  for (let i = 0; i < code.length;) {
    if (code[i] === '\n' || code[i] === '\r') { lineStart = true; i++; continue; }
    if (/\s/.test(code[i])) { i++; continue; }
    if (lineStart && code[i] === '#') {
      const end = lineEnd(code, i + 1);
      // A directive is a barrier: an identity must not cross it or alter a macro.
      hide(i, end, '\0');
      i = end;
      continue;
    }
    lineStart = false;
    i++;
  }
  return chars.join('');
}

export function normalizeShaderSource(source) {
  const masked = codeMask(source);
  const identity = /(\[\s*\(\s*[A-Za-z_][A-Za-z0-9_]*\s*&\s*(?:0[xX][0-9a-fA-F]+|[0-9]+)[uU]\s*\)\s*)(\*)(\s*)(1)(\s*)(\+)(\s*)(0)(\s*\])/g;
  const removals = [];
  for (const match of masked.matchAll(identity)) {
    let at = match.index;
    for (let group = 1; group < match.length; group++) {
      if (group === 2 || group === 4 || group === 6 || group === 8) removals.push([at, at + match[group].length]);
      at += match[group].length;
    }
  }
  if (!removals.length) return source;
  let out = '', at = 0;
  for (const [start, end] of removals) {
    out += source.slice(at, start);
    at = end;
  }
  return out + source.slice(at);
}
