import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

/** @typedef {import('playwright-core').Page} Page */
const bankId = 'multi-window-editor';

/** @param {Page} page @param {boolean} remove */
async function changeFixture(page, remove) {
  await page.evaluate(async ({ id, deleting, operationId }) => {
    const host = Reflect.get(globalThis, 'ShirohaDesktopHost');
    const { revision, generation } = await host.invoke('local_query', { query: { kind: 'version' } });
    const bank = {
      id,
      name: '多窗口二次编辑',
      questions: [1, 2].map((number) => ({
        id: `q${number}`,
        number,
        type: 'single',
        question: `原题 ${number}`,
        options: [{ key: 'A', text: '甲' }, { key: 'B', text: '乙' }],
        answer: ['A'],
      })),
    };
    await host.invoke('local_commit', {
      operationId,
      expectedRevision: revision,
      expectedGeneration: generation,
      changes: [deleting ? { kind: 'delete_bank', bank_id: id } : { kind: 'put_bank', bank }],
    });
  }, { id: bankId, deleting: remove, operationId: randomUUID() });
}

/** @param {Page} page */
async function openEditor(page) {
  await page.reload();
  await page.locator('body[data-storage-state="ready"]').waitFor();
  await page.locator('.nav[data-view="banks"]').click();
  const edit = page.locator(`[data-editbank-v45="${bankId}"]`);
  await edit.waitFor({ state: 'attached' });
  if (!await edit.isVisible()) {
    await page.locator('.bank-item').filter({ has: edit }).locator('summary').click();
  }
  await edit.click();
  await page.locator('#bank-edit-save-v45').waitFor();
}

/** @param {Page} page @param {number} index @param {string} text */
async function editQuestion(page, index, text) {
  await page.locator(`[data-edit-import="${index}"]`).click();
  await page.locator('#edit-question').fill(text);
  await page.locator('#edit-save-btn').click();
  await page.locator('#edit-status').getByText(/已保存/).waitFor();
  await page.locator('#edit-close-btn').click();
}

/** @param {Page} page */
async function saveEditor(page) {
  await page.locator('#bank-edit-save-v45').click();
  await page.locator('#banks.active').waitFor();
}

/** @param {Page} first @param {Page} second */
export async function multiWindowEditorSmoke(first, second) {
  await first.locator('#exam-back-setup').click();
  await first.locator('.nav[data-view="banks"]').click();
  await first.locator('#bank-preview [data-preview-question]').first().waitFor();
  const original = first.locator('[data-openbank="window-bank"]');
  await original.focus();
  await changeFixture(second, false);
  await first.locator(`[data-openbank="${bankId}"]`).waitFor();
  await first.waitForFunction(() => globalThis.document.activeElement?.matches('[data-openbank="window-bank"]'));
  await Promise.all([openEditor(first), openEditor(second)]);
  await Promise.all([editQuestion(first, 0, '甲窗第一题'), editQuestion(second, 1, '乙窗第二题')]);
  await saveEditor(first);
  await saveEditor(second);
  const questions = await first.evaluate((id) => Reflect.get(globalThis, 'ShirohaDesktopHost').invoke('local_query', {
    query: { kind: 'latest_questions', bank_id: id, ids: ['q1', 'q2'] },
  }), bankId);
  assert.deepEqual(questions.map((/** @type {{question:string}} */ question) => question.question), ['甲窗第一题', '乙窗第二题']);

  await Promise.all([openEditor(first), openEditor(second)]);
  await Promise.all([editQuestion(first, 0, '先保存的版本'), editQuestion(second, 0, '保留的草稿')]);
  await second.locator('#desktop-window-close').click();
  const closePrompt = second.locator('dialog[open]');
  await closePrompt.getByText(/本窗口有未提交的编辑/).waitFor();
  await closePrompt.locator('[data-dialog-cancel]').click();
  await saveEditor(first);
  await second.locator('#bank-edit-save-v45').click();
  const latest = second.locator('#bank-edit-latest');
  await latest.waitFor();
  await second.waitForFunction(() => /** @type {HTMLTextAreaElement|null} */ (globalThis.document.querySelector('#bank-edit-latest'))?.value.includes('先保存的版本'));
  assert.equal(JSON.parse(await latest.inputValue()).question, '先保存的版本');
  assert.equal(JSON.parse(await second.locator('#bank-edit-local').inputValue()).question, '保留的草稿');
  await second.locator('#bank-edit-reload').click();
  await second.locator('dialog[open] button[type="submit"]').click();
  await second.locator('#bank-edit-conflict').waitFor({ state: 'hidden' });
  await second.locator('[data-edit-import="0"]').click();
  assert.equal(await second.locator('#edit-question').inputValue(), '先保存的版本');
  await second.locator('#edit-close-btn').click();
  await second.locator('#bank-edit-cancel-v45').click();
  await second.locator('dialog[open] button[type="submit"]').click();
  await second.locator('#banks.active').waitFor();
  await changeFixture(first, true);
}
