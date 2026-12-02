const test = require('node:test');
const assert = require('node:assert/strict');
const { webcrypto } = require('node:crypto');
const vm = require('node:vm');
const { runWebScripts } = require('./source-tools.cjs');

function setup() {
  const scope = vm.createContext({ Blob, crypto: webcrypto, TextDecoder, structuredClone });
  runWebScripts(scope, ['backup/migration.js']);
  const current = { banks: [], records: [{ id: 'local' }], settings: {} };
  const incoming = { banks: [], records: [{ id: 'imported' }], settings: { suppressDefaultBank: true } };
  let snapshot = current;
  let revision = 2;
  const receipt = { generation: 'b', revision: 3, checkpointId: 'before' };
  const calls = [];
  const storage = {
    async latestVersion() {
      return { generation: 'b', revision };
    },
    async readMigrationSnapshot() {
      return { generation: 'b', revision, snapshot: structuredClone(snapshot) };
    },
    async replaceMigrationSnapshot(next, version, id) {
      assert.equal(version.revision, revision);
      assert.ok(id);
      calls.push('replace');
      snapshot = next;
      revision += 1;
      return receipt;
    },
    async commitMigrationMerge(before, after, version) {
      assert.equal(version.revision, revision);
      assert.deepEqual(before, current);
      calls.push('merge');
      snapshot = after;
      revision += 1;
      return { generation: 'b', revision };
    },
    async restoreMigrationCheckpoint(id, version) {
      assert.equal(id, 'before');
      assert.equal(version.revision, revision);
      calls.push('rollback');
      return { generation: 'c', revision: 4 };
    },
  };
  const data = {
    summary: (state) => ({ records: state.records.length }),
    readBackup: (payload) => payload,
    createBackup: (value) => value,
    mergeSnapshot(target, next, merge) {
      if (target.records.some((record) => next.records.some((item) => item.id === record.id))) {
        throw Error('记录 ID 重复');
      }
      const result = structuredClone(target);
      merge(result, next);
      return result;
    },
    assertEquivalent: (left, right) => assert.equal(JSON.stringify(left), JSON.stringify(right)),
    async verifyImages() {},
  };
  const actions = scope.ShirohaMigration.create({
    platform: { storage, files: {}, saves: { async idle() {}, status: () => ({ state: 'saved' }) } },
    data,
    buildFullBackup: (value) => value,
    merge: (target, imported) => target.records.push(...imported.records),
    exclusive: (work) => work(),
    refresh: async () => {},
  });
  const file = (value = incoming) => new File([JSON.stringify(value)], 'backup.json');
  return {
    actions,
    file,
    calls,
    current,
    data,
    advance: () => {
      revision += 1;
    },
  };
}

test('预检只读，取消和目标修订变化都不写入', async () => {
  const {
    actions,
    file,
    calls,
    advance,
  } = setup();
  const preview = await actions.preview(file());
  assert.equal(preview.sha256.length, 64);
  assert.equal(preview.currentCounts.records, 1);
  assert.deepEqual(calls, []);
  await assert.rejects(actions.apply(preview, 'overwrite', () => false));
  advance();
  await assert.rejects(actions.apply(preview, 'overwrite'), /重新预览/);
  assert.deepEqual(calls, []);
});

test('替换绑定提交前恢复点，复核失败明确显示已写入且可回退', async () => {
  const {
    actions,
    file,
    calls,
    data,
  } = setup();
  const preview = await actions.preview(file());
  data.assertEquivalent = () => {
    throw Error('图片复核失败');
  };
  let committed;
  await assert.rejects(actions.apply(preview, 'overwrite'), (error) => {
    committed = error.receipt;
    return error.committed && committed.checkpointId === 'before';
  });
  await actions.rollback(committed);
  assert.deepEqual(calls, ['replace', 'rollback']);
});

test('迁移按内容识别完整 JSON 与旧 ZIP，允许用户更改文件名', async () => {
  const { actions, file } = setup();
  const renamed = new File([file()], '旧电脑.zip');
  assert.equal((await actions.preview(renamed)).name, renamed.name);
  const zip = new File([new Uint8Array([0x50, 0x4b, 3, 4])], '备份.json');
  await assert.rejects(actions.preview(zip), /旧 ZIP/);
});

test('合并沿用本机版本，记录 ID 冲突时保留两边原数据', async () => {
  const {
    actions,
    file,
    calls,
    current,
  } = setup();
  await assert.rejects(actions.apply(await actions.preview(file(current)), 'merge'), /记录/);
  assert.deepEqual(calls, []);
  await actions.apply(await actions.preview(file()), 'merge');
  assert.deepEqual(calls, ['merge']);
});

test('导出媒体校验开始后离开页面，不会再调起系统保存框', async () => {
  const { actions, data } = setup();
  let active = true;
  data.createBackup = (value) => ({ ...value, exportedAt: '2026-12-02T12:00:00.000Z' });
  data.assertEquivalent = () => {};
  data.verifyImages = async () => {
    active = false;
  };
  const prepared = await actions.prepareExport();
  await assert.rejects(actions.saveExport(prepared, () => active), /预览已关闭/);
});
