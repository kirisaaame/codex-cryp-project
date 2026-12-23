// JSON.parse alone silently accepts duplicate object keys. Check tokens separately.
export function parseStrict(text) {
  if (text.length > 65536 || new TextEncoder().encode(text).byteLength > 65536) throw new Error('FRAME_TOO_LARGE');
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
      if (text[after] === ':') {
        const keys = stack.at(-1);
        const key = JSON.parse(text.slice(start, i + 1));
        if (!(keys instanceof Set) || keys.has(key)) throw new Error('MALFORMED_MESSAGE');
        keys.add(key);
      }
    } else if (ch === '{' || ch === '[') {
      stack.push(ch === '{' ? new Set() : null);
      if (stack.length > 16) throw new Error('MALFORMED_MESSAGE');
    } else if (ch === '}' || ch === ']') stack.pop();
  }
  return value;
}

// Small read-only interpreter for the bundled JSON Schema subset. No eval/network refs.
export function matches(schema, value, root = schema) {
  if (schema === true) return true;
  if (schema === false) return false;
  if (schema.$ref && !matches(schema.$ref.slice(2).split('/').reduce((o, k) => o[k], root), value, root)) return false;
  if ('const' in schema && JSON.stringify(value) !== JSON.stringify(schema.const)) return false;
  if (schema.enum && !schema.enum.includes(value)) return false;
  if (schema.type) {
    const type = schema.type;
    if (type === 'null' ? value !== null : type === 'array' ? !Array.isArray(value)
      : type === 'object' ? value === null || typeof value !== 'object' || Array.isArray(value)
      : type === 'integer' ? !Number.isInteger(value) : typeof value !== type) return false;
  }
  if (typeof value === 'number' && ((schema.minimum !== undefined && value < schema.minimum) || (schema.maximum !== undefined && value > schema.maximum))) return false;
  if (typeof value === 'string') {
    const n = [...value].length;
    if (schema.minLength !== undefined && n < schema.minLength || schema.maxLength !== undefined && n > schema.maxLength) return false;
    if (schema.pattern && !new RegExp(schema.pattern, 'u').test(value)) return false;
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems || schema.maxItems !== undefined && value.length > schema.maxItems) return false;
    if (schema.items && !value.every(x => matches(schema.items, x, root))) return false;
  } else if (value && typeof value === 'object') {
    if (schema.required?.some(k => !Object.hasOwn(value, k))) return false;
    if (schema.additionalProperties === false && Object.keys(value).some(k => !Object.hasOwn(schema.properties ?? {}, k))) return false;
    if (schema.maxProperties !== undefined && Object.keys(value).length > schema.maxProperties) return false;
    for (const [key, child] of Object.entries(schema.properties ?? {})) if (Object.hasOwn(value, key) && !matches(child, value[key], root)) return false;
  }
  if (schema.allOf && !schema.allOf.every(s => matches(s, value, root))) return false;
  if (schema.anyOf && !schema.anyOf.some(s => matches(s, value, root))) return false;
  if (schema.if) { const branch = matches(schema.if, value, root) ? schema.then : schema.else; if (branch && !matches(branch, value, root)) return false; }
  return true;
}
