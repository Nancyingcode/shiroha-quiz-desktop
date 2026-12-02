import { invoke as invokeNative } from '@tauri-apps/api/core';
import { getCurrentWindow } from '@tauri-apps/api/window';
import './window-sync.js';

// 每个文档单独向原生登记。页面重载后旧的文件选择和排队请求必须继续携带旧身份。
/** @type {Promise<string> | undefined} */
let pageIdentity;
/** @param {string} command @param {Record<string, unknown>} [args] */
async function invoke(command, args) {
  if (command === 'local_page') {
    return invokeNative(command);
  }

  pageIdentity ??= invokeNative('local_page').catch((error) => {
    pageIdentity = undefined;
    throw error;
  });
  return invokeNative(command, { ...args, pageId: await pageIdentity });
}

/** 官方桥接仅提供给桌面适配器和标题栏，业务页面仍通过平台接口调用。 */
const currentWindow = getCurrentWindow();
/** @param {string} action */
const windowAction = (action) => invoke('window_action', { action });
const host = {
  invoke,
  /** @param {string} name @param {(payload:unknown) => void} handler */
  listen: (name, handler) => currentWindow.listen(name, (event) => handler(event.payload)),
  window: {
    newWindow: () => windowAction('new'),
    minimize: () => windowAction('minimize'),
    toggleMaximize: () => windowAction('toggle_maximize'),
    isMaximized: () => windowAction('is_maximized'),
    isPageBusy: () => windowAction('is_page_busy'),
    startDragging: () => windowAction('start_dragging'),
    close: () => windowAction('close'),
  },
  canClose: async () => true,
};
// 官方事件的监听会挂起原生默认关闭，等待当前业务窗口确认后仅销毁自己。
let closing = false;
void currentWindow.listen('tauri://close-requested', async () => {
  if (closing) { return; }
  closing = true;
  try {
    if (await host.canClose()) { await windowAction('destroy'); }
  } finally { closing = false; }
});
/** @type {typeof globalThis & {ShirohaDesktopHost?: typeof host}} */ (globalThis).ShirohaDesktopHost = host;
