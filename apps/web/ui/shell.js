// 管理 Web 与桌面共用的外壳布局，视图切换与练习、考试状态由调用方协调。
(() => {
  'use strict';
  const i18n = globalThis.ShirohaI18n;

  /* SHIROHA_WEB_V28_2_LAYOUT_AND_IMMERSIVE_FIX_START */
  function desktopScrollContainer() {
    return document.querySelector('body.desktop-mist-blue .main');
  }

  // 切换页面时复位内容滚动，兼容不提供窗口滚动能力的宿主。
  function resetScroll() {
    try {
      const main = document.querySelector('.main');
      if (main) {
        main.scrollTop = 0;
      }

      window.requestAnimationFrame(() => window.scrollTo({ top: 0, left: 0, behavior: 'auto' }));
    } catch {
      try {
        window.scrollTo(0, 0);
      } catch { /* 部分宿主不支持滚动，导航仍应继续。 */ }
    }
  }

  // 同步当前视图对应的应用外壳属性，避免页态与侧栏布局分离。
  function updateView(viewId) {
    const current = viewId || document.querySelector('.view.active')?.id || 'dashboard';
    document.body.dataset.activeView = current;
    const topbar = document.querySelector('.topbar');
    if (topbar) {
      const hideTopbar = ['wrongbook', 'favorites', 'records', 'training-review', 'ai-settings', 'settings']
        .includes(current);
      topbar.classList.toggle('is-hidden-by-view', hideTopbar);
    }

    if (!document.body.classList.contains('desktop-mist-blue')) {
      syncWebNavigation(current);
    }
  }

  // 复盘没有独立导航入口，返回训练记录的路径仍由“更多”标识。
  function syncWebNavigation(current) {
    const dialog = document.getElementById('nav-dialog');
    const more = document.getElementById('nav-more');
    const target = current === 'training-review' ? 'records' : current;
    document.querySelectorAll('.nav').forEach(/* 导航在不同宽度下分属侧栏或对话框。 */ (button) => {
      if (button.dataset.view === target) {
        button.setAttribute('aria-current', 'page');
      } else {
        button.removeAttribute('aria-current');
      }
    });

    if (!more.hidden && dialog.querySelector('[aria-current="page"]')) {
      more.setAttribute('aria-current', 'page');
    } else {
      more.removeAttribute('aria-current');
    }
  }

  // 原生对话框隔离背景；首尾显式回环，避免 Tab 离开页面进入浏览器工具栏。
  function cycleNavigation(event) {
    if (event.key !== 'Tab') {
      return;
    }

    const buttons = event.currentTarget.querySelectorAll('button');
    const first = buttons[0];
    const last = buttons[buttons.length - 1];
    if (event.shiftKey && event.target === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && event.target === last) {
      event.preventDefault();
      first.focus();
    }
  }

  // 临时导航只移动已绑定的按钮，不触发切页、重绘表单或写入宽屏偏好。
  function bindWebNavigation() {
    const side = document.querySelector('.side');
    const dialog = document.getElementById('nav-dialog');
    const menu = document.getElementById('nav-menu');
    const more = document.getElementById('nav-more');
    const phone = window.matchMedia('(max-width:720px)');
    const wide = window.matchMedia('(min-width:1100px)');
    const primary = ['dashboard', 'banks', 'practice', 'wrongbook'];
    const short = { banks: 'nav.shortBanks', practice: 'nav.shortPractice', wrongbook: 'nav.shortWrongbook' };
    const groupStarts = { banks: 'nav.learn', wrongbook: 'nav.review', import: 'nav.tools' };
    const entries = [...side.querySelectorAll('.nav')];
    const byView = new Map(entries.map((button) => [button.dataset.view, button]));
    const grouped = [
      'dashboard', 'banks', 'practice', 'exam', 'wrongbook', 'favorites', 'records', 'import', 'ai-settings', 'settings',
    ];
    entries.forEach((button) => i18n.bindAttribute(button, 'aria-label', button.dataset.i18n));

    document.querySelector('.active-bank-label').hidden = false;
    i18n.bindAttribute(document.getElementById('active-bank-select'), 'aria-label', 'scope.bank');
    i18n.bindAttribute(document.getElementById('save-all-btn'), 'aria-label', 'shell.save');

    // 仅在跨越布局断点时重新分配入口，普通窗口变化保留对话框和焦点。
    function layout() {
      const wasOpen = dialog.open;
      const previous = document.activeElement;
      const toggle = document.getElementById('sidebar-toggle');
      const navigationFocused = previous === menu || previous === toggle || side.contains(previous) || wasOpen;
      if (wasOpen) {
        dialog.close();
      }

      menu.hidden = phone.matches || wide.matches;
      more.hidden = !phone.matches;
      side.querySelectorAll('.nav-group').forEach((label) => label.remove());

      const order = phone.matches ? entries : grouped.map((view) => byView.get(view));
      // 手机按原顺序列出次要入口；宽屏按任务分组，阅读和键盘顺序保持一致。
      for (const button of order) {
        const { view } = button.dataset;
        const compact = phone.matches && short[view];
        i18n.bindText(button, compact || button.dataset.i18nAriaLabel);
        if (wide.matches && groupStarts[view]) {
          const label = document.createElement('span');
          label.className = 'nav-group';
          i18n.bindText(label, groupStarts[view]);
          side.insertBefore(label, more);
        }

        const inSide = wide.matches || (phone.matches && primary.includes(view));
        if (inSide) {
          side.insertBefore(button, more);
        } else {
          dialog.append(button);
        }
      }

      syncWebNavigation(document.body.dataset.activeView || 'dashboard');
      if (navigationFocused) {
        const visible = wide.matches ? toggle : document.querySelector('#nav-more:not([hidden]), #nav-menu:not([hidden])');
        visible?.focus({ preventScroll: true });
      }
    }

    // 软键盘可能只缩小可视区域。底栏仍固定在布局视口时，按两者中较高的边界留出输入位置。
    function keepFieldVisible() {
      const field = document.activeElement;
      if (!phone.matches || !field?.matches('.view.active :is(input,textarea)') || field.closest('dialog')) {
        return;
      }

      const bar = side.getBoundingClientRect();
      if (!bar.height) {
        return;
      }

      const viewport = window.visualViewport;
      const top = viewport?.offsetTop ?? 0;
      const bottom = Math.min(bar.top, top + (viewport?.height ?? window.innerHeight));
      const box = field.getBoundingClientRect();
      const gap = 8;
      const shift = Math.min(box.top - top - gap, box.bottom - bottom + gap);
      if (shift > 0) {
        window.scrollBy({ top: shift, behavior: 'instant' });
      }
    }

    // 等切页守卫允许导航后才把焦点移到目标内容，取消确认时仍可继续操作菜单。
    function leaveMenu() {
      dialog.close();
      const view = document.querySelector('.view.active');
      view.tabIndex = -1;
      view.focus({ preventScroll: true });
    }

    // 点击当前页时业务层不触发切页，也需要关闭菜单。
    dialog.addEventListener('click', (event) => {
      if (dialog.open && event.target.closest('.nav.active')) {
        leaveMenu();
      }
    });

    dialog.querySelector('button').onclick = () => dialog.close();

    dialog.addEventListener('keydown', cycleNavigation);
    dialog.addEventListener('close', () => {
      more.setAttribute('aria-expanded', 'false');
      menu.setAttribute('aria-expanded', 'false');
    });

    // 打开时优先定位当前页面，没有对应次级项时从首项开始。
    function open(event) {
      event.currentTarget.setAttribute('aria-expanded', 'true');
      dialog.showModal();
      const item = dialog.querySelector('[aria-current="page"]') || dialog.querySelector('.nav');
      item.focus();
    }

    more.onclick = open;
    menu.onclick = open;
    phone.addEventListener('change', layout);
    wide.addEventListener('change', layout);
    (window.visualViewport || window).addEventListener('resize', keepFieldVisible);
    layout();
    return leaveMenu;
  }

  // 导航开关的名称和按下状态跟随侧栏，即使切换由专注模式发起。
  function refreshSidebarToggle() {
    const button = document.getElementById('sidebar-toggle');
    if (!button) {
      return;
    }

    const collapsed = document.body.classList.contains('side-collapsed');
    i18n.bindText(button, collapsed ? 'nav.expand' : 'nav.collapse');
    i18n.bindAttribute(button, 'aria-label', collapsed ? 'nav.expandLabel' : 'nav.collapseLabel');
    button.setAttribute('aria-pressed', String(collapsed));
  }

  // 按当前专注页面的布局测量答题栏顶部，避免切页或窗口变化后遮挡内容。
  function syncFocusRailTop() {
    const isPractice = document.body.classList.contains('practice-focus');
    const isExam = document.body.classList.contains('exam-focus');
    let card = null;
    let rail = null;
    if (isPractice) {
      card = document.getElementById('practice-card');
      rail = document.querySelector('#practice-card > .practice-side-v31');
    } else if (isExam) {
      card = document.getElementById('exam-card');
      rail = document.querySelector('#exam-card > .exam-side-v31');
    }

    if (!card || !rail) {
      return;
    }

    if (window.innerWidth < 1280) {
      rail.style.removeProperty('top');
      rail.style.removeProperty('max-height');
      return;
    }

    const contentTop = desktopScrollContainer()?.getBoundingClientRect().top ?? 0;
    const top = Math.round(Math.max(contentTop + 12, card.getBoundingClientRect().top));
    rail.style.setProperty('top', `${top}px`, 'important');
    rail.style.setProperty('max-height', `calc(100vh - ${top + 18}px)`, 'important');
  }

  // 实例与文档同寿命，恢复业务数据时继续使用同一份侧栏和答题栏监听。
  function create({ preferences, status }) {
    let focusRailSyncBound = false;
    let leaveMenu;

    // 侧栏状态与按钮同步，只有调用者显式请求时才保存偏好。
    function setSidebarCollapsed(collapsed, persist = false) {
      document.body.classList.toggle('side-collapsed', !!collapsed);
      if (persist) {
        try {
          preferences.setSidebar(document.body.classList.contains('side-collapsed'));
        } catch {
          status('侧栏设置保存失败，请检查浏览器存储权限。', true);
        }
      }

      refreshSidebarToggle();
    }

    // 进入专注练习时自动收起展开的侧栏，记录是否由入口自动改变。
    function collapseSidebarForFocus() {
      if (!document.body.classList.contains('side-collapsed')) {
        document.body.dataset.focusAutoCollapsedV47 = '1';
        setSidebarCollapsed(true, false);
      } else {
        delete document.body.dataset.focusAutoCollapsedV47;
        refreshSidebarToggle();
      }
    }

    // 离开专注状态时只还原自动收起的侧栏，保留用户自己的选择。
    function restoreSidebarAfterFocus() {
      if (document.body.dataset.focusAutoCollapsedV47 === '1') {
        setSidebarCollapsed(false, false);
        delete document.body.dataset.focusAutoCollapsedV47;
      } else {
        refreshSidebarToggle();
      }
    }

    // 初始化可折叠侧栏及持久化偏好，多次装配时保持单一控件。
    function bindSidebar() {
      if (document.getElementById('sidebar-toggle')) {
        return;
      }

      const button = document.createElement('button');
      button.id = 'sidebar-toggle';
      button.type = 'button';
      button.className = 'sidebar-toggle';
      document.body.appendChild(button);
      if (!document.body.classList.contains('desktop-mist-blue')) {
        leaveMenu = bindWebNavigation();
      }

      const stored = preferences.sidebar();
      setSidebarCollapsed(stored, false);
      button.onclick = () => {
        delete document.body.dataset.focusAutoCollapsedV47;
        setSidebarCollapsed(!document.body.classList.contains('side-collapsed'), true);
      };

      refreshSidebarToggle();
    }

    // 全局只绑定一次专注栏重算监听，供滚动和窗口尺寸变化共用。
    function setupFocusRailSync() {
      if (focusRailSyncBound) {
        return;
      }

      focusRailSyncBound = true;
      let ticking = false;
      // 让多个布局事件在同一动画帧合并，避免重复测量。
      const schedule = () => {
        if (ticking) {
          return;
        }

        ticking = true;
        window.requestAnimationFrame(() => {
          ticking = false;
          syncFocusRailTop();
        });
      };

      window.addEventListener('resize', schedule, { passive: true });
      const scrollTarget = desktopScrollContainer() ?? window;
      scrollTarget.addEventListener('scroll', schedule, { passive: true });
    }

    // 只切换按钮所属的答题栏，再同步该栏的位置。
    function toggleRail(kind) {
      if (kind === 'practice') {
        document.body.classList.toggle('practice-rail-collapsed-v34');
      }

      if (kind === 'exam') {
        document.body.classList.toggle('exam-rail-collapsed-v34');
      }

      syncFocusRailTop();
    }

    // 绑定各专注页自己的答题栏按钮，并确保尺寸监听已启用。
    function bindRail() {
      setupFocusRailSync();
      // 给练习与考试按钮保留不同的收起状态来源。
      document.querySelectorAll('[data-rail-toggle-v34]').forEach((button) => {
        button.onclick = () => toggleRail(button.dataset.railToggleV34);
      });

      syncFocusRailTop();
      window.requestAnimationFrame(syncFocusRailTop);
      setTimeout(syncFocusRailTop, 80);
    }

    return {
      bindSidebar,
      collapseSidebarForFocus,
      restoreSidebarAfterFocus,
      bindRail,
      updateView(viewId) {
        updateView(viewId);
        if (document.getElementById('nav-dialog')?.open) {
          leaveMenu();
        }
      },

      resetScroll,
    };
  }
  /* SHIROHA_WEB_V28_2_LAYOUT_AND_IMMERSIVE_FIX_END */

  globalThis.ShirohaShell = Object.freeze({ create, desktopScrollContainer });
})();
