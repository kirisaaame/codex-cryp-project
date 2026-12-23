import { parseStrict } from './strict.mjs';
export { parseStrict };
import { readFileSync } from 'node:fs';
import Ajv from 'ajv/dist/2020.js';

const schema = JSON.parse(readFileSync(new URL('./client-message.schema.json', import.meta.url)));
const validate = new Ajv({ allErrors: true, strict: false }).compile(schema);
export const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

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
