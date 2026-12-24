import { readFileSync } from 'node:fs';
import Ajv from 'ajv/dist/2020.js';
import { parseStrict } from './schema.mjs';
export { parseStrict };

const schema = JSON.parse(readFileSync(new URL('./client-message.schema.json', import.meta.url)));
const web = JSON.parse(readFileSync(new URL('./web-demo.schema.json', import.meta.url)));
const ajv = new Ajv({ allErrors: true, strict: false });
const validateGame = ajv.compile(schema);
const validateWeb = ajv.compile({ $defs: web.$defs, $ref: '#/$defs/request' });
export const uuidPattern = new RegExp(schema.$defs.uuid.pattern);

export function decode(text, { allowWeb = false } = {}) {
  let msg;
  try { msg = parseStrict(text); }
  catch (e) { return { error: e.message === 'FRAME_TOO_LARGE' ? e.message : 'MALFORMED_MESSAGE', command_id: null }; }
  const control = allowWeb && msg != null && Object.hasOwn(msg, 'web_demo_version');
  const validate = control ? validateWeb : validateGame;
  if (!validate(msg)) {
    const errors = validate.errors;
    const version = control ? msg.web_demo_version : msg?.protocol_version;
    const error = version !== undefined && version !== 1 ? 'UNSUPPORTED_VERSION'
      : errors.some(e => ['additionalProperties', 'false schema'].includes(e.keyword)) ? 'UNKNOWN_FIELD' : 'MALFORMED_MESSAGE';
    const id = msg?.command_id;
    return { error, command_id: typeof id === 'string' && uuidPattern.test(id) ? id : null };
  }
  return { message: msg };
}

export function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
  return JSON.stringify(value);
}
