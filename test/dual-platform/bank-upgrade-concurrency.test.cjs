'use strict';
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const { loadWebSource, runWebScripts } = require('./source-tools.cjs');

test('旧题库两个窗口启动后各改一题，补齐的分组与更新时间不变成整库元数据改写', async () => {
  const adapter = readFileSync(path.resolve(__dirname, '../../apps/desktop/frontend/adapter.js'), 'utf8');
  const upgrade = loadWebSource().functionSource('upgradeState');
  const questions = ['q1', 'q2'].map((id) => ({ id, type: 'single', question: id, options: [], answer: [] }));
  const sparse = {
    schemaVersion: 1,
    banks: [{ id: 'legacy', name: '旧库', questions }],
    records: [],
    settings: {},
    favorites: {},
    wrongBook: {},
    crossPlatformMeta: {},
    activeBankId: 'legacy',
  };
  const requests = [];
  for (const index of [0, 1]) {
    const context = vm.createContext({
      structuredClone,
      ShirohaBrowser: {},
      ShirohaBrowserCredentials: {},
      ShirohaSaveQueue: { create() {} },
      ShirohaDesktopHost: {
        invoke(command, args) {
          if (command === 'local_initialize') { return { hasData: true, revision: 1, generation: 'g' }; }
          if (args?.query?.kind === 'summary') { return { revision: 1, generation: 'g', snapshot: structuredClone(sparse) }; }
          if (args?.query?.kind === 'details') { return structuredClone(questions); }
          assert.equal(command, 'local_commit');
          assert.equal(args.expectedRevision, 1);
          requests.push(args.changes);
          return { revision: 2 + index };
        },
      },
      CURRENT_SCHEMA_VERSION: 1,
      pagination: { resetAfterRestore() {} },
      savedQuestions: { upgrade() {} },
      normalizeAiConfigV99: () => ({ rememberKey: false }),
      practiceScopeV8916() {},
      now: () => String(index),
    });
    runWebScripts(context, ['banks/metadata.js']);
    context.pickBankGroupNameFromJsonV58 = context.ShirohaBankMetadata.pickGroupNameFromJson;
    vm.runInContext(adapter, context);
    const { storage } = context.ShirohaPlatform;
    await storage.initialize();
    context.state = await storage.read();
    vm.runInContext(`${upgrade}\nupgradeState();`, context);
    await storage.ensureQuestions(context.state, questions.map(({ id }) => ({ bankId: 'legacy', questionId: id })));
    context.state.banks[0].questions[index].question += ' 修改';
    context.state.banks[0].updatedAt = `提交 ${index}`;
    await storage.write(context.state, `edit-${index}`, 1);
  }
  const headers = requests.map((changes) => structuredClone(changes.filter(({ kind }) => kind === 'header_field')));
  assert.deepEqual(headers[0], headers[1]);
  for (const [index, changes] of requests.entries()) {
    assert.deepEqual(Array.from(changes, ({ kind }) => kind).filter((kind) => kind !== 'header_field'), ['touch_bank', 'put_question']);
    assert.equal(changes.find(({ kind }) => kind === 'put_question').question.id, questions[index].id);
  }
});
