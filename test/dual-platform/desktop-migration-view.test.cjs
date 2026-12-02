'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { chromium } = require('../../apps/desktop/node_modules/playwright-core');
const { addSharedStyles } = require('./styles.cjs');

const web = path.resolve(__dirname, '../../apps/web');
let browser;

test.before(async () => {
  browser = await chromium.launch({
    headless: true,
    ...(process.env.SHIROHA_BROWSER_EXECUTABLE
      ? { executablePath: process.env.SHIROHA_BROWSER_EXECUTABLE } : { channel: 'msedge' }),
  });
});

test.after(async () => {
  await browser?.close();
});

async function openView(t, state = {}) {
  const page = await browser.newPage();
  t.after(() => page.close());
  await page.setContent('<body class="desktop-mist-blue"><div class="app"><aside class="side"></aside><main class="main"><section id="settings" class="view active"><div class="card"><h2>设置与导出</h2><div class="interface-language"><select data-ui-language><option value="zh-CN">简体中文</option><option value="en">English</option></select></div></div></section></main></div></body>');
  await addSharedStyles(page);
  await page.addStyleTag({ path: path.resolve(web, '../desktop/frontend/desktop.css') });
  for (const file of ['ui/i18n-messages.js', 'ui/i18n.js', 'backup/migration-view.js']) {
    await page.addScriptTag({ path: path.join(web, file) });
  }

  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  await page.evaluate((options) => {
    const { document } = globalThis;
    const counts = { banks: 8, questions: 1248, images: 32, wrong: 56, favorites: 74, records: 93 };
    const sha256 = 'a'.repeat(64);
    const report = { name: '学习.json', sha256, exportedAt: '2026-12-02T11:00:00Z', size: 9000 };
    const receipt = { checkpointId: 'before-migration', revision: 2, generation: 'next' };
    const calls = [];
    let reads = 0;
    const actions = {
      prepareExport: async () => {
        reads += 1;
        return { counts: { ...counts, banks: counts.banks + reads - 1 } };
      },
      saveExport: async () => {
        if (options.changeRevision && reads === 1) {
          throw Object.assign(new Error('本机数据已变化，请重新预览。'), { code: 'revision_conflict' });
        }
        return report;
      },
      chooseFile: async () => new globalThis.File(['{}'], report.name),
      preview: async () => ({ ...report, counts, currentCounts: { ...counts, banks: 3 } }),
      confirm: () => {
        calls.push('confirm');
        if (!options.delayConfirm) { return true; }
        return new Promise((resolve) => {
          globalThis.answerConfirmation = resolve;
        });
      },
      apply: async (_, mode, guard) => {
        calls.push([mode, guard()]);
        if (options.delayApply) {
          await new Promise((resolve) => {
            globalThis.finishWrite = resolve;
          });
        }
        if (options.failCheck) {
          throw Object.assign(new Error('模拟复核失败'), { committed: true, receipt });
        }
        return receipt;
      },
      rollback: async (value, guard) => {
        calls.push([value.checkpointId, guard()]);
      },
    };
    globalThis.transferCalls = calls;
    globalThis.ShirohaI18n.initialize({ locale: () => 'zh-CN', setLocale() {} }, () => {}, () => {});
    globalThis.ShirohaMigrationView.mount(document.getElementById('settings'), actions);
    globalThis.ShirohaMigrationView.mount(document.getElementById('settings'), actions);
  }, state);
  return page;
}

test('换机导出显示同一快照的数量与实际保存的摘要，返回设置恢复焦点', async (t) => {
  const page = await openView(t);
  await page.getByRole('button', { name: '迁移到另一台电脑' }).click();
  await page.getByRole('button', { name: '导出完整备份' }).waitFor();
  assert.equal(await page.locator('#migration-screen').getByText('1,248', { exact: true }).count(), 1);
  await page.getByRole('button', { name: '导出完整备份' }).click();
  await page.getByText('学习.json', { exact: true }).waitFor();
  await page.getByText('a'.repeat(64), { exact: true }).waitFor();
  await page.locator('#migration-back').click();
  assert.equal(await page.getByRole('button', { name: '迁移到另一台电脑' }).evaluate((element) => element === globalThis.document.activeElement), true);
});

test('旧机修订冲突后重新读取最新清单，入口和状态随语言切换', async (t) => {
  const page = await openView(t, { changeRevision: true });
  assert.equal(await page.locator('#settings .interface-language + #migration-entry').count(), 1);
  await page.locator('[data-ui-language]').selectOption('en');
  await page.getByRole('button', { name: 'Move to another computer' }).click();
  await page.getByRole('button', { name: 'Export complete backup' }).click();
  await page.getByRole('button', { name: 'Refresh export contents' }).click();
  await page.getByRole('button', { name: 'Export complete backup' }).waitFor();
  assert.equal(await page.locator('.migration-metric').first().locator('dd').textContent(), '9');
  await page.getByRole('button', { name: 'Export complete backup' }).click();
  await page.getByText('Backup exported', { exact: true }).waitFor();
});

test('恢复逐项比较两端数据，摘要不符时阻止确认，摘要相同时进入所选模式', async (t) => {
  const page = await openView(t);
  await page.getByRole('button', { name: '从另一台电脑恢复' }).click();
  await page.locator('#migration-open-file').click();
  await page.getByRole('table').waitFor();
  assert.deepEqual(await page.getByRole('row', { name: '题库 8 3' }).getByRole('cell').allTextContents(), ['8', '3']);
  await page.locator('#migration-hash-details').evaluate((element) => {
    element.open = true;
  });
  await page.locator('#migration-source-sha').fill('b'.repeat(64));
  assert.equal(await page.locator('#migration-restore-next').isDisabled(), true);
  await page.locator('#migration-source-sha').fill('A'.repeat(64));
  await page.getByText('SHA-256 与旧电脑一致', { exact: true }).waitFor();
  await page.getByRole('radio', { name: /保留两边数据/ }).check();
  await page.locator('#migration-restore-next').click();
  await page.getByText('迁移完成', { exact: true }).waitFor();
  assert.deepEqual(await page.evaluate(() => globalThis.transferCalls), ['confirm', ['merge', true]]);
});

test('离开设置后迟到的确认不能替换数据', async (t) => {
  const page = await openView(t, { delayConfirm: true });
  await page.getByRole('button', { name: '从另一台电脑恢复' }).click();
  await page.locator('#migration-open-file').click();
  await page.locator('#migration-restore-next').click();
  await page.evaluate(() => {
    globalThis.document.querySelector('#settings').classList.remove('active');
    globalThis.answerConfirmation(true);
  });
  await page.waitForFunction(() => !globalThis.document.querySelector('#settings').hasAttribute('data-migration-view'));
  assert.deepEqual(await page.evaluate(() => globalThis.transferCalls), ['confirm']);
});

test('写后复核失败仅提供对应恢复点，不重放导入', async (t) => {
  const page = await openView(t, { failCheck: true });
  await page.getByRole('button', { name: '从另一台电脑恢复' }).click();
  await page.locator('#migration-open-file').click();
  await page.locator('#migration-restore-next').click();
  await page.locator('#migration-rollback').waitFor();
  assert.equal(await page.locator('#migration-restore-next').count(), 0);
  await page.locator('#migration-rollback').click();
  await page.getByText('已恢复迁移前的数据', { exact: true }).waitFor();
  assert.deepEqual(await page.evaluate(() => globalThis.transferCalls), ['confirm', ['overwrite', true], 'confirm', ['before-migration', true]]);
});

test('最小桌面窗口中对照表、文件名与摘要可用键盘读取，页面没有水平溢出', async (t) => {
  const page = await openView(t);
  await page.setViewportSize({ width: 900, height: 640 });
  await page.getByRole('button', { name: '从另一台电脑恢复' }).click();
  await page.locator('#migration-open-file').click();
  await page.locator('#migration-hash-details summary').focus();
  await page.keyboard.press('Enter');
  await page.keyboard.press('Tab');
  assert.equal(await page.locator('#migration-source-sha').evaluate((input) => input === globalThis.document.activeElement), true);
  assert.equal(await page.locator('#settings .card').isVisible(), false);
  assert.equal(await page.getByRole('radio', { name: /整机替换/ }).isVisible(), true);
  const width = await page.locator('.main').evaluate((main) => main.scrollWidth - main.clientWidth);
  assert.ok(width <= 1, `横向溢出 ${width}px`);
});

test('写入已经提交时切走再回来，可使用这次写入的恢复点', async (t) => {
  const page = await openView(t, { delayApply: true });
  await page.getByRole('button', { name: '从另一台电脑恢复' }).click();
  await page.locator('#migration-open-file').click();
  await page.locator('#migration-restore-next').click();
  await page.waitForFunction(() => typeof globalThis.finishWrite === 'function');
  await page.evaluate(() => globalThis.document.querySelector('#settings').classList.remove('active'));
  await page.evaluate(() => globalThis.document.querySelector('#settings').classList.add('active'));
  await page.evaluate(() => globalThis.finishWrite());
  await page.locator('#migration-rollback').click();
  await page.waitForFunction(() => globalThis.transferCalls.length === 4, undefined, { timeout: 4_000 });
  assert.deepEqual(await page.evaluate(() => globalThis.transferCalls.at(-1)), ['before-migration', true]);
});
