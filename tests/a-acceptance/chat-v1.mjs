// A's executable contract for interoperability tests only. No sockets, cryptography or UI.
import { readFileSync } from 'node:fs';
import Ajv2020 from 'ajv/dist/2020.js';
import { parseStrict } from '../../protocol/strict.mjs';

const schema = JSON.parse(readFileSync(new URL('../../protocol/chat-v1.schema.json', import.meta.url)));
const ajv = new Ajv2020({ ownProperties: true });
export const wire = ajv.compile(schema);
export const plaintext = ajv.getSchema(schema.$id + '#/$defs/plaintext');
export const event = ajv.getSchema(schema.$id + '#/$defs/event');
const fatal = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function invalid() {
  throw new Error('BAD_FRAME');
}

// The caller supplies exactly one complete frame. Stream readers check the prefix before allocation.
export function decodeFrame(frame) {
  if (!(frame instanceof Uint8Array) || frame.byteLength < 4) invalid();
  const n = new DataView(frame.buffer, frame.byteOffset, 4).getUint32(0, false);
  if (n < 1 || n > 4096 || frame.byteLength !== n + 4) invalid();
  let value;
  try {
    value = parseStrict(fatal.decode(frame.subarray(4)));
  } catch {
    invalid(); // Never forward input excerpts or parser details to diagnostics.
  }
  if (!wire(value)) invalid();
  if (value.data !== undefined && Buffer.from(value.data, 'base64').toString('base64') !== value.data) invalid();
  return value;
}

// Stateless boundary checks for the opt-in flow. Durations come from a monotonic local clock.
export function checkOpening(context) {
  if (context.path !== '/game-chat') return 'UNSUPPORTED';
  if (![context.sameBattle, context.twoHumans, context.seatsBound, context.normalBattle].every(x => x === true)) {
    return 'NOT_ELIGIBLE';
  }
  if (context.alreadyOpen !== false) return 'ALREADY_OPEN';
  if (!Number.isFinite(context.waitMs) || context.waitMs < 0 || context.waitMs >= 30000) return 'TIMEOUT';
  return context.bothOpened === true ? 'BOUND' : 'WAIT';
}

export function checkSend({ localVerified, peerConfirmed, sentLastSecond, queued, next }) {
  if (localVerified !== true || peerConfirmed !== true) return 'UNVERIFIED';
  if (!Number.isInteger(next) || next < 2 || next > 0xffff_ffff) return 'BAD_ORDER';
  if (![sentLastSecond, queued].every(x => Number.isInteger(x) && x >= 0)) return 'LIMIT';
  if (sentLastSecond >= 5 || queued >= 16) return 'LIMIT';
  return 'ALLOW';
}

// Reference decisions use trusted service/client observations, never claims from the peer.
// They do not advance sequence counters or replace authenticated opening by the chosen library.
export function checkEnvelope(frame, session) {
  if (!wire(frame) || frame.kind !== 'record') return 'BAD_FRAME';
  if (!Number.isInteger(session.next) || session.next < 1 || session.next > 0xffff_ffff) return 'BAD_ORDER';
  if (frame.generation !== session.generation) return 'STALE';
  if (frame.direction !== session.incoming) return 'BAD_ORDER';
  if (frame.seq < session.next) return 'DUPLICATE';
  if (frame.seq > session.next) return 'GAP';
  return 'EXPECTED';
}

// Call only with the library result for this exact envelope. Never consume content on failure.
export function checkOpened(frame, session, opened) {
  const order = checkEnvelope(frame, session);
  if (order !== 'EXPECTED') return order;
  if (opened?.authenticated !== true) return 'AUTH_FAILED';
  const body = opened.content;
  if (!plaintext(body)) return 'INVALID_CONTENT';
  if (['generation', 'direction', 'seq'].some(key => frame[key] !== body[key])) return 'BAD_ORDER';
  if (body.kind === 'confirm') return 'PEER_CONFIRMED';
  if (session.localVerified !== true || session.peerConfirmed !== true) return 'UNVERIFIED';
  if (body.kind === 'text' && (!body.text.isWellFormed() || Buffer.byteLength(body.text) > 512)) {
    return 'INVALID_CONTENT';
  }
  if (body.kind === 'marker' && (body.battle_id !== session.battle_id || body.round !== session.round)) {
    return 'EXPIRED';
  }
  return 'DELIVER';
}
