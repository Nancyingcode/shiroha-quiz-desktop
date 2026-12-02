import assert from 'node:assert/strict';
import test from 'node:test';
import { create } from '../frontend/window-sync.js';

test('restore acknowledgement freezes only an idle page until its matching release', async () => {
  const events = new Map();
  const replies = /** @type {Record<string, unknown>[]} */ ([]);
  const locks = /** @type {boolean[]} */ ([]);
  let busy = true;
  const sync = create({
    host: {
      listen: async (event, handler) => events.set(event, handler),
      invoke: async (_command, response) => replies.push(response),
    },
    busy: () => busy,
    lock: (value) => locks.push(value),
    blocked: () => {},
    refresh: async () => {},
    report: (error) => assert.fail(String(error)),
  });
  await sync.start();
  await events.get('quiz-restore-probe')('first');
  busy = false;
  await events.get('quiz-restore-probe')('second');
  await events.get('quiz-restore-release')('first');
  assert.equal(sync.frozen(), true);
  await events.get('quiz-restore-release')('second');
  assert.deepEqual(replies, [{ ticket: 'first', ready: false }, { ticket: 'second', ready: true }]);
  assert.deepEqual(locks, [true, false]);
});
