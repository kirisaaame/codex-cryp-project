// JSON.parse alone silently accepts duplicate object keys. Check tokens separately.
export function parseStrict(text) {
  if (text.length > 65536 || new TextEncoder().encode(text).length > 65536) throw new Error('FRAME_TOO_LARGE');
  const value = JSON.parse(text);
  const stack = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') {
      const start = i;
      for (i++; i < text.length; i++) {
        if (text[i] === '\\') i++;
        else if (text[i] === '"') break;
      }
      let after = i + 1;
      while (/\s/.test(text[after] ?? '') && after < text.length) after++;
      const token = JSON.parse(text.slice(start, i + 1));
      if (!token.isWellFormed()) throw new Error('MALFORMED_MESSAGE');
      if (text[after] === ':') {
        const keys = stack.at(-1);
        if (!(keys instanceof Set) || keys.has(token)) throw new Error('MALFORMED_MESSAGE');
        keys.add(token);
      }
    } else if (ch === '{' || ch === '[') {
      stack.push(ch === '{' ? new Set() : null);
      if (stack.length > 16) throw new Error('MALFORMED_MESSAGE');
    } else if (ch === '}' || ch === ']') stack.pop();
    else if ((ch === '-' || /[0-9]/.test(ch))) {
      const start = i;
      while (/[0-9.eE+-]/.test(text[i + 1] ?? '')) i++;
      const token = text.slice(start, i + 1);
      const number = Number(token);
      const probe = value?.protocol_version === 'web-demo/1' && value.type === 'CertificateResult';
      if (!Number.isFinite(number) || (!probe && (!Number.isSafeInteger(number) || /[.eE]/.test(token)))) {
        throw new Error('MALFORMED_MESSAGE');
      }
    }
  }
  return value;
}
