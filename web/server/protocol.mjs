import { readFileSync } from 'node:fs';
import Ajv from 'ajv/dist/2020.js';

const schema = JSON.parse(readFileSync(new URL('../../docs/protocol/client-message.schema.json', import.meta.url)));
const validate = new Ajv({ allErrors: true, strict: false }).compile(schema);
export const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

// JSON.parse alone silently accepts duplicate object keys. Check tokens separately.
export function parseStrict(text) {
  if (Buffer.byteLength(text) > 65536) throw new Error('FRAME_TOO_LARGE');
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

export function decode(text) {
  let msg;
  try { msg = parseStrict(text); }
  catch (e) { return { error: e.message === 'FRAME_TOO_LARGE' ? e.message : 'MALFORMED_MESSAGE', command_id: null }; }
  if (!validate(msg)) {
    const errors = validate.errors;
    const error = msg?.protocol_version !== 1 ? 'UNSUPPORTED_VERSION'
      : errors.some(e => e.keyword === 'additionalProperties') ? 'UNKNOWN_FIELD' : 'MALFORMED_MESSAGE';
    return { error, command_id: uuidPattern.test(msg?.command_id) ? msg.command_id : null };
  }
  return { message: msg };
}

export function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
  return JSON.stringify(value);
}
