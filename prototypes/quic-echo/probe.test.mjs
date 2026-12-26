import test from 'node:test';
import assert from 'node:assert/strict';
import { encodeId, readId } from './public/probe.mjs';

const reader = (...parts) => new ReadableStream({
  start(controller) {
    for (const part of parts) controller.enqueue(Uint8Array.from(part));
    controller.close();
  },
}).getReader();

test('probe encodes a big-endian u32, including both bounds', async () => {
  assert.deepEqual([...encodeId(0x10203040)], [16, 32, 48, 64]);
  for (const n of [0, 0xffffffff]) assert.equal(await readId(reader(encodeId(n))), n);
  for (const n of [-1, 0x100000000, 0.5, NaN]) assert.throws(() => encodeId(n));
});

test('readId accepts byte splits and requires FIN after exactly four bytes', async () => {
  assert.equal(await readId(reader([0], [0], [3], [233])), 1001);
  await assert.rejects(readId(reader([0, 0, 1])), /不完整/);
  await assert.rejects(readId(reader([0, 0, 1, 2], [3])), /过长/);
});
