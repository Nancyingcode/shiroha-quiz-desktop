import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { multiWindowEditorSmoke } from './multi-window-editor-smoke.mjs';
import { multiWindowRestoreSmoke } from './multi-window-restore-smoke.mjs';

/** @typedef {import('playwright-core').BrowserContext} Context */
/** @typedef {import('playwright-core').Page} Page */
/** @typedef {Awaited<ReturnType<typeof import('./network-smoke.mjs').createNativeMock>>} NetworkMock */
/** @param {Context} context @param {number} count */
async function windows(context, count) {
  const until = Date.now() + 30_000;
  while (context.pages().length < count && Date.now() < until) {
    await delay(100);
  }
  const pages = context.pages();
  assert.equal(pages.length, count, '每次启动应创建一个业务窗口');
  await Promise.all(pages.map((page) => page.locator('body[data-storage-state="ready"]').waitFor()));
  return pages;
}

/** @param {Page} page */
function label(page) {
  return page.evaluate(() => String(Reflect.get(globalThis, '__TAURI_INTERNALS__').metadata.currentWindow.label));
}

/** @param {Page} page */
async function closeWindow(page) {
  const closed = page.waitForEvent('close', { timeout: 15_000 });
  await page.locator('#desktop-window-close').click();
  await closed;
}

/** @param {Page} page */
async function answerExam(page) {
  await page.locator('.nav[data-view="exam"]').click();
  await page.locator('#exam-count').fill('1');
  await page.locator('#exam-minutes').fill('0');
  await page.locator('#exam-type').selectOption('all');
  await page.locator('#start-exam-btn').click();
  await page.locator('#exam-card .option[data-key="B"]').click();
}

/** @param {Page} page */
async function submitExam(page) {
  await page.locator('#exam-submit-focus-bottom').click();
  const result = page.locator('#exam-back-setup');
  await result.or(page.locator('#platform-status.failed:visible')).first().waitFor();
  if (!await result.isVisible()) {
    throw new Error(`交卷未完成：${await page.locator('#platform-status').innerText()}`);
  }
}

/** @param {Page} page @param {number} expected */
async function verifyRecords(page, expected) {
  const state = await page.evaluate(() => Reflect.get(globalThis, 'ShirohaDesktopHost').invoke('local_read'));
  /** @type {Set<string>} */
  const ids = new Set();
  for (const record of state.records) {
    ids.add(record.id);
    assert.equal(record.wrong, 1);
    assert.deepEqual(record.details[0].chosen, ['B']);
    assert.equal(record.details[0].nativeQuestion.question, '窗口考试验证题');
    assert.equal(record.review.items[0].detailIndex, 0);
  }
  assert.equal(state.records.length, expected);
  assert.equal(ids.size, expected);
  assert.equal(state.wrongBook['window-bank'].length, 1);
  assert.equal(state.wrongBook['window-bank'][0].wrongCount, expected);
}

/** @param {Page} first @param {Page} second */
async function concurrentExams(first, second) {
  const checkpoint = await first.evaluate(async () => {
    const host = Reflect.get(globalThis, 'ShirohaDesktopHost');
    const state = await host.invoke('local_initialize');
    const bank = {
      id: 'window-bank',
      name: '窗口验收题库',
      questions: [{
        id: 'window-question',
        number: 1,
        type: 'single',
        question: '窗口考试验证题',
        options: [{ key: 'A', text: '正确' }, { key: 'B', text: '错误' }],
        answer: ['A'],
      }],
    };
    const existing = await host.invoke('local_read');
    await host.invoke('local_commit', {
      operationId: 'multi-window-fixture',
      expectedRevision: state.revision,
      expectedGeneration: state.generation,
      changes: [
        ...existing.banks.map((/** @type {{id:string}} */ item) => ({ kind: 'delete_bank', bank_id: item.id })),
        { kind: 'put_bank', bank },
        { kind: 'header_field', path: ['activeBankId'], before: [existing.activeBankId], after: [bank.id] },
      ],
    });
    return host.invoke('local_checkpoint');
  });
  await Promise.all([first, second].map(async (page) => {
    await page.reload();
    await page.locator('body[data-storage-state="ready"]').waitFor();
    await page.locator('#active-bank-select option[value="window-bank"]').waitFor({ state: 'attached' });
  }));
  await answerExam(first);
  const blocked = await second.evaluate(async (checkpointId) => {
    const host = Reflect.get(globalThis, 'ShirohaDesktopHost');
    const { generation, revision } = await host.invoke('local_initialize');
    try {
      await host.invoke('local_query', {
        query: {
          kind: 'restore',
          snapshot_id: checkpointId,
          operation_id: 'restore-blocked-by-exam',
          expected_revision: revision,
          expected_generation: generation,
        },
      });
      return 'completed';
    } catch (error) { return typeof error === 'object' && error && 'code' in error ? error.code : String(error); }
  }, checkpoint.snapshotId);
  assert.equal(blocked, 'restore_window_busy');
  assert.equal(await first.locator('#exam-card .option[data-key="B"] input').isChecked(), true);
  await answerExam(second);
  await Promise.all([submitExam(first), submitExam(second)]);
  await verifyRecords(second, 2);
}

/** @param {Page} first @param {Page} second @param {NetworkMock} mock */
async function isolatedAiRequest(first, second, mock) {
  const outcome = first.evaluate(async (endpoint) => {
    const platform = /** @type {import('../../web/platform/runtime.d.ts').BrowserGlobals['ShirohaPlatform']} */ (Reflect.get(globalThis, 'ShirohaPlatform'));
    const response = await platform.network.ai({ endpoint, apiKey: 'native-fixture-key' }, {
      messages: [{ role: 'user', content: 'synthetic' }], stream: false,
    });
    return (await response.json()).choices[0].message.content;
  }, `${mock.origin}/window-ai`).then((content) => ({ content }), (error) => ({ error }));
  try {
    await Promise.race([mock.waitForWindowAi(), outcome.then((result) => {
      if ('error' in result) { throw result.error; }
      throw new Error('模拟服务释放响应前，请求已完成');
    })]);
    assert(mock.requests.some((request) => request.url === '/window-ai' && request.authenticated));
    await second.evaluate(() => Reflect.get(globalThis, 'ShirohaPlatform').network.cancelAll());
    await second.reload();
    await second.locator('body[data-storage-state="ready"]').waitFor();
    assert.equal(await first.evaluate(() => Reflect.get(globalThis, 'ShirohaDesktopHost').window.isPageBusy()), true);
  } finally {
    mock.releaseWindowAi();
  }
  const result = await outcome;
  if ('error' in result) { throw result.error; }
  assert.equal(result.content, 'originating window completed');
}

/** @param {Page} first @param {Page} second */
async function deleteExamSource(first, second) {
  const bankId = 'window-bank';
  const questionId = 'window-question';
  const read = () => second.evaluate(() => Reflect.get(globalThis, 'ShirohaDesktopHost').invoke('local_read'));
  const initial = await read();
  const oldRecords = new Set(initial.records.map((/** @type {{id:string}} */ record) => record.id));
  const [source] = initial.banks.find((/** @type {{id:string}} */ bank) => bank.id === bankId).questions;
  assert.equal(source.id, questionId);
  assert(initial.wrongBook[bankId].some((/** @type {{id:string}} */ entry) => entry.id === questionId));
  await answerExam(first);
  await second.locator('.nav[data-view="banks"]').click();
  const remove = second.locator(`[data-delete-bank-question="${questionId}"]`);
  await remove.click();
  await second.locator('dialog[open] [data-dialog-accept]').click();
  await remove.waitFor({ state: 'hidden' });
  const deleted = await read();
  assert.deepEqual(deleted.banks.find((/** @type {{id:string}} */ bank) => bank.id === bankId).questions, []);
  assert.deepEqual(deleted.wrongBook[bankId] || [], []);
  const revision = await second.evaluate(() => Reflect.get(globalThis, 'ShirohaPlatform').storage.version().revision);
  // 先证实答题窗已接收删除修订，再从仍在屏幕上的开考题面交卷。
  await first.waitForFunction((expected) => Reflect.get(globalThis, 'ShirohaPlatform').storage.version().revision === expected, revision);
  assert((await first.locator('#exam-card').innerText()).includes(source.question));
  assert.equal(await first.locator('#exam-card .option[data-key="B"] input').isChecked(), true);
  await submitExam(first);
  const after = await read();
  const added = after.records.filter((/** @type {{id:string}} */ record) => !oldRecords.has(record.id));
  assert.equal(added.length, 1);
  assert.equal(after.records.length, oldRecords.size + 1);
  const [record] = added;
  assert.equal(record.score, 0);
  assert.equal(record.wrong, 1);
  assert.equal(record.correct, 0);
  const [detail] = record.details;
  assert.equal(detail.correct, false);
  assert.deepEqual(detail.chosen, ['B']);
  assert.equal(detail.nativeQuestion.question, source.question);
  assert.deepEqual(detail.nativeQuestion.answer, source.answer);
  assert.deepEqual(detail.nativeQuestion.options, source.options);
  assert.equal(record.review.items[0].detailIndex, 0);
  assert.deepEqual(after.wrongBook[bankId] || [], []);
  assert.deepEqual(after.banks.find((/** @type {{id:string}} */ bank) => bank.id === bankId).questions, []);
}

/** @param {Context} context @param {(name:string,action:()=>Promise<unknown>)=>Promise<void>} check @param {NetworkMock} networkMock */
export async function multiWindowSmoke(context, check, networkMock) {
  const three = await windows(context, 3);
  const labels = await Promise.all(three.map(label));
  assert.equal(new Set(labels).size, 3);
  const main = three[labels.indexOf('main')];
  assert(main, '首窗没有原生登记');
  const siblings = three.filter((page) => page !== main);
  await check('Ctrl+N 新建窗口与调用窗权限', async () => {
    await main.keyboard.press('Control+n');
    const four = await windows(context, 4);
    const keyboardWindow = four.find((page) => !three.includes(page));
    assert(keyboardWindow);
    const denied = await keyboardWindow.evaluate(async () => {
      const host = Reflect.get(globalThis, 'ShirohaDesktopHost');
      try {
        await host.invoke('plugin:window|minimize', { label: 'main' });
        return false;
      } catch { return true; }
    });
    assert(denied, '其他窗口的内置控制接口必须拒绝');
    await closeWindow(keyboardWindow);
  });
  const [first, second] = siblings;
  await check('同时交卷和未交卷时恢复阻断', () => concurrentExams(first, second));
  await check('首窗关闭后重载另一窗并继续答题', async () => {
    await closeWindow(main);
    const pageIds = await Promise.all(siblings.map((page) => page.evaluate(
      () => Reflect.get(globalThis, 'ShirohaDesktopHost').invoke('local_page'),
    )));
    assert.notEqual(pageIds[0], pageIds[1]);
    const before = await first.evaluate(() => Reflect.get(globalThis, 'ShirohaDesktopHost').invoke('local_initialize'));
    await second.reload();
    await second.locator('body[data-storage-state="ready"]').waitFor();
    const after = await first.evaluate(() => Reflect.get(globalThis, 'ShirohaDesktopHost').invoke('local_initialize'));
    assert.equal(after.revision, before.revision);
    await answerExam(second);
    await submitExam(second);
    await verifyRecords(second, 3);
  });
  await check('异题并发编辑和同题冲突草稿', () => multiWindowEditorSmoke(first, second));
  await check('本窗 AI 请求在另一窗取消并刷新后继续完成', () => isolatedAiRequest(first, second, networkMock));
  await check('同一基线收藏与取消、双窗恢复换代及恢复前快照', () => multiWindowRestoreSmoke(first, second));
  await check('其他窗口删除源题后按原题交卷并保留记录', () => deleteExamSource(first, second));
  await check('标题栏新建窗口和最后一窗关闭', async () => {
    await closeWindow(second);
    await first.locator('#desktop-window-new').click();
    const reopened = await windows(context, 2);
    await closeWindow(reopened.find((page) => page !== first) ?? assert.fail('未找到再次新建的窗口'));
    await closeWindow(first);
  });
}
