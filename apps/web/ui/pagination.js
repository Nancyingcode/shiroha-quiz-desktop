// Web 与桌面共用分页控件，页面继续负责读取和渲染当前页的数据。
(() => {
  'use strict';

  const { listPageNumbers, listPageRange } = globalThis.ShirohaQuizCore;
  const i18n = globalThis.ShirohaI18n;
  const PAGE_SIZES = [10, 20, 50, 100];

  // 保留可访问名称和控件标识，以便页面重绘时恢复焦点。
  function addPageButton(group, copy, {
    text,
    labelKey,
    labelValues,
    control,
    disabled = false,
    current = false,
    activate,
  }) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = text;
    button.className = 'list-page-button';
    copy.bindAttribute(button, 'aria-label', labelKey, labelValues);
    button.dataset.pageControl = control;
    button.disabled = disabled;
    if (current) {
      button.setAttribute('aria-current', 'page');
    }

    button.onclick = activate;
    group.appendChild(button);
  }

  // 容器宽度决定显示哪组页码；窄卡片（含桌面侧栏布局）也保留首末页与键盘入口。
  function renderPageNumbers(actions, page, pages, changePage, copy) {
    for (const compact of [false, true]) {
      const group = document.createElement('div');
      group.className = `list-page-numbers ${compact ? 'is-compact' : 'is-wide'}`;
      actions.appendChild(group);
      addPageButton(group, copy, {
        text: '‹', labelKey: 'pagination.previous', control: 'previous', disabled: page === 0, activate: () => changePage(page - 1),
      });
      for (const number of listPageNumbers(page + 1, pages, compact)) {
        if (number === 'ellipsis') {
          const gap = document.createElement('span');
          gap.className = 'list-page-gap';
          gap.textContent = '…';
          gap.setAttribute('aria-hidden', 'true');
          group.appendChild(gap);
        } else {
          const index = number - 1;
          addPageButton(group, copy, {
            text: String(number),
            labelKey: 'pagination.page',
            labelValues: { number },
            control: `page:${index}`,
            current: page === index,
            activate: () => changePage(index),
          });
        }
      }

      addPageButton(group, copy, {
        text: '›', labelKey: 'pagination.next', control: 'next', disabled: page === pages - 1, activate: () => changePage(page + 1),
      });
    }
  }

  // 为宽窄布局建立可切换的页码与每页条数控件，两组按钮共用翻页行为。
  function renderPageActions(controls, {
    page,
    pages,
    size,
    changePage,
    copy,
  }) {
    const actions = document.createElement('div');
    actions.className = 'list-pagination-controls';
    controls.appendChild(actions);
    if (pages > 1) {
      renderPageNumbers(actions, page, pages, changePage, copy);
    }

    const select = document.createElement('select');
    select.className = 'list-page-size';
    select.dataset.pageControl = 'size';
    for (const pageSize of PAGE_SIZES) {
      const option = document.createElement('option');
      option.value = String(pageSize);
      copy.bindText(option, 'pagination.sizeOption', { count: pageSize });
      select.appendChild(option);
    }

    select.value = String(size);
    select.onchange = () => changePage(0, Number(select.value));

    actions.appendChild(select);
  }

  function paginationId(target, top) {
    return `${target.id}-pager${top ? '-top' : ''}`;
  }

  // 分页控件放在表格外，让窄屏的表格横向滚动不遮住按钮。
  function ensureControls(target, top) {
    const id = paginationId(target, top);
    const existing = document.getElementById(id);
    if (existing) {
      return existing;
    }

    const controls = document.createElement('nav');
    controls.id = id;
    controls.className = top ? 'list-pagination list-pagination-top' : 'list-pagination';
    controls.dataset.paginationTarget = target.id;
    const status = document.createElement('span');
    status.className = 'list-pagination-status';
    if (top) {
      status.setAttribute('role', 'status');
    }

    controls.appendChild(status);
    const anchor = target.closest('.table-wrap') || target;
    anchor.insertAdjacentElement(top ? 'beforebegin' : 'afterend', controls);
    return controls;
  }

  // 切换语言时重新读取列表的已翻译标题，保留复盘、当前页和焦点。
  function labelControls(controls, target) {
    const title = target.getAttribute('aria-label') || target.closest('.card')?.querySelector('h2')?.textContent || '列表';
    const labelKey = controls.classList.contains('list-pagination-top') ? 'pagination.controlsTop' : 'pagination.controlsBottom';
    i18n.bindAttribute(controls, 'aria-label', labelKey, { title });
    const select = controls.querySelector('select');
    if (select) {
      i18n.bindAttribute(select, 'aria-label', 'pagination.size', { title });
    }
  }

  // 练习结果和复盘可在切换语言时保留现有的分页节点。
  function refreshLabels() {
    for (const controls of document.querySelectorAll('.list-pagination')) {
      const target = document.getElementById(controls.dataset.paginationTarget);
      if (target) {
        labelControls(controls, target);
      }
    }
  }

  // 只由顶部通知结果变化。两处统计和可用操作仍来自同一页。
  function renderControls(controls, target, { range, total, size }, changePage) {
    const {
      page,
      pages,
      start,
      end,
    } = range;
    const status = controls.firstElementChild;
    status.nextElementSibling?.remove();
    if (total === 0) {
      i18n.bindText(status, 'pagination.empty');
    } else {
      i18n.bindText(status, 'pagination.position', {
        page: page + 1, pages, start: start + 1, end, total,
      });
      renderPageActions(controls, {
        page, pages, size, changePage, copy: i18n,
      });
    }

    labelControls(controls, target);
  }

  // 宽窄布局或可用页码变化后保留对应的可见控件；单页时选中条数。
  function pageControl(controls, focusKey) {
    if (!controls || !focusKey) {
      return null;
    }

    const candidates = [...controls.querySelectorAll('[data-page-control]')]
      .filter((node) => node.getClientRects().length && !node.disabled);
    return candidates.find((node) => node.dataset.pageControl === focusKey)
      || candidates.find((node) => node.getAttribute('aria-current') === 'page')
      || candidates.find((node) => node.dataset.pageControl === 'size');
  }

  function restoreFocus(controls, focusKey) {
    pageControl(controls, focusKey)?.focus({ preventScroll: true });
  }

  // 列表按钮的 data 属性标识操作与实体；重排后仍应聚焦原题或原记录。
  function listControl(view, focused) {
    if (!view.contains(focused)) {
      return null;
    }

    if (focused.id) {
      return () => document.getElementById(focused.id);
    }

    const pager = focused.closest('.list-pagination');
    const focusKey = focused.dataset.pageControl;
    if (pager && focusKey) {
      return () => pageControl(document.getElementById(pager.id) || document.getElementById(`${pager.id}-top`), focusKey);
    }

    const list = focused.closest('#bank-list,#bank-preview,#wrongbook-list,#favorites-list-v596,#records-list,#recent-training');
    const action = focused.getAttributeNames().find((key) => key.startsWith('data-') && !key.startsWith('data-i18n'));
    if (!list || !action) {
      return null;
    }

    const value = globalThis.CSS.escape(focused.getAttribute(action));
    return () => {
      const matches = list.querySelectorAll(`${focused.localName}[${action}="${value}"]`);
      return [...matches].find((element) => element.getClientRects().length) || matches[0];
    };
  }

  // 只在桌面后台刷新期间记录可见视图，用户的翻页和导航仍沿用各自的滚动行为。
  async function preserveViewPosition(render) {
    const view = document.querySelector('.view.active');
    if (!view) {
      return render();
    }

    const focused = document.activeElement;
    const replacement = listControl(view, focused);
    const expanded = focused.closest('details')?.open;
    const scrollers = [document.scrollingElement, view.closest('.main'), ...view.querySelectorAll('.table-wrap')];
    const positions = scrollers.filter(Boolean).map((node) => ({ node, top: node.scrollTop, left: node.scrollLeft }));
    const input = new AbortController();
    let interrupted = false;
    const interrupt = () => {
      interrupted = true;
    };

    for (const type of ['pointerdown', 'wheel', 'touchstart', 'keydown']) {
      document.addEventListener(type, interrupt, { capture: true, passive: true, signal: input.signal });
    }

    try {
      await render();
      // 等候正文期间，用户可能已滚动、移焦或切换页面。
      if (!interrupted && view.classList.contains('active')) {
        const current = document.activeElement;
        const target = replacement?.();
        if (current === document.body) {
          const disclosure = target?.closest('details');
          if (expanded && disclosure) {
            disclosure.open = true;
          }

          target?.focus({ preventScroll: true });
        }

        if (current === document.body || current === focused || current === target) {
          for (const { node, left, top } of positions) {
            node.scrollTo({ left, top, behavior: 'instant' });
          }
        }
      }
    } finally {
      input.abort();
    }
  }

  // 分页只在当前文档存活；各列表独立选择条数，切库或恢复时可以单独重置页码。
  function create() {
    const entries = new Map();

    // 结束离开视图前发起的滚动请求，页码和条数仍供返回时使用。
    function cancelPendingScrolls() {
      for (const entry of entries.values()) {
        entry.scrollRequest = null;
      }
    }

    // 切换当前库时页码归零，列表的筛选键和条数由原页面继续使用。
    function resetPages() {
      cancelPendingScrolls();
      for (const entry of entries.values()) {
        entry.page = 0;
      }
    }

    // 数据替换后旧筛选键也失效，已选择的每页条数保留到文档关闭。
    function resetAfterRestore() {
      resetPages();
      for (const entry of entries.values()) {
        entry.key = '';
      }
    }

    // 复盘按筛选结果中的位置跳题，由分页器用当前条数计算所在页。
    function goToItem(targetId, index) {
      const entry = entries.get(targetId);
      if (entry) {
        entry.page = Math.floor(index / entry.size);
        entry.scrollRequest = null;
      }
    }

    // 为分页目标维护独立的请求页和焦点，返回当前页供页面按需读取正文。
    function render(rows, key, target, renderList) {
      let entry = entries.get(target.id);
      if (!entry) {
        entry = { key, page: 0, size: PAGE_SIZES[0], scrollRequest: null };
        entries.set(target.id, entry);
      }

      if (entry.key !== key) {
        entry.key = key;
        entry.page = 0;
        entry.scrollRequest = null;
      }

      const range = listPageRange(rows.length, entry.page, entry.size);
      const {
        page,
        pages,
        start,
        end,
      } = range;
      entry.page = page;
      const top = ensureControls(target, true);
      const bottomId = paginationId(target, false);
      const previousBottom = document.getElementById(bottomId);
      const active = document.activeElement;
      const fromBottom = previousBottom?.contains(active);
      const focusKey = top.contains(active) || fromBottom ? active?.dataset.pageControl : null;
      const view = target.closest('.view');

      // 重新渲染结束后，只有发起最后一次翻页的控件才能滚动列表。
      const changePage = async (atTop, next, size = entry.size) => {
        // 同页往返和恢复后可再次出现相同页码，不可复用的标记能区分这些请求。
        const request = Symbol();
        entry.scrollRequest = request;
        entry.page = next;
        entry.size = size;
        await renderList();
        const currentTop = document.getElementById(top.id);
        const stillCurrent = entry.scrollRequest === request && entry.page === next && entry.size === size;
        if (!stillCurrent || !currentTop || (view && !view.classList.contains('active'))) {
          return;
        }

        currentTop.scrollIntoView({ block: atTop ? 'nearest' : 'start', behavior: 'instant' });
        const focused = document.activeElement;
        if (!atTop && document.getElementById(bottomId)?.contains(focused)) {
          restoreFocus(currentTop, focused.dataset.pageControl);
        }
      };

      const info = { range, total: rows.length, size: entry.size };
      renderControls(top, target, info, changePage.bind(null, true));
      let bottom;
      if (pages > 1) {
        bottom = ensureControls(target, false);
        renderControls(bottom, target, info, changePage.bind(null, false));
      } else {
        previousBottom?.remove();
      }

      restoreFocus(fromBottom && bottom ? bottom : top, focusKey);
      return rows.slice(start, end);
    }

    return {
      render,
      resetPages,
      resetAfterRestore,
      goToItem,
      restoreFocus,
      refreshLabels,
      preserveViewPosition,
      cancelPendingScrolls,
    };
  }

  globalThis.ShirohaPagination = Object.freeze({ create });
})();
