'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { runWebScripts } = require('./source-tools.cjs');

test('同题写入冲突保留草稿，按需对照最新版，用户确认后才重新编辑', async () => {
  const original = { id: 'q', number: 1, question: '原文' };
  const remote = { ...original, question: '其他窗口的题干' };
  const bank = { id: 'b', name: '题库', questions: [original] };
  const state = { banks: [bank] };
  const draft = { selected: new Set() };
  const reads = [];
  let confirmed = false;
  let reloads = 0;
  let clipboard;
  const nodes = new Map();
  function select(id) {
    if (!nodes.has(id)) {
      nodes.set(id, {
        value: '',
        dataset: {},
        classList: { contains: () => true, add() {}, remove() {} },
        contains: () => true,
        focus() {},
        replaceChildren() {},
        append() {},
        insertAdjacentHTML() {},
      });
    }
    return nodes.get(id);
  }
  const context = vm.createContext({
    setTimeout() {},
    navigator: {
      clipboard: {
        writeText(value) {
          clipboard = value;
        },
      },
    },
    ShirohaDialogs: { confirm: () => confirmed },
    ShirohaPlatform: {
      storage: {
        latestQuestions(_id, ids) {
          reads.push(...ids);
          return [remote];
        },
      },
    },
  });
  runWebScripts(context, ['ui/i18n-messages.js', 'ui/i18n.js', 'bank-editor.js']);
  const editor = context.ShirohaBankEditor.create({
    state,
    draft,
    select,
    now: Date.now,
    toast() {},
    scope: { normalizeGroup: () => '', ensureGroupUi() {}, readGroup: () => '', current: () => ({}) },
    data: { normalize: (q) => q, clean: (q) => q, warnings: () => [], loadBanks: () => true, removeReferences() {} },
    preview: { cancelAi() {}, resetAi() {}, closeAi() {}, render() {}, resetSelection() {} },
    navigation: { switchView() {} },
    actions: {
      canStartEdit: () => true,
      async transaction(work) {
        try { await work(); } catch (error) {
          assert.equal(error.code, 'revision_conflict');
          bank.questions = [original];
        }
      },
      save() {
        throw Object.assign(new Error(), { code: 'revision_conflict' });
      },
      reloadForEdit(isCurrent) {
        assert.equal(isCurrent(), true);
        reloads += 1;
        bank.questions = [remote];
        return true;
      },
    },
  });
  await editor.editBankByIdV45(bank.id, { isConnected: true });
  draft.questions[0].question = '本窗口草稿';
  await editor.saveBankEditSessionV45();
  assert.deepEqual(reads, ['q']);
  assert.equal(draft.questions[0].question, '本窗口草稿');
  assert.match(select('#bank-edit-latest').value, /其他窗口的题干/);
  await select('#bank-edit-copy').onclick();
  assert.equal(JSON.parse(clipboard).questions[0].question, '本窗口草稿');
  await select('#bank-edit-reload').onclick();
  assert.equal(reloads, 0);
  assert.equal(draft.questions[0].question, '本窗口草稿');
  confirmed = true;
  await select('#bank-edit-reload').onclick();
  assert.equal(reloads, 1);
  assert.equal(draft.questions[0].question, remote.question);
});
