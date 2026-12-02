import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

test('each loaded page binds native calls to its own host-issued page id', async () => {
  const source = await readFile(new URL('../frontend/bridge.js', import.meta.url), 'utf8');
  /** @type {(string | undefined)[][]} */
  const calls = [];
  /** @param {string} id */
  function loadPage(id) {
    /** @param {string} command @param {{pageId?: string}} [args] */
    const invokeNative = async (command, args) => {
      calls.push([id, command, args?.pageId]);
      return command === 'local_page' ? id : null;
    };
    const context = vm.createContext({
      invokeNative,
      invoke: invokeNative,
      getCurrentWindow: () => ({ listen() {} }),
    });
    vm.runInContext(source.replace(/^import .*;$/gm, ''), context);
    return context.ShirohaDesktopHost;
  }

  const a = loadPage('a');
  const b = loadPage('b');
  await a.invoke('local_file', { pageId: 'b' });
  await b.invoke('local_task', { pageId: 'a' });
  await a.invoke('service_credential', {});
  assert.deepEqual(calls, [
    ['a', 'local_page', undefined], ['a', 'local_file', 'a'],
    ['b', 'local_page', undefined], ['b', 'local_task', 'b'],
    ['a', 'service_credential', 'a'],
  ]);
});
