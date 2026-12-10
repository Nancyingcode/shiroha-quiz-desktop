'use strict';
const { observeAppDialogs } = require('../web-ai-practice/dialogs.cjs');
const assert = require('node:assert/strict');
const { readFile } = require('node:fs/promises');
const path = require('node:path');
const test = require('node:test');
const { chromium } = require('../../apps/desktop/node_modules/playwright-core');
const { startServer, WEB_ROOT } = require('../web-ai-practice/harness.cjs');
const { loadWeb } = require('./web-source.cjs');

async function verifyOcrOutput(page) {
  const result = page.locator('#ocr-result');
  const original = page.locator('#import-text');
  const preview = page.locator('#import-preview');
  const previousPreview = await preview.innerHTML();
  const outputLines = ['第一行：题干 <核对> & "引文"', "第二行：'答案' > 样例"];
  await result.fill(outputLines.join('\n'));
  const download = page.waitForEvent('download');
  await page.locator('#ocr-download-docx-btn').click();
  const file = await download;
  assert.equal(file.suggestedFilename(), '阶段E_OCR.docx');
  const bytes = new Uint8Array(await readFile(await file.path())).buffer;
  const { api } = loadWeb();
  const entries = api.parseZipEntries(bytes);
  assert.deepEqual(
    Array.from(entries, (entry) => entry.name),
    ['[Content_Types].xml', '_rels/.rels', 'word/document.xml'],
  );
  const xml = await api.unzipEntry(bytes, entries[2]);
  assert.match(xml, /题干 &lt;核对&gt; &amp; &quot;引文&quot;/);
  assert.match(xml, /&apos;答案&apos; &gt; 样例/);
  const paragraphs = await page.evaluate((documentXml) => {
    const xmlDocument = new globalThis.DOMParser().parseFromString(documentXml, 'application/xml');
    if (xmlDocument.querySelector('parsererror')) { throw new Error('OCR 下载的 Word 文档 XML 无法解析。'); }

    const namespace = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
    return Array.from(xmlDocument.getElementsByTagNameNS(namespace, 'p'), (paragraph) => paragraph.textContent);
  }, xml);
  assert.equal(paragraphs[1], '来源文件：阶段E.pdf');
  assert.deepEqual(paragraphs.slice(-3), ['', ...outputLines]);

  const oldText = '必须保留的导入原文';
  await original.fill(oldText);
  for (const empty of ['', '   ']) {
    await result.fill(empty);
    await page.locator('#ocr-use-text-btn').click();
    assert.equal(await original.inputValue(), oldText);
    assert.match(await page.locator('#ocr-status').innerText(), /没有可填入的 OCR 文本/);
  }

  await result.fill(outputLines.join('\n'));
  await page.locator('#ocr-use-text-btn').click();
  assert.equal(await original.inputValue(), outputLines.join('\n'));
  assert.equal(await preview.innerHTML(), previousPreview);
}

test('Web offline Chinese PDF and OOXML import pipeline', { timeout: 240000 }, async () => {
  const server = await startServer(WEB_ROOT);
  let browser;
  try {
    browser = await chromium.launch({ headless: true, channel: 'msedge' });
    const context = await browser.newContext();
    await context.route('**/*', (route) => (
      new URL(route.request().url()).origin === new URL(server.url).origin ? route.continue() : route.abort()
    ));
    const page = await context.newPage();
    await observeAppDialogs(page);
    page.on('app-dialog', (dialog) => dialog.accept());
    await page.goto(server.url);
    await page.locator('body[data-storage-state="ready"]').waitFor();
    const { documentSmoke } = await import('../../apps/desktop/scripts/document-smoke.mjs');
    const localAssets = new Set();
    context.on('response', (response) => {
      const url = new URL(response.url());
      if (url.origin === new URL(server.url).origin && response.ok()) {
        localAssets.add(url.pathname);
      }
    });
    console.log(await documentSmoke(page, verifyOcrOutput));
    assert(localAssets.has('/libs/cmaps/UniGB-UCS2-H.bcmap'), '中文文字层应从本地加载预定义 CMap');
    assert(localAssets.has('/libs/wasm/openjpeg.wasm'), 'JPEG 2000 扫描页应从本地加载解码器');
    assert(localAssets.has('/libs/ocr/7.0.0/tesseract/tesseract.min.js'));
    assert(localAssets.has('/libs/ocr/7.0.0/tesseract/worker.min.js'));
    const core = /^\/libs\/ocr\/7\.0\.0\/core\/tesseract-core-(?:(?:relaxedsimd|simd)-)?lstm\.wasm\.js$/;
    assert([...localAssets].some((asset) => core.test(asset)), 'OCR 应从同版本的本地目录加载适配浏览器的 LSTM core');
    assert(localAssets.has('/libs/ocr/lang/chi_sim.traineddata.gz'));
    assert(localAssets.has('/libs/ocr/lang/eng.traineddata.gz'));
  } finally { await browser?.close(); await server.close(); }
});

async function verifyFailedWorkerCloses(page, start, status, result) {
  const [worker] = await Promise.all([
    page.waitForEvent('worker', { predicate: (created) => created.url().startsWith('blob:'), timeout: 5000 }),
    start.click({ timeout: 5000 }),
  ]);
  await status.filter({ hasText: /OCR 失败/ }).waitFor();
  assert.equal(await result.inputValue(), '');
  if (page.workers().includes(worker)) {
    await worker.waitForEvent('close', { timeout: 5000 });
  }
}

test('Web OCR retries cancelled runs and missing Worker or model resources', { timeout: 120000 }, async () => {
  const server = await startServer();
  const releaseModel = Promise.withResolvers();
  let browser;
  try {
    browser = await chromium.launch({ headless: true, channel: 'msedge' });
    const context = await browser.newContext();
    const page = await context.newPage();
    let attempts = 0;
    let workerUnavailable = false;
    await context.route('**/*', (route) => {
      if (new URL(route.request().url()).origin !== new URL(server.url).origin) { return route.abort(); }
      return route.continue();
    });
    await context.route('**/libs/ocr/lang/eng.traineddata.gz', async (route) => {
      attempts += 1;
      if (attempts === 1) {
        await releaseModel.promise;
      } else if (attempts === 2) {
        await route.fulfill({ status: 404, body: '' });
        return;
      }
      await route.continue();
    });
    await context.route('**/libs/ocr/7.0.0/tesseract/worker.min.js', (route) => (
      workerUnavailable ? route.fulfill({ status: 503, body: '' }) : route.continue()
    ));
    await page.goto(server.url);
    await page.locator('body[data-storage-state="ready"]').waitFor();
    await page.locator('.nav[data-view="import"]').click();
    await page.locator('#import-file').setInputFiles(path.join(__dirname, 'fixtures/ocr-mixed-two-page.pdf'));
    const status = page.locator('#ocr-status');
    const result = page.locator('#ocr-result');
    const start = page.locator('#ocr-start-btn');
    await status.filter({ hasText: /^文字层提取失败：/ }).waitFor();
    await page.locator('#ocr-language').selectOption('eng');
    const [worker] = await Promise.all([
      page.waitForEvent('worker', { predicate: (created) => created.url().startsWith('blob:'), timeout: 30000 }),
      context.waitForEvent('request', {
        predicate: (request) => new URL(request.url()).pathname === '/libs/ocr/lang/eng.traineddata.gz',
        timeout: 30000,
      }),
      start.click(),
    ]);
    const closed = worker.waitForEvent('close', { timeout: 90000 });
    await page.locator('#ocr-cancel-btn').click();
    await status.filter({ hasText: /已取消/ }).waitFor();
    await verifyFailedWorkerCloses(page, start, status, result);
    await start.click();
    await status.filter({ hasText: /OCR 完成/ }).waitFor();
    const recognized = await result.inputValue();
    assert.match(recognized.replace(/\s/g, ''), /第1页.*TEST123.*第2页.*NEXT456/);
    assert.equal(attempts, 3);
    // 确认迟到的旧 Worker 已关闭后，再检查其进度和结果没有覆盖重试完成的界面。
    releaseModel.resolve();
    await closed;
    assert.match(await status.innerText(), /OCR 完成/);
    assert.equal(await result.inputValue(), recognized);

    workerUnavailable = true;
    await verifyFailedWorkerCloses(page, start, status, result);
    workerUnavailable = false;
    await start.click();
    await status.filter({ hasText: /OCR 完成/ }).waitFor();
    assert.equal(await result.inputValue(), recognized);
    assert.equal(attempts, 3, '重试应该复用已缓存的模型');
  } finally {
    releaseModel.resolve();
    await browser?.close();
    await server.close();
  }
});
