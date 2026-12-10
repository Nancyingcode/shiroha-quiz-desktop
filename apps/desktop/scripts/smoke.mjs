import assert from 'node:assert/strict';
import { markNativeIsolation } from './native-isolation.mjs';
import { multiWindowSmoke } from './multi-window-smoke.mjs';
import { cleanupAfterShutdown, createSmokeControl, deadline, reportSmoke, SmokeCheckAborted, SmokeStopFailedError, SmokeUnsettledError, spawnOwned } from './smoke-control.mjs';
import { aiSettingsCredentialSmoke, createNativeMock, nativeServiceSmoke, NativeMockStartupCleanupError } from './network-smoke.mjs';
import { documentSmoke } from './document-smoke.mjs';
import { dataMigrationSmoke, emptyMigrationSmoke, mergeMigrationSmoke } from './data-migration-smoke.mjs';
import {
  bankContentOperationsSmoke,
  bankDeletionSmoke,
  bankExportChangesSmoke,
  bankExportScopeSmoke,
  changedMergeSourceSmoke,
  dedupeRetrySmoke,
  fullBackupExportSmoke,
  localRevision,
  operationCalls,
  practiceScopeScoresSmoke,
  questionDeletionRetrySmoke,
  replaceFixture,
  traceOperations,
} from './bank-operations-smoke.mjs';
import {
  backupRestoreFailuresSmoke,
  backupRestorePathsSmoke,
  nativeDavConfigurationSmoke,
  normalRecoveryPointSmoke,
  trackRecoveryStartup,
} from './backup-restore-smoke.mjs';
import { harnessSmoke, harnessSwitchingSmoke } from './harness-smoke.mjs';
import { codebuddyCliSmoke, codebuddyCliAfterRestart, codebuddyCliPersistenceSmoke } from './codebuddy-cli-smoke.mjs';
import { requiredAssets } from './prepare-web.mjs';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, stat, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const START_TIMEOUT_MS = 30_000;
const RESOURCE_TIMEOUT_MS = 120_000;
const CLOSE_TIMEOUT_MS = 8_000;
const POLL_MS = 200;
const PROFILE_PREFIX = 'shiroha-native-smoke-';
const FIXTURE_QUESTION = 'TAURI PROTOTYPE 1+1 = ?';
const SCREENSHOT_PATH = fileURLToPath(new URL('../.reports/prototype.png', import.meta.url));
const VISUAL_WINDOW_SIZES = [
  { name: 'default', width: 1280, height: 860 },
  { name: 'minimum', width: 900, height: 640 },
  { name: 'wide', width: 1600, height: 1000 },
];
const execute = promisify(execFile);

/** @typedef {import('playwright-core').Page} Page */
/** @typedef {import('../../web/platform/contracts.d.ts').JsonObject} StoredObject */
/** @typedef {{name: string, ok: boolean, detail?: unknown, error?: string}} Check */
/** @typedef {{child: import('node:child_process').ChildProcess, browser: import('playwright-core').Browser, page: Page, errors: string[], blocked: string[], requests: string[], nativeHandle?: number}} Runtime */
/** @typedef {{startup?: {promise?: Promise<void>}, typesetPromise: (nodes: Element[]) => Promise<void>}} MathApi */
/** @typedef {{recognize: (canvas: HTMLCanvasElement) => Promise<{data: {text: string, confidence: number}}>, terminate: () => Promise<void>}} OcrWorker */
/** @typedef {{createWorker: (language: string, mode: number, options: {workerPath: string, corePath: string, langPath: string, workerBlobURL: boolean, cacheMethod: string}) => Promise<OcrWorker>}} OcrApi */
/** @typedef {Window & {MathJax?: MathApi, Tesseract?: OcrApi, __smokeCsp?: string[]}} TestWindow */
/** @typedef {Window & {ShirohaDesktopHost?: {invoke(command:string,args?:Record<string,unknown>):Promise<unknown>}}} NativeTestWindow */
/** @typedef {{getTextContent: () => Promise<{items: Array<{str?: string}>}>}} PdfPage */
/** @typedef {{promise: Promise<void>, port: unknown, destroy: () => void}} PdfWorker */
/** @typedef {{getPage: (page: number) => Promise<PdfPage>}} PdfDocument */
/** @typedef {{promise: Promise<PdfDocument>, destroy: () => Promise<void>}} PdfLoadingTask */
/** @typedef {{data: Uint8Array, worker: PdfWorker, cMapUrl: string, cMapPacked: boolean, standardFontDataUrl: string, wasmUrl: string}} PdfOptions */
/** @typedef {{GlobalWorkerOptions: {workerSrc: string}, PDFWorker: new (options: {name: string}) => PdfWorker, getDocument: (options: PdfOptions) => PdfLoadingTask}} PdfApi */

/** @param {unknown} error */
function errorText(error) {
  return error instanceof Error ? error.message : String(error);
}

class SmokeLaunchCleanupError extends AggregateError {
  /** @param {unknown} cause @param {unknown[]} failures @param {string} status */
  constructor(cause, failures, status) {
    super([cause, ...failures], `启动或 CDP 失败：${errorText(cause)}；${status}`, { cause });
  }
}

/** @param {import('node:net').Server} server */
async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject); resolve(undefined);
    });
  });
  const address = server.address();
  assert(address && typeof address !== 'string', '未取得回环端口');
  return address.port;
}

async function availablePort() {
  const server = createServer();
  const port = await listen(server);
  await new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve(undefined)));
  });
  return port;
}

/** @param {import('node:child_process').ChildProcess} child */
function running(child) {
  return child.pid !== undefined && child.exitCode === null && child.signalCode === null;
}

// 每个子进程只属于本次 smoke；并发关闭共享同一次请求，进程对象释放后弱映射自动失效。
/** @type {WeakMap<import('node:child_process').ChildProcess, Promise<void>>} */
const childStops = new WeakMap();

/** @param {import('node:child_process').ChildProcess} child */
function stopChild(child) {
  const existing = childStops.get(child);
  if (existing) { return existing; }
  const pending = stopChildOnce(child);
  childStops.set(child, pending);
  return pending;
}

/** @param {import('node:child_process').ChildProcess} child */
async function stopChildOnce(child) {
  if (!running(child)) { return; }
  // 只关闭本脚本启动的 PID；正常关闭允许 WebView2 刷新本次隔离测试的存储。
  await execute('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-Command',
    `$p=Get-Process -Id ${child.pid} -ErrorAction SilentlyContinue; if($p){[void]$p.CloseMainWindow()}`,
  ], { windowsHide: true, timeout: CLOSE_TIMEOUT_MS }).catch(() => undefined);
  const end = Date.now() + CLOSE_TIMEOUT_MS;
  while (running(child) && Date.now() < end) { await delay(POLL_MS); }
  if (running(child)) {
    await execute('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: CLOSE_TIMEOUT_MS });
    const forcedEnd = Date.now() + CLOSE_TIMEOUT_MS;
    while (running(child) && Date.now() < forcedEnd) { await delay(POLL_MS); }
    assert(!running(child), '测试进程仍在运行，未尝试清理其数据目录');
  }
}

/** @param {Runtime} runtime */
async function stop(runtime) {
  try {
    // CDP 连接只归测试所有。先完成 WebSocket 关闭握手，再让宿主退出，以免握手等到超时。
    if (runtime.browser.isConnected()) {
      await deadline(runtime.browser.close(), CLOSE_TIMEOUT_MS);
    }
  } catch (error) {
    if (runtime.browser.isConnected()) { throw new SmokeUnsettledError(error); }
  } finally {
    await stopChild(runtime.child);
  }
}

/** @param {string} url */
function localResource(url) {
  const parsed = new URL(url);
  return ['data:', 'blob:', 'ipc:'].includes(parsed.protocol)
    || (['http:', 'https:'].includes(parsed.protocol) && ['tauri.localhost', 'ipc.localhost'].includes(parsed.hostname))
    || (parsed.protocol === 'tauri:' && parsed.hostname === 'localhost');
}

/** @param {string} executable @param {string} profile @param {number} proxyPort
 * @param {{assertActive: () => void, registerChild: (child: import('node:child_process').ChildProcess) => void}} lifecycle
 * @param {string} [webviewProfile]
 * @param {()=>Promise<void>} [beforeConnect]
 * @returns {Promise<Runtime>} */
async function launch(executable, profile, proxyPort, lifecycle, webviewProfile = profile, beforeConnect = undefined) {
  const port = await availablePort();
  lifecycle.assertActive();
  // 官方接入方式：https://playwright.dev/docs/webview2 。环境变量仅传给测试子进程，避免复用真实 profile 或改变系统调试设置。
  const child = spawnOwned(lifecycle, executable, [], {
    cwd: path.dirname(executable),
    windowsHide: true,
    stdio: 'ignore',
    env: {
      ...process.env,
      SHIROHA_TEST_ROOT: profile,
      WEBVIEW2_USER_DATA_FOLDER: webviewProfile,
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-address=127.0.0.1 --remote-debugging-port=${port} --proxy-server=http://127.0.0.1:${proxyPort} --proxy-bypass-list=tauri.localhost;ipc.localhost --disable-background-networking`,
    },
  });
  /** @type {Error | undefined} */
  let launchError;
  child.on('error', (error) => {
    launchError = error;
  });
  /** @type {import('playwright-core').Browser | undefined} */
  let browser;
  try {
    // CDP 接管新页面时会暂挂其请求。先让本次冷启动的全部原生建窗完成，再安装拦截器。
    await beforeConnect?.();
    const endpoint = `http://127.0.0.1:${port}`;
    const end = Date.now() + START_TIMEOUT_MS;
    while (true) {
      if (launchError) { throw launchError; }
      assert(running(child), '桌面测试进程在 CDP 就绪前退出');
      const ready = await fetch(`${endpoint}/json/version`, { signal: globalThis.AbortSignal.timeout(1_000) }).then((response) => response.ok).catch(() => false);
      if (ready) { break; }
      assert(Date.now() < end, 'WebView2 调试端口未就绪');
      await delay(POLL_MS);
    }
    browser = await chromium.connectOverCDP(endpoint, { timeout: START_TIMEOUT_MS });
    const context = browser.contexts()[0];
    assert(context, 'CDP 未返回 WebView2 context');
    /** @type {string[]} */
    const errors = [];
    /** @type {string[]} */
    const blocked = [];
    /** @type {string[]} */
    const requests = [];
    await context.route('**/*', async (route) => {
      const url = route.request().url();
      if (localResource(url)) { requests.push(url); await route.continue(); } else { blocked.push(url); await route.abort('blockedbyclient'); }
    });
    const page = context.pages()[0] ?? await context.waitForEvent('page', { timeout: START_TIMEOUT_MS });
    page.on('pageerror', (error) => errors.push(error.message));
    page.setDefaultTimeout(START_TIMEOUT_MS);
    await page.waitForURL((url) => localResource(url.href) && !['about:', 'data:', 'blob:', 'ipc:'].includes(url.protocol), { timeout: START_TIMEOUT_MS });
    await page.addInitScript(() => {
      const target = /** @type {TestWindow} */ (window);
      target.__smokeCsp = [];
      document.addEventListener('securitypolicyviolation', (event) => target.__smokeCsp?.push(`${event.violatedDirective}: ${event.blockedURI}`));
    });
    // 接入完成后重新加载，确保启动错误与本地资源请求都落入监听范围。
    await page.reload({ waitUntil: 'load' });
    await page.locator('.app-splash').waitFor({ state: 'hidden' });
    lifecycle.assertActive();
    return { child, browser, page, errors, blocked, requests };
  } catch (error) {
    /** @type {unknown[]} */
    const failures = [];
    let childStatus = '测试进程关闭完成';
    try { await stopChild(child); } catch (stopError) {
      failures.push(stopError);
      childStatus = `测试进程关闭失败：${errorText(stopError)}`;
    }
    let browserStatus = '未建立浏览器连接';
    if (browser) {
      try {
        await deadline(browser.close(), CLOSE_TIMEOUT_MS);
        browserStatus = '浏览器连接关闭完成';
      } catch (closeError) {
        failures.push(closeError);
        browserStatus = `浏览器连接关闭失败：${errorText(closeError)}`;
      }
    }
    if (failures.length) { throw new SmokeLaunchCleanupError(error, failures, `${childStatus}；${browserStatus}`); }
    throw error;
  }
}

/** @param {Runtime} runtime @param {{width: number, height: number}} size */
async function resizeTestWindow(runtime, size) {
  assert(running(runtime.child), '测试进程已退出，拒绝调整窗口');
  assert(Number.isInteger(size.width) && size.width > 0 && Number.isInteger(size.height) && size.height > 0, '窗口尺寸必须是正整数');
  // CDP 的 viewport 仿真不等于原生窗口变化；仅调整本脚本持有的子进程窗口，按其 DPI 换算客户区。
  const { stdout } = await execute('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class SmokeWindow {
  [StructLayout(LayoutKind.Sequential)] public struct Rect { public int Left, Top, Right, Bottom; }
  [DllImport("user32.dll", SetLastError=true)] public static extern bool GetWindowRect(IntPtr hWnd, out Rect rect);
  [DllImport("user32.dll", SetLastError=true)] public static extern bool GetClientRect(IntPtr hWnd, out Rect rect);
  [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
  [DllImport("user32.dll", SetLastError=true)] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr after, int x, int y, int width, int height, uint flags);
}
'@
[void][SmokeWindow]::SetThreadDpiAwarenessContext([IntPtr](-4))
$smokeProcess=Get-Process -Id ${runtime.child.pid} -ErrorAction Stop
$smokeWindow=$smokeProcess.MainWindowHandle
if($smokeWindow -eq [IntPtr]::Zero){throw '测试进程没有主窗口'}
$smokeOuter=New-Object SmokeWindow+Rect
$smokeClient=New-Object SmokeWindow+Rect
if(-not [SmokeWindow]::GetWindowRect($smokeWindow,[ref]$smokeOuter)){throw '无法读取测试窗口尺寸'}
if(-not [SmokeWindow]::GetClientRect($smokeWindow,[ref]$smokeClient)){throw '无法读取测试客户区尺寸'}
$smokeDpi=[SmokeWindow]::GetDpiForWindow($smokeWindow)
if($smokeDpi -eq 0){throw '无法读取测试窗口 DPI'}
$smokeWidth=[int][Math]::Round(${size.width}*$smokeDpi/96)+($smokeOuter.Right-$smokeOuter.Left)-($smokeClient.Right-$smokeClient.Left)
$smokeHeight=[int][Math]::Round(${size.height}*$smokeDpi/96)+($smokeOuter.Bottom-$smokeOuter.Top)-($smokeClient.Bottom-$smokeClient.Top)
if(-not [SmokeWindow]::SetWindowPos($smokeWindow,[IntPtr]::Zero,0,0,$smokeWidth,$smokeHeight,0x0016)){throw '调整测试窗口失败'}
if(-not [SmokeWindow]::GetClientRect($smokeWindow,[ref]$smokeClient)){throw '无法复核调整后的客户区'}
@{width=$smokeClient.Right-$smokeClient.Left;height=$smokeClient.Bottom-$smokeClient.Top;dpi=$smokeDpi} | ConvertTo-Json -Compress
`], { windowsHide: true, timeout: START_TIMEOUT_MS });
  const client = /** @type {{width: number, height: number, dpi: number}} */ (JSON.parse(stdout));
  assert(Math.abs(client.width - (size.width * client.dpi / 96)) <= 1
    && Math.abs(client.height - (size.height * client.dpi / 96)) <= 1, `客户区未达到目标尺寸：${JSON.stringify({ size, client })}`);
  await runtime.page.waitForFunction(({ width, height }) => {
    const scale = window.devicePixelRatio;
    return Math.abs((window.innerWidth * scale) - width) <= 1 && Math.abs((window.innerHeight * scale) - height) <= 1;
  }, client);
  return client;
}

/** @param {Page} page @param {string} screenshotName */
async function visualLayout(page, screenshotName) {
  await page.evaluate(() => Promise.all(document.getAnimations()
    .filter((animation) => animation.playState === 'running' && animation.effect?.getComputedTiming().iterations !== Infinity)
    .map((animation) => animation.finished.catch(() => undefined))));
  const layout = await page.evaluate(() => {
    const main = document.querySelector('.main');
    const side = document.querySelector('.side');
    const active = document.querySelector('.view.active');
    if (!main || !side || !active) { throw new Error('没有找到桌面布局主体'); }
    const focus = document.body.classList.contains('practice-focus') || document.body.classList.contains('exam-focus');
    const collapsed = document.body.classList.contains('side-collapsed');
    const sideStyle = window.getComputedStyle(side);
    const color = sideStyle.backgroundColor;
    let backgroundAlpha = 1;
    if (color === 'transparent') {
      backgroundAlpha = 0;
    } else if (color.startsWith('rgba(')) {
      backgroundAlpha = Number(color.slice(color.lastIndexOf(',') + 1, -1));
    }
    const rect = active.getBoundingClientRect();
    const caption = document.getElementById('desktop-titlebar');
    const captionRect = caption?.getBoundingClientRect();
    const sideRect = side.getBoundingClientRect();
    const toggle = document.getElementById('sidebar-toggle');
    const toggleRect = toggle?.getBoundingClientRect();
    const titleRect = document.querySelector('#desktop-window-drag span')?.getBoundingClientRect();
    const controlsRect = document.querySelector('.desktop-window-controls')?.getBoundingClientRect();
    if (!toggle || !toggleRect || !titleRect || !captionRect || !controlsRect) { throw new Error('没有找到标题文字、导航开关或窗口控制区'); }
    const toggleHit = document.elementFromPoint(toggleRect.left + (toggleRect.width / 2), toggleRect.top + (toggleRect.height / 2));
    const navigationFits = Array.from(side.querySelectorAll('.nav')).every((item) => {
      const itemRect = item.getBoundingClientRect();
      return itemRect.left >= sideRect.left && itemRect.right <= sideRect.right + 1
        && itemRect.top >= sideRect.top - 1 && itemRect.bottom <= Math.min(sideRect.bottom, window.innerHeight) + 1;
    });
    return {
      view: active.id,
      viewport: { width: window.innerWidth, height: window.innerHeight, devicePixelRatio: window.devicePixelRatio },
      horizontalOverflow: Math.max(
        document.documentElement.scrollWidth - window.innerWidth,
        document.body.scrollWidth - window.innerWidth,
        main.scrollWidth - main.clientWidth,
      ),
      mainLeft: main.getBoundingClientRect().left,
      mainWidth: main.getBoundingClientRect().width,
      mainRight: main.getBoundingClientRect().right,
      mainBottom: main.getBoundingClientRect().bottom,
      navigationRight: side.getBoundingClientRect().right,
      contentLeft: rect.left,
      contentRight: rect.right,
      focus,
      collapsed,
      navigationTransparent: backgroundAlpha === 0 && sideStyle.backgroundImage === 'none',
      navigationHasShadow: sideStyle.boxShadow !== 'none',
      navigationFits,
      navigationToggle: {
        left: toggleRect.left,
        top: toggleRect.top,
        width: toggleRect.width,
        height: toggleRect.height,
        titleGap: toggleRect.left - titleRect.right,
        insideTitlebar: toggleRect.top >= captionRect.top && toggleRect.bottom <= captionRect.bottom,
        beforeWindowControls: toggleRect.right <= controlsRect.left,
        receivesPointer: toggle === toggleHit || toggle.contains(toggleHit),
      },
      titlebarHeight: captionRect?.height ?? 0,
      titlebarAtTop: captionRect?.top === 0,
      titlebarRight: captionRect.right,
      navigationBrandCount: side.querySelectorAll('.brand').length,
    };
  });
  const screenshot = path.join(path.dirname(SCREENSHOT_PATH), screenshotName);
  await mkdir(path.dirname(screenshot), { recursive: true });
  await page.screenshot({ path: screenshot, fullPage: true });
  assert(layout.horizontalOverflow <= 1, `${layout.view} 出现页面级横向溢出：${JSON.stringify(layout)}`);
  assert.equal(layout.titlebarHeight, 36, '沉浸标题栏高度不正确');
  assert(layout.titlebarAtTop, '沉浸标题栏未固定在顶部');
  assert(Math.abs(layout.titlebarRight - layout.viewport.width) <= 1
    && Math.abs(layout.mainRight - layout.viewport.width) <= 1
    && Math.abs(layout.mainBottom - layout.viewport.height) <= 1, `标题栏或正文未铺满客户区：${JSON.stringify(layout)}`);
  assert(layout.navigationToggle.titleGap >= 4 && layout.navigationToggle.titleGap <= 16, '导航开关没有紧邻标题文字右侧');
  assert(layout.navigationToggle.insideTitlebar && layout.navigationToggle.beforeWindowControls, '导航开关越过标题栏或覆盖窗口控制区');
  assert(layout.navigationToggle.width >= 28 && layout.navigationToggle.height >= 28 && layout.navigationToggle.receivesPointer, '导航开关点击区域不足或被标题栏遮挡');
  assert.equal(layout.navigationBrandCount, 0, '导航不应重复显示品牌区');
  assert(layout.contentLeft >= -1 && layout.contentRight <= layout.viewport.width + 1, `${layout.view} 正文越过可视宽度：${JSON.stringify(layout)}`);
  if (!layout.focus && !layout.collapsed) {
    assert(layout.navigationTransparent, '普通页面导航出现独立背景');
    assert(!layout.navigationHasShadow, '普通页面导航出现独立阴影');
    assert(layout.mainLeft >= layout.navigationRight - 1, `${layout.view} 导航与正文边界重叠：${JSON.stringify(layout)}`);
  }
  if (!layout.collapsed) { assert(layout.navigationFits, '导航文字越过侧栏可视边界'); }
  if (layout.focus && !layout.collapsed) { assert(!layout.navigationTransparent, '专注模式临时导航缺少阅读底色'); }
  return { ...layout, screenshot };
}

/** @param {Runtime} runtime @param {boolean} [restore] */
async function nativeWindowState(runtime, restore = false) {
  assert(running(runtime.child), '测试窗口已退出');
  const { stdout } = await execute('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class CaptionWindow {
  [StructLayout(LayoutKind.Sequential)] public struct Rect { public int Left, Top, Right, Bottom; }
  [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr window, out Rect rect);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr window);
  [DllImport("user32.dll")] public static extern bool IsZoomed(IntPtr window);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr window, int command);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr window, out uint process);
}
'@
$captionWindow=${runtime.nativeHandle ? `[IntPtr]${runtime.nativeHandle}` : `(Get-Process -Id ${runtime.child.pid} -ErrorAction Stop).MainWindowHandle`}
if($captionWindow -eq [IntPtr]::Zero){throw '测试窗口不存在'}
$captionOwner=0
[void][CaptionWindow]::GetWindowThreadProcessId($captionWindow,[ref]$captionOwner)
if($captionOwner -ne ${runtime.child.pid}){throw '窗口不属于测试进程'}
${restore ? '[void][CaptionWindow]::ShowWindow($captionWindow,9)' : ''}
[void][CaptionWindow]::SetThreadDpiAwarenessContext([IntPtr](-4))
$captionRect=New-Object CaptionWindow+Rect
if(-not [CaptionWindow]::GetWindowRect($captionWindow,[ref]$captionRect)){throw '无法读取测试窗口位置'}
@{handle=$captionWindow.ToInt64();x=$captionRect.Left;y=$captionRect.Top;minimized=[CaptionWindow]::IsIconic($captionWindow);maximized=[CaptionWindow]::IsZoomed($captionWindow)} | ConvertTo-Json -Compress
`], { windowsHide: true, timeout: START_TIMEOUT_MS });
  const state = /** @type {{handle: number, x: number, y: number, minimized: boolean, maximized: boolean}} */ (JSON.parse(stdout));
  // 最小化后 .NET MainWindowHandle 可能选中辅助窗口；句柄仅保存在本次隔离进程生命周期内。
  runtime.nativeHandle = state.handle;
  return state;
}

/** @param {Runtime} runtime */
async function titlebarSmoke(runtime) {
  const { page } = runtime;
  await page.locator('#desktop-window-maximize:not([disabled])').waitFor();
  await page.locator('#desktop-window-maximize').click();
  await page.waitForFunction(() => document.getElementById('desktop-titlebar')?.dataset.maximized === 'true');
  assert((await nativeWindowState(runtime)).maximized, '最大化按钮未改变原生窗口状态');
  await page.screenshot({ path: path.join(path.dirname(SCREENSHOT_PATH), 'titlebar-maximized.png') });
  await page.locator('#desktop-window-maximize').click();
  await page.waitForFunction(() => document.getElementById('desktop-titlebar')?.dataset.maximized === 'false');
  assert(!(await nativeWindowState(runtime)).maximized, '还原按钮未还原原生窗口');
  await page.locator('#desktop-window-drag').dispatchEvent('mousedown', { button: 0, detail: 2 });
  await page.waitForFunction(() => document.getElementById('desktop-titlebar')?.dataset.maximized === 'true');
  assert((await nativeWindowState(runtime)).maximized, '标题双击未最大化原生窗口');
  await page.locator('#desktop-window-maximize').click();
  await page.waitForFunction(() => document.getElementById('desktop-titlebar')?.dataset.maximized === 'false');
  assert(!(await nativeWindowState(runtime)).maximized, '双击最大化后还原失败');
  const collapsedBeforeDoubleClick = await page.locator('body.side-collapsed').count();
  await page.locator('#sidebar-toggle').dblclick();
  assert.equal(await page.locator('body.side-collapsed').count(), collapsedBeforeDoubleClick, '双击导航开关未完成两次切换');
  assert(!(await nativeWindowState(runtime)).maximized, '双击导航开关错误触发了窗口最大化');
  await page.locator('#desktop-window-minimize').click();
  let { minimized } = await nativeWindowState(runtime);
  const minimizeDeadline = Date.now() + CLOSE_TIMEOUT_MS;
  while (!minimized && Date.now() < minimizeDeadline) {
    await delay(POLL_MS);
    minimized = (await nativeWindowState(runtime)).minimized;
  }
  assert(minimized, `最小化按钮未最小化原生窗口：${await page.locator('#desktop-window-status').textContent()}`);
  await nativeWindowState(runtime, true);
  await page.locator('#desktop-window-maximize:not([disabled])').waitFor();
  assert(await page.locator('#desktop-window-status').isHidden(), '窗口控制报告错误');
  assert.equal(await page.locator('.side .brand').count(), 0);
  return { maximize: true, restore: true, doubleClickHandler: true, navigationDoubleClickIsolated: true, minimize: true, navigationBrandRemoved: true };
}

/** @param {Page} page @param {string} label */
async function navigationTooltipSmoke(page, label) {
  const toggle = page.locator('#sidebar-toggle');
  await toggle.hover();
  await page.waitForFunction((expected) => {
    const node = document.getElementById('sidebar-toggle');
    if (!node) { return false; }
    const tooltip = window.getComputedStyle(node, '::after');
    return node.matches(':hover') && tooltip.content.includes(expected)
      && Number(tooltip.opacity) >= 0.99 && tooltip.visibility !== 'hidden';
  }, label);
  assert.equal(await toggle.getAttribute('aria-label'), label, '导航开关的悬停提示与可访问名称不一致');
  return { label, visible: true };
}

/** @param {Page} page */
async function navigationKeyboardSmoke(page) {
  const toggle = page.locator('#sidebar-toggle');
  assert.equal(await page.locator('body.side-collapsed').count(), 0, '键盘验证应从展开导航开始');
  await toggle.focus();
  await toggle.press('Enter');
  await page.waitForFunction(() => document.body.classList.contains('side-collapsed'));
  assert.equal(await toggle.getAttribute('aria-label'), '展开左侧导航');
  assert(await toggle.evaluate((node) => node === document.activeElement && node.matches(':focus-visible')), 'Enter 切换后导航开关丢失键盘焦点');
  await page.waitForFunction(() => {
    const node = document.getElementById('sidebar-toggle');
    return !!node && window.getComputedStyle(node, '::after').content.includes('展开左侧导航')
      && Number(window.getComputedStyle(node, '::after').opacity) >= 0.99;
  });
  await toggle.press('Space');
  await page.waitForFunction(() => !document.body.classList.contains('side-collapsed'));
  assert.equal(await toggle.getAttribute('aria-label'), '收起左侧导航');
  assert(await toggle.evaluate((node) => node === document.activeElement && node.matches(':focus-visible')), 'Space 切换后导航开关丢失键盘焦点');
  await toggle.evaluate((node) => node.blur());
  return { enterCollapsed: true, spaceExpanded: true, focusRetained: true, focusTooltipVisible: true };
}

/** @param {Page} page */
async function toggleNavigationMotion(page) {
  return page.evaluate(async () => {
    const main = document.querySelector('.main');
    const app = document.querySelector('.app');
    const side = document.querySelector('.side');
    const toggle = document.getElementById('sidebar-toggle');
    if (!main || !app || !side || !toggle) { throw new Error('没有找到导航切换布局'); }
    const start = main.getBoundingClientRect().left;
    toggle.click();
    const positions = [main.getBoundingClientRect().left];
    const animations = [...app.getAnimations(), ...main.getAnimations()];
    const end = window.performance.now() + 1_000;
    do {
      await new Promise((resolve) => {
        window.requestAnimationFrame(resolve);
      });
      positions.push(main.getBoundingClientRect().left);
    } while (animations.some((animation) => animation.playState === 'running') && window.performance.now() < end);
    const finish = positions.at(-1) ?? start;
    return {
      start,
      finish,
      intermediateFrames: positions.filter((left) => left > Math.min(start, finish) + 1 && left < Math.max(start, finish) - 1).length,
      animationCount: animations.length,
      completed: animations.every((animation) => animation.playState !== 'running'),
      navigationVisibility: window.getComputedStyle(side).visibility,
    };
  });
}

/** @param {Page} page */
async function scrollbarSmoke(page) {
  const input = page.locator('#import-text');
  const main = page.locator('.main');
  const titlebar = page.locator('#desktop-titlebar');
  const original = await input.inputValue();
  const scrollTop = await main.evaluate((node) => node.scrollTop);
  const mainBounds = await main.boundingBox();
  const titlebarBounds = await titlebar.boundingBox();
  assert(mainBounds && titlebarBounds, '没有找到正文滚动区域或标题栏');
  assert.equal(mainBounds.y, titlebarBounds.y + titlebarBounds.height, '正文滚动区域应从标题栏下方开始');
  const viewportHeight = await page.evaluate(() => window.innerHeight);
  assert(Math.abs(mainBounds.y + mainBounds.height - viewportHeight) <= 1, '正文滚动区域应到窗口底部为止');
  try {
    await input.fill(Array.from({ length: 80 }, (_, index) => `滚动验证 ${index + 1}`).join('\n'));
    await input.scrollIntoViewIfNeeded();
    const styles = await input.evaluate((node) => [document.querySelector('.main'), node].map((element) => {
      if (!element) { throw new Error('没有找到待验证滚动条的元素'); }
      const scrollbar = window.getComputedStyle(element, '::-webkit-scrollbar');
      const thumb = window.getComputedStyle(element, '::-webkit-scrollbar-thumb');
      const track = window.getComputedStyle(element, '::-webkit-scrollbar-track');
      const button = window.getComputedStyle(element, '::-webkit-scrollbar-button');
      return { element: element.tagName, width: Number.parseFloat(scrollbar.width), inset: Number.parseFloat(thumb.borderLeftWidth), clip: thumb.backgroundClip, color: thumb.backgroundColor, radius: Number.parseFloat(thumb.borderRadius), track: track.backgroundColor, buttonDisplay: button.display };
    }));
    for (const style of styles) {
      assert.equal(style.width, 12, `${style.element} 滚动条未保留完整拖动区域`);
      assert.equal(style.width - (style.inset * 2), 4, `${style.element} 可见滑块宽度不正确`);
      assert.equal(style.clip, 'content-box');
      const channels = style.color.match(/[\d.]+/g)?.map(Number) ?? [];
      assert(channels.length === 4 && channels[0] < channels[2] && channels[3] >= 0.3 && channels[3] <= 0.6, `${style.element} 滑块未使用半透明灰蓝色`);
      assert(style.radius > 0, `${style.element} 滑块缺少圆角`);
      assert(['transparent', 'rgba(0, 0, 0, 0)'].includes(style.track), `${style.element} 滚动轨道不透明`);
      assert.equal(style.buttonDisplay, 'none', `${style.element} 滚动条仍显示箭头按钮`);
    }
    await input.evaluate((node) => {
      node.scrollTop = 0;
    });
    await input.hover();
    await page.mouse.wheel(0, 360);
    await page.waitForFunction(() => (document.getElementById('import-text')?.scrollTop ?? 0) > 0);
    await input.evaluate((node) => {
      node.scrollTop = 0;
    });
    const bounds = await input.boundingBox();assert(bounds);
    await page.mouse.move(bounds.x + bounds.width - 6, bounds.y + 18);await page.mouse.down();
    await page.mouse.move(bounds.x + bounds.width - 6, bounds.y + 80, { steps: 8 });await page.mouse.up();
    await page.waitForFunction(() => (document.getElementById('import-text')?.scrollTop ?? 0) > 0);
    await main.evaluate((node) => node.scrollTo(0, 0));
    await page.mouse.move(mainBounds.x + mainBounds.width - 30, mainBounds.y + (mainBounds.height / 2));
    await page.mouse.wheel(0, 360);
    await page.waitForFunction(() => (document.querySelector('.main')?.scrollTop ?? 0) > 0);
    assert.equal(await page.evaluate(() => window.scrollY), 0, '正文滚动带动了整个窗口');
    assert.deepEqual(await titlebar.boundingBox(), titlebarBounds, '正文滚动改变了标题栏的位置或宽度');
    await main.evaluate((node) => node.scrollTo(0, 0));
    const scrollbarX = mainBounds.x + mainBounds.width - 6;
    await page.mouse.move(scrollbarX, mainBounds.y + 18);
    await page.mouse.down();
    await page.mouse.move(scrollbarX, mainBounds.y + 80, { steps: 8 });
    await page.mouse.up();
    await page.waitForFunction(() => (document.querySelector('.main')?.scrollTop ?? 0) > 0);
    await titlebar.hover();
    const contentPosition = await main.evaluate((node) => node.scrollTop);
    await page.mouse.wheel(0, -360);
    await page.evaluate(() => new Promise((resolve) => {
      window.requestAnimationFrame(() => window.requestAnimationFrame(resolve));
    }));
    assert.equal(await main.evaluate((node) => node.scrollTop), contentPosition, '在标题栏上滚轮时正文发生了滚动');
    await page.locator('.nav[data-view="settings"]').click();
    await page.waitForFunction(() => document.body.dataset.activeView === 'settings'
      && document.querySelector('.main')?.scrollTop === 0);
    return { styles, contentScrolled: true, contentThumbDragged: true, textareaScrolled: true, thumbDragged: true };
  } finally {
    await page.locator('.nav[data-view="import"]').click();
    await input.fill(original);
    await main.evaluate((node, top) => node.scrollTo(0, top), scrollTop);
  }
}

/** @param {Runtime} runtime */
async function desktopVisualSmoke(runtime) {
  const { page } = runtime;
  await page.locator('body.desktop-mist-blue').waitFor({ state: 'attached' });
  const stylesheets = await page.evaluate(() => Array.from(document.querySelectorAll('link[rel~="stylesheet"]')).map((node) => {
    const link = /** @type {HTMLLinkElement} */ (node);
    return { pathname: new URL(link.href).pathname, rules: link.sheet?.cssRules.length ?? 0 };
  }));
  const shared = requiredAssets.filter((name) => name === 'styles.css' || name.startsWith('styles/'));
  const expected = [...shared, 'desktop.css'];
  assert.equal(stylesheets.length, expected.length, '桌面样式链接数量不正确');
  expected.forEach((name, index) => {
    assert(stylesheets[index].pathname.endsWith(`/${name}`) && stylesheets[index].rules > 0, `桌面样式未按顺序加载：${name}`);
  });
  const original = await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
  const snapshots = [];
  let scrollbars;
  let navigationKeyboard;
  const navigationTooltips = [];
  try {
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    for (const size of VISUAL_WINDOW_SIZES) {
      const nativeClient = await resizeTestWindow(runtime, size);
      await page.locator('.nav[data-view="dashboard"]').click();
      for (const selector of ['#home-version-label', '#stat-total', '#stat-wrong', '#stat-records', '#stat-today-count', '#stat-today-rate', '#stat-review-due', '#stat-total-practice']) {
        const text = page.locator(selector);
        assert(await text.isVisible() && (await text.innerText()).trim(), `首页文字不可见或为空：${selector}`);
      }
      const home = await visualLayout(page, `mist-blue-home-${size.name}.png`);
      if (size.name === 'default') { navigationTooltips.push(await navigationTooltipSmoke(page, '收起左侧导航')); }
      const collapseMotion = await toggleNavigationMotion(page);
      await page.waitForFunction(() => document.body.classList.contains('side-collapsed'));
      const collapsed = await visualLayout(page, `mist-blue-home-${size.name}-collapsed.png`);
      assert(Math.abs(home.navigationToggle.left - collapsed.navigationToggle.left) <= 1 && Math.abs(home.navigationToggle.top - collapsed.navigationToggle.top) <= 1, '收起导航导致标题栏开关位置移动');
      if (size.name === 'default') { navigationTooltips.push(await navigationTooltipSmoke(page, '展开左侧导航')); }
      assert(home.mainLeft - collapsed.mainLeft > 100 && collapsed.mainWidth - home.mainWidth > 100, '普通页面收起导航后正文没有左移并扩展');
      assert(collapseMotion.completed && collapseMotion.intermediateFrames > 0, '收起导航缺少正文连续移动的动画');
      const expandMotion = await toggleNavigationMotion(page);
      await page.waitForFunction(() => !document.body.classList.contains('side-collapsed'));
      assert(expandMotion.completed && expandMotion.intermediateFrames > 0 && Math.abs(expandMotion.finish - home.mainLeft) <= 1, '展开导航动画未恢复正文位置');
      if (size.name === 'default') {
        await page.emulateMedia({ reducedMotion: 'reduce' });
        const reducedMotion = await toggleNavigationMotion(page);
        assert(reducedMotion.animationCount === 0 && reducedMotion.intermediateFrames === 0 && Math.abs(reducedMotion.finish - collapsed.mainLeft) <= 1, '减少动态效果时收起导航仍有动画或未完成布局');
        assert.equal(reducedMotion.navigationVisibility, 'hidden', '减少动态效果时导航未立即隐藏');
        await toggleNavigationMotion(page);
        await page.emulateMedia({ reducedMotion: 'no-preference' });
        await page.mouse.move(home.viewport.width / 2, 80);
        navigationKeyboard = await navigationKeyboardSmoke(page);
      }
      await page.locator('.nav[data-view="import"]').click();
      await page.locator('#import.view.active').waitFor({ state: 'visible' });
      const importLayout = await visualLayout(page, `mist-blue-import-${size.name}.png`);
      if (size.name === 'minimum') { scrollbars = await scrollbarSmoke(page); }
      snapshots.push({ requestedWindow: size, nativeClient, home, collapsed, collapseMotion, expandMotion, import: importLayout });
    }
  } finally {
    await page.emulateMedia({ reducedMotion: null });
    await resizeTestWindow(runtime, original);
    if (await page.locator('body.side-collapsed').count()) { await page.locator('#sidebar-toggle').click(); }
    await page.locator('.nav[data-view="dashboard"]').click();
  }
  return { nativeWindowResized: true, scrollbars, navigationKeyboard, navigationTooltips, snapshots };
}

/** @param {Page} page */
async function notificationVisualSmoke(page) {
  const original = await page.evaluate(() => ['platform-status', 'desktop-window-status', 'import-summary'].map((id) => {
    const node = document.getElementById(id);
    return { id, exists: !!node, hidden: node?.hidden ?? true, text: node?.textContent ?? '', className: node?.className ?? '' };
  }));
  const input = page.locator('#import-text'); const mode = page.locator('#import-mode');
  const importState = { text: await input.inputValue(), mode: await mode.inputValue(), view: await page.locator('.view.active').getAttribute('id') };
  /** @param {string} type @param {string} title */
  const markNotice = async (type, title) => page.locator(`#app-toast .toast-item.${type}:not([data-visual-smoke])`).last().evaluate((node, fixture) => {
    node.setAttribute('data-visual-smoke', fixture.type);
    const heading = node.querySelector('b'); const paragraph = node.querySelector('p');
    if (!heading || !paragraph) { throw new Error('业务通知缺少标题或正文'); }
    heading.textContent = fixture.title;
    paragraph.textContent = `通知外观验证：${'QuizBackupFilename'.repeat(8)}.json`;
  }, { type, title });
  /** @param {string} selector */
  const appearance = async (selector) => page.locator(selector).evaluateAll((nodes) => nodes.map((node) => {
    const style = window.getComputedStyle(node); const rect = node.getBoundingClientRect();
    const paragraph = node.querySelector('p');
    return {
      background: style.backgroundColor,
      border: Number.parseFloat(style.borderTopWidth),
      borderLeft: Number.parseFloat(style.borderLeftWidth),
      borderColor: style.borderTopColor,
      borderLeftColor: style.borderLeftColor,
      radius: Number.parseFloat(style.borderRadius),
      shadow: style.boxShadow,
      fits: rect.left >= 0 && rect.right <= window.innerWidth + 1 && rect.top >= (document.getElementById('desktop-titlebar')?.getBoundingClientRect().bottom ?? 0) && rect.bottom <= window.innerHeight + 1 && node.scrollWidth <= node.clientWidth + 1,
      wrapped: !paragraph || paragraph.getBoundingClientRect().height > Number.parseFloat(window.getComputedStyle(paragraph).lineHeight) * 1.5,
    };
  }));
  /** @param {Awaited<ReturnType<typeof appearance>>} styles @param {boolean} [coloredShadow] */
  const verify = (styles, coloredShadow = false) => styles.forEach((style) => {
    const channels = style.background.match(/[\d.]+/g)?.map(Number).slice(0, 3) ?? [];
    assert(channels.length === 3 && Math.min(...channels) >= 240 && channels[2] > channels[0], '通知未使用浅雾蓝底色');
    assert(style.border > 0 && style.border <= 1 && style.radius >= 10, '通知缺少细边框或圆角');
    const shadowOpacities = [...style.shadow.matchAll(/rgba\([^)]*,\s*([\d.]+)\)/g)].map((match) => Number(match[1]));
    if (coloredShadow) {
      assert(style.borderLeft === style.border && style.borderLeftColor === style.borderColor, '通知左侧不应有实色强调边框');
      assert(shadowOpacities.length >= 2 && shadowOpacities[0] > 0 && shadowOpacities[0] <= 0.35
        && shadowOpacities.slice(1).every((opacity) => opacity <= 0.15), '通知彩色阴影缺失或过重');
    } else {
      assert(style.shadow === 'none' || (shadowOpacities.length > 0 && shadowOpacities.every((opacity) => opacity <= 0.15)), '通知阴影过重');
    }
    assert(style.fits && style.wrapped, '通知越过视口、标题栏或长文件名未换行');
  });
  const screenshot = path.join(path.dirname(SCREENSHOT_PATH), 'mist-blue-notifications.png');
  try {
    await page.locator('.nav[data-view="import"]').click();
    await input.fill(''); await mode.selectOption('json');
    await page.locator('#save-all-btn').click();
    await markNotice('ok', '保存完成');
    await page.locator('#parse-import-btn').click();
    await markNotice('warn', '请核对内容');
    await input.fill('{invalid-json');
    await page.locator('#parse-import-btn').click();
    await markNotice('danger', '识别失败');
    await page.locator('[data-visual-smoke]').evaluateAll((nodes) => Promise.all(nodes.flatMap((node) => node.getAnimations().map((animation) => animation.finished))));
    const notices = await appearance('[data-visual-smoke]');
    assert.equal(notices.length, 3); verify(notices, true);
    assert.equal(new Set(notices.map((notice) => notice.shadow)).size, 3, '三种通知应使用不同颜色的阴影');
    await page.screenshot({ path: screenshot });
    for (const type of ['ok', 'warn', 'danger']) {
      const notice = page.locator(`[data-visual-smoke="${type}"]`); const close = notice.getByRole('button', { name: '关闭', exact: true });
      assert.match(await notice.innerText(), /通知外观验证：/);
      await close.focus(); await close.press('Enter');
      assert.equal(await notice.count(), 0, '通知关闭按钮无法通过键盘操作');
    }
    await page.evaluate(() => {
      const platform = document.getElementById('platform-status');
      const status = document.getElementById('desktop-window-status');
      if (!platform || !status) { throw new Error('平台或窗口状态提示缺失'); }
      platform.hidden = false; platform.className = 'platform-status'; platform.textContent = '正在保存：通知外观验证';
      status.hidden = false; status.textContent = '窗口操作提示：通知外观验证';
    });
    const normal = await appearance('#platform-status, #desktop-window-status'); assert.equal(normal.length, 2); verify(normal);
    await page.evaluate(() => {
      const platform = document.getElementById('platform-status');
      if (!platform) { throw new Error('平台状态提示缺失'); }
      platform.classList.add('failed'); platform.textContent = '保存失败：通知外观验证';
      const retry = document.createElement('button'); retry.textContent = '测试恢复';
      retry.onclick = () => {
        retry.dataset.activated = 'true';
      };
      document.getElementById('platform-status')?.append(retry);
    });
    const failed = await appearance('#platform-status.failed'); verify(failed);
    const retry = page.locator('#platform-status').getByRole('button', { name: '测试恢复', exact: true });
    await retry.focus(); await retry.press('Enter');
    assert.equal(await retry.getAttribute('data-activated'), 'true', '失败提示的恢复按钮不可用');
    return { notices, normal, failed, keyboardClose: true, recoveryButton: true, screenshot };
  } finally {
    await input.fill(importState.text); await mode.selectOption(importState.mode);
    await page.evaluate((saved) => {
      document.querySelectorAll('[data-visual-smoke]').forEach((node) => node.remove());
      saved.forEach((state) => {
        const node = document.getElementById(state.id); if (node) { if (!state.exists) { node.remove(); } else { node.hidden = state.hidden; node.textContent = state.text; node.className = state.className; } }
      });
    }, original);
    if (importState.view) { await page.locator(`.nav[data-view="${importState.view}"]`).click(); }
  }
}

/** @param {Runtime} runtime @param {'practice' | 'exam'} mode */
async function focusVisualSmoke(runtime, mode) {
  const { page } = runtime;
  const original = await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
  const snapshots = [];
  try {
    await page.locator(`body.${mode}-focus.side-collapsed`).waitFor({ state: 'attached' });
    for (const size of VISUAL_WINDOW_SIZES) {
      await resizeTestWindow(runtime, size);
      await page.waitForFunction((focusMode) => {
        const card = document.getElementById(`${focusMode}-card`);
        const rail = card?.querySelector(`:scope > .${focusMode}-side-v31`);
        if (!card || !(rail instanceof window.HTMLElement)) { return false; }
        const top = rail.style.getPropertyValue('top');
        const height = rail.style.getPropertyValue('max-height');
        if (window.innerWidth < 1280) { return !top && !height; }
        const contentTop = document.querySelector('.main')?.getBoundingClientRect().top ?? 0;
        const offset = Math.round(Math.max(contentTop + 12, card.getBoundingClientRect().top));
        // CSSOM 可以重排 calc 项，按窗口高度和下边距比较实际计算值。
        const { maxHeight } = window.getComputedStyle(rail);
        return top === `${offset}px` && height !== '' && maxHeight === `${window.innerHeight - offset - 18}px`;
      }, mode);
      const question = page.locator(`#${mode}-card .question-title`).first();
      await question.scrollIntoViewIfNeeded();
      assert.match(await question.innerText(), /TAURI PROTOTYPE 1\+1 = \?/);
      const controls = mode === 'practice' ? ['#p-submit', '#p-exit', '[data-clear-answer-options]'] : ['#exam-submit-focus', '#exam-exit-focus', '[data-clear-answer-options]'];
      for (const selector of controls) {
        const control = page.locator(selector);
        await control.scrollIntoViewIfNeeded();
        assert(await control.evaluate((node) => {
          const rect = node.getBoundingClientRect();
          return [0.25, 0.5, 0.75].every((fraction) => {
            const hit = document.elementFromPoint(rect.left + (rect.width * fraction), rect.top + (rect.height / 2));
            return node === hit || node.contains(hit);
          });
        }), `专注模式按钮被遮挡或超出视口：${selector}`);
      }
      await question.scrollIntoViewIfNeeded();
      snapshots.push({ requestedWindow: size, ...await visualLayout(page, `mist-blue-${mode}-${size.name}.png`) });
      if (mode === 'practice') {
        await page.locator('#sidebar-toggle').click();
        await page.waitForFunction(() => !document.body.classList.contains('side-collapsed'));
        await visualLayout(page, `mist-blue-${mode}-${size.name}-navigation.png`);
        await page.locator('#sidebar-toggle').click();
        await page.waitForFunction(() => document.body.classList.contains('side-collapsed'));
      }
    }
  } finally { await resizeTestWindow(runtime, original); }
  return snapshots;
}

/** @param {Runtime} runtime */
async function practiceAndExamFocusSmoke(runtime) {
  const { page } = runtime;
  const practice = await focusVisualSmoke(runtime, 'practice');
  await page.locator('#p-exit').click();
  const dialog = page.locator('#app-dialog');
  await dialog.waitFor();
  await dialog.evaluate((element) => Promise.all(element.getAnimations().map((animation) => animation.finished)));
  await page.screenshot({ path: path.join(path.dirname(SCREENSHOT_PATH), 'centered-dialog.png'), fullPage: true });
  const bounds = await dialog.boundingBox();
  const viewport = await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
  assert(bounds && Math.abs((bounds.x + (bounds.width / 2)) - (viewport.width / 2)) < 2, '弹框未水平居中');
  assert(bounds && Math.abs((bounds.y + (bounds.height / 2)) - (viewport.height / 2)) < 2, '弹框未垂直居中');
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('#p-exit').isVisible(), true);
  await page.locator('#p-exit').click();
  await page.locator('#app-dialog [data-dialog-accept]').click();
  // 手动切换会取代自动收起状态；考试不切换导航，另行覆盖退出后的自动恢复。
  await page.waitForFunction(() => !document.body.classList.contains('practice-focus') && document.body.classList.contains('side-collapsed'));
  assert.equal(await page.evaluate(() => localStorage.getItem('shiroha-sidebar-collapsed')), '1');
  await page.locator('#sidebar-toggle').click();
  await page.locator('.nav[data-view="exam"]').click();
  await page.locator('#exam-count').fill('1');
  await page.locator('#exam-minutes').fill('0');
  await page.locator('#exam-type').selectOption('all');
  await page.locator('#start-exam-btn').click();
  const examOption = page.locator('#exam-card .option[data-key="A"]').first();
  await examOption.click();
  await page.locator('[data-clear-answer-options]').click();
  assert.equal(await page.locator('#exam-card input:checked, #exam-card .option.selected').count(), 0);
  assert.match(await page.locator('#exam-answer-card-v30').innerText(), /已答 0 \/ 1，未答 1/);
  const exam = await focusVisualSmoke(runtime, 'exam');
  await page.locator('#exam-exit-focus').click();
  await page.locator('#app-dialog [data-dialog-accept]').click();
  await page.waitForFunction(() => !document.body.classList.contains('exam-focus') && !document.body.classList.contains('side-collapsed'));
  assert.equal(await page.evaluate(() => localStorage.getItem('shiroha-sidebar-collapsed')), '0');
  await page.locator('#exam-setup').waitFor({ state: 'visible' });
  return { practice, exam, manualNavigationRetained: true, automaticNavigationRestored: true };
}

/** 从真实页面启动两轮训练，检查切页只保留两轮需要的题目正文。 @param {Page} page */
async function retainStudyBodiesSmoke(page) {
  await page.reload();
  await page.locator('body[data-storage-state="ready"]').waitFor();
  await page.locator('#active-bank-select').selectOption('lazy-a');
  await page.locator('.nav[data-view="practice"]').click();
  await page.locator('#practice-submit-mode').selectOption('single');
  await page.locator('#practice-start-mode-v58916').selectOption('custom');
  await page.locator('#practice-number-range-v58916').fill('11-12');
  await page.locator('#start-practice-btn').click();
  await page.locator('#practice-card .question-title').getByText('lazy-a 正文 10', { exact: true }).waitFor();
  await page.locator('#sidebar-toggle').click();
  await page.locator('.nav[data-view="exam"]').click();
  await page.locator('#exam-count').fill('1');
  await page.locator('#exam-minutes').fill('0');
  await page.locator('#exam-order').selectOption('sequence');
  await page.locator('#start-exam-btn').click();
  await page.locator('#exam-card .question-title').getByText('1. lazy-a 正文 0', { exact: true }).waitFor();
  await page.locator('#sidebar-toggle').click();
  await page.locator('.nav[data-view="banks"]').click();
  await page.locator('#bank-preview').getByText('lazy-a 正文 9', { exact: true }).waitFor();

  await page.evaluate(() => {
    const { storage } = /** @type {{storage: import('../../web/platform/runtime.d.ts').BrowserStorage}} */ (
      Reflect.get(window, 'ShirohaPlatform')
    );
    const { releaseView } = storage;
    if (!releaseView) { throw new Error('本地正文释放入口缺失'); }
    const loaded = () => Object.fromEntries(['q0', 'q9', 'q10', 'q11'].map((id) => (
      [id, storage.isQuestionLoaded?.('lazy-a', id)]
    )));

    // 读取真实适配器释放前后的缓存状态，避免 DOM 仍显示旧文字掩盖正文误释放。
    storage.releaseView = (snapshot, keep) => {
      const before = loaded();
      releaseView.call(storage, snapshot, keep);
      Reflect.set(window, '__studyBodies', { before, after: loaded(), keep });
    };
  });
  await page.locator('.nav[data-view="dashboard"]').click();
  const released = await page.evaluate(() => Reflect.get(window, '__studyBodies'));
  assert.deepEqual(released, {
    before: { q0: true, q9: true, q10: true, q11: true },
    after: { q0: true, q9: false, q10: true, q11: true },
    keep: ['q10', 'q11', 'q0'].map((questionId) => ({ bankId: 'lazy-a', questionId })),
  });
  await page.locator('.nav[data-view="practice"]').click();
  await page.locator('#practice-card .question-title').getByText('lazy-a 正文 10', { exact: true }).waitFor();
  await page.locator('#practice-resume').click();
  await page.locator('#p-next').click();
  await page.locator('#practice-card .question-title').getByText('lazy-a 正文 11', { exact: true }).waitFor();
  await page.locator('#sidebar-toggle').click();
  await page.locator('.nav[data-view="banks"]').click();
  await page.locator('#bank-preview').getByText('lazy-a 正文 9', { exact: true }).waitFor();
  return { practiceBodies: 2, examBodies: 1, otherBodyReleasedAndReread: true };
}

function textPdf() {
  const content = 'BT /F1 24 Tf 30 100 Td (DESKTOP SMOKE) Tj ET';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 200] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (const [index, object] of objects.entries()) {
    offsets.push(Buffer.byteLength(pdf));
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  const start = Buffer.byteLength(pdf);
  pdf += `xref\n0 ${offsets.length}\n0000000000 65535 f \n`;
  pdf += offsets.slice(1).map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('');
  pdf += `trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`;
  return Array.from(Buffer.from(pdf));
}

/** @param {Page} page */
async function mathSmoke(page) {
  const loaded = await page.evaluate(() => typeof (/** @type {TestWindow} */ (window)).MathJax?.typesetPromise === 'function');
  if (!loaded) {
    const script = page.locator('script[src$="/libs/mathjax/tex-mml-chtml.js"]');
    if (await script.count()) {
      await page.waitForFunction(() => typeof (/** @type {TestWindow} */ (window)).MathJax?.typesetPromise === 'function');
    } else { await page.addScriptTag({ url: new URL('./libs/mathjax/tex-mml-chtml.js', page.url()).href }); }
  }
  return page.evaluate(async () => {
    const math = (/** @type {TestWindow} */ (window)).MathJax;
    if (!math) { throw new Error('本地 MathJax 未加载'); }
    await math.startup?.promise;
    const node = document.createElement('div');
    node.textContent = '\\(x^2 + 1\\)';
    document.body.append(node);
    try {
      await math.typesetPromise([node]);
      if (!node.querySelector('mjx-container')) { throw new Error('公式未生成 MathJax 输出'); }
      return { rendered: true };
    } finally { node.remove(); }
  });
}

/** @param {Page} page */
async function pdfSmoke(page) {
  return page.evaluate(async (bytes) => {
    const moduleUrl = new URL('./libs/pdf.min.mjs', location.href).href;
    const pdf = /** @type {PdfApi} */ (await import(moduleUrl));
    pdf.GlobalWorkerOptions.workerSrc = new URL('./libs/pdf.worker.min.mjs', location.href).href;
    const worker = new pdf.PDFWorker({ name: 'desktop-smoke' });
    try {
      await worker.promise;
      if (!(worker.port instanceof window.Worker)) { throw new Error('PDF.js 降级为 fake worker，未证明模块 Worker 可用'); }
      const base = new URL('./libs/', location.href).href;
      const loadingTask = pdf.getDocument({ data: new Uint8Array(bytes), worker, cMapUrl: `${base}cmaps/`, cMapPacked: true, standardFontDataUrl: `${base}standard_fonts/`, wasmUrl: `${base}wasm/` });
      try {
        const document = await loadingTask.promise;
        const page = await document.getPage(1);
        const content = await page.getTextContent();
        const text = content.items.map((item) => item.str ?? '').join(' ');
        if (!text.includes('DESKTOP SMOKE')) { throw new Error('最小 PDF 文本提取失败'); }
        return { text, realWorker: true };
      } finally { await loadingTask.destroy(); }
    } finally { worker.destroy(); }
  }, textPdf());
}

/** @param {Page} page */
async function ocrSmoke(page) {
  const engineBase = new URL('./libs/ocr/7.0.0/', page.url()).href;
  await page.addScriptTag({ url: `${engineBase}tesseract/tesseract.min.js` });
  return page.evaluate(async (base) => {
    const tesseract = (/** @type {TestWindow} */ (window)).Tesseract;
    if (!tesseract) { throw new Error('本地 Tesseract 未加载'); }
    const langPath = new URL('./libs/ocr/lang', location.href).href;
    // 禁用语言缓存，防止“缓存命中”掩盖安装包遗漏 eng 语言资源。
    const worker = await tesseract.createWorker('eng', 1, { workerPath: `${base}tesseract/worker.min.js`, corePath: `${base}core`, langPath, workerBlobURL: true, cacheMethod: 'none' });
    try {
      const canvas = document.createElement('canvas');
      canvas.width = 600; canvas.height = 180;
      const context = canvas.getContext('2d');
      if (!context) { throw new Error('Canvas 2D 不可用'); }
      context.fillStyle = '#fff'; context.fillRect(0, 0, canvas.width, canvas.height);
      context.fillStyle = '#000'; context.font = '100px Arial'; context.fillText('TEST', 40, 125);
      const { data } = await worker.recognize(canvas);
      if (data.text.trim() !== 'TEST') { throw new Error('英文 OCR 样本未识别出 TEST'); }
      return { text: data.text.trim(), confidence: data.confidence };
    } finally { await worker.terminate(); }
  }, engineBase);
}

/** @param {Page} page @param {string} bankName */
async function practiceImportedBank(page, bankName) {
  const option = page.locator('#active-bank-select option').filter({ hasText: bankName });
  await option.waitFor({ state: 'attached' });
  const bankId = await option.getAttribute('value');
  assert(bankId, '题库选择器没有导入题库');
  await page.locator('#active-bank-select').selectOption(bankId);
  await page.locator('.nav[data-view="practice"]').click();
  await page.locator('#practice-source').selectOption('all');
  await page.locator('#practice-type').selectOption('all');
  await page.locator('#practice-limit').selectOption('all');
  await page.locator('#start-practice-btn').click();
  await page.locator('#practice-card').getByText(FIXTURE_QUESTION, { exact: true }).waitFor({ state: 'visible' });
  assert.match(await page.locator('#practice-progress').innerText(), /1\s*\/\s*1/);
  assert.equal(await page.locator('#practice-card .practice-source-number').innerText(), '题库第 1 题');
  return { bankId, question: FIXTURE_QUESTION };
}

/** @param {Page} page */
async function practiceDeselectSmoke(page) {
  const option = page.locator('#practice-card .option[data-key="A"]');
  const input = option.locator('input');
  const clear = page.getByRole('button', { name: '清空第 1 题选项', exact: true });
  assert(await clear.isDisabled());
  await option.click();
  assert(!(await clear.isDisabled()));
  await clear.focus();
  await page.keyboard.press('Enter');
  assert(!(await input.isChecked()));
  assert(await clear.isDisabled());
  assert.equal(await input.evaluate((node) => node === document.activeElement), true);
  assert.match(await page.locator('[data-answer-options-status]').innerText(), /已清空本题选项/);
  for (const target of [option.locator('.option-text'), input]) {
    await target.click();
    assert(await input.isChecked());
    await target.click();
    assert(!(await input.isChecked()), '再次点击应取消选中');
    assert.equal(await page.locator('#practice-card .option.selected').count(), 0);
  }
  await input.focus();
  for (const key of ['Space', '1']) {
    await page.keyboard.press(key);
    assert(await input.isChecked());
    await page.keyboard.press(key);
    assert(!(await input.isChecked()), '键盘重复选择应取消选中');
    assert.equal(await page.locator('#practice-card .option.selected').count(), 0);
  }
  if (await page.locator('#p-total-status').count()) { assert.match(await page.locator('#p-total-status').innerText(), /已填写 0 题/); }
}

/** @param {Page} page @param {string} bankName @param {string} analysisText */
async function importAndPractice(page, bankName, analysisText = '1 + 1 = 2') {
  // 用实际导入与练习控件证明业务保存链路，避免直接写入应用 state 掩盖绑定或持久化错误。
  await page.locator('.nav[data-view="import"]').click();
  await page.locator('#import-bank-name').fill(bankName);
  await page.locator('#import-mode').selectOption('json');
  await page.locator('#import-save-mode-v59').selectOption('new');
  const source = page.locator('#import-text');
  await source.fill(JSON.stringify({
    questions: [{
      type: 'single',
      question: `待清理标记${FIXTURE_QUESTION}`,
      options: [{ key: 'A', text: '2' }, { key: 'B', text: '3' }],
      answer: ['A'],
      analysis: analysisText,
    }],
  }));
  await page.locator('#find-replace-import-btn').click();
  const findReplace = page.getByRole('dialog', { name: '查找替换' });
  await findReplace.getByLabel('查找内容').fill('待清理标记');
  await findReplace.getByRole('button', { name: '全部替换' }).click();
  assert.doesNotMatch(await source.inputValue(), /待清理标记/);
  await findReplace.getByRole('button', { name: '关闭', exact: true }).click();
  await page.locator('#parse-import-btn').click();
  await page.locator('#import-preview tbody tr').filter({ hasText: FIXTURE_QUESTION }).waitFor({ state: 'visible' });
  await page.locator('#confirm-import-btn').click();
  const result = await practiceImportedBank(page, bankName);
  await practiceDeselectSmoke(page);
  await page.locator('#app-toast .toast-item').first().waitFor({ state: 'hidden' });
  await mkdir(path.dirname(SCREENSHOT_PATH), { recursive: true });
  await page.screenshot({ path: SCREENSHOT_PATH, fullPage: true });
  return { ...result, findReplace: true, deselect: true, screenshot: SCREENSHOT_PATH };
}

/** @param {Page} page */
function readNativeSnapshot(page) {
  return page.evaluate(() => {
    const { ShirohaDesktopHost: host } = /** @type {NativeTestWindow} */ (window);
    if (!host) { throw new Error('本地桥接缺失'); }
    return /** @type {Promise<import('../../web/platform/contracts.d.ts').Snapshot>} */ (host.invoke('local_read'));
  });
}

/** 在拒绝外网的测试窗口中切换语言，核对扩展界面与完成练习后的 SQLite 数据。
 * @param {Page} page
 */
async function localizedUiSmoke(page) {
  const before = await readNativeSnapshot(page);
  const [bank] = before.banks;
  const [question] = bank.questions;
  const [answer] = question.answer;
  assert(answer && /^[A-Z]$/.test(answer));
  assert.equal(await page.locator('html').getAttribute('lang'), 'zh-CN');
  await page.locator('.nav[data-view="settings"]').click();
  const settingsLanguage = page.getByLabel('界面语言', { exact: true }).filter({ visible: true });
  await settingsLanguage.focus();
  await page.keyboard.press('Space');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  assert.equal(await settingsLanguage.count(), 0);
  assert.equal(await page.locator('html').getAttribute('lang'), 'en');
  assert.equal(await page.locator('#desktop-window-close').getAttribute('aria-label'), 'Close window');
  await page.getByRole('heading', { name: 'Backup and restore' }).waitFor();
  await page.getByText('Remember the password in Windows Credential Manager', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Question banks', exact: true }).click();
  await page.getByRole('heading', { name: 'Question bank preview' }).waitFor();
  const bankRow = page.locator('#bank-preview tbody tr').first();
  const bankDetail = bankRow.getByRole('button', { name: /View details/ });
  await bankDetail.click();
  await page.getByRole('heading', { name: 'Full question text' }).waitFor();
  await page.locator('#bank-question-detail [data-close-detail]').click();
  await page.getByRole('button', { name: 'Exam', exact: true }).click();
  await page.getByRole('heading', { name: 'Exam setup' }).waitFor();
  assert.deepEqual(await readNativeSnapshot(page), before);

  await page.getByRole('button', { name: 'Home', exact: true }).click();
  await page.locator('.dashboard-action-card.blue').click();
  await page.locator('#practice-start-mode-v58916').selectOption('from_start');
  await page.locator('#practice-submit-mode').selectOption('single');
  await page.locator('#practice-limit').selectOption('custom');
  await page.locator('#practice-custom-count').fill('1');
  await page.getByRole('button', { name: 'Start practice', exact: true }).click();
  const card = page.locator('#practice-card');
  const stem = await card.locator('.question-title').innerText();
  const choice = card.locator(`input[value="${answer}"]`);
  await choice.check();
  const practiceLanguage = page.locator('#practice-language');
  await practiceLanguage.focus();
  await practiceLanguage.selectOption('zh-CN');
  assert.equal(await practiceLanguage.evaluate((element) => document.activeElement === element), true);
  assert.equal(await choice.isChecked(), true);
  assert.equal(await card.locator('.question-title').innerText(), stem);
  await page.getByRole('button', { name: '提交答案', exact: true }).click();
  await card.locator('#p-feedback .feedback.ok').waitFor();
  await practiceLanguage.selectOption('en');
  assert.match(await card.locator('#p-feedback').innerText(), /Correct/);
  await page.getByRole('button', { name: 'Finish practice', exact: true }).click();
  await page.getByRole('button', { name: 'Review this round', exact: true }).filter({ visible: true }).waitFor();
  const after = await readNativeSnapshot(page);
  assert.deepEqual(after.banks, before.banks);
  assert.deepEqual(after.records.slice(1), before.records);
  const [record] = after.records;
  assert.deepEqual([record.mode, record.correct, record.wrong], ['练习', 1, 0]);
  return { nativeScore: true, originalBank: true, keyboard: true, choiceRetained: true };
}

/** 比较恢复入口仍可见的日志，SQLite 启动检查可能已经移除了无效 WAL。
 * @param {string} file
 */
async function readRecoveryWal(file) {
  try {
    return await readFile(file);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return null;
    }

    throw error;
  }
}

/** @param {Page} page */
async function appendImportSmoke(page) {
  // 上一个用例补读过全部正文，重载后从应用和存储一致的摘要视图开始。
  await page.reload();
  await page.locator('body[data-storage-state="ready"]').waitFor();
  const before = await readNativeSnapshot(page);
  await page.locator('.nav[data-view="import"]').click();
  await page.locator('#import-mode').selectOption('json');
  await page.locator('#import-text').fill(JSON.stringify([{
    type: 'single', question: 'WebView2 追加样本', options: [{ key: 'A', text: '答案' }], answer: ['A'],
  }]));
  await page.locator('#parse-import-btn').click();
  await page.locator('#import-save-mode-v59').selectOption('append');
  const target = page.locator('#import-target-bank-v59');
  await target.selectOption('lazy-a');
  await page.evaluate(() => {
    const { storage } = /** @type {{storage: import('../../web/platform/runtime.d.ts').BrowserStorage}} */ (
      Reflect.get(window, 'ShirohaPlatform'));
    const { ensureQuestions } = storage;
    if (!ensureQuestions) { throw new Error('原生按需加载未启用'); }
    const gate = { ids: /** @type {string[][]} */ ([]), release: /** @type {null | (() => void)} */ (null) };
    Reflect.set(window, '__appendReadGate', gate);
    storage.ensureQuestions = async (snapshot, refs) => {
      gate.ids.push([...new Set(refs.map((ref) => ref.bankId))]);
      await ensureQuestions(snapshot, refs);
      if (gate.ids.length === 1) {
        await new Promise((resolve) => {
          gate.release = () => resolve(undefined);
        });
      }
    };
  });
  const confirmImport = page.locator('#confirm-import-btn');
  await confirmImport.click();
  await page.waitForFunction(() => typeof Reflect.get(window, '__appendReadGate')?.release === 'function');
  await target.selectOption('lazy-b');
  await page.evaluate(() => Reflect.get(window, '__appendReadGate').release());
  const notice = page.locator('#app-toast p').filter({ hasText: /保存方式或目标题库已变化|已追加到/ });
  await notice.waitFor();
  await page.locator('body[data-storage-state="ready"]').waitFor();
  const afterSwitch = await readNativeSnapshot(page);
  assert.deepEqual(
    afterSwitch.banks.map((bank) => [bank.id, bank.questions.length]),
    before.banks.map((bank) => [bank.id, bank.questions.length]),
    await notice.innerText(),
  );
  assert.deepEqual(afterSwitch, before);
  assert.match(await notice.innerText(), /保存方式或目标题库已变化/);
  await confirmImport.click();
  await page.locator('#app-toast p').filter({ hasText: /已追加到.*lazy-b/ }).waitFor();
  const reads = await page.evaluate(() => Reflect.get(window, '__appendReadGate').ids);
  assert.deepEqual(reads, [['lazy-a'], ['lazy-b']]);
  await page.reload();
  await page.locator('body[data-storage-state="ready"]').waitFor();
  const saved = await readNativeSnapshot(page);
  const source = before.banks.find((bank) => bank.id === 'lazy-a');
  const original = before.banks.find((bank) => bank.id === 'lazy-b');
  const appended = saved.banks.find((bank) => bank.id === 'lazy-b');
  assert(source && original && appended);
  assert.deepEqual(saved.banks.find((bank) => bank.id === 'lazy-a')?.questions, source.questions);
  assert.deepEqual(appended.questions.slice(0, -1), original.questions);
  const added = appended.questions.at(-1);
  assert(added);
  assert.equal(added.number, original.questions.length + 1);
  assert.equal(added.question, 'WebView2 追加样本');
  assert.deepEqual(added.answer, ['A']);
  assert.equal(saved.activeBankId, 'lazy-b');
  assert.deepEqual(saved.settings.practiceScope, { type: 'bank', value: 'lazy-b' });
  return { reads, savedAfterReload: true };
}

/** @param {Page} page */
async function bankMetadataSmoke(page) {
  const ready = page.locator('body[data-storage-state="ready"]');
  await ready.waitFor();
  const before = await readNativeSnapshot(page);
  const original = before.banks.find((bank) => bank.id === before.activeBankId);
  assert(original && original.questions.length > 0, '用有正文的题库核对分组变动');

  const banks = page.locator('.nav[data-view="banks"]');
  await banks.click();
  const name = page.locator('#bank-rename-input');
  const group = page.locator('#bank-group-rename-input-v58');
  const rename = page.locator('#rename-bank-btn');
  const oldGroup = '第五批练习分组';
  const newGroup = '第五批移入分组';
  const newName = '第五批改名题库';
  await name.fill(original.name);
  await group.fill(oldGroup);
  await rename.click();
  await ready.waitFor();
  await page.locator(`[data-practice-group-v8916="${oldGroup}"]`).click();
  await ready.waitFor();
  const scopeLabels = page.locator('#bank-practice-scope-v8916 b');
  assert.deepEqual(await scopeLabels.allTextContents(), [original.name, oldGroup]);

  await name.fill(newName);
  await group.fill(newGroup);
  await rename.click();
  await page.locator('#app-toast').getByText('原练习分组已无题库，已切换为当前题库。', { exact: true }).waitFor();
  await page.reload();
  await ready.waitFor();
  const moved = await readNativeSnapshot(page);
  const movedBank = moved.banks.find((bank) => bank.id === original.id);
  assert(movedBank);
  assert.equal(moved.activeBankId, original.id);
  assert.deepEqual(moved.settings.practiceScope, { type: 'bank', value: original.id });
  assert.equal(movedBank.name, newName);
  assert.equal(movedBank.groupName, newGroup);
  assert.deepEqual(movedBank.questions, original.questions);

  const emptyName = '第五批空题库';
  await banks.click();
  await page.locator('#new-empty-bank-btn').click();
  const dialog = page.locator('#app-dialog');
  const input = dialog.locator('#app-dialog-input');
  const accept = dialog.locator('[data-dialog-accept]');
  await input.fill(emptyName);
  await accept.click();
  await dialog.getByText('请输入一级分组名称，可留空：', { exact: true }).waitFor();
  await input.fill(newGroup);
  await accept.click();
  await ready.waitFor();
  await page.reload();
  await ready.waitFor();
  const saved = await readNativeSnapshot(page);
  const empty = saved.banks.find((bank) => bank.name === emptyName);
  assert(empty);
  assert.equal(empty.groupName, newGroup);
  assert.deepEqual(empty.questions, []);
  assert.equal(saved.activeBankId, empty.id);
  assert.deepEqual(saved.settings.practiceScope, { type: 'bank', value: empty.id });
  assert.deepEqual(saved.banks.find((bank) => bank.id === original.id), movedBank);
  return { fallbackAfterReload: true, questionsPreserved: original.questions.length, emptyBankAfterReload: true };
}

/** @param {Page} page @param {boolean} useRegressionFiles */
async function dualFileImportSmoke(page, useRegressionFiles = false) {
  const bankName = useRegressionFiles ? 'WebView2 八选项表格题' : 'WebView2 双文件匹配样本';
  await page.locator('body[data-storage-state="ready"]').waitFor();
  await page.locator('.nav[data-view="import"]').click();
  await page.locator('#import-strategy').selectOption('auto');
  await page.locator('#dual-match-mode').selectOption('auto');
  await page.locator('#import-save-mode-v59').selectOption('new');
  const fixtures = new URL('../../../test/dual-platform/fixtures/', import.meta.url);
  if (useRegressionFiles) {
    await page.locator('#dual-question-file').setInputFiles(fileURLToPath(new URL('import-fidelity-questions.txt', fixtures)));
    await page.locator('#dual-answer-file').setInputFiles(fileURLToPath(new URL('import-fidelity-answers.txt', fixtures)));
    await page.waitForFunction(() => {
      const questions = /** @type {HTMLTextAreaElement|null} */ (document.querySelector('textarea#dual-question-text'));
      const answers = /** @type {HTMLTextAreaElement|null} */ (document.querySelector('textarea#dual-answer-text'));
      return questions?.value.includes('偶数') && answers?.value.includes('正确');
    });
  } else {
    await page.locator('#dual-load-sample-btn').click();
  }
  await page.locator('#import-bank-name').fill(bankName);
  await page.locator('#parse-dual-import-btn').click();
  await page.locator('#import-summary .import-report').filter({ hasText: '双文件导入' }).waitFor();
  const previewAnswers = await page.locator('#import-preview tbody tr td:nth-child(6)').allTextContents();
  const answers = useRegressionFiles ? [['A'], ['A', 'C', 'H'], ['A']] : [['B'], ['A'], ['A', 'B', 'C']];
  assert.deepEqual(previewAnswers, answers.map((answer) => answer.join('')));
  if (useRegressionFiles) {
    const report = await page.locator('#import-summary .import-report').innerText();
    assert.match(report, /实际采用：按题型分组 \+ 组内题号对应/);
    assert.match(report, /答案候选：答案表提取3条\/质量360/);
    assert.match(report, /按题型分组 \+ 组内题号对应3题\/缺答案0\/质量300/);
  }

  await page.locator('#dual-confirm-import-btn').click();
  await page.locator('#active-bank-select option').filter({ hasText: bankName }).waitFor({ state: 'attached' });
  await page.reload();
  await page.locator('body[data-storage-state="ready"]').waitFor();

  const savedQuestions = await page.evaluate(async (name) => {
    const platform = /** @type {{storage: import('../../web/platform/runtime.d.ts').BrowserStorage}} */ (
      Reflect.get(window, 'ShirohaPlatform'));
    const snapshot = await platform.storage.read();
    if (!snapshot) { throw new Error('双文件导入后没有快照'); }
    await platform.storage.ensureAll?.(snapshot);
    return snapshot.banks.find((bank) => bank.name === name)?.questions;
  }, bankName);
  assert.ok(savedQuestions);
  assert.deepEqual(savedQuestions.map((question) => question.answer), answers);
  if (useRegressionFiles) {
    const expected = JSON.parse(await readFile(new URL('import-fidelity-expected.json', fixtures), 'utf8'));
    assert.deepEqual(savedQuestions.map((item) => ({
      type: item.type, question: item.question, options: item.options, answer: item.answer, analysis: item.analysis,
    })), expected);
  }
  return { previewAnswers, savedAfterReload: true };
}

/** @param {Page} page @param {string} origin */
async function configurePracticeMock(page, origin) {
  await page.locator('.nav[data-view="ai-settings"]').click();
  await page.locator('#ai-provider-v99').selectOption('custom');
  await page.locator('#ai-endpoint-v99').fill(`${origin}/practice-analysis`);
  await page.locator('#ai-model-v99').fill('mock-model');
  await page.locator('#ai-api-key-v99').fill('native-fixture-key');
  await page.locator('#ai-remember-key-v99').uncheck();
  await page.locator('#ai-save-settings-v99').click();
  await page.waitForFunction(() => document.querySelector('#ai-settings-status-v99')?.textContent?.includes('设置已保存'));
}

/** @param {Runtime} runtime @param {string} bankName @param {string} origin */
async function totalPracticeSmoke(runtime, bankName, origin) {
  const { page } = runtime;
  await configurePracticeMock(page, origin);
  await page.locator('.nav[data-view="practice"]').click();
  await page.locator('#practice-submit-mode').selectOption('total');
  await practiceImportedBank(page, bankName);
  await practiceDeselectSmoke(page);
  await page.locator('#practice-card .option[data-key="B"]').click();
  await page.locator('#p-pause').click();
  const pausedTime = await page.locator('#practice-pause-time').innerText();
  await delay(1100);
  assert.equal(await page.locator('#practice-pause-time').innerText(), pausedTime);
  await page.keyboard.press('ArrowRight');
  await page.locator('#practice-resume').click();
  assert(await page.locator('#practice-card .option[data-key="B"] input').isChecked());
  await page.locator('#desktop-window-minimize').click();
  assert.equal((await nativeWindowState(runtime)).minimized, true);
  await nativeWindowState(runtime, true);
  await page.locator('#practice-pause-dialog[open]').waitFor();
  await page.locator('#practice-resume').click();
  assert(await page.locator('#practice-card .option[data-key="B"] input').isChecked());
  assert.equal(await page.locator('#p-reveal, #p-submit').count(), 0);
  await page.locator('[data-ai-single-open-v613]').click();
  await page.locator('[data-ai-single-analysis-v613]').click();
  await page.waitForFunction(() => document.querySelector('#p-ai-v613')?.textContent?.includes('NATIVE_PRACTICE_AI'));
  assert(await page.locator('#practice-card .option[data-key="B"] input').isChecked());
  assert.match(await page.locator('#p-total-status').innerText(), /已填写 1 题/);
  await page.screenshot({ path: path.join(path.dirname(SCREENSHOT_PATH), 'practice-total.png'), fullPage: true });
  await page.locator('#p-submit-all').click();
  await page.locator('#app-dialog [data-dialog-accept]').click();
  await page.locator('#again-practice').waitFor();
  const metrics = await page.locator('#practice-card .metric b').allTextContents();
  assert.deepEqual(metrics, ['1', '0', '1', '0%']);
  assert.equal(await page.locator('#p-wrong-overview .review-answer-wrong .review-answer-value').innerText(), 'B');
  assert.equal(await page.locator('#p-wrong-overview .review-answer-correct .review-answer-value').innerText(), 'A');
  assert.deepEqual(await page.locator('#p-wrong-overview .option-text').allTextContents(), ['2', '3']);
  assert.match(await page.locator('#p-wrong-overview .option.wrong').innerText(), /✕ 当时选择/);
  await page.screenshot({ path: path.join(path.dirname(SCREENSHOT_PATH), 'practice-wrong-overview.png'), fullPage: true });
  await page.locator('#practice-review-result').click();
  await page.locator('#training-question .option.wrong[data-key="B"]').waitFor();
  assert.equal(await page.locator('#training-question .option.correct').getAttribute('data-key'), 'A');
  assert.equal(await page.locator('#training-question .training-reference-answer').evaluate((node) => window.getComputedStyle(node).color), 'rgb(35, 114, 79)');
  await page.screenshot({ path: path.join(path.dirname(SCREENSHOT_PATH), 'training-review.png'), fullPage: true });
  await page.locator('#training-review-back').click();
  await page.locator('#again-practice').click();
  await page.locator('#practice-card .option[data-key="A"]').click();
  await page.locator('#p-submit-all').click();
  await page.locator('#app-dialog [data-dialog-accept]').click();
  await page.locator('#again-practice').waitFor();
  assert.match(await page.locator('#p-wrong-overview').innerText(), /本轮没有错题/);
  await page.locator('#back-practice-setup').click();
  await page.locator('#practice-submit-mode').selectOption('single');
  await page.reload();
  await page.locator('body[data-storage-state="ready"]').waitFor();
  await page.locator('.nav[data-view="wrongbook"]').click();
  const originalWrong = page.locator('#wrongbook-list .wrong-item').filter({ hasText: FIXTURE_QUESTION });
  await originalWrong.waitFor();
  assert.equal(await originalWrong.locator('.option.wrong').getAttribute('data-key'), 'B');
  assert.equal(await originalWrong.locator('.review-answer-wrong .review-answer-value').innerText(), 'B');
  await page.screenshot({ path: path.join(path.dirname(SCREENSHOT_PATH), 'wrongbook-original-choice.png'), fullPage: true });
  return { mode: 'total', answered: 1, nativeAi: true, wrongOverview: true, allCorrect: true, saved: true, originalWrongChoiceAfterReload: true, pausePreservedAnswer: true, minimizePause: true, fullReview: true };
}

/** @param {Page} page */
async function wrongAnalysisSmoke(page) {
  const bankName = `错题解析验证-${randomUUID().slice(0, 8)}`;
  await importAndPractice(page, bankName, '');
  await page.locator('#practice-card .option[data-key="B"]').click();
  await page.locator('#p-submit').click();
  const panel = page.locator('#p-feedback [data-review-analysis]');
  await panel.locator('[data-review-ai="generate"]').waitFor();
  assert.match(await panel.innerText(), /暂无解析/);
  assert.equal(await page.locator('#p-ai-v613 button').count(), 0);
  await page.screenshot({ path: path.join(path.dirname(SCREENSHOT_PATH), 'wrong-analysis-empty.png'), fullPage: true });
  await panel.locator('[data-review-ai="generate"]').click();
  await panel.locator('.q-multiline-text').filter({ hasText: 'NATIVE_PRACTICE_AI' }).waitFor();
  assert.match(await panel.innerText(), /草稿 · 未保存/);
  await panel.locator('[data-review-ai="save"]').click();
  await panel.locator('.review-analysis-saved').waitFor();
  await page.screenshot({ path: path.join(path.dirname(SCREENSHOT_PATH), 'wrong-analysis-saved.png'), fullPage: true });
  await page.locator('#p-next').click();
  await page.locator('#back-practice-setup').click();
  await page.reload();
  await page.locator('body[data-storage-state="ready"]').waitFor();
  await page.locator('.nav[data-view="records"]').click();
  await page.locator('#records .record-item').filter({ hasText: bankName }).first().locator('[data-training-review]').click();
  await page.locator('#training-question .training-analysis').filter({ hasText: 'NATIVE_PRACTICE_AI' }).waitFor();
  await page.screenshot({ path: path.join(path.dirname(SCREENSHOT_PATH), 'saved-analysis-review.png'), fullPage: true });
  await page.locator('#training-review-back').click();
  await page.locator('.nav[data-view="practice"]').click();
  await page.locator('#start-practice-btn').click();
  await page.locator('[data-ai-single-open-v613]').click();
  await page.locator('#p-ai-v613 .practice-ai-text-v613').filter({ hasText: 'NATIVE_PRACTICE_AI' }).waitFor();
  assert.equal(await page.locator('[data-ai-single-save-v613]').count(), 0);
  await page.screenshot({ path: path.join(path.dirname(SCREENSHOT_PATH), 'saved-analysis-practice.png'), fullPage: true });
  await page.locator('#p-exit').click();
  await page.locator('#app-dialog [data-dialog-accept]').click();
  await page.locator('#back-practice-setup').click();
  await page.locator('.nav[data-view="wrongbook"]').click();
  const restored = page.locator('#wrongbook-list [data-review-analysis]').first();
  await restored.locator('.q-multiline-text').filter({ hasText: 'NATIVE_PRACTICE_AI' }).waitFor();
  assert.equal(await restored.locator('[data-review-ai="generate"]').count(), 0);
  assert.equal(await page.locator('#wrongbook-list .review-answer-wrong .review-answer-value').innerText(), 'B');
  return { emptyState: true, nativeAi: true, confirmedSave: true, persistedAfterReload: true, sourceAnalysisInReview: true, savedPracticePanel: true };
}

/** @param {Page} page @param {string} bankName */
async function seedAnalysisCopies(page, bankName) {
  const snapshot = await readNativeSnapshot(page);
  const bank = snapshot.banks.find((item) => item.name === bankName);
  assert(bank);
  const [question] = bank.questions;
  const peerQuestion = { ...question, analysis: '旁库原解析' };
  const peer = { ...bank, id: randomUUID(), name: '复盘同题 ID 旁库', questions: [peerQuestion] };
  const [entry] = /** @type {readonly StoredObject[]} */ (snapshot.wrongBook[bank.id]);
  assert.equal(entry.id, question.id);
  const wrong = { ...question, score: 17, extension: { fixture: '原错题快照' } };
  const favorite = { ...question, score: 29, extension: { fixture: '原收藏快照' } };
  const favorites = /** @type {StoredObject | undefined} */ (snapshot.crossPlatformMeta.favoriteQuestions);
  await replaceFixture(page, {
    ...snapshot,
    activeBankId: peer.id,
    banks: [...snapshot.banks, peer],
    wrongBook: {
      ...snapshot.wrongBook,
      [bank.id]: [{ ...entry, nativeQuestion: wrong }],
      [peer.id]: [{ ...entry, nativeQuestion: peerQuestion }],
    },
    favorites: { ...snapshot.favorites, [bank.id]: [question.id], [peer.id]: [question.id] },
    crossPlatformMeta: {
      ...snapshot.crossPlatformMeta,
      favoriteQuestions: {
        ...favorites,
        [bank.id]: { [question.id]: { favoritedAt: 17, question: favorite } },
        [peer.id]: { [question.id]: { favoritedAt: 29, question: peerQuestion } },
      },
    },
  });
  await page.reload();
  await page.locator('body[data-storage-state="ready"]').waitFor();
  return { bank, peer, question, wrong, favorite };
}

/** @param {Page} page @param {string} origin */
async function trainingReviewAnalysisSmoke(page, origin) {
  const bankName = `复盘解析验证-${randomUUID().slice(0, 8)}`;
  await importAndPractice(page, bankName, '');
  await page.locator('#practice-card .option[data-key="B"]').click();
  await page.locator('#p-submit').click();
  await page.locator('#p-next').click();
  await page.locator('#practice-review-result').click();
  await page.locator('#training-review.active').waitFor();
  const copies = await seedAnalysisCopies(page, bankName);
  // 覆盖夹具会撤销原生凭据。通过实际设置入口重建本地 mock 的临时绑定。
  await configurePracticeMock(page, origin);
  const before = await readNativeSnapshot(page);
  const revision = await localRevision(page);
  await page.locator('.nav[data-view="records"]').click();
  await page.locator('#records .record-item').filter({ hasText: bankName }).first().locator('[data-training-review]').click();
  const panel = page.locator('#training-question [data-review-analysis]');
  await panel.locator('[data-review-ai="generate"]').click();
  await panel.locator('.q-multiline-text').filter({ hasText: 'NATIVE_PRACTICE_AI' }).waitFor();
  assert.match(await panel.innerText(), /草稿 · 未保存/);
  await traceOperations(page, { failWrite: true });
  await panel.locator('[data-review-ai="save"]').click();
  const retry = page.locator('#platform-status.failed').getByRole('button', { name: '重试' });
  await retry.waitFor();
  await panel.getByRole('alert').filter({ hasText: 'AI 草稿仍保留' }).waitFor();
  assert.equal(await localRevision(page), revision);
  assert.deepEqual(await readNativeSnapshot(page), before);
  await retry.click();
  await panel.locator('.review-analysis-saved').waitFor();
  assert.equal((await operationCalls(page)).filter((call) => call.kind === 'write').length, 2);
  await page.reload();
  await page.locator('body[data-storage-state="ready"]').waitFor();
  const after = await readNativeSnapshot(page);
  const analysis = 'NATIVE_PRACTICE_AI: 1 + 1 = 2';
  assert.equal(await localRevision(page), revision + 1);
  assert.equal(after.activeBankId, copies.peer.id);
  assert.deepEqual(after.records, before.records);
  assert.deepEqual(
    after.banks.filter((bank) => bank.id !== copies.bank.id),
    before.banks.filter((bank) => bank.id !== copies.bank.id),
  );
  assert.deepEqual(
    after.banks.find((bank) => bank.id === copies.bank.id)?.questions,
    [{ ...copies.question, analysis }],
  );
  const wrong = /** @type {readonly StoredObject[]} */ (before.wrongBook[copies.bank.id]);
  assert.deepEqual(after.wrongBook, {
    ...before.wrongBook,
    [copies.bank.id]: [{ ...wrong[0], nativeQuestion: { ...copies.wrong, analysis } }],
  });
  const favorites = /** @type {StoredObject} */ (before.crossPlatformMeta.favoriteQuestions);
  assert.deepEqual(after.crossPlatformMeta.favoriteQuestions, {
    ...favorites,
    [copies.bank.id]: { [copies.question.id]: { favoritedAt: 17, question: { ...copies.favorite, analysis } } },
  });
  await page.locator('.nav[data-view="records"]').click();
  await page.locator('#records .record-item').filter({ hasText: bankName }).first().locator('[data-training-review]').click();
  await panel.locator('.q-multiline-text').filter({ hasText: 'NATIVE_PRACTICE_AI' }).waitFor();
  assert.equal(await panel.locator('[data-review-ai="generate"]').count(), 0);
  assert.equal(await page.locator('#training-question .option.wrong').getAttribute('data-key'), 'B');
  return { nativeAi: true, confirmedSave: true, persistedAfterReload: true, originalAnswer: true, fixedRetryCopies: true };
}

async function main() {
  assert.equal(process.platform, 'win32', '此 smoke 仅支持 Windows WebView2');
  const argument = process.argv[2];
  const onlyMultiWindow = process.argv.length === 4 && process.argv[3] === '--multi-window-only';
  const onlyMigration = process.argv.length === 4 && process.argv[3] === '--migration-only';
  assert(
    argument && (process.argv.length === 3 || onlyMultiWindow || onlyMigration),
    '用法：node scripts/smoke.mjs <测试 exe> [--multi-window-only | --migration-only]',
  );
  const executable = await realpath(path.resolve(argument));
  assert(/\.exe$/i.test(executable) && (await stat(executable)).isFile(), '参数必须是现有 EXE');
  const tempRoot = await realpath(tmpdir());
  const profile = await mkdtemp(path.join(tempRoot, PROFILE_PREFIX));
  const removeProfile = async (/** @type {string} */ item) => {
    const actual = await realpath(item);
    assert.equal(path.dirname(actual).toLowerCase(), tempRoot.toLowerCase());
    assert(path.basename(actual).startsWith(PROFILE_PREFIX), '拒绝清理非测试目录');
    await rm(actual, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  };
  /** @type {Awaited<ReturnType<typeof createNativeMock>>} */
  let networkMock;
  try {
    await markNativeIsolation(profile);
    networkMock = await createNativeMock(profile);
  } catch (error) {
    if (error instanceof NativeMockStartupCleanupError) { throw error; }
    try { await removeProfile(profile); } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        `初始化失败：${errorText(error)}；隔离目录清理失败：${errorText(cleanupError)}；目录：${profile}`,
        { cause: cleanupError },
      );
    }
    throw error;
  }
  const profiles = [profile];
  /** @type {Check[]} */
  const checks = [];
  /** @type {Runtime | undefined} */
  let runtime;
  /** @type {Promise<void> | undefined} */
  let cleaning;
  let forceExit = false;
  /** @type {SmokeLaunchCleanupError | undefined} */
  let launchCleanupFailure;
  const control = createSmokeControl({
    checks,
    timeoutMs: RESOURCE_TIMEOUT_MS,
    settleTimeoutMs: START_TIMEOUT_MS + (2 * CLOSE_TIMEOUT_MS) + 5_000,
    stopChild,
  });
  const launchOwned = (/** @type {string} */ file, /** @type {string} */ data, /** @type {number} */ port, webviewProfile = data, /** @type {(()=>Promise<void>)|undefined} */ beforeConnect = undefined) => control.launch(
    async (lifecycle) => {
      try { return await launch(file, data, port, lifecycle, webviewProfile, beforeConnect); } catch (error) {
        if (error instanceof SmokeLaunchCleanupError) { launchCleanupFailure = error; }
        throw error;
      }
    },
  );
  // CDP 连接前也拒绝互联网流量；代理不转发任何请求，不依赖系统代理或用户网络设置。
  const proxy = createServer((socket) => {
    socket.on('error', () => undefined); socket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
  });
  const cleanup = () => cleaning ??= (async () => {
    try {
      await cleanupAfterShutdown(control, async () => {
        // 启动期间的浏览器或进程未确认关闭时，即使子进程后来退出也不能删除其 profile。
        if (launchCleanupFailure) { throw new SmokeUnsettledError(launchCleanupFailure); }
        if (runtime) { await stop(runtime); }
        for (const item of profiles) { await removeProfile(item); }
      });
    } finally {
      proxy.close();
      networkMock.close();
      if (runtime) { await deadline(runtime.browser.close().catch(() => undefined), CLOSE_TIMEOUT_MS).catch(() => undefined); }
    }
  })();
  const interrupt = () => {
    void cleanup().then(() => process.exit(130), (error) => {
      console.error(errorText(error)); process.exit(1);
    });
  };
  process.once('SIGINT', interrupt); process.once('SIGTERM', interrupt);
  /** @param {string} name @param {() => Promise<unknown>} action */
  const check = async (name, action) => {
    console.log(`正在验证：${name}`);
    await control.check(name, action);
  };
  try {
    const proxyPort = await listen(proxy);
    if (onlyMigration) {
      const target = await mkdtemp(path.join(tempRoot, PROFILE_PREFIX));
      profiles.push(target);
      await markNativeIsolation(target);
      const open = async (/** @type {string} */ root) => {
        if (runtime) {
          assert.deepEqual(runtime.errors, []);
          assert.deepEqual(runtime.blocked, []);
          await stop(runtime);
          runtime = undefined;
        }
        runtime = await launchOwned(executable, root, proxyPort);
        return runtime.page;
      };
      await check('两套隔离桌面数据离线换机、摘要核对、冷启动与恢复点回退', async () => {
        const result = await dataMigrationSmoke(open, readNativeSnapshot, profile, target, path.dirname(SCREENSHOT_PATH));
        assert(runtime);
        assert.deepEqual(runtime.errors, []);
        assert.deepEqual(runtime.blocked, []);
        return result;
      });
      await check(
        '合并后原生存储保留两边的题库、媒体和学习记录',
        () => mergeMigrationSmoke(open, readNativeSnapshot, profile, target),
      );
      await check('冷启动保留旧备份中的零个题库及历史成绩', async () => {
        assert(runtime);
        const result = await emptyMigrationSmoke(open, runtime.page, readNativeSnapshot, target);
        assert(runtime);
        assert.deepEqual(runtime.errors, []);
        assert.deepEqual(runtime.blocked, []);
        return result;
      });
      return;
    }
    if (onlyMultiWindow) {
      await check('首窗未就绪时连续启动三次', async () => {
        // writer.lock 确认首进程已当选宿主，此时首窗和共享服务仍可能尚未就绪。
        const followers = async () => {
          const end = Date.now() + START_TIMEOUT_MS;
          while (!await stat(path.join(profile, 'writer.lock')).then(() => true, () => false)) {
            assert(Date.now() < end, '宿主选主未就绪'); await delay(20);
          }
          const forward = () => control.launch((lifecycle) => new Promise((resolve, reject) => {
            const child = spawnOwned(lifecycle, executable, [], {
              cwd: path.dirname(executable),
              windowsHide: true,
              stdio: 'ignore',
              env: {
                ...process.env,
                SHIROHA_TEST_ROOT: profile,
                WEBVIEW2_USER_DATA_FOLDER: profile,
                WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--proxy-server=http://127.0.0.1:${proxyPort} --disable-background-networking`,
              },
            });
            child.once('error', reject);
            child.once('exit', (code) => {
              if (code === 0) { resolve(undefined); } else { reject(new Error(`重复启动失败 ${code}`)); }
            });
          }));
          await Promise.all([forward(), forward()]);
        };
        runtime = await launchOwned(executable, profile, proxyPort, profile, followers);
        return { launches: 3 };
      });
      assert(runtime);
      await multiWindowSmoke(runtime.page.context(), check, networkMock);
      await stop(runtime);
      runtime = undefined;
      await check('宿主异常终止后重新开窗并读取已确认的提交', async () => {
        runtime = await launchOwned(executable, profile, proxyPort);
        const active = runtime;
        const receipt = await active.page.evaluate(async () => {
          const host = Reflect.get(globalThis, 'ShirohaDesktopHost');
          const { revision, generation } = await host.invoke('local_initialize');
          return host.invoke('local_commit', {
            expectedRevision: revision,
            expectedGeneration: generation,
            operationId: 'shutdown-fixture',
            changes: [{ kind: 'header_field', path: ['settings', 'shutdownFixture'], before: [], after: ['confirmed'] }],
          });
        });
        const exited = new Promise((resolve) => {
          active.child.once('exit', resolve);
        });
        // 只终止刚才提交测试记录的子进程，跳过正常关窗清理以验证系统锁回收。
        assert(active.child.kill('SIGKILL'));
        await deadline(exited, CLOSE_TIMEOUT_MS);
        await stop(active);
        runtime = await launchOwned(executable, profile, proxyPort);
        const reopened = await runtime.page.evaluate(async () => {
          const host = Reflect.get(globalThis, 'ShirohaDesktopHost');
          const version = await host.invoke('local_query', { query: { kind: 'version' } });
          const snapshot = await host.invoke('local_read');
          return { ...version, marker: snapshot.settings.shutdownFixture };
        });
        assert.equal(reopened.marker, 'confirmed');
        assert.equal(reopened.generation, receipt.generation);
        assert.equal(reopened.revision, receipt.revision);
      });
      return;
    }
    runtime = await launchOwned(executable, profile, proxyPort);
    const { page } = runtime;
    await check('原生 AI、WebDAV、凭据保存与取消撤销', async () => {
      const result = await nativeServiceSmoke(page, networkMock.origin);
      assert(networkMock.requests.some((request) => request.url === '/chat' && request.authenticated), '原生请求未使用已保存假凭据');
      assert.equal(networkMock.requests.filter((request) => request.method === 'PUT' && request.url?.includes('shiroha-web-backup-')).length, 1, '重试重复写入历史文件');
      return result;
    });
    await check('AI 设置凭据随配置提交及撤销，确认失败按回执恢复', () => (
      aiSettingsCredentialSmoke(page, readNativeSnapshot, networkMock.origin)
    ));
    await check('原生 WebDAV 配置保存和清除失败可重试，上传元数据不暂存密码', () => (
      nativeDavConfigurationSmoke(page, readNativeSnapshot, networkMock.origin)
    ));
    await check('原生 IPC 白名单与非法输入保全', async () => page.evaluate(async () => {
      const host = (/** @type {NativeTestWindow} */ (window)).ShirohaDesktopHost;
      if (!host) { throw new Error('本地桥接缺失'); }
      const before = JSON.stringify(await host.invoke('local_initialize'));
      for (const [command, args] of /** @type {Array<[string,Record<string,unknown>]>} */ ([
        ['unknown_native_command', {}], ['plugin:fs|read_text_file', { path: 'C:/outside' }],
        ['local_file', { request: { kind: 'read', token: 'forged', offset: 0 } }],
        ['local_write', { snapshot: { schemaVersion: 999 }, operationId: 'invalid', expectedRevision: 0, expectedGeneration: (/** @type {{generation:string}} */ (await host.invoke('local_query', { query: { kind: 'version' } }))).generation }],
      ])) {
        let rejected = false; try { await host.invoke(command, args); } catch { rejected = true; }
        if (!rejected) { throw new Error('未拒绝非法调用'); }
      }
      if (JSON.stringify(await host.invoke('local_initialize')) !== before) { throw new Error('非法调用改变了数据修订'); }
      return { rejected: 4, dataPreserved: true };
    }));
    await check('启动资源与按需插画', async () => {
      assert.equal(await page.locator('.app-splash').count(), 0, '桌面不应保留启动遮罩');
      const initial = await page.evaluate(() => window.performance.getEntriesByType('resource').map((entry) => entry.name));
      assert(!initial.some((url) => /home_welcome_avatar|import_question_bank_folder/.test(url)), '首页提前加载了非首页插画');
      await page.locator('.nav[data-view="import"]').click();
      const art = page.locator('#import img.import-art-main');
      await art.scrollIntoViewIfNeeded();
      await page.waitForFunction(() => {
        const img = document.querySelector('#import img.import-art-main');
        return img instanceof window.HTMLImageElement && img.complete && img.naturalWidth > 0;
      });
      await page.locator('.nav[data-view="dashboard"]').click();
      return { splashRemoved: true, deferredImageLoaded: true };
    });
    await check('页面与导航', async () => {
      assert.match(await page.title(), /Shiroha Quiz/);
      await page.locator('.nav[data-view="dashboard"]').click();
      await page.locator('.dashboard-action-card.blue').click();
      await page.locator('#practice.view.active').waitFor({ state: 'visible' });
      for (const view of ['import', 'banks', 'exam', 'wrongbook', 'favorites', 'records', 'ai-settings', 'settings']) {
        await page.locator(`.nav[data-view="${view}"]`).click();
        await page.locator(`#${view}.view.active`).waitFor({ state: 'visible' });
      }
      return { title: await page.title(), origin: new URL(page.url()).origin };
    });
    const visualRuntime = runtime;
    await check('沉浸标题栏原生窗口操作', () => titlebarSmoke(visualRuntime));
    await check('雾蓝首页、导入与原生窗口尺寸', () => desktopVisualSmoke(visualRuntime));
    await check('原生 WebView2 下拉样式、鼠标与键盘选择', async () => {
      await page.locator('.nav[data-view="practice"]').click();
      const select = page.locator('#practice-type');
      const original = await select.inputValue();
      try {
        const style = await select.evaluate((element) => ({
          appearance: window.getComputedStyle(element).appearance,
          radius: window.getComputedStyle(element).borderRadius,
          popupRadius: window.getComputedStyle(element, '::picker(select)').borderRadius,
        }));
        assert.equal(style.appearance, 'base-select');
        assert.equal(style.radius, '14px');
        assert.equal(style.popupRadius, '8px');
        await select.click();
        assert(await select.evaluate((element) => element.matches(':open')));
        await select.evaluate((element) => Promise.all(element.getAnimations({ subtree: true }).map((animation) => animation.finished)));
        await page.screenshot({ path: path.join(path.dirname(SCREENSHOT_PATH), 'select-menu.png') });
        await select.getByRole('option', { name: '多选兼容', exact: true }).click();
        assert.equal(await select.inputValue(), 'multi');
        await page.keyboard.press('Space');
        await page.keyboard.press('ArrowUp');
        await page.keyboard.press('Enter');
        assert.equal(await select.inputValue(), 'multiple');
        await page.keyboard.press('Space');
        await page.keyboard.press('ArrowUp');
        await page.keyboard.press('Escape');
        assert.equal(await select.inputValue(), 'multiple');
        return { ...style, mouse: true, keyboard: true, escape: true };
      } finally {
        await page.keyboard.press('Escape');
        await select.selectOption(original);
      }
    });
    await check('雾蓝全局通知与键盘操作', () => notificationVisualSmoke(page));
    const marker = { key: `${PROFILE_PREFIX}${randomUUID()}`, value: randomUUID() };
    const bankName = `桌面原型验证-${randomUUID().slice(0, 8)}`;
    await check('LocalStorage 写入回读', async () => page.evaluate(({ key, value }) => {
      localStorage.setItem(key, value);
      if (localStorage.getItem(key) !== value) { throw new Error('LocalStorage 即时回读失败'); }
      return { readable: true };
    }, marker));
    await check('界面导入题库并练习', () => importAndPractice(page, bankName));
    await check('练习与考试专注布局、进入及退出', () => practiceAndExamFocusSmoke(visualRuntime));
    await check('总提交错题对照、答题 AI 与原生记录保存', async () => {
      const result = await totalPracticeSmoke(visualRuntime, bankName, networkMock.origin);
      assert(networkMock.requests.some((request) => request.url === '/practice-analysis' && request.authenticated), '答题 AI 未通过原生请求使用隔离假凭据');
      return result;
    });
    await check('空解析错题主动 AI 生成、确认保存与原生重载', () => wrongAnalysisSmoke(page));
    await check('训练复盘主动 AI 生成、确认保存与原生重载', () => trainingReviewAnalysisSmoke(page, networkMock.origin));
    await check('订阅 Harness 登录、既有 AI 任务与取消草稿保全', () => harnessSmoke(page, () => practiceImportedBank(page, bankName)));
    await check('Harness 下载中切换与组件缓存复用', () => harnessSwitchingSmoke(page, profile));
    await check('CodeBuddy CLI 登录引导、单题解析、追问与配置保全', () => codebuddyCliSmoke(page, profile, () => practiceImportedBank(page, bankName)));
    await check('MathJax 本地公式', () => mathSmoke(page));
    await check('PDF.js 本地模块与 Worker', () => pdfSmoke(page));
    await check('Tesseract 本地 OCR', () => ocrSmoke(page));
    await check('中文扫描 PDF、DOCX、XLSX 实际导入保存重载', () => documentSmoke(page));
    const first = runtime;
    await check('离线与脚本错误', async () => {
      const violations = await page.evaluate(() => (/** @type {TestWindow} */ (window)).__smokeCsp ?? []);
      assert.deepEqual(first.errors, [], '出现未捕获 JS 错误');
      assert.deepEqual(violations, [], '出现 CSP 违例');
      assert.deepEqual(first.blocked, [], '应用尝试请求远程资源');
      return { localRequests: first.requests.length, remoteRequests: first.blocked.length, jsErrors: first.errors.length };
    });
    await check('标题栏关闭窗口', async () => {
      await resizeTestWindow(first, { width: 1100, height: 760 });
      await page.locator('#desktop-window-close').click();
      const end = Date.now() + CLOSE_TIMEOUT_MS;
      while (running(first.child) && Date.now() < end) { await delay(POLL_MS); }
      assert(!running(first.child), '关闭按钮未关闭测试进程');
      return { closed: true };
    });
    await stop(runtime); runtime = undefined;
    runtime = await launchOwned(executable, profile, proxyPort);
    const memoryRestart = runtime;
    await check('CodeBuddy CLI 登录在重启后重新核验', () => codebuddyCliAfterRestart(memoryRestart.page, () => practiceImportedBank(memoryRestart.page, bankName)));
    await check('Codex 重启后无需进入设置即可生成单题解析', async () => {
      assert(runtime);
      await runtime.page.locator('#ai-harness-adapter').selectOption('codex');
      await runtime.page.waitForFunction(() => {
        const status = Reflect.get(window, 'ShirohaPlatform')?.harness?.status();
        return status?.adapter === 'codex' && status.restoreRequired && status.readiness === 'blocked';
      });
      await runtime.page.locator('#ai-harness-auth-refresh').click();
      await runtime.page.waitForFunction(() => Reflect.get(window, 'ShirohaPlatform')?.harness?.status().ready);
      await stop(runtime); runtime = undefined;
      runtime = await launchOwned(executable, profile, proxyPort);
      const restartedPage = runtime.page;
      await restartedPage.waitForFunction(() => {
        const status = Reflect.get(window, 'ShirohaPlatform')?.harness?.status();
        return status?.adapter === 'codex' && status.ready;
      });
      assert.equal(await restartedPage.locator('#ai-settings').evaluate((element) => element.classList.contains('active')), false);
      await restartedPage.locator('.nav[data-view="practice"]').click();
      await restartedPage.locator('#practice-submit-mode').selectOption('total');
      await practiceImportedBank(restartedPage, bankName);
      await restartedPage.locator('#practice-card .option[data-key="B"]').click();
      await restartedPage.locator('[data-ai-single-open-v613]').click();
      await restartedPage.locator('[data-ai-single-analysis-v613]').click();
      await restartedPage.waitForFunction(() => document.querySelector('.practice-ai-text-v613')?.textContent?.includes('隔离 Harness 测试解析。'));
      await restartedPage.locator('#p-exit').click();
      await restartedPage.locator('#app-dialog [data-dialog-accept]').click();
      await restartedPage.waitForFunction(() => !document.body.classList.contains('practice-focus'));
      await restartedPage.locator('#practice-submit-mode').selectOption('single');
      await restartedPage.locator('.nav[data-view="ai-settings"]').click();
      await restartedPage.locator('#ai-harness-adapter').selectOption('codebuddy');
      await restartedPage.waitForFunction(() => {
        const status = Reflect.get(window, 'ShirohaPlatform')?.harness?.status();
        return status?.adapter === 'codebuddy' && status.ready;
      });
      return { coldStartReady: true, practiceBeforeSettings: true };
    });
    assert(runtime);
    const codebuddyRestart = runtime;
    await check('CodeBuddy CLI 过期引导、重启复用与退出跨重启验证', () => codebuddyCliPersistenceSmoke(codebuddyRestart.page, profile, async () => {
      assert(runtime);
      await stop(runtime); runtime = undefined;
      runtime = await launchOwned(executable, profile, proxyPort);
      return runtime.page;
    }));
    const restarted = runtime;
    await check('重启按保存位置和尺寸创建普通窗口', async () => {
      const size = await restarted.page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
      assert.deepEqual(size, { width: 1100, height: 760 });
      const saved = JSON.parse(await readFile(path.join(profile, 'window-state.json'), 'utf8'));
      const actual = await nativeWindowState(restarted);
      assert.deepEqual({ x: actual.x, y: actual.y }, { x: saved.x, y: saved.y });
      return { ...size, x: actual.x, y: actual.y };
    });
    await check('重启后数据保留', async () => {
      await restarted.page.evaluate(({ key, value }) => {
        if (localStorage.getItem(key) !== value) { throw new Error('重启后 LocalStorage 值不匹配'); }
        localStorage.removeItem(key);
      }, marker);
      assert.deepEqual(restarted.errors, [], '重启出现 JS 错误');
      return { persisted: true };
    });
    await check('重启后复盘快照按需读取且保留原错选答案', async () => {
      const { page } = restarted;
      await page.locator('.nav[data-view="records"]').click();
      await page.locator('#records .record-item').filter({ hasText: /错误[1-9]/ }).first().locator('[data-training-review]').click();
      await page.locator('#training-question .option.wrong[data-key="B"]').waitFor();
      assert.equal(await page.locator('#training-question .option.correct').getAttribute('data-key'), 'A');
      await page.locator('#training-review-back').click();
      await page.locator('.nav[data-view="dashboard"]').click();
      return { persisted: true, lazyReview: true };
    });
    await check('重启后题库仍可练习', async () => {
      const result = await practiceImportedBank(restarted.page, bankName);
      assert.deepEqual(restarted.errors, [], '重启练习出现 JS 错误');
      assert.deepEqual(restarted.blocked, [], '重启练习尝试请求远程资源');
      return { ...result, persisted: true };
    });
    await check('真实 IPC 覆盖快照与恢复', async () => restarted.page.evaluate(async () => {
      const host = (/** @type {NativeTestWindow} */ (window)).ShirohaDesktopHost;
      if (!host) { throw new Error('本地桥接缺失'); }
      const harnessStatus = async () => {
        const current = await host.invoke('harness_control', { request: { kind: 'status' } });
        return /** @type {import('../../web/platform/runtime.d.ts').HarnessStatus} */ (current);
      };
      if ((await harnessStatus()).runtimePath !== 'isolated-fake-codex.exe') { throw new Error('恢复验收只允许隔离假 Harness'); }
      await host.invoke('harness_control', { request: { kind: 'inspect' } });
      await host.invoke('harness_control', { request: { kind: 'login' } });
      const loginDeadline = Date.now() + 5000;
      while (!(await harnessStatus()).ready) {
        if (Date.now() >= loginDeadline) { throw new Error('恢复前假订阅未就绪'); }
        await new Promise((resolve) => {
          setTimeout(resolve, 20);
        });
      }
      await host.invoke('service_credential', { request: { kind: 'invalidate' } });
      if ((await harnessStatus()).ready) { throw new Error('覆盖导入的凭据失效入口未撤销 Harness 就绪状态'); }
      await host.invoke('harness_control', { request: { kind: 'inspect' } });
      if (!(await harnessStatus()).ready) { throw new Error('恢复后主动检测不能重新启用隔离订阅'); }
      const before = await host.invoke('local_read');
      const state = /** @type {import('../../web/platform/runtime.d.ts').LibraryVersion} */ (await host.invoke('local_query', { query: { kind: 'version' } }));
      const checkpoint = /** @type {{snapshotId:string}} */ (await host.invoke('local_checkpoint'));
      const empty = { schemaVersion: 1, banks: [], activeBankId: '', wrongBook: {}, favorites: {}, records: [], settings: {}, crossPlatformMeta: {} };
      const replaced = /** @type {import('../../web/platform/runtime.d.ts').LibraryVersion} */ (await host.invoke('local_replace', { snapshot: empty, operationId: 'smoke-replace', expectedRevision: state.revision, expectedGeneration: state.generation }));
      if (replaced.generation === state.generation) { throw new Error('覆盖恢复未切换数据代次'); }
      const result = /** @type {{banks:unknown[]}} */ (await host.invoke('local_read'));
      if (result.banks.length) { throw new Error('覆盖未提交'); }
      if ((await harnessStatus()).ready) { throw new Error('覆盖数据未要求重新检测 Harness'); }
      await host.invoke('harness_control', { request: { kind: 'inspect' } });
      await host.invoke('local_query', { query: { kind: 'restore', snapshot_id: checkpoint.snapshotId, operation_id: 'smoke-restore', expected_revision: replaced.revision, expected_generation: replaced.generation } });
      if (JSON.stringify(await host.invoke('local_read')) !== JSON.stringify(before)) { throw new Error('恢复内容不一致'); }
      if ((await harnessStatus()).ready) { throw new Error('恢复点恢复未要求重新检测 Harness'); }
      return { restored: true, snapshotRetained: true, harnessRequiresInspect: true };
    }));
    await check('恢复后页面重载仍须主动确认 Codex', async () => {
      await restarted.page.reload();
      await restarted.page.locator('body[data-storage-state="ready"]').waitFor();
      await restarted.page.waitForFunction(() => {
        const status = Reflect.get(window, 'ShirohaPlatform')?.harness?.status();
        return status?.mode === 'api' && status.restoreRequired;
      });
      return restarted.page.evaluate(async () => {
        const host = (/** @type {NativeTestWindow} */ (window)).ShirohaDesktopHost;
        const { harness } = /** @type {{harness: import('../../web/platform/runtime.d.ts').HarnessApi}} */ (Reflect.get(window, 'ShirohaPlatform'));
        if (!host) { throw new Error('本地桥接缺失'); }
        const state = /** @type {import('../../web/platform/runtime.d.ts').HarnessStatus} */ (await host.invoke('harness_control', { request: { kind: 'status' } }));
        if (!state.restoreRequired || state.ready) { throw new Error('页面重载绕过了恢复确认'); }
        await harness.saveMode('harness');
        if (harness.status().readiness !== 'blocked' || harness.status().ready) { throw new Error('切回 Codex 绕过了恢复确认'); }
        await harness.retryReadiness();
        if (!harness.status().ready) { throw new Error('主动确认后假订阅未恢复就绪'); }
        return { reloadBlocked: true, modeSwitchBlocked: true, explicitRetryReady: true };
      });
    });
    await stop(runtime); runtime = undefined;
    const migrationProfile = await mkdtemp(path.join(tempRoot, PROFILE_PREFIX));
    profiles.push(migrationProfile); await markNativeIsolation(migrationProfile);
    // 旧原型的 WebView 数据先于原生数据库存在，首次启动迁移目标时不得先生成默认题库。
    runtime = await launchOwned(executable, profile, proxyPort, migrationProfile);
    await runtime.page.evaluate(() => {
      const snapshot = { schemaVersion: 1, banks: [{ id: 'legacy-bank', name: '阶段C迁移样本', questions: [{ id: 'legacy-q', type: 'single', question: '迁移题目', options: [], answer: [], extension: { preserved: true } }] }], activeBankId: 'legacy-bank', wrongBook: {}, favorites: {}, records: [], settings: {}, crossPlatformMeta: {} };
      localStorage.setItem('shiroha_quiz_state_v28_4_c1', JSON.stringify(snapshot));
      localStorage.setItem('shiroha_webdav_config_local_v378', JSON.stringify({ endpoint: 'https://fixture.invalid', username: 'fixture', remoteDir: 'backup', rememberPassword: true }));
      localStorage.setItem('shiroha_webdav_password_local_v378', 'fake-migration-password');
      localStorage.setItem('unknown-legacy-key', 'preserve');
    });
    await stop(runtime); runtime = undefined;
    runtime = await launchOwned(executable, migrationProfile, proxyPort);
    const migrated = runtime;
    await check('C7/D2 同来源旧原型与凭据联合迁移', async () => {
      await migrated.page.getByText('确认迁移旧原型数据', { exact: true }).waitFor();
      await migrated.page.getByText('确认迁移旧原型数据', { exact: true }).click();
      await migrated.page.locator('#app-dialog [data-dialog-accept]').click();
      await migrated.page.locator('#active-bank-select option[value="legacy-bank"]').waitFor({ state: 'attached' });
      await migrated.page.waitForFunction(() => localStorage.getItem('shiroha_webdav_password_local_v378') === null);
      await migrated.page.evaluate(async () => {
        const host = (/** @type {NativeTestWindow} */ (window)).ShirohaDesktopHost;
        if (!host) { throw new Error('本地桥接缺失'); }
        const data =/** @type {{banks:Array<{questions:Array<{extension:{preserved:boolean}}>}>,serviceConfigurations:{webdav:{endpoint:string}}}} */ (await host.invoke('local_read'));
        if (!data.banks[0].questions[0].extension.preserved || data.serviceConfigurations.webdav.endpoint !== 'https://fixture.invalid') { throw new Error('迁移丢失字段'); }
        if (!localStorage.getItem('shiroha_quiz_state_v28_4_c1') || localStorage.getItem('shiroha_webdav_password_local_v378') !== null || localStorage.getItem('unknown-legacy-key') !== 'preserve') { throw new Error('旧来源被清理'); }
      });
      const credentialState = await migrated.page.evaluate(async () => {
        const host = (/** @type {NativeTestWindow} */(window)).ShirohaDesktopHost;if (!host) { throw new Error('bridge'); } return host.invoke('service_credential', { request: { kind: 'status', config: { service: 'webdav', endpoint: 'https://fixture.invalid', username: 'fixture', remoteDir: 'backup' } } });
      });
      assert.deepEqual(credentialState, { state: 'remembered' });
      return { dataMigrated: true, credentialsMigrated: true, legacyDataPreserved: true };
    });
    await stop(runtime); runtime = undefined;
    runtime = await launchOwned(executable, migrationProfile, proxyPort);
    const migratedRestart = runtime;
    await check('迁移后重启使用 SQLite', async () => {
      await migratedRestart.page.locator('#active-bank-select option[value="legacy-bank"]').waitFor({ state: 'attached' });
      assert.equal(await migratedRestart.page.getByText('确认迁移旧原型数据', { exact: true }).count(), 0);
      return { restarted: true };
    });
    await check('C8 题库分页、按需正文与完整导出', async () => {
      await migratedRestart.page.evaluate(async () => {
        const host = (/** @type {NativeTestWindow} */(window)).ShirohaDesktopHost;if (!host) { throw new Error('bridge'); }
        const current = /** @type {import('../../web/platform/runtime.d.ts').LibraryVersion} */ (await host.invoke('local_query', { query: { kind: 'version' } }));
        const banks = ['lazy-a', 'lazy-b'].map((id) => ({ id, name: id, groupName: 'C8', questions: Array.from({ length: 65 }, (_, i) => ({ id: `q${i}`, number: i + 1, type: 'single', question: `${id} 正文 ${i}`, options: [{ key: 'A', text: '正确' }, { key: 'B', text: '错误' }], answer: ['A'], extension: { preserved: true } })) }));
        Object.assign(banks[0].questions[0], { category: '较长的分类名称：综合基础知识', score: 12.5 });
        const oldRecord = { id: 'old-record', mode: 'practice', name: '历史记录', bankName: '已删除题库', date: '2026-10-23T00:00:00Z', total: 1, answered: 1, correct: 0, wrong: 1, accuracy: 0, duration: 1, details: [{ question: '已删除题目的历史正文', type: 'single', chosen: ['B'], answer: ['A'], correct: false }] };
        const records = [oldRecord, { ...oldRecord, id: 'delete-record', name: '待删除历史', date: '2026-10-22T00:00:00Z' }];
        await host.invoke('local_replace', { operationId: 'lazy-fixture', expectedRevision: current.revision, expectedGeneration: current.generation, snapshot: { schemaVersion: 1, banks, activeBankId: 'lazy-a', wrongBook: {}, favorites: { 'lazy-a': ['q64', 'q0'] }, records, settings: {}, crossPlatformMeta: {} } });
      });
      await migratedRestart.page.addInitScript(() => {
        const calls = /** @type {string[]} */ ([]);
        Object.defineProperty(window, '__nativeCalls', { value: calls });
        Object.defineProperty(window, 'ShirohaDesktopHost', {
          configurable: true,
          set(host) {
            const original = host.invoke;host.invoke = (/** @type {string} */command, /** @type {{query?:{kind?:string}}} */args) => {
              calls.push(`${command}:${args?.query?.kind || ''}`);return original(command, args);
            };
            Object.defineProperty(window, 'ShirohaDesktopHost', { value: host, configurable: true });
          },
        });
      });
      await migratedRestart.page.reload();
      await migratedRestart.page.locator('#active-bank-select option[value="lazy-a"]').waitFor({ state: 'attached' });
      const initialCalls = await migratedRestart.page.evaluate(() => Reflect.get(window, '__nativeCalls'));
      assert(!initialCalls.includes('local_read:') && !initialCalls.includes('local_query:details'), 'startup loaded bodies');
      await migratedRestart.page.locator('.nav[data-view="banks"]').click();
      await migratedRestart.page.locator('#bank-preview tbody tr').first().getByText('lazy-a 正文 0', { exact: true }).waitFor();
      assert.equal(await migratedRestart.page.locator('#bank-preview tbody tr').count(), 10);
      const previewPager = migratedRestart.page.locator('#bank-preview-pager');
      const previewTopPager = migratedRestart.page.locator('#bank-preview-pager-top');
      assert.equal(await migratedRestart.page.locator('.bank-question-actions + #bank-preview-pager-top + .table-wrap').count(), 1);
      const pagerStyle = await previewTopPager.locator('select').evaluate((element) => ({
        height: element.getBoundingClientRect().height,
        radius: window.getComputedStyle(element).borderRadius,
      }));
      assert.equal(pagerStyle.height, 32);
      assert.equal(pagerStyle.radius, '6px');
      assert.equal(await previewPager.locator('select').inputValue(), '10');
      await previewTopPager.locator('select').selectOption('20');
      await migratedRestart.page.locator('[data-select-bank-question="q19"]').waitFor();
      assert.equal(await migratedRestart.page.locator('#bank-preview tbody tr').count(), 20);
      assert.equal(await previewPager.locator('select').inputValue(), '20');
      await previewPager.getByRole('button', { name: '第 4 页', exact: true }).click();
      await migratedRestart.page.locator('#bank-preview tbody tr').first().getByText('lazy-a 正文 60', { exact: true }).waitFor();
      assert.equal(await migratedRestart.page.locator('#bank-preview tbody tr').count(), 5);
      assert(await previewPager.getByRole('button', { name: '下一页', exact: true }).isDisabled());
      assert.equal(await previewTopPager.locator('[aria-current="page"]:visible').innerText(), '4');
      await previewPager.locator('select').selectOption('50');
      await migratedRestart.page.locator('#bank-preview tbody tr').first().getByText('lazy-a 正文 0', { exact: true }).waitFor();
      assert.equal(await migratedRestart.page.locator('#bank-preview tbody tr').count(), 50);
      assert.equal(await previewTopPager.locator('select').inputValue(), '50');
      await migratedRestart.page.locator('[data-preview-question]').first().click();
      assert.equal(await migratedRestart.page.locator('#bank-question-detail .bank-detail-body').innerText(), 'lazy-a 正文 0');
      assert(await migratedRestart.page.locator('#bank-question-detail .bank-detail-option').count() > 0);
      await migratedRestart.page.evaluate(() => Object.defineProperty(window.navigator, 'clipboard', {
        configurable: true,
        value: {
          writeText: async (/** @type {string} */ text) => {
            Reflect.set(window, '__previewCopied', text);
          },
        },
      }));
      await migratedRestart.page.locator('[data-copy-question]').click();
      assert.equal(await migratedRestart.page.evaluate(() => Reflect.get(window, '__previewCopied')), 'lazy-a 正文 0');
      await previewTopPager.getByRole('button', { name: '下一页', exact: true }).click();
      await migratedRestart.page.locator('#bank-preview tbody tr').first().getByText('lazy-a 正文 50', { exact: true }).waitFor();
      assert.equal(await migratedRestart.page.locator('#bank-question-detail').count(), 0);
      assert.equal(await migratedRestart.page.locator('#bank-preview tbody tr').count(), 15);
      assert.equal(await previewPager.locator('[aria-current="page"]:visible').innerText(), '2');
      await migratedRestart.page.locator('.nav[data-view="records"]').click();
      await migratedRestart.page.locator('#records-list details').first().waitFor();
      assert.equal(await migratedRestart.page.locator('#records-list .record-detail-row').count(), 0);
      await migratedRestart.page.locator('#records-list .record-item').filter({ has: migratedRestart.page.locator('[data-training-delete="old-record"]') }).locator('summary').click();
      await migratedRestart.page.locator('#records-list .record-detail-row').getByText('已删除题目的历史正文', { exact: true }).waitFor();
      await migratedRestart.page.locator('.nav[data-view="favorites"]').click();
      const favorites = migratedRestart.page.locator('#favorites-list-v596');
      await favorites.locator('[data-preview-question="q64"]').waitFor();
      assert.deepEqual(await favorites.locator('.favorite-question-number').allTextContents(), ['65', '1']);
      await favorites.locator('[data-preview-question="q64"]').click();
      assert.equal(await favorites.locator('.bank-detail-body').innerText(), 'lazy-a 正文 64');
      assert.equal(await favorites.locator('.bank-detail-option').count(), 2);
      assert.equal(await favorites.locator('.bank-detail-option.is-answer').count(), 1);
      await migratedRestart.page.screenshot({ path: path.join(path.dirname(SCREENSHOT_PATH), 'favorites-detail.png'), fullPage: true });
      await favorites.locator('[data-close-detail]').click();
      assert(await favorites.locator('[data-preview-question="q64"]').evaluate((node) => node === document.activeElement));
      await migratedRestart.page.locator('.nav[data-view="banks"]').click();
      await migratedRestart.page.locator('[data-practice-group-v8916="C8"]').click();
      await migratedRestart.page.locator('.nav[data-view="practice"]').click();
      await migratedRestart.page.locator('#practice-start-mode-v58916').selectOption('custom');
      await migratedRestart.page.locator('#practice-number-range-v58916').fill('65-66');
      await migratedRestart.page.locator('#start-practice-btn').click();
      await migratedRestart.page.locator('#practice-card').getByText('lazy-a 正文 64', { exact: true }).waitFor();
      assert.match(await migratedRestart.page.locator('#practice-progress').innerText(), /1\s*\/\s*2/);
      assert.equal(await migratedRestart.page.locator('#practice-card .practice-source-number').innerText(), '题库第 65 题');
      await migratedRestart.page.locator('#p-next').click();
      await migratedRestart.page.locator('#practice-card').getByText('lazy-b 正文 0', { exact: true }).waitFor();
      assert.equal(await migratedRestart.page.locator('#practice-card .practice-source-number').innerText(), '题库第 1 题');
      await migratedRestart.page.locator('#p-exit').click();
      await migratedRestart.page.locator('#app-dialog [data-dialog-accept]').click();
      await migratedRestart.page.waitForFunction(() => !document.body.classList.contains('practice-focus'));
      if (await migratedRestart.page.evaluate(() => document.body.classList.contains('side-collapsed'))) { await migratedRestart.page.locator('#sidebar-toggle').click(); }
      await migratedRestart.page.locator('.nav[data-view="dashboard"]').click();
      await migratedRestart.page.locator('.nav[data-view="banks"]').click();
      const bankMenu = migratedRestart.page.locator('.bank-item').filter({ has: migratedRestart.page.locator('[data-editbank-v45="lazy-a"]') });
      await bankMenu.locator('summary').click();
      await bankMenu.locator('[data-editbank-v45="lazy-a"]').click();
      await migratedRestart.page.locator('#import-bank-name').fill('lazy-a edited');
      await migratedRestart.page.locator('#bank-edit-save-v45').click();
      await migratedRestart.page.locator('#active-bank-select option[value="lazy-a"]').filter({ hasText: 'lazy-a edited' }).waitFor({ state: 'attached' });
      await migratedRestart.page.evaluate(async () => {
        const { storage } = /** @type {{storage: import('../../web/platform/runtime.d.ts').BrowserStorage}} */ (Reflect.get(window, 'ShirohaPlatform'));
        await storage.initialize();const data = /** @type {import('../../web/platform/contracts.d.ts').Snapshot} */ (await storage.read());
        await storage.ensureQuestions?.(data, [{ bankId: 'lazy-a', questionId: 'q0' }, { bankId: 'lazy-b', questionId: 'q0' }]);
        if (data.banks[0].questions[0].question === data.banks[1].questions[0].question) { throw new Error('跨库同 ID 混淆'); }
        await storage.ensureAll?.(data);
        if (data.banks.some((bank) => bank.questions.some((q) => !q.question || !q.extension))) { throw new Error('完整导出缺失正文或扩展'); }
      });
      return { questions: 130, defaultPageSize: 10, pageSizes: [20, 50], directLastPage: 5, lastPage: 15, initialBodies: 0, crossBankIdentity: true };
    });
    await check('切页释放正文时保留当前练习和考试的题目', () => retainStudyBodiesSmoke(migratedRestart.page));
    await check('自选题号同时设置题量，仅加载范围内指定数量', async () => {
      const { page } = migratedRestart;
      await page.reload();await page.locator('body[data-storage-state="ready"]').waitFor();
      await page.locator('.nav[data-view="banks"]').click();
      await page.locator('[data-practice-group-v8916="C8"]').click();
      await page.locator('.nav[data-view="practice"]').click();
      await page.locator('#practice-start-mode-v58916').selectOption('custom');
      await page.locator('#practice-number-range-v58916').fill('65-66');
      assert(await page.locator('#practice-limit').isVisible());
      await page.locator('#practice-limit').selectOption('custom');
      await page.locator('#practice-custom-count').fill('1');
      await page.screenshot({ path: path.join(path.dirname(SCREENSHOT_PATH), 'practice-range-count.png'), fullPage: true });
      await page.locator('#start-practice-btn').click();
      await page.locator('#practice-card').getByText('lazy-a 正文 64', { exact: true }).waitFor();
      assert.equal(await page.locator('[data-practice-jump]').count(), 1);
      assert.equal(await page.locator('#practice-card .practice-source-number').innerText(), '题库第 65 题');
      await page.locator('#p-exit').click();
      await page.locator('#app-dialog [data-dialog-accept]').click();
      await page.waitForFunction(() => !document.body.classList.contains('practice-focus'));
      return { range: '65-66', requested: 1, actual: 1 };
    });
    await check('单个自选起点按题量连续跨库出题', async () => {
      const { page } = migratedRestart;
      await page.reload();
      await page.locator('body[data-storage-state="ready"]').waitFor();
      await page.locator('.nav[data-view="banks"]').click();
      await page.locator('[data-practice-group-v8916="C8"]').click();
      await page.locator('.nav[data-view="practice"]').click();
      await page.locator('#practice-start-mode-v58916').selectOption('custom');
      await page.locator('#practice-number-range-v58916').fill('65');
      await page.locator('#practice-limit').selectOption('custom');
      await page.locator('#practice-custom-count').fill('3');
      await page.locator('#start-practice-btn').click();
      await page.locator('#practice-card').getByText('lazy-a 正文 64', { exact: true }).waitFor();
      assert.equal(await page.locator('[data-practice-jump]').count(), 3);
      assert.equal(await page.locator('#practice-card .practice-source-number').innerText(), '题库第 65 题');
      await page.locator('#p-next').click();
      await page.locator('#practice-card').getByText('lazy-b 正文 0', { exact: true }).waitFor();
      await page.locator('#p-next').click();
      await page.locator('#practice-card').getByText('lazy-b 正文 1', { exact: true }).waitFor();
      await page.locator('#p-exit').click();
      await page.locator('#app-dialog [data-dialog-accept]').click();
      await page.waitForFunction(() => !document.body.classList.contains('practice-focus'));
      return { start: 65, requested: 3, actual: 3, acrossBanks: true };
    });
    await check('本轮错题一览分页保留题号、全部选项和完整题量', async () => {
      const { page } = migratedRestart;
      // 前一用例用独立快照读取完整导出；重载后页面与适配器重新共享同一读取基线。
      await page.reload();await page.locator('body[data-storage-state="ready"]').waitFor();
      await page.locator('.nav[data-view="practice"]').click();
      await page.locator('#practice-submit-mode').selectOption('total');
      await page.locator('#practice-start-mode-v58916').selectOption('custom');
      await page.locator('#practice-number-range-v58916').fill('1-13');
      await page.locator('#start-practice-btn').click();
      await page.locator('#p-submit-all').click();
      await page.locator('#app-dialog [data-dialog-accept]').click();
      await page.locator('#again-practice').waitFor();
      const overview = page.locator('#p-wrong-overview'); const pager = page.locator('#p-wrong-overview-list-pager');
      const topPager = page.locator('#p-wrong-overview-list-pager-top');
      assert.equal(await overview.locator('[data-wrong-question-index]').count(), 10);
      assert.match(await overview.locator('h3').innerText(), /13/);
      await pager.getByRole('button', { name: '第 2 页', exact: true }).click();
      assert.equal(await overview.locator('[data-wrong-question-index]').count(), 3);
      assert.match(await overview.locator('[data-wrong-question-index="10"] .qmeta').innerText(), /第 11 题/);
      assert.equal(await overview.locator('[data-wrong-question-index="12"] .option').count(), 2);
      await pager.locator('select').selectOption('20');
      assert.equal(await overview.locator('[data-wrong-question-index]').count(), 13);
      assert.equal(await pager.isVisible(), false);
      assert.equal(await topPager.locator('select').inputValue(), '20');
      await page.locator('#back-practice-setup').click();
      await page.locator('#practice-submit-mode').selectOption('single');
      await page.locator('.nav[data-view="banks"]').click();
      return { totalWrong: 13, defaultPageSize: 10, secondPage: 3, expandedPageSize: 20 };
    });
    await check('题库预览四列文字与操作按钮保持单行', async () => {
      const { page } = migratedRestart;
      const original = await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
      await page.reload();await page.locator('body[data-storage-state="ready"]').waitFor();
      await page.locator('.nav[data-view="banks"]').click();
      await page.locator('#bank-preview').getByText('较长的分类名称：综合基础知识', { exact: true }).waitFor();
      try {
        for (const size of VISUAL_WINDOW_SIZES) {
          await resizeTestWindow(migratedRestart, size);
          const failures = await page.locator('#bank-preview').evaluate((table) => {
            const failures = [];
            for (const row of /** @type {HTMLTableElement} */(table).rows) {
              for (const index of [2, 5, 6, 7]) {
                const cell = row.cells[index];
                if (!cell) { continue; }
                const nodes = index === 7 && cell.querySelector('button') ? [...cell.querySelectorAll('button')] : [cell];
                const tops = new Set();
                for (const node of nodes) {
                  const range = document.createRange();range.selectNodeContents(node);
                  for (const rect of range.getClientRects()) { tops.add(Math.round(rect.top)); }
                }
                if (tops.size > 1 || cell.scrollWidth > cell.clientWidth + 1) { failures.push(cell.textContent); }
              }
            }
            return failures;
          });
          assert.deepEqual(failures, [], size.name);
          await page.locator('#bank-preview thead').scrollIntoViewIfNeeded();
          await page.screenshot({ path: path.join(path.dirname(SCREENSHOT_PATH), `bank-preview-${size.name}.png`) });
        }
      } finally { await resizeTestWindow(migratedRestart, original); }
      return { sizes: VISUAL_WINDOW_SIZES };
    });
    await check('题库试题跨页批量删除、未加载正文保全与持久化', async () => {
      const { page } = migratedRestart;
      await page.reload();await page.locator('body[data-storage-state="ready"]').waitFor();
      await page.locator('.nav[data-view="banks"]').click();
      await page.locator('#bank-preview-pager select').selectOption('50');
      await page.locator('[data-select-bank-question="q0"]').check();
      await page.locator('#bank-preview-pager').getByRole('button', { name: '下一页', exact: true }).click();
      await page.locator('[data-select-bank-question="q50"]').waitFor();
      await page.locator('#select-bank-question-page').click();
      assert.match(await page.locator('#bank-question-selection').textContent() || '', /已选择 16/);
      await page.locator('#delete-selected-questions').click();
      await page.locator('#app-dialog [data-dialog-accept]').click();
      await page.locator('body[data-storage-state="ready"]').waitFor();
      await page.locator('[data-select-bank-question="q1"]').waitFor();
      assert.equal(await page.locator('[data-select-bank-question]').count(), 49);
      await page.screenshot({ path: fileURLToPath(new URL('../.reports/question-deletion.png', import.meta.url)) });
      await page.reload();await page.locator('body[data-storage-state="ready"]').waitFor();
      await page.evaluate(async () => {
        const host = (/** @type {NativeTestWindow} */(window)).ShirohaDesktopHost;if (!host) { throw new Error('bridge'); }
        const data = /** @type {import('../../web/platform/contracts.d.ts').Snapshot} */ (await host.invoke('local_read'));
        const a = data.banks.find((bank) => bank.id === 'lazy-a'); const b = data.banks.find((bank) => bank.id === 'lazy-b');
        if (!a || a.questions.length !== 49 || !b || b.questions.length !== 65) { throw new Error('删除数量或题库隔离错误'); }
        if (a.questions.some((q) => q.id === 'q0' || Number(q.id.slice(1)) >= 50)) { throw new Error('已删除题目重载后恢复'); }
        if (data.banks.some((bank) => bank.questions.some((q) => !q.question || !q.extension))) { throw new Error('未删除题目正文或扩展丢失'); }
        if (!data.records.some((record) => record.id === 'old-record')) { throw new Error('历史记录丢失'); }
      });
      return { deleted: 16, remaining: 49, otherBank: 65, reloaded: true };
    });
    await check('单条训练记录删除保留其他数据并在重载后生效', async () => {
      const { page } = migratedRestart;
      const read = () => page.evaluate(async () => {
        const host = (/** @type {NativeTestWindow} */(window)).ShirohaDesktopHost;
        if (!host) { throw new Error('bridge'); }
        const snapshot = await host.invoke('local_read');
        return /** @type {import('../../web/platform/contracts.d.ts').Snapshot} */ (snapshot);
      });
      const before = await read();
      await page.reload();await page.locator('body[data-storage-state="ready"]').waitFor();
      await page.locator('.nav[data-view="records"]').click();
      const remove = page.locator('[data-training-delete="delete-record"]');
      await remove.waitFor();
      const detailCalls = await page.evaluate(() => /** @type {string[]} */ (Reflect.get(window, '__nativeCalls')).filter((call) => call === 'local_query:details').length);
      await remove.click();
      await page.locator('#app-dialog [data-dialog-cancel]').click();
      assert.equal(await remove.count(), 1);
      await remove.click();
      await page.locator('#app-dialog').evaluate((element) => Promise.all(element.getAnimations().map((animation) => animation.finished)));
      await page.screenshot({ path: path.join(path.dirname(SCREENSHOT_PATH), 'record-deletion-confirm.png') });
      await page.locator('#app-dialog [data-dialog-accept]').click();
      await remove.waitFor({ state: 'detached' });
      const detailCallsAfter = await page.evaluate(() => /** @type {string[]} */ (Reflect.get(window, '__nativeCalls')).filter((call) => call === 'local_query:details').length);
      assert.equal(detailCallsAfter, detailCalls, '删除未展开记录时不应读取记录正文');
      const after = await read();
      assert.deepEqual(after.records, before.records.filter((record) => record.id !== 'delete-record'));
      for (const key of /** @type {const} */ (['banks', 'wrongBook', 'favorites', 'crossPlatformMeta'])) { assert.deepEqual(after[key], before[key]); }
      await page.reload();await page.locator('body[data-storage-state="ready"]').waitFor();
      await page.locator('.nav[data-view="records"]').click();
      await page.locator('[data-training-delete="old-record"]').waitFor();
      assert.equal(await page.locator('[data-training-delete="delete-record"]').count(), 0);
      return { deleted: 1, otherDataPreserved: true, lazy: true, reloaded: true };
    });
    const repairCheckpoint = /** @type {{snapshotId:string}} */ (await migratedRestart.page.evaluate(async () => {
      const host = (/** @type {NativeTestWindow} */(window)).ShirohaDesktopHost;if (!host) { throw new Error('bridge'); } return host.invoke('local_checkpoint');
    }));
    await stop(runtime);runtime = undefined;
    const broken = Buffer.from('C8 synthetic corrupt database');
    await writeFile(path.join(migrationProfile, 'library.sqlite3'), broken);
    await writeFile(path.join(migrationProfile, 'library.sqlite3-wal'), Buffer.from('invalid WAL fixture'));
    runtime = await launchOwned(executable, migrationProfile, proxyPort);
    const repaired = runtime;
    await check('损坏数据库界面恢复且保留原文件', async () => {
      const status = repaired.page.locator('#platform-status');
      const assertStarted = await trackRecoveryStartup(repaired.page);
      const wal = path.join(migrationProfile, 'library.sqlite3-wal');
      const originalWal = await readRecoveryWal(wal);
      await status.getByRole('button', { name: '查找本机恢复点', exact: true }).click();
      await status.getByLabel('修复使用的恢复点').selectOption(repairCheckpoint.snapshotId);
      await status.getByRole('button', { name: '从恢复点修复数据', exact: true }).click();
      await repaired.page.locator('#app-dialog [data-dialog-accept]').click();
      await repaired.page.locator('#active-bank-select option[value="lazy-a"]').waitFor({ state: 'attached' });
      await assertStarted('recover');
      assert.deepEqual(await readFile(path.join(migrationProfile, 'library.sqlite3')), broken);
      assert.deepEqual(await readRecoveryWal(wal), originalWal);
      assert.match(await readFile(path.join(migrationProfile, 'active.json'), 'utf8'), /[a-f0-9-]{36}/);
      return { recovered: true, originalPreserved: true, walAvailableAtRepair: Boolean(originalWal) };
    });
    await stop(runtime);runtime = undefined;
    runtime = await launchOwned(executable, migrationProfile, proxyPort);
    const repairedRestart = runtime;
    await check('修复后重启读取活动数据库', async () => {
      await repairedRestart.page.locator('#active-bank-select option[value="lazy-a"]').waitFor({ state: 'attached' });
      assert.deepEqual(repairedRestart.errors, []);
      return { restarted: true };
    });
    const repairBackup = await repairedRestart.page.evaluate(async () => {
      const host = (/** @type {NativeTestWindow} */(window)).ShirohaDesktopHost;if (!host) { throw new Error('bridge'); } return host.invoke('local_read');
    });
    await stop(runtime);runtime = undefined;
    const generation = JSON.parse(await readFile(path.join(migrationProfile, 'active.json'), 'utf8'));
    assert.match(generation, /^[a-f0-9-]{36}$/);
    const damaged = path.join(migrationProfile, 'generations', generation);
    await writeFile(path.join(damaged, 'library.sqlite3'), broken);
    await writeFile(path.join(damaged, 'library.sqlite3-wal'), Buffer.from('invalid WAL fixture'));
    runtime = await launchOwned(executable, migrationProfile, proxyPort);
    const importedRecovery = runtime;
    await check('损坏数据库从兼容备份修复', async () => {
      const assertStarted = await trackRecoveryStartup(importedRecovery.page);
      const wal = path.join(damaged, 'library.sqlite3-wal');
      const originalWal = await readRecoveryWal(wal);
      const input = importedRecovery.page.locator('#platform-status').getByLabel('选择兼容备份修复数据');
      await input.waitFor();
      await input.setInputFiles({ name: 'synthetic-recovery.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(repairBackup)) });
      await importedRecovery.page.locator('#app-dialog [data-dialog-accept]').click();
      await importedRecovery.page.locator('#active-bank-select option[value="lazy-a"]').waitFor({ state: 'attached' });
      await assertStarted('recover_import');
      assert.deepEqual(await readFile(path.join(damaged, 'library.sqlite3')), broken);
      assert.deepEqual(await readRecoveryWal(wal), originalWal);
      return { imported: true, originalPreserved: true, walAvailableAtRepair: Boolean(originalWal) };
    });
    // 导入和整理会改变活动题库，放在依赖既有题库的用例之后。
    await check('双文件导入自动匹配与保存重载', () => dualFileImportSmoke(importedRecovery.page));
    await check('双文件八选项、表格题干与解析写入 SQLite 后重载', () => dualFileImportSmoke(importedRecovery.page, true));
    await check('追加目标变化后重新确认并保存到 SQLite', () => appendImportSmoke(importedRecovery.page));
    await check('题库改名、分组范围回退和新建空库保存重载', () => bankMetadataSmoke(importedRecovery.page));
    await check('跨库同 ID 与历史后缀的练习和考试成绩保存重载', () => practiceScopeScoresSmoke(importedRecovery.page, readNativeSnapshot));
    await check('题库双入口复制和合并按需读取并保存重载', () => bankContentOperationsSmoke(importedRecovery.page, readNativeSnapshot));
    await check('合并预读期间改变来源须重新确认', () => changedMergeSourceSmoke(importedRecovery.page, readNativeSnapshot));
    await check('题库去重写入失败后重试重新加载正文并保存重载', () => dedupeRetrySmoke(importedRecovery.page, readNativeSnapshot));
    await check('题库和学习记录各入口仅补读对应范围并导出', () => bankExportScopeSmoke(importedRecovery.page, readNativeSnapshot));
    await check('预读失败或切换目标时不导出，原学习数据保留', () => bankExportChangesSmoke(importedRecovery.page, readNativeSnapshot));
    await check('完整 JSON、ZIP 和复制补齐正文、记录和媒体', () => fullBackupExportSmoke(importedRecovery.page, readNativeSnapshot));
    await check('本地文件、导入页和 WebDAV 恢复真实导出数据并重载', () => (
      backupRestorePathsSmoke(importedRecovery.page, readNativeSnapshot)
    ));
    await check('恢复缺图和原生预检、检查点、写入故障保全，重试保存到 SQLite', () => (
      backupRestoreFailuresSmoke(importedRecovery.page, readNativeSnapshot, migrationProfile)
    ));
    await check('设置页正常恢复点等待保存队列再切换并重载', () => (
      normalRecoveryPointSmoke(importedRecovery.page, readNativeSnapshot)
    ));
    await check('删题校验零写入、离页后全局重试补读并保存重载', () => questionDeletionRetrySmoke(importedRecovery.page, readNativeSnapshot));
    await check('整库删除回滚选库、分组范围回退和历史成绩保全', () => bankDeletionSmoke(importedRecovery.page, readNativeSnapshot));
    await check('删空题库后冷启动保留空状态和历史成绩', async () => {
      const saved = await readNativeSnapshot(importedRecovery.page);
      await stop(importedRecovery);
      runtime = undefined;
      const restartedEmpty = await launchOwned(executable, migrationProfile, proxyPort);
      runtime = restartedEmpty;
      await restartedEmpty.page.locator('body[data-storage-state="ready"]').waitFor();
      assert.equal(await restartedEmpty.page.locator('#active-bank-select option').count(), 0);
      assert.equal(await restartedEmpty.page.locator('#bank-current-select-v28 option').innerText(), '暂无题库');
      assert.deepEqual(await readNativeSnapshot(restartedEmpty.page), saved);
      assert.deepEqual(restartedEmpty.errors, []);
      return { preservedEmptyAfterRestart: true };
    });
    await check('内置题库通过面板读取本地 JSON，保存后重载 SQLite', async () => {
      assert(runtime);
      const { page } = runtime;
      const before = await readNativeSnapshot(page);
      const ready = page.locator('body[data-storage-state="ready"]');
      assert.deepEqual(before.banks, []);
      assert.equal(before.settings.suppressDefaultBank, true);
      await page.locator('.nav[data-view="banks"]').click();
      await page.locator('#builtin-bank-status-v252').getByText('当前未加入 C1 题库。').waitFor();
      // 当前 WebView2 的 CDP 未上报这类本地响应，先观察平台读取真实 JSON 的结果。
      // CDP 能稳定上报本地响应后，可改回直接等待响应并移除此包装。
      const reading = await page.evaluateHandle(() => {
        const platform = /** @type {import('../../web/platform/runtime.d.ts').BrowserGlobals['ShirohaPlatform']} */ (
          Reflect.get(window, 'ShirohaPlatform')
        );
        const { resourceJson } = platform;
        const calls = /** @type {{url: string, questionCount: number}[]} */ ([]);
        platform.resourceJson = async (url) => {
          const data = await resourceJson.call(platform, url);
          const questions = (/** @type {{questions?: unknown} | null} */ (data))?.questions;
          calls.push({ url, questionCount: Array.isArray(questions) ? questions.length : 0 });
          return data;
        };
        return {
          calls,
          restore() {
            platform.resourceJson = resourceJson;
          },
        };
      });
      try {
        await page.locator('#load-built-in-bank-btn-panel').click();
        await ready.waitFor();
        await page.locator('#app-toast').getByText(/已加载内置题库：.*共 393 题/).waitFor();
        assert.deepEqual(await reading.evaluate(({ calls }) => calls), [{ url: 'data/c1-full.json', questionCount: 393 }]);
      } finally {
        await reading.evaluate(({ restore }) => restore());
        await reading.dispose();
      }

      await page.reload();
      await ready.waitFor();
      const after = await readNativeSnapshot(page);
      assert.equal(after.banks.length, 1);
      const [bank] = after.banks;
      assert.equal(bank.id, 'default-c1');
      assert.equal(bank.questions.length, 393);
      assert.equal(bank.questions[0].id, 'C1-single-0001');
      assert.equal(bank.questions.at(-1)?.id, 'C1-multiple-0393');
      assert.equal(after.activeBankId, bank.id);
      assert.equal(after.settings.suppressDefaultBank, false);
      assert.deepEqual(after.settings.practiceScope, { type: 'bank', value: bank.id });
      assert.deepEqual(after.records, before.records);
      assert.equal(await page.locator('#active-bank-select').inputValue(), bank.id);
      assert.equal(await page.locator('#stat-total').textContent(), '393');
      assert.equal(await page.locator('#builtin-bank-panel-v252').getAttribute('hidden'), '');
      return { resource: 'data/c1-full.json', activeBankId: bank.id, questionCount: bank.questions.length };
    });
    await check('简中与英文界面在离线 WebView2 中切换、作答并重启', async () => {
      assert(runtime);
      const active = runtime;
      const result = await localizedUiSmoke(active.page);
      assert.deepEqual(active.errors, []);
      assert.deepEqual(active.blocked, []);
      const beforeRestart = await readNativeSnapshot(active.page);
      await stop(active);
      runtime = undefined;
      runtime = await launchOwned(executable, migrationProfile, proxyPort);
      const { page, errors, blocked } = runtime;
      assert.equal(await page.locator('html').getAttribute('lang'), 'en');
      assert.equal(await page.locator('.nav[data-view="dashboard"]').innerText(), 'Home');
      assert.deepEqual(await readNativeSnapshot(page), beforeRestart);
      assert.deepEqual(errors, []);
      assert.deepEqual(blocked, []);
      return { ...result, localeRetainedAfterRestart: true, remoteRequests: blocked.length };
    });
    if (runtime) { await stop(runtime); runtime = undefined; }
  } catch (error) {
    if (!(error instanceof SmokeCheckAborted)) { checks.push({ name: '启动或运行', ok: false, error: errorText(error) }); }
  } finally {
    try { await cleanup(); } catch (error) {
      checks.push({ name: '隔离资源清理', ok: false, error: errorText(error), detail: { profile } });
      forceExit = error instanceof SmokeUnsettledError || error instanceof SmokeStopFailedError;
    }
    process.off('SIGINT', interrupt); process.off('SIGTERM', interrupt);
    const ok = checks.length > 0 && checks.every((result) => result.ok);
    await reportSmoke({ ok, executable, checks }, forceExit);
  }
}

await main().catch(async (error) => {
  if (error instanceof NativeMockStartupCleanupError) {
    await reportSmoke({ ok: false, error: errorText(error) }, true);
    return;
  }
  console.log(JSON.stringify({ ok: false, error: errorText(error) }));
  process.exitCode = 1;
});
