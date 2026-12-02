import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

/** @typedef {import('playwright-core').Page} Page */
const bankId = 'window-bank';
const questionId = 'window-question';

/** @param {Page} page */
function readData(page) {
  return page.evaluate(() => Reflect.get(globalThis, 'ShirohaDesktopHost').invoke('local_read'));
}

/** @param {Page} page */
function version(page) {
  return page.evaluate(() => Reflect.get(globalThis, 'ShirohaPlatform').storage.version());
}

/** @param {Page} page */
function snapshots(page) {
  return /** @type {Promise<string[]>} */ (page.evaluate(() => Reflect.get(globalThis, 'ShirohaDesktopHost').invoke('local_query', { query: { kind: 'snapshots' } })));
}

/** @param {Page} page @param {boolean} enabled */
async function prepareFavorite(page, enabled) {
  await page.reload();
  await page.locator('body[data-storage-state="ready"]').waitFor();
  await page.locator('.nav[data-view="wrongbook"]').click();
  const button = page.locator(`[data-fav-wrong="${questionId}"]`);
  await button.filter({ hasText: enabled ? /^收藏$/ : /^取消收藏$/ }).waitFor();
  await page.evaluate(() => {
    const host = Reflect.get(globalThis, 'ShirohaDesktopHost');
    const original = host.invoke;
    // 只在两个页面都计算出收藏目标后放行 IPC，后续请求仍由真实 SQLite 串行裁决。
    host.invoke = async (/** @type {string} */ command, /** @type {Record<string,unknown>} */ args) => {
      const changes = /** @type {{kind:string, enabled:boolean}[]|undefined} */ (args?.changes);
      const favorite = changes?.find((change) => change.kind === 'set_favorite');
      if (command !== 'local_commit' || !favorite) { return original(command, args); }
      host.invoke = original;
      await new Promise((resolve) => {
        Reflect.set(globalThis, '__favoriteIntent', { enabled: favorite.enabled, generation: args.expectedGeneration, revision: args.expectedRevision });
        Reflect.set(globalThis, '__releaseFavorite', resolve);
      });
      const result = await original(command, args);
      Reflect.set(globalThis, '__favoritePersisted', true);
      return result;
    };
  });
  return button;
}

/** @param {Page[]} pages @param {boolean} enabled */
async function simultaneousFavorites(pages, enabled) {
  const buttons = await Promise.all(pages.map((page) => prepareFavorite(page, enabled)));
  try {
    await Promise.all(buttons.map((button) => button.click()));
    const intents = await Promise.all(pages.map(async (page) => {
      await page.waitForFunction(() => Reflect.get(globalThis, '__favoriteIntent'));
      return page.evaluate(() => Reflect.get(globalThis, '__favoriteIntent'));
    }));
    assert.equal(intents[0].enabled, enabled);
    assert.deepEqual(intents[0], intents[1]);
  } finally {
    await Promise.all(pages.map((page) => page.evaluate(() => Reflect.get(globalThis, '__releaseFavorite')?.())));
  }
  await Promise.all(pages.map((page) => page.waitForFunction(() => Reflect.get(globalThis, '__favoritePersisted'))));
  const data = await readData(pages[0]);
  assert.deepEqual(data.favorites[bankId] || [], enabled ? [questionId] : []);
  const meta = data.crossPlatformMeta.favoriteQuestions[bankId] || {};
  assert.equal(Object.hasOwn(meta, questionId), enabled);
  return data;
}

/** @param {Page} first @param {Page} second @param {string} id */
async function restoreCheckpoint(first, second, id) {
  await first.locator('.nav[data-view="settings"]').click();
  const panel = first.locator('#native-recovery-panel');
  await panel.getByRole('button', { name: '读取恢复点' }).click();
  await panel.getByLabel('本机恢复点', { exact: true }).selectOption(id);
  const before = await version(second);
  await panel.getByRole('button', { name: '恢复选中的数据' }).click();
  await first.locator('dialog[open] [data-dialog-accept]').click();
  // 两侧都必须自己切换到恢复后的代次；测试不会帮助同伴窗口刷新。
  await Promise.all([first, second].map((page) => page.waitForFunction((old) => {
    const storage = Reflect.get(globalThis, 'ShirohaPlatform')?.storage;
    return globalThis.document.body?.dataset.storageState === 'ready' && storage?.version?.().generation && storage.version().generation !== old;
  }, before.generation)));
  assert.deepEqual(await version(first), await version(second));
  return before;
}

/** @param {Page} first @param {Page} second */
export async function multiWindowRestoreSmoke(first, second) {
  const pages = [first, second];
  const favorited = await simultaneousFavorites(pages, true);
  const { snapshotId } = await first.evaluate(() => Reflect.get(globalThis, 'ShirohaDesktopHost').invoke('local_checkpoint'));
  const removed = await simultaneousFavorites(pages, false);
  const existing = await snapshots(first);
  const before = await restoreCheckpoint(first, second, snapshotId);
  assert.deepEqual(await readData(second), favorited);
  const rejection = await second.evaluate(async ({
    old,
    operationId,
    bank,
    question,
  }) => {
    const host = Reflect.get(globalThis, 'ShirohaDesktopHost');
    try {
      await host.invoke('local_commit', {
        expectedGeneration: old.generation,
        expectedRevision: old.revision,
        operationId,
        changes: [{ kind: 'set_favorite', bank_id: bank, question_id: question, enabled: false, metadata: null }],
      });
      return 'accepted';
    } catch (error) { return error && typeof error === 'object' && 'code' in error ? error.code : String(error); }
  }, { old: before, operationId: randomUUID(), bank: bankId, question: questionId });
  assert.equal(rejection, 'generation_conflict');
  assert.deepEqual(await readData(first), favorited);
  const savedBeforeRestore = (await snapshots(first)).filter((entry) => !existing.includes(entry));
  assert.equal(savedBeforeRestore.length, 1);
  await restoreCheckpoint(first, second, savedBeforeRestore[0]);
  assert.deepEqual(await readData(second), removed);
}
