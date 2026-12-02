'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { IMAGE, webState } = require('./fixtures/dataset.cjs');
const { loadWeb, plain } = require('./web-source.cjs');
require('../../apps/web/platform/validation.js');
require('../../apps/web/quiz-core.js');
require('../../apps/web/questions/rich-content.js');
require('../../apps/web/banks/metadata.js');
require('../../apps/web/backup-core.js');
require('../../apps/web/backup/export.js');
require('../../apps/web/backup/migration-data.js');

const api = globalThis.ShirohaMigrationData;
const { api: legacy, context } = loadWeb();
const mergeBanks = context.ShirohaBackupData.create({
  makeId: (_prefix, index) => `merged-${index}`,
  now: () => '合并时刻',
  normalizeBankGroupNameV58: context.ShirohaBankMetadata.normalizeGroupName,
  bankNameKeyV58: context.ShirohaBankMetadata.bankNameKey,
  backupRecordConverters: {},
}).mergeBackupBanksV23;

function full(state) {
  return plain(legacy.buildBackupPayloadV23(state.banks, 'all_data', true, state));
}

test('换机保留原始题干排版、图片位置、合法扩展、题序及历史，同时排除设备设置和绑定', () => {
  const state = webState();
  state.banks[0].questions[0].question = '';
  state.records[0].review = { version: 1, items: [{ detailIndex: 1, questionId: 'deleted-question', sourceBankId: 'bank-a' }] };
  state.settings.practiceProgressV58916 = { 'bank-a': { nextIndex: 3 } };
  const expected = structuredClone(state);
  state.settings.aiImportV99.apiKey = 'fake-key';
  state.serviceConfigurations = { webdav: { password: 'fake-password' } };
  const serialized = JSON.stringify(api.createBackup(state, full));
  assert.doesNotMatch(serialized, /fake-key|fake-password|serviceConfigurations/);
  const ordinaryImport = legacy.normalizeBackupPayloadV23(JSON.parse(serialized), 'backup.json');
  assert.deepEqual(plain(ordinaryImport.records), expected.records);
  const candidate = api.readBackup(JSON.parse(serialized));
  assert.deepEqual(candidate, expected);
  assert.deepEqual(api.summary(candidate), { banks: 2, questions: 8, images: 1, wrong: 1, favorites: 2, records: 1 });
  const reordered = { ...candidate, settings: Object.fromEntries(Object.entries(candidate.settings).reverse()) };
  api.assertEquivalent(expected, reordered);
  candidate.records[0].duration += 1;
  assert.throws(() => api.assertEquivalent(expected, candidate), /记录|复核/);
});

test('旧完整 JSON 转回本端题型，恢复图片显示，保留原时间和空题干', () => {
  const state = webState();
  state.banks[0].questions[0].question = '';
  const legacy = full(state);
  const restored = api.readBackup(legacy);
  assert.equal(restored.banks[0].questions[0].question, '');
  assert.equal(restored.banks[0].questions[0].type, 'single');
  assert.equal(restored.banks[0].updatedAt, state.banks[0].updatedAt);
  const richStem = restored.banks[0].questions.at(-1).question;
  assert.ok(richStem.indexOf(IMAGE) >= 0 && richStem.indexOf(IMAGE) < richStem.indexOf('求观测结果'));
  assert.deepEqual(restored.records, state.records);
  assert.equal(legacy.banks[0].questions[0].type, 'SINGLE');
});

test('题干原文字面占位和图名相同时，新文件保留原题，旧文件在位置不唯一时拒绝猜测', () => {
  const state = webState();
  const question = state.banks[0].questions[0];
  question.question = `【图】\n请保留上行文字。\n![图](${IMAGE})\n计算结果。`;
  assert.throws(() => api.readBackup(full(state)), /图片位置/);
  const backup = api.createBackup(state, full);
  assert.deepEqual(api.readBackup(backup).banks, state.banks);
  assert.deepEqual(backup.webState.banks, api.createBackup(state, full).webState.banks);
  question.question = `![图](${IMAGE})\n图间内容\n![图](${IMAGE})`;
  assert.match(api.readBackup(full(state)).banks[0].questions[0].question, /!\[图\][\s\S]*图间内容[\s\S]*!\[图\]/);
});

test('迁移读写只接受桌面可用的 AI 接口，拒绝隐含授权的旧 Web 地址且不回显内容', () => {
  const secret = 'fixture-private-signature';
  for (const unsafe of [
    `https://ai.example.invalid/chat?sig=${secret}`,
    `https://ai.example.invalid/chat#${secret}`,
    ` https://user:${secret}@ai.example.invalid/chat`,
    { legacyCredential: secret },
  ]) {
    const state = webState();
    const backup = full(state);
    state.settings.aiImportV99.endpoint = unsafe;
    backup.webState.settings.aiImportV99.endpoint = unsafe;
    backup.settings.aiImportV99.endpoint = unsafe;
    for (const operation of [() => api.createBackup(state, full), () => api.readBackup(backup)]) {
      assert.throws(operation, (error) => !error.message.includes(secret));
    }
  }
  const state = webState();
  state.settings.aiImportV99.endpoint = '';
  assert.deepEqual(api.readBackup(api.createBackup(state, full)).settings, state.settings);
  state.settings.aiImportV99.model = { legacyCredential: secret };
  assert.throws(() => api.createBackup(state, full), (error) => !error.message.includes(secret));
});

test('迁移诊断以数据类别和序号定位，不回显不受信的字段名或历史 ID', () => {
  const secret = 'fixture-private-signature';
  const state = webState();
  state.records[0].id = secret;
  state.records[0].review = { version: 1, items: [{ detailIndex: 999 }] };
  assert.throws(() => api.createBackup(state, full), (error) => /记录/.test(error.message) && !error.message.includes(secret));
  delete state.records[0].review;
  state.records[0].extensions = { [secret]: { images: [{ src: 'file:///missing.png' }] } };
  assert.throws(() => api.createBackup(state, full), (error) => /图片/.test(error.message) && !error.message.includes(secret));
});

test('较早完整备份中的跨端收藏快照保留原始快照和时间', () => {
  const state = webState();
  const legacy = full(state);
  delete legacy.webState.crossPlatformMeta;
  const history = state.crossPlatformMeta.favoriteQuestions['bank-a']['deleted-question'];
  legacy.crossPlatform = {
    schemaVersion: 1,
    favoriteQuestions: [{ bankId: 'bank-a', ...history }],
  };
  assert.deepEqual(api.readBackup(legacy).crossPlatformMeta, state.crossPlatformMeta);
});

test('只有汇总的早期记录保留显式空明细和空复盘', () => {
  const state = webState();
  state.records = [{ id: 'old-summary', total: 12, details: null, review: null, reviewSummary: null }];
  assert.deepEqual(api.readBackup(api.createBackup(state, full)).records, state.records);
});

test('显式空题库保留旧训练与已删除题快照中的图片', () => {
  const state = { ...webState(), banks: [], activeBankId: '' };
  assert.deepEqual(api.readBackup(api.createBackup(state, full)), state);
  assert.equal(api.summary(state).images, 1);
});

test('旧格式、未知版本、重复标识、冲突副本和残缺数据在提交前报错', () => {
  for (const change of [
    (x) => {
      x.kind = 'shiroha_quiz_web_native_backup';
    },
    (x) => {
      x.schemaVersion = 99;
    },
    (x) => {
      x.version = 99;
    },
    (x) => {
      x.banks.push(x.banks[0]);
    },
    (x) => {
      x.records.push(x.records[0]);
    },
    (x) => {
      x.banks[0].questions[0].type = 'NEW_TYPE';
    },
    (x) => {
      x.webState.favorites = {};
    },
    (x) => {
      delete x.records; delete x.webState.records;
    },
    (x) => {
      x.banks[0].questions[0].images = [{ localPath: 'assets/missing.png' }];
    },
    (x) => {
      x.banks[0].questions[0].question = '![图](file:///D:/image.png)';
    },
    (x) => {
      x.records[0].review = { version: 1, items: [{ detailIndex: 999 }] };
    },
  ]) {
    const backup = full(webState());
    change(backup);
    assert.throws(() => api.readBackup(backup));
  }
});

test('同一图片跨题干和复盘只解码一次，解码失败保留原快照并报出所属数据', async () => {
  const state = webState();
  let attempts = 0;
  await api.verifyImages(state, async (blob) => {
    assert.equal(blob.type, 'image/png');
    attempts += 1;
  });
  assert.equal(attempts, 1);
  await assert.rejects(api.verifyImages(state, async () => {
    throw new Error('测试解码失败');
  }), /图片/);
});

test('在浏览器容许按内容识别图片时仍拒绝与原生媒体格式不符的 MIME', async () => {
  const state = webState();
  state.records[0].details[0].question = IMAGE.replace('image/png', 'image/jpeg');
  await assert.rejects(api.verifyImages(state, async () => {}), /图片/);
});

test('严格合并保留两边原文与时间，在映射后的题库下仍能查到题目、错题、收藏和复盘', () => {
  const target = webState();
  const source = webState();
  source.records[0].id = 'incoming-history';
  source.records[0].bankName = '训练当时的题库名称';
  source.records[0].details[0].sourceBankName = '训练当时的来源名称';
  source.banks[0].questions[0].question = '';
  const before = structuredClone(target);
  const merged = api.mergeSnapshot(target, source, mergeBanks);
  const bank = merged.banks[target.banks.length];
  assert.deepEqual(target, before);
  assert.deepEqual(merged.banks.slice(0, 2), target.banks);
  assert.notEqual(bank.id, source.banks[0].id);
  assert.match(bank.name, /_导入1$/);
  assert.deepEqual(bank, { ...source.banks[0], id: bank.id, name: bank.name });
  assert.deepEqual(merged.settings, target.settings);
  assert.equal(merged.activeBankId, target.activeBankId);
  assert.deepEqual(merged.wrongBook[bank.id], source.wrongBook['bank-a']);
  assert.deepEqual(merged.crossPlatformMeta.favoriteQuestions[bank.id], source.crossPlatformMeta.favoriteQuestions['bank-a']);
  assert.equal(merged.records.at(-1).details[0].sourceBankId, bank.id);
  assert.equal(merged.records.at(-1).bankName, source.records[0].bankName);
  assert.equal(merged.records.at(-1).details[0].sourceBankName, source.records[0].details[0].sourceBankName);
  assert.deepEqual(merged.records[0], target.records[0]);
  assert.throws(() => api.mergeSnapshot(target, target, mergeBanks), /记录/);
});

test('空库移入带历史快照的孤立学习条目；无库来源与目标身份冲突时取消', () => {
  const source = webState();
  const target = webState();
  source.records[0].id = 'source';
  source.banks = [];
  source.activeBankId = '';
  assert.throws(() => api.mergeSnapshot(target, source, mergeBanks), /来源|关联/);
  target.banks = [];
  target.records = [];
  target.favorites = {};
  target.wrongBook = {};
  target.crossPlatformMeta = {};
  target.activeBankId = '';
  const merged = api.mergeSnapshot(target, source, mergeBanks);
  assert.deepEqual(merged.wrongBook, source.wrongBook);
  assert.deepEqual(merged.favorites, source.favorites);
  assert.deepEqual(merged.crossPlatformMeta, source.crossPlatformMeta);
  assert.deepEqual(merged.records, source.records);
  target.records.push({ id: 'target', bankId: 'bank-a' });
  const incoming = webState();
  assert.throws(() => api.mergeSnapshot(target, incoming, mergeBanks), /来源|关联/);
});
