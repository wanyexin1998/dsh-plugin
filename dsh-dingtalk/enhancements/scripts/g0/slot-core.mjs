import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { compileFunction } from 'node:vm';

// RC1's package root is a Host stub. Its browser bundle publishes SlotCore through the Client loader.
export async function loadSlotCore(path) {
  let client;
  const window = { __ModuleLoader__: { load({ id, factory }) {
    assert.equal(id, '@deepseek-ai/dsh-client-ui-slots');
    client = factory(name => { throw new Error('Unexpected slot import: ' + name); });
  } } };
  compileFunction(await readFile(path, 'utf8'), ['window'])(window);
  assert.equal(typeof client?.SlotCore, 'function');
  return client.SlotCore;
}
