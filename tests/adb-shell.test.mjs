import test from 'node:test';
import assert from 'node:assert/strict';
import { AdbClient, ADB, encodeMessage } from '../node/adb.mjs';

const enc = new TextEncoder();
function join(...parts) {
  const bytes = new Uint8Array(parts.reduce((length, part) => length + part.length, 0));
  let at = 0;
  for (const part of parts) { bytes.set(part, at); at += part.length; }
  return bytes;
}

function packet(id, data) {
  const bytes = new Uint8Array(5 + data.length);
  bytes[0] = id;
  new DataView(bytes.buffer).setUint32(1, data.length, true);
  bytes.set(data, 5);
  return bytes;
}

async function fixture(features = 'shell_v2') {
  let incoming = new Uint8Array();
  const client = new AdbClient({
    send: (bytes) => bytes.length,
    recv: () => { const bytes = incoming; incoming = new Uint8Array(); return bytes; },
    state: () => ({ state: 'Open', guestEof: false }),
  });
  const deliver = (...messages) => {
    incoming = join(incoming, ...messages);
    client.pump();
  };
  const connected = client.connect();
  deliver(encodeMessage(ADB.A_CNXN, 0x01000001, 4096, enc.encode(`device::features=${features}\0`)));
  await connected;
  return { client, deliver };
}

test('shell v2 retains stdout, stderr and exit when OPEN and all replies arrive in one pump', async () => {
  const { client, deliver } = await fixture();
  const result = client.shell('synthetic command');
  const data = join(packet(1, enc.encode('first\nsecond ✓\n')), packet(2, enc.encode('synthetic error\n')), packet(3, Uint8Array.of(7)));
  deliver(encodeMessage(ADB.A_OKAY, 9, 1), encodeMessage(ADB.A_WRTE, 9, 1, data), encodeMessage(ADB.A_CLSE, 9, 1));
  assert.deepEqual(await result, { stdout: 'first\nsecond ✓\n', stderr: 'synthetic error\n', exitCode: 7 });
  assert.equal(client.streams.size, 0);
});

test('shell v2 retains an early partial header and parses subsequent split output', async () => {
  const { client, deliver } = await fixture();
  const result = client.shell('synthetic split command');
  const data = join(packet(1, enc.encode('split ✓ output\n')), packet(3, Uint8Array.of(0)));
  deliver(encodeMessage(ADB.A_OKAY, 9, 1), encodeMessage(ADB.A_WRTE, 9, 1, data.subarray(0, 3)));
  await Promise.resolve(); // The asynchronous OPEN continuation can now run.
  deliver(encodeMessage(ADB.A_WRTE, 9, 1, data.subarray(3, 13)));
  deliver(encodeMessage(ADB.A_WRTE, 9, 1, data.subarray(13)), encodeMessage(ADB.A_CLSE, 9, 1));
  assert.deepEqual(await result, { stdout: 'split ✓ output\n', stderr: '', exitCode: 0 });
  assert.equal(client.streams.size, 0);
});

test('legacy shell keeps buffering data until close when replies arrive in one pump', async () => {
  const { client, deliver } = await fixture('cmd');
  const result = client.shell('synthetic legacy command');
  deliver(encodeMessage(ADB.A_OKAY, 9, 1), encodeMessage(ADB.A_WRTE, 9, 1, enc.encode('legacy output\n')), encodeMessage(ADB.A_CLSE, 9, 1));
  assert.deepEqual(await result, { stdout: 'legacy output\n', stderr: '', exitCode: null });
  assert.equal(client.streams.size, 0);
});
