// 将 PDF 页面渲染成 OCR 输入，并把可核对的结果交给导入界面。
(() => {
  'use strict';
  const i18n = globalThis.ShirohaI18n;
  const engineVersion = '7.0.0';

  // 7.0.0 初始化失败时不会返回 Worker 句柄，由同一个 Blob Worker 发送终态后自行退出。
  // 上游能在初始化失败后释放 Worker，且两端缺件重试回归通过时，可移除此引导层。
  // 上游在初始化失败时自行释放 Worker 后，可移除此引导代码。
  function createWorkerUrl(workerPath) {
    const source = JSON.stringify(new URL(workerPath, window.location.href).href);
    const bootstrap = `
      const send = self.postMessage.bind(self);
      const initialization = new Set(['load', 'loadLanguage', 'initialize']);
      let failed = false;
      self.postMessage = (message, ...args) => {
        if (failed) { return; }
        send(message, ...args);
        if (message.status === 'reject' && initialization.has(message.action)) {
          failed = true;
          self.close();
        }
      };
      try {
        self.importScripts(${source});
      } catch (error) {
        self.addEventListener('message', ({ data: { jobId, workerId, action } }) => {
          send({ jobId, workerId, action, status: 'reject', data: String(error) });
          self.close();
        }, { once: true });
      }
    `;
    return URL.createObjectURL(new Blob([bootstrap], { type: 'application/javascript' }));
  }

  // 保持来源内进度的所有权，防止失败来源在备用来源初始化期间继续更新界面。
  async function initializeWorker(api, lang, source, logger) {
    const workerUrl = createWorkerUrl(source.workerPath);
    let failed = false;
    try {
      return await new Promise(
        // 库的初始化 Promise 可能保持挂起，错误回调也需要解除页面等待。
        (resolve, reject) => {
          const onFailure = (error) => {
            failed = true;
            reject(error);
          };

          api.createWorker(lang, 1, {
            workerPath: workerUrl,
            workerBlobURL: false,
            corePath: source.corePath,
            langPath: source.langPath,
            logger: (progress) => {
              if (!failed) { logger(progress); }
            },

            errorHandler: onFailure,
          }).then(resolve, onFailure);
        },
      );
    } finally {
      URL.revokeObjectURL(workerUrl);
    }
  }

  // 为当前导入页面绑定 PDF 读取、状态提示和工作器日志。
  function create({
    pdf,
    readBuffer,
    toast,
    warnDev,
    allowCdn = true,
  }) {
    const { loadLocalPdfJs, pdfDocumentOptions } = pdf;
    const $ = (selector) => document.querySelector(selector);

    // 同一页面复用各来源实际加载的 API，加载失败后允许下次重试。
    const scripts = new Map();

    // 本页面持有当前 OCR 文件及草稿；重选、清空时取消旧轮次并替换状态。
    let ocrImportState = { file: null, text: '', pages: [], running: false };
    // 换源时取消旧轮次，只为 PDF 显示可用的 OCR 入口。
    function setOcrImportSource(file) {
      ocrImportState.cancel?.();
      // 只用文件名末尾的 PDF 扩展名判断是否显示替代识别入口。
      const isPdf = /\.pdf$/i.test(file?.name || '');
      if (!isPdf) { resetOcrImportState();return; }

      ocrImportState = { file, text: '', pages: [], running: false };
      const panel = $('#ocr-panel');
      if (panel) { panel.classList.remove('hidden'); }

      const result = $('#ocr-result');if (result) { result.value = ''; }

      setOcrButtonsEnabled(false);
      setOcrStatus(i18n.text('ocr.selected', { name: file.name || i18n.text('ocr.unnamed') }), 'warn');
    }

    // 清空 OCR 来源和本次草稿，并隐藏依赖该来源的界面。
    function resetOcrImportState() {
      ocrImportState.cancel?.();
      ocrImportState = { file: null, text: '', pages: [], running: false };
      const panel = $('#ocr-panel');if (panel) { panel.classList.add('hidden'); }

      const result = $('#ocr-result');if (result) { result.value = ''; }

      setOcrButtonsEnabled(false);
    }

    // 同步写入可读状态与提示样式，页面未装配时保持空操作。
    function setOcrStatus(msg, type = 'warn') {
      const el = $('#ocr-status');
      if (!el) { return; }

      let statusClass = 'warn';
      if (type === 'ok') { statusClass = 'ok'; } else if (type === 'danger') { statusClass = 'danger'; }

      el.textContent = msg;
      el.className = `notice ${statusClass}`;
    }

    // 识别中只允许取消，已完成且有文本时才允许复制、导出和采用结果。
    function setOcrButtonsEnabled(hasText) {
      const running = !!ocrImportState.running;
      const cannotUseText = running || !hasText;
      const cancel = $('#ocr-cancel-btn');if (cancel) {
        cancel.disabled = !running;cancel.onclick = () => {
          ocrImportState.cancel?.();setOcrStatus(i18n.text('ocr.canceled'), 'warn');
        };
      }

      const start = $('#ocr-start-btn');if (start) { start.disabled = running || !ocrImportState.file; }

      const use = $('#ocr-use-text-btn');if (use) { use.disabled = cannotUseText; }

      const copy = $('#ocr-copy-btn');if (copy) { copy.disabled = cannotUseText; }

      const docx = $('#ocr-download-docx-btn');if (docx) { docx.disabled = cannotUseText; }
    }

    // 页面共用同一次脚本加载，避免多个 OCR 请求各自装配脚本。
    async function loadScriptOnce(src) {
      if (scripts.has(src)) { return scripts.get(src); }

      const loading = new Promise(
        // 脚本错误传给来源选择流程，由调用方按既有顺序尝试可用资源。
        (resolve, reject) => {
          const s = document.createElement('script');
          s.src = src;
          s.async = true;
          s.onload = () => resolve(window.Tesseract);

          s.onerror = () => reject(new Error(`脚本加载失败：${src}`));

          document.head.appendChild(s);
        },
      );
      scripts.set(src, loading);
      try { return await loading; } catch (error) { scripts.delete(src);throw error; }
    }

    // 优先尝试本地 OCR 资源，失败后沿用已配置的兼容来源。
    async function createOcrWorker(lang, logger, cancelled) {
      const local = `./libs/ocr/${engineVersion}`;
      const cdn = `https://cdn.jsdelivr.net/npm/tesseract.js@${engineVersion}/dist`;
      const candidates = [
        { name: '本地 Tesseract.js', script: `${local}/tesseract/tesseract.min.js`, workerPath: `${local}/tesseract/worker.min.js`, corePath: `${local}/core`, langPath: './libs/ocr/lang' },
      ];
      if (allowCdn) {
        candidates.push({ name: 'CDN Tesseract.js/jsDelivr', script: `${cdn}/tesseract.min.js`, workerPath: `${cdn}/worker.min.js`, corePath: `https://cdn.jsdelivr.net/npm/tesseract.js-core@${engineVersion}`, langPath: 'https://tessdata.projectnaptha.com/4.0.0' });
      }

      let lastErr = null;
      for (const c of candidates) {
        if (cancelled()) { return null; }

        try {
          const api = await loadScriptOnce(c.script);
          if (cancelled()) { return null; }

          if (typeof api?.createWorker !== 'function') { throw new Error('Tesseract.js 未初始化'); }

          // 7.0.0 的模型初始化失败可能只通知 errorHandler；保留可重试的失败终态。
          const worker = await initializeWorker(api, lang, c, logger);
          return { worker, mode: c.name };
        } catch (err) {
          lastErr = err;
          warnDev(`OCR 来源加载失败：${c.name}`, err);
        }
      }

      throw lastErr || new Error('OCR 扩展加载失败');
    }

    function publishOcrPages(pages, resultEl) {
      ocrImportState.pages = pages;
      ocrImportState.text = formatOcrPages(pages);
      if (resultEl) { resultEl.value = ocrImportState.text; }
    }

    // 一次识别负责 PDF 与工作器资源的整个生命周期，取消后丢弃迟到结果。
    async function startPdfOcrImport() {
      const { file } = ocrImportState;
      if (!file) { setOcrStatus(i18n.text('ocr.choosePdf'), 'warn');return; }

      if (ocrImportState.running) { return; }

      const run = { file, text: '', pages: [], running: true, cancelled: false };
      ocrImportState = run;
      setOcrButtonsEnabled(false);
      const resultEl = $('#ocr-result');if (resultEl) { resultEl.value = ''; }

      let worker = null;let workerMode = '';let loadingTask = null;let canvas = null;
      // 每轮 OCR 归属于选择的文件；取消或换源后，迟到结果不能写入新的导入状态。
      const cancelled = () => run.cancelled || run !== ocrImportState;

      // Tesseract 7.0.0 的 terminate 不会结束挂起的识别 Promise；库提供可中止任务后可移除独立信号。
      let signalCancellation;
      const cancellation = new Promise((resolve) => {
        signalCancellation = resolve;
      });
      // 先通知等待中的识别 Promise，然后尽快释放这轮 PDF 和工作器。
      function cancelRun() {
        run.cancelled = true;
        signalCancellation();
        if (worker) { const active = worker;worker = null;void active.terminate().catch((err) => warnDev('OCR 取消失败', err)); }

        if (loadingTask) { const active = loadingTask;loadingTask = null;void active.destroy().catch((err) => warnDev('PDF 取消失败', err)); }
      }

      run.cancel = cancelRun;
      try {
        const lang = $('#ocr-language')?.value || 'chi_sim+eng';
        const pageLimit = Math.max(1, Math.min(200, Number($('#ocr-page-limit')?.value || 20) || 20));
        setOcrStatus(i18n.text('ocr.loading'), 'warn');
        const loaded = await loadLocalPdfJs();
        if (cancelled()) { return; }

        if (!loaded?.lib?.getDocument) { throw new Error('PDF.js 不可用，无法把 PDF 页面渲染给 OCR'); }

        const data = new Uint8Array(await readBuffer(file));
        if (cancelled()) { return; }

        loadingTask = loaded.lib.getDocument(pdfDocumentOptions(data, loaded));
        const pdf = await loadingTask.promise;
        const maxPages = Math.min(pdf.numPages, pageLimit);
        const ready = createOcrWorker(lang, (m) => {
          if (run.running && !cancelled() && m && m.status) { setOcrStatus(`OCR ${m.status}${Number.isFinite(m.progress) ? ` ${Math.round(m.progress * 100)}%` : ''}`, 'warn'); }
        }, cancelled).then(async (created) => {
          // 初始化期间无法取得 Worker 句柄；取消后由原轮次释放迟到的句柄。
          if (cancelled()) { await created?.worker.terminate();return; }

          worker = created.worker;
          workerMode = created.mode;
        });
        await Promise.race([ready, cancellation]);
        if (cancelled()) { return; }

        const pages = [];
        for (let pageNo = 1;pageNo <= maxPages;pageNo += 1) {
          setOcrStatus(i18n.text('ocr.pageProgress', { page: pageNo, total: maxPages, mode: workerMode }), 'warn');
          canvas = await renderPdfPageToCanvas(pdf, pageNo, 2);
          if (cancelled()) { return; }

          const res = await Promise.race([worker.recognize(canvas), cancellation]);
          if (cancelled()) { return; }

          // 移除 OCR 返回的回车，避免与后续页文本拼接时产生重复换行。
          const text = String(res?.data?.text || '').replace(/\r/g, '').trim();
          const confidence = Number(res?.data?.confidence || 0);
          pages.push({ page: pageNo, text, confidence });
          canvas.width = 1;canvas.height = 1;
          publishOcrPages(pages, resultEl);
        }

        if (pdf.numPages > maxPages) { pages.push({ page: maxPages + 1, text: `已按页数限制停止。原 PDF 共 ${pdf.numPages} 页，如需继续请调高识别页数。`, confidence: 0, notice: true }); }

        publishOcrPages(pages, resultEl);
        setOcrStatus(i18n.text('ocr.pagesDone', { count: maxPages }), 'ok');
        toast(i18n.text('ocr.ready'), 'ok', i18n.text('ocr.complete'));
      } catch (err) {
        if (cancelled()) { return; }

        // 识别失败详情可能来自扩展组件，按原有字符串格式显示。
        setOcrStatus(i18n.text('ocr.failedDetail', { detail: String(err?.message || err) }), 'danger');
        // 识别失败详情可能来自扩展组件，按原有字符串格式显示。
        toast(i18n.text('ocr.failedDetail', { detail: String(err?.message || err) }), 'danger', i18n.text('ocr.failed'));
      } finally {
        if (canvas) { canvas.width = 1;canvas.height = 1; }

        try { if (worker) { await worker.terminate(); } } catch (e) { warnDev('OCR worker 关闭失败', e); }

        try { await loadingTask?.destroy(); } catch (e) { warnDev('OCR PDF 资源释放失败', e); }

        run.running = false;run.cancel = null;
        if (run === ocrImportState) { setOcrButtonsEnabled(!!run.text); }
      }
    }

    // 在像素预算内为 OCR 渲染单页，并在成功或失败后释放 PDF 页对象。
    async function renderPdfPageToCanvas(pdf, pageNo, scale = 2) {
      const page = await pdf.getPage(pageNo);
      const viewport = page.getViewport({ scale });
      // 单页 RGBA 像素预算为 64 MiB，防止异常页面尺寸在分配 Canvas 前耗尽内存。
      const maxPixels = 16 * 1024 * 1024;
      const width = Math.ceil(viewport.width); const height = Math.ceil(viewport.height);
      if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0 || width * height > maxPixels) { page.cleanup();throw new Error(i18n.text('ocr.sizeExceeded')); }

      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d', { alpha: false });
      try { await page.render({ canvasContext: ctx, viewport, background: '#ffffff' }).promise;return canvas; } catch (error) { canvas.width = 1;canvas.height = 1;throw error; } finally { page.cleanup(); }
    }

    function formatOcrPages(pages) {
      return (pages || []).map((p) => `【OCR第${p.page}页${p.confidence ? `｜置信度 ${Math.round(p.confidence)}%` : ''}】\n${p.text || ''}`.trim()).join('\n\n').trim();
    }

    // 结果框可以被用户清空，只有控件未挂载时才使用识别缓存。
    function currentOcrText() {
      return String($('#ocr-result')?.value ?? ocrImportState.text).trim();
    }

    return {
      setOcrImportSource,
      resetOcrImportState,
      setOcrStatus,
      startPdfOcrImport,
      currentOcrText,
      isRunning: () => ocrImportState.running,

      cancel: () => ocrImportState.cancel?.(),

      getFile: () => ocrImportState.file,
    };
  }

  globalThis.ShirohaOcrImport = Object.freeze({ create });
})();
