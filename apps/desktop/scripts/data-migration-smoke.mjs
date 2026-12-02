import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { armBackupFile } from './backup-restore-smoke.mjs';
import {
  captureExportFiles,
  exportFile,
  replaceFixture,
  setupExportFixture,
} from './bank-operations-smoke.mjs';

/** @typedef {import('playwright-core').Page} Page */
/** @typedef {import('../../web/platform/contracts.d.ts').Snapshot} Snapshot */
/** @typedef {(page:Page) => Promise<Snapshot>} ReadSnapshot */
/** @typedef {{name:string, bytes:number[]}} BackupFile */
/** @typedef {(profile:string) => Promise<Page>} OpenProfile */

/** @param {Page} page */
async function openSettings(page) {
  await page.locator('body[data-storage-state="ready"]').waitFor();
  await page.locator('.nav[data-view="settings"]').click();
  await page.locator('#migration-entry').waitFor();
}

/** @param {Snapshot} actual @param {Snapshot} expected */
function verifyLearning(actual, expected) {
  for (const key of /** @type {const} */ (['banks', 'wrongBook', 'favorites', 'crossPlatformMeta', 'records', 'activeBankId'])) {
    assert.deepEqual(actual[key], expected[key], key);
  }
  assert.deepEqual(actual.settings.practiceProgressV58916, expected.settings.practiceProgressV58916);
}

/** 同题 ID、媒体正文和逐题复盘必须从源库真正落盘后导出。
 * @param {Page} page @param {ReadSnapshot} readSnapshot
 */
async function seedSource(page, readSnapshot) {
  const fixture = await setupExportFixture(page, readSnapshot);
  const [bank] = fixture.banks;
  const question = bank.questions[bank.questions.length - 1];
  const progress = {
    [JSON.stringify(['bank', bank.id, 'all', 'all'])]: {
      nextSessionKey: `${bank.id}#${question.id}`,
      nextIndex: bank.questions.length - 1,
      scopeType: 'BANK',
      scopeValue: bank.id,
      source: 'all',
      type: 'all',
      updatedAt: '2026-12-02T00:00:00.000Z',
    },
  };
  const history = {
    ...fixture.records[0],
    details: [{ questionId: question.id, sourceBankId: bank.id, nativeQuestion: question, chosen: ['A'], correct: true }],
    review: /** @type {const} */ ({
      version: 1,
      completion: 'completed',
      submitMode: 'single',
      timing: 'active',
      items: [{ questionId: question.id, sourceBankId: bank.id, detailIndex: 0 }],
    }),
  };
  await replaceFixture(page, {
    ...fixture,
    records: [history],
    settings: { ...fixture.settings, practiceProgressV58916: progress },
  });
  await page.reload();
  await openSettings(page);
  return readSnapshot(page);
}

/** @param {Page} page */
function restorePointIds(page) {
  return /** @type {Promise<string[]>} */ (page.evaluate(() => Reflect.get(globalThis, 'ShirohaDesktopHost')
    .invoke('local_query', { query: { kind: 'snapshots' } })));
}

/** @param {Page} page @param {BackupFile} file @param {string} hash
 * @param {'overwrite' | 'merge'} mode @param {string} [screenshot]
 */
async function importTransfer(page, file, hash, mode, screenshot) {
  await page.locator('#migration-restore').click();
  await armBackupFile(page, file);
  await page.locator('#migration-open-file').click();
  await page.getByRole('table', { name: '迁移数据对照' }).waitFor();
  await page.locator('#migration-hash-details summary').click();
  await page.locator('#migration-source-sha').fill(hash);
  await page.getByText('SHA-256 与旧电脑一致', { exact: true }).waitFor();
  await page.locator('#migration-hash-details summary').click();
  if (screenshot) { await page.screenshot({ path: screenshot }); }
  const choice = page.getByRole('radio', { name: mode === 'merge' ? /保留两边数据/ : /整机替换/ });
  await choice.check();
  await page.locator('#migration-restore-next').click();
  const dialog = page.locator('#app-dialog[open]');
  await dialog.getByText(mode === 'merge' ? /追加到这台电脑/ : /替换这台电脑的/).waitFor();
  await dialog.locator('[data-dialog-accept]').click();
  await page.getByText('迁移完成', { exact: true }).waitFor();
}

/**
 * 系统文件选择由合成授权交付；实际两份独立 profile、JSON 字节、SQLite、媒体、回执和进程重启都参与验证。
 * @param {OpenProfile} open
 * @param {ReadSnapshot} readSnapshot @param {string} sourceRoot @param {string} targetRoot @param {string} reports
 */
export async function dataMigrationSmoke(open, readSnapshot, sourceRoot, targetRoot, reports) {
  await mkdir(reports, { recursive: true });
  const sourcePage = await open(sourceRoot);
  await sourcePage.locator('body[data-storage-state="ready"]').waitFor();
  const source = await seedSource(sourcePage, readSnapshot);
  await captureExportFiles(sourcePage);
  await sourcePage.locator('#migration-export').click();
  await sourcePage.locator('#migration-export-save').waitFor();
  await sourcePage.screenshot({ path: path.join(reports, 'migration-export.png') });
  const exported = await exportFile(sourcePage, sourcePage.locator('#migration-export-save'));
  const hash = createHash('sha256').update(Buffer.from(exported.bytes)).digest('hex');
  await sourcePage.getByText(hash, { exact: true }).waitFor();
  verifyLearning(await readSnapshot(sourcePage), source);

  const sourceFile = path.join(sourceRoot, 'transfer-fixture.json');
  const destination = path.join(targetRoot, 'transfer-fixture.json');
  await writeFile(sourceFile, Buffer.from(exported.bytes), { flag: 'wx' });
  await copyFile(sourceFile, destination);
  const file = { name: exported.name, bytes: [...await readFile(destination)] };
  const target = await open(targetRoot);
  await openSettings(target);
  const previous = await readSnapshot(target);
  assert.notDeepEqual(source.banks.map((bank) => bank.id), previous.banks.map((bank) => bank.id));
  const screenshot = path.join(reports, 'migration-restore.png');
  await importTransfer(target, file, hash, 'overwrite', screenshot);
  verifyLearning(await readSnapshot(target), source);
  await target.locator('#migration-rollback').click();
  await target.locator('#app-dialog[open] [data-dialog-accept]').click();
  await target.getByText('已恢复迁移前的数据', { exact: true }).waitFor();
  verifyLearning(await readSnapshot(target), previous);
  await target.locator('#migration-back').click();
  const existing = await restorePointIds(target);
  await importTransfer(target, file, hash, 'overwrite');
  const created = (await restorePointIds(target)).filter((id) => !existing.includes(id));
  assert.equal(created.length, 1);

  const restarted = await open(targetRoot);
  await openSettings(restarted);
  verifyLearning(await readSnapshot(restarted), source);
  const recovery = restarted.locator('#native-recovery-panel');
  await recovery.getByRole('button', { name: '读取恢复点' }).click();
  await recovery.getByLabel('本机恢复点', { exact: true }).selectOption(created[0]);
  await recovery.getByRole('button', { name: '恢复选中的数据' }).click();
  await Promise.all([
    restarted.waitForEvent('domcontentloaded'),
    restarted.locator('#app-dialog[open] [data-dialog-accept]').click(),
  ]);
  await restarted.locator('body[data-storage-state="ready"]').waitFor();
  verifyLearning(await readSnapshot(restarted), previous);
  return { sha256: hash, sizes: [source.banks.length, previous.banks.length], restarted: true, rolledBack: true };
}

/** @param {OpenProfile} open @param {ReadSnapshot} readSnapshot @param {string} sourceRoot @param {string} targetRoot */
export async function mergeMigrationSmoke(open, readSnapshot, sourceRoot, targetRoot) {
  const oldComputer = await open(sourceRoot);
  await openSettings(oldComputer);
  const source = await readSnapshot(oldComputer);
  const bytes = await readFile(path.join(targetRoot, 'transfer-fixture.json'));
  const target = await open(targetRoot);
  await openSettings(target);
  const before = await readSnapshot(target);
  assert(before.banks.length && source.banks.length && source.records.length);
  const localIds = new Set(before.banks.map((bank) => bank.id));
  assert(source.banks.every((bank) => !localIds.has(bank.id)));
  const hash = createHash('sha256').update(bytes).digest('hex');
  await importTransfer(target, { name: 'transfer-fixture.json', bytes: [...bytes] }, hash, 'merge');
  const actual = await readSnapshot(target);
  assert.deepEqual(actual.banks, [...before.banks, ...source.banks]);
  assert.deepEqual(actual.records, [...before.records, ...source.records]);
  assert.deepEqual(actual.wrongBook, { ...before.wrongBook, ...source.wrongBook });
  assert.deepEqual(actual.favorites, { ...before.favorites, ...source.favorites });
  const localMeta = before.crossPlatformMeta.favoriteQuestions;
  const sourceMeta = source.crossPlatformMeta.favoriteQuestions;
  assert(localMeta === undefined || (localMeta !== null && typeof localMeta === 'object'));
  assert(sourceMeta && typeof sourceMeta === 'object');
  assert.deepEqual(actual.crossPlatformMeta.favoriteQuestions, { ...localMeta, ...sourceMeta });
  assert.equal(actual.activeBankId, before.activeBankId);
  assert.deepEqual(actual.settings.practiceProgressV58916, before.settings.practiceProgressV58916);
  return { banks: actual.banks.length, records: actual.records.length, activeBankId: actual.activeBankId };
}

/** @param {OpenProfile} open @param {Page} page @param {ReadSnapshot} readSnapshot @param {string} targetRoot */
export async function emptyMigrationSmoke(open, page, readSnapshot, targetRoot) {
  await page.locator('#migration-back').click();
  const previous = await readSnapshot(page);
  assert(previous.banks.length && previous.records.length);
  // 旧电脑可以删除所有题库，同时保留训练记录，且旧备份中没有控制默认题库的设置。
  const legacy = {
    kind: 'shiroha_quiz_web_full_backup',
    schemaVersion: 1,
    exportType: 'all_data',
    exportedAt: '2026-10-23T00:00:00Z',
    activeBankId: '',
    banks: [],
    wrongBook: {},
    favorites: {},
    records: previous.records,
    settings: {},
  };
  const bytes = Buffer.from(JSON.stringify(legacy));
  const hash = createHash('sha256').update(bytes).digest('hex');
  await importTransfer(page, { name: 'legacy-empty-banks.json', bytes: [...bytes] }, hash, 'overwrite');
  const checkEmpty = (/** @type {Snapshot} */ snapshot) => {
    assert.deepEqual(snapshot.banks, []);
    assert.equal(snapshot.activeBankId, '');
    assert.deepEqual(snapshot.records, legacy.records);
    assert.deepEqual(snapshot.wrongBook, {});
    assert.deepEqual(snapshot.favorites, {});
  };
  checkEmpty(await readSnapshot(page));
  const restarted = await open(targetRoot);
  await openSettings(restarted);
  const stored = await readSnapshot(restarted);
  checkEmpty(stored);
  return { banksAfterRestart: stored.banks.length, historicalRecords: stored.records.length };
}
