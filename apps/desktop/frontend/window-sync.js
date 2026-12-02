/** @typedef {{listen:(event:string, handler:(payload:unknown)=>void)=>Promise<unknown>, invoke:(command:string, args:Record<string,unknown>)=>Promise<unknown>}} Host */
/** @param {{host:Host,busy:()=>boolean,lock:(locked:boolean)=>void,blocked:()=>void,refresh:(changed:boolean)=>Promise<void>,report:(error:unknown)=>void}} options */
export function create(options) {
  const { host } = options;
  // 每个 WebView 独立持有恢复票据。上一轮迟到的释放不能解锁新一轮预检。
  let ticket = '';
  let refreshing = false;
  let requested = false;
  let dataChanged = false;
  async function readVersion() {
    const changed = dataChanged;
    dataChanged = false;
    await options.refresh(changed);
  }
  async function refresh() {
    requested = true;
    if (refreshing || ticket) {
      return;
    }
    refreshing = true;
    try {
      while (requested && !ticket) {
        requested = false;
        await readVersion();
      }
    } catch (error) {
      options.report(error);
    } finally {
      refreshing = false;
    }
  }
  /** @param {unknown} payload */
  async function probe(payload) {
    if (typeof payload !== 'string') {
      return;
    }
    const ready = !options.busy() && !refreshing && (!ticket || ticket === payload);
    if (ready) {
      ticket = payload;
      options.lock(true);
    } else {
      options.blocked();
    }
    try {
      await host.invoke('window_coordination', { ticket: payload, ready });
    } catch (error) {
      options.report(error);
    }
  }
  /** @param {unknown} payload */
  async function release(payload) {
    if (ticket === payload) {
      // 新库摘要就绪前仍冻结界面，防止恢复结束时立刻在旧页开始新一轮考试。
      try {
        await readVersion();
      } catch (error) {
        options.report(error);
      } finally {
        if (ticket === payload) {
          ticket = '';
          options.lock(false);
        }
      }
      if (requested) {
        await refresh();
      }
    }
  }
  return {
    frozen: () => Boolean(ticket),
    refresh,
    async start() {
      await Promise.all([
        host.listen('quiz-restore-release', release),
        host.listen('quiz-data-changed', () => {
          dataChanged = true;
          return refresh();
        }),
        host.listen('quiz-restore-probe', probe),
      ]);
    },
  };
}

Object.assign(globalThis, { ShirohaDesktopCoordination: { create } });
