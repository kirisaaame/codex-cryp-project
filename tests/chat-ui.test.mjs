import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CHAT_NODE_IDS, bindChat, canSendChat, chatErrorText, chatEvent, chatStatus, createChatState,
  endChat, fingerprintDisplay, markConfirmSent, prepareUserMessage, receiveChatContent,
  renderChatStateLabel, sanitizeChatEvents, setFingerprint, utf8ByteLength, validateChatText, verifyLocalFingerprint,
} from '../web/chat/model.mjs';
import { plaintext as validatePlaintext, event as validateEvent } from './a-acceptance/chat-v1.mjs';

const FP = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const BATTLE = '11111111-1111-4111-8111-111111111111';
const SNAP = Object.freeze({ battle_id: BATTLE, round: 3 });

function unlocked(role = 'initiator', generation = 7) {
  let s = bindChat(createChatState(), { generation, role });
  s = setFingerprint(s, FP);
  const verified = verifyLocalFingerprint(s, `${FP.slice(0, 32)} ${FP.slice(32).toUpperCase()}`);
  assert.equal(verified.ok, true);
  s = markConfirmSent(verified.state);
  const result = receiveChatContent(s, {
    v: 1, generation, direction: role === 'initiator' ? 'r2i' : 'i2r', seq: 1, kind: 'confirm',
  }, SNAP);
  assert.equal(result.ok, true);
  assert.equal(result.confirm, true);
  return result.state;
}

test('text and fingerprint validation follow the byte and Unicode limits', () => {
  assert.equal(validateChatText('a'.repeat(512)).ok, true);
  assert.equal(validateChatText('a'.repeat(513)).ok, false);
  assert.equal(utf8ByteLength('中'.repeat(170)), 510);
  assert.equal(validateChatText('中'.repeat(170)).bytes, 510);
  assert.equal(validateChatText('中'.repeat(171)).ok, false);
  assert.equal(validateChatText('   \n\t').ok, false);
  assert.equal(validateChatText('\ud800').ok, false);
  assert.equal(validateChatText('好的😀').ok, true);
  assert.equal(validateChatText(' 好 ').ok, true);
  assert.equal(fingerprintDisplay(FP), FP.match(/.{4}/g).join(' '));
  assert.equal(fingerprintDisplay(`${FP.slice(0, 4)}:${FP.slice(4)}`).replaceAll(' ', ''), FP);
});

test('local verification gates sending until peer encrypted confirm is received', () => {
  let s = bindChat(createChatState(), { generation: 3, role: 'initiator' });
  assert.equal(chatStatus(s), 'bound');
  assert.equal(renderChatStateLabel(s), '已绑定，等待握手摘要');
  s = setFingerprint(s, FP);
  assert.equal(canSendChat(s), false);
  assert.equal(markConfirmSent(s).confirmSent, false);
  assert.equal(chatStatus(s), 'verifying');

  const mismatch = verifyLocalFingerprint(s, 'deadbeef');
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.code, 'AUTH_FAILED');
  assert.equal(mismatch.state.error, 'AUTH_FAILED');
  assert.equal(canSendChat(mismatch.state), false);

  const verified = verifyLocalFingerprint(s, FP);
  assert.equal(verified.ok, true);
  assert.equal(verified.confirm.kind, 'confirm');
  assert.equal(verified.confirm.seq, 1);
  assert.equal(validatePlaintext(verified.confirm), true);
  assert.equal(canSendChat(verified.state), false);
  const sent = markConfirmSent(verified.state);
  assert.equal(sent.confirmSent, true);
  assert.equal(canSendChat(sent), false, 'own confirm alone cannot unlock');

  const peer = receiveChatContent(sent, {
    v: 1, generation: 3, direction: 'r2i', seq: 1, kind: 'confirm',
  }, SNAP);
  assert.equal(peer.ok, true);
  assert.equal(peer.state.peerConfirmed, true);
  assert.equal(canSendChat(peer.state), true);
  assert.equal(chatStatus(peer.state), 'unlocked');
});

test('prepared text and marker plaintexts satisfy A schema and preserve seq', () => {
  let s = unlocked();
  const text = prepareUserMessage(s, { kind: 'text', text: '中路优先，别省技能' }, SNAP);
  assert.equal(text.ok, true);
  assert.equal(text.plaintext.seq, 2);
  assert.equal(text.plaintext.direction, 'i2r');
  assert.equal(validatePlaintext(text.plaintext), true);
  s = text.state;

  const marker = prepareUserMessage(s, { kind: 'marker', mark: 'focus' }, SNAP);
  assert.equal(marker.ok, true);
  assert.equal(marker.plaintext.seq, 3);
  assert.equal(validatePlaintext(marker.plaintext), true);
  s = marker.state;

  const bad = prepareUserMessage(s, { kind: 'text', text: '   ' }, SNAP);
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'INVALID_CONTENT');
  assert.equal(bad.state.outgoingSeq, 3, 'rejected text never consumes seq');
  assert.equal(prepareUserMessage(s, { kind: 'marker', mark: 'taunt' }, SNAP).code, 'INVALID_CONTENT');
  assert.equal(prepareUserMessage(s, { kind: 'marker', mark: 'heal' }, null).code, 'INVALID_CONTENT');
  assert.equal(prepareUserMessage(s, { kind: 'marker', mark: 'heal' }, { battle_id: BATTLE, round: 0 }).code, 'INVALID_CONTENT');
  assert.equal(prepareUserMessage(setFingerprint(s, FP), { kind: 'text', text: 'hi' }, SNAP).code, 'UNVERIFIED');

  const responder = unlocked('responder', 9);
  const reply = prepareUserMessage(responder, { kind: 'text', text: '收到' }, SNAP);
  assert.equal(reply.plaintext.direction, 'r2i');
  assert.equal(reply.plaintext.generation, 9);
  assert.equal(validatePlaintext(reply.plaintext), true);
});

test('marker battle ids require lowercase UUID v4 on send and receive', () => {
  const s = unlocked();
  const badIds = [
    'invalid-id',
    '11111111-1111-1111-8111-111111111111',
    '11111111-1111-4111-C111-111111111111',
    '11111111-1111-4111-8111-11111111111G',
    '11111111-1111-4111-8111-111111111111 ',
  ];
  for (const battleId of badIds) {
    const sent = prepareUserMessage(s, { kind: 'marker', mark: 'focus' }, { battle_id: battleId, round: 3 });
    assert.equal(sent.ok, false, battleId);
    assert.equal(sent.code, 'INVALID_CONTENT', battleId);
    assert.equal(sent.state.outgoingSeq, s.outgoingSeq, 'invalid snapshot never consumes seq');
    assert.equal(validatePlaintext({
      v: 1, generation: 7, direction: 'i2r', seq: 2, kind: 'marker', battle_id: battleId, round: 3, mark: 'focus',
    }), false);
  }
  const valid = prepareUserMessage(s, { kind: 'marker', mark: 'focus' }, SNAP);
  assert.equal(valid.ok, true);
  assert.equal(validatePlaintext(valid.plaintext), true);

  const invalidIncoming = receiveChatContent(s, {
    v: 1, generation: 7, direction: 'r2i', seq: 2, kind: 'marker', battle_id: 'invalid-id', round: 3, mark: 'focus',
  }, SNAP);
  assert.equal(invalidIncoming.ok, false);
  assert.equal(invalidIncoming.code, 'INVALID_CONTENT');
  assert.equal(invalidIncoming.state.error, 'INVALID_CONTENT');
  assert.equal(invalidIncoming.state.history.length, 0);
  assert.equal(invalidIncoming.state.nextIncoming, 1, 'invalid inner payload does not advance receive seq');

  const expired = receiveChatContent(s, {
    v: 1, generation: 7, direction: 'r2i', seq: 2, kind: 'marker', battle_id: BATTLE, round: 2, mark: 'focus',
  }, SNAP);
  assert.equal(expired.ok, true);
  assert.equal(expired.shown, false);
  assert.equal(expired.code, 'EXPIRED');
  assert.equal(expired.state.error, null);
  assert.equal(expired.state.history.length, 0);
  assert.equal(expired.state.nextIncoming, 3);
});

test('incoming content rejects wrong order, gaps, duplicates, stale generations and expired markers', () => {
  let s = unlocked();
  assert.equal(receiveChatContent(s, { v: 1, generation: 7, direction: 'r2i', seq: 1, kind: 'text', text: 'x' }, SNAP).code, 'BAD_ORDER');
  assert.equal(receiveChatContent(s, { v: 1, generation: 6, direction: 'r2i', seq: 2, kind: 'text', text: 'x' }, SNAP).code, 'STALE');
  const text = { v: 1, generation: 7, direction: 'r2i', seq: 2, kind: 'text', text: '<img src=x onerror=1> **纯文本**' };
  const got = receiveChatContent(s, text, SNAP);
  assert.equal(got.ok, true);
  assert.equal(got.shown, true);
  assert.equal(got.state.history.at(-1).text, text.text);
  s = got.state;
  const dup = receiveChatContent(s, text, SNAP);
  assert.equal(dup.code, 'DUPLICATE');
  assert.equal(dup.ok, false);
  assert.equal(dup.state.ended, false);
  assert.equal(dup.state.history.length, 1);
  const gap = receiveChatContent(s, { v: 1, generation: 7, direction: 'r2i', seq: 4, kind: 'text', text: 'x' }, SNAP);
  assert.equal(gap.code, 'GAP');
  assert.equal(gap.state.error, 'GAP');
  assert.equal(canSendChat(gap.state), false);

  const marker = { v: 1, generation: 7, direction: 'r2i', seq: 3, kind: 'marker', battle_id: BATTLE, round: 3, mark: 'heal' };
  const fresh = receiveChatContent(s, marker, SNAP);
  assert.equal(fresh.ok, true);
  assert.equal(fresh.shown, true);
  assert.equal(fresh.state.history.at(-1).label, '求治疗');
  s = fresh.state;
  const stale = receiveChatContent(s, { ...marker, seq: 4, round: 2 }, SNAP);
  assert.equal(stale.ok, true);
  assert.equal(stale.shown, false);
  assert.equal(stale.code, 'EXPIRED');
  assert.equal(stale.state.history.length, 2, 'expired marker is not added to history');
  assert.equal(stale.state.nextIncoming, 5);
  assert.equal(stale.state.ended, false);
  const extra = receiveChatContent(stale.state, { ...marker, seq: 5, text: 'secret' }, SNAP);
  assert.equal(extra.ok, false);
  assert.equal(extra.code, 'BAD_ORDER');
});

test('history is capped at 50 and endChat clears identity state', () => {
  let s = unlocked();
  for (let seq = 2; seq <= 56; seq++) {
    const got = receiveChatContent(s, { v: 1, generation: 7, direction: 'r2i', seq, kind: 'text', text: `消息${seq}` }, SNAP);
    assert.equal(got.ok, true);
    s = got.state;
  }
  assert.equal(s.history.length, 50);
  assert.equal(s.history[0].text, '消息7');
  assert.equal(s.history.at(-1).seq, 56);
  const ended = endChat(s, 'ENDED');
  assert.equal(ended.fingerprint, null);
  assert.equal(ended.history.length, 0);
  assert.equal(ended.generation, 0);
  assert.equal(ended.ended, true);
  assert.equal(canSendChat(ended), false);
  assert.match(chatErrorText('AUTH_FAILED'), /身份认证失败/);
});

test('chat events accept exactly the nine nodes and reject raw or identifying fields', () => {
  assert.deepEqual(CHAT_NODE_IDS, ['select', 'handshake', 'derive', 'verify', 'encrypt', 'relay', 'authenticate', 'deliver', 'block']);
  const samples = [
    { alias: 'C1', node: 'select', source: 'client', result: 'tactics' },
    { alias: 'C1', node: 'handshake', source: 'client', result: 'started' },
    { alias: 'C1', node: 'derive', source: 'client', result: 'ready' },
    { alias: 'C1', node: 'verify', source: 'client', result: 'verified' },
    { alias: 'C1', node: 'encrypt', source: 'sender', result: 'written', direction: 'i2r', seq: 2 },
    { alias: 'C1', node: 'relay', source: 'server', result: 'written', direction: 'i2r', seq: 2 },
    { alias: 'C1', node: 'authenticate', source: 'receiver', result: 'passed', direction: 'i2r', seq: 2 },
    { alias: 'C1', node: 'deliver', source: 'receiver', result: 'delivered', direction: 'i2r', seq: 2 },
    { alias: 'C1', node: 'block', source: 'receiver', result: 'AUTH_FAILED', direction: 'i2r', seq: 2 },
  ];
  for (const sample of samples) {
    const event = chatEvent(sample);
    assert.equal(Object.isFrozen(event), true);
    assert.equal(validateEvent(event), true, JSON.stringify(sample));
  }
  assert.equal(validateEvent(chatEvent({ alias: 'C2', node: 'block', source: 'client', result: 'CANCELLED' })), true);
  for (const bad of [
    { ...samples[0], text: '明文' },
    { ...samples[0], fingerprint: FP },
    { ...samples[0], alias: 'user@example.com' },
    { ...samples[0], node: 'select', result: 'game', direction: 'i2r', seq: 1 },
    { ...samples[4], source: 'client' },
    { ...samples[4], seq: 0 },
    { ...samples[4], seq: 2.5 },
    { ...samples[8], source: 'client' },
    { ...samples[8], result: 'NOT_A_REASON' },
    { alias: 'C1', node: 'block', source: 'receiver', result: 'AUTH_FAILED', direction: 'i2r' },
  ]) {
    assert.throws(() => chatEvent(bad), (error) => error instanceof TypeError);
  }
  assert.equal(sanitizeChatEvents([samples[0], { alias: 'x', node: 'relay', source: 'client', result: 'written' }, samples[5]]).length, 2);
});