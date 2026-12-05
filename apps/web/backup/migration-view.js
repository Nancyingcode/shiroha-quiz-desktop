// 迁移工作区留在设置页内，只有桌面宿主提供完整读写能力时才挂载。
(() => {
  'use strict';

  const i18n = globalThis.ShirohaI18n;
  const metrics = ['banks', 'questions', 'images', 'wrong', 'favorites', 'records'];
  const label = (key) => i18n.html(`migration.${key}`);

  const text = (key, values) => i18n.text(`migration.${key}`, values);

  const documentIcon = '<span class="migration-document" aria-hidden="true"></span>';

  function button(id, content, style = 'ghost') {
    return `<button type="button" id="migration-${id}" class="${style}">${content}</button>`;
  }

  // 导出前展示统计与需重新配置的项目，让用户保存前先核对迁移范围。
  function exportCard(counts) {
    const cells = metrics.map((key) => `<div class="migration-metric"><dt>${label(key)}</dt><dd>${i18n.number(counts[key])}</dd></div>`).join('');
    return `<p class="migration-intro">${label('exportHint')}</p>
      <section class="migration-panel migration-export-panel"><h3 class="migration-panel-heading">${documentIcon}${label('exportContents')}</h3>
      <dl class="migration-metrics">${cells}</dl>
      <dl class="migration-scope"><div class="migration-scope-row"><dt>${label('included')}</dt><dd>${label('includedItems')}</dd></div>
      <div class="migration-scope-row"><dt>${label('reconfigure')}</dt><dd>${label('privateItems')}</dd></div></dl>
      <div class="migration-footer"><p class="migration-advice"><span aria-hidden="true">ⓘ </span>${label('saveFirst')}</p><div class="migration-actions">
      ${button('export-save', `<span aria-hidden="true">⇩ </span>${label('save')}`, 'primary')}${button('cancel', i18n.html('dialog.cancel'))}</div></div></section>`;
  }

  // 恢复预览允许按需展开校验码详情，切换文件的入口始终可用。
  function fileSummary() {
    return `<div class="migration-panel migration-file">${documentIcon}<strong data-file-name></strong>
      <span id="migration-hash-status" role="status"></span>${button('open-file', label('change'))}</div>
      <details id="migration-hash-details"><summary>${label('checkHash')}</summary>
      <p>${label('fileHash')} <code data-file-hash></code></p>
      <label for="migration-source-sha">${label('sourceHash')}</label>
      <input type="text" spellcheck="false" autocomplete="off" id="migration-source-sha" aria-describedby="migration-hash-status"></details>`;
  }

  function modeOption(mode) {
    return `<label class="migration-mode"><input class="migration-mode-radio" type="radio" name="migration-mode" value="${mode}">
      <span><b>${label(mode)}</b><small class="migration-mode-description">${label(`${mode}Hint`)}</small></span></label>`;
  }

  // 恢复方式应在看到来源和本机数据的差异后选择，两边使用同一组统计口径。
  function compareCard(preview) {
    const rows = metrics.map((key) => `<tr><th scope="row">${label(key)}</th>
      <td>${i18n.number(preview.counts[key])}</td><td>${i18n.number(preview.currentCounts[key])}</td></tr>`).join('');
    return `${fileSummary()}<div class="migration-panel migration-table-wrap">
      <table class="migration-table" ${i18n.attribute('aria-label', 'migration.compare')}><thead><tr>
      <th scope="col">${label('item')}</th><th scope="col">${label('file')}</th><th scope="col">${label('local')}</th>
      </tr></thead><tbody>${rows}</tbody></table></div>
      <fieldset class="migration-modes"><legend>${label('mode')}</legend>
      ${modeOption('overwrite')}${modeOption('merge')}</fieldset>
      <p class="migration-warning" id="migration-mode-hint"></p>
      <div class="migration-actions">${button('cancel', i18n.html('dialog.cancel'))}
      ${button('restore-next', label('nextOverwrite'), 'primary')}</div>`;
  }

  // 保存完成后显示实际文件和校验码，便于用户在另一台电脑上核对。
  function exportResult(result) {
    return `<section class="migration-panel migration-result"><h3 class="migration-panel-heading">${label('exported')}</h3>
      <p>${label('copyFile')}</p><dl class="migration-metadata">
      <dt>${label('file')}</dt><dd data-file-name></dd>
      <dt>${label('fileSize')}</dt><dd>${i18n.html('migration.byteCount', { count: result.size })}</dd>
      <dt>${label('exportedAt')}</dt><dd>${i18n.date(result.exportedAt)}</dd>
      <dt>SHA-256</dt><dd><code data-file-hash></code></dd></dl></section>`;
  }

  // 按持久回执区分成功、已写入但复核失败和结果未知，只有可确认的恢复点支持回退。
  function recoveryResult(state) {
    let title = 'complete';
    if (state.rolledBack) {
      title = 'rolledBack';
    } else if (state.unknown) {
      title = 'unknown';
    } else if (state.committedError) {
      title = 'afterWrite';
    }

    const details = title === 'complete' ? `<p>${label('verified')}</p>` : '';
    const rollback = state.receipt?.checkpointId && !state.rolledBack && !state.unknown
      ? button('rollback', label('rollback')) : '';
    return `<section class="migration-panel migration-result"><h3 class="migration-panel-heading">${label(title)}</h3>${details}${rollback}</section>`;
  }

  // 摘要验证可跳过；一旦输入校验码，恢复入口只接受格式正确且匹配的结果。
  function hashState(input, sha256) {
    const expected = input.trim().toLowerCase();
    if (!expected) { return 'hashUnverified'; }

    // SHA-256 的文本形式为 64 位十六进制字符，先区分格式错误与文件内容不一致。
    if (!/^[a-f0-9]{64}$/.test(expected)) { return 'hashInvalid'; }

    return expected === sha256.toLowerCase() ? 'hashOk' : 'hashMismatch';
  }

  // 一个设置视图只挂载一套迁移入口，文件读写由调用方提供的桌面操作负责。
  function mount(settings, actions) {
    if (!settings || settings.querySelector('#migration-entry')) { return; }

    const entry = document.createElement('section');
    entry.id = 'migration-entry';
    entry.className = 'migration-entry';
    entry.innerHTML = `<h3 class="migration-entry-heading">${label('title')}</h3><div class="migration-actions">
      ${button('export', label('export'))}${button('restore', label('restore'))}</div>`;
    const language = settings.querySelector('.interface-language');
    if (language) {
      language.after(entry);
    } else {
      settings.querySelector('.card').append(entry);
    }

    const screen = document.createElement('div');
    screen.id = 'migration-screen';
    screen.className = 'migration-screen';
    screen.hidden = true;
    screen.innerHTML = `${button('back', `‹ ${i18n.html('nav.settings')}`, 'migration-back')}
      <h2 class="migration-heading" tabindex="-1"></h2><div class="migration-content"></div>
      <p id="migration-feedback" role="status" aria-live="polite" aria-atomic="true"></p>`;
    settings.append(screen);
    const element = (selector) => screen.querySelector(selector);

    const content = element('.migration-content');
    const feedback = element('#migration-feedback');
    // 每次进入创建独立页面会话。迟到的文件读取或确认不能操作之后重新打开的工作区。
    let current = null;

    // 关闭时使当前会话失效，用户主动返回后把焦点交还原入口。
    function leave(returnFocus = true) {
      const previous = current;
      current = null;
      screen.hidden = true;
      delete settings.dataset.migrationView;
      content.replaceChildren();
      feedback.textContent = '';
      if (returnFocus && previous) {
        entry.querySelector(`#migration-${previous.page}`).focus();
      }
    }

    // 只在可核对的预览中更新确认条件，避免摘要有误或正在忙碌时进入写入。
    function syncForm(state) {
      if (!state.preview || state.complete) { return; }

      const next = element('#migration-restore-next');
      if (!next) { return; }

      const status = hashState(state.hash, state.preview.sha256);
      const invalid = status === 'hashInvalid' || status === 'hashMismatch';
      const hashInfo = element('#migration-hash-status');
      i18n.bindText(hashInfo, `migration.${status}`);
      hashInfo.dataset.state = status;
      element('#migration-source-sha').setAttribute('aria-invalid', String(invalid));
      next.disabled = !!state.busy || invalid;
      i18n.bindText(next, state.mode === 'overwrite' ? 'migration.nextOverwrite' : 'migration.nextMerge');
      const warning = element('#migration-mode-hint');
      const warnings = state.mode === 'overwrite' ? ['checkpointHint'] : ['mergeWarning'];
      if (state.mode === 'overwrite' && state.preview.counts.banks === 0) { warnings.unshift('empty'); }

      warning.innerHTML = warnings.map(label).join(' ');
    }

    // 异步读取仍允许取消，进入原生写入后锁住返回入口以保留最终回执。
    function busyControls(state) {
      const busy = !!state.busy;
      content.setAttribute('aria-busy', String(busy));
      screen.querySelectorAll('button, input').forEach((control) => {
        const cancel = ['migration-back', 'migration-cancel'].includes(control.id);
        control.disabled = busy && (!cancel || state.writing);
      });

      syncForm(state);
    }

    // 仅用当前会话重绘，文件名与摘要保持文本渲染，避免把文件内容当成页面标记。
    function render(state) {
      let markup;
      if (state.page === 'export') {
        if (state.result) {
          markup = exportResult(state.result);
        } else {
          markup = state.prepared ? exportCard(state.prepared.counts) : button('export-read', label('refreshExport'));
        }
      } else if (state.complete) {
        markup = recoveryResult(state);
      } else if (state.preview) {
        markup = compareCard(state.preview);
      } else {
        markup = `<p class="migration-intro">${label('restoreHint')}</p><div class="migration-actions migration-start">
          ${button('open-file', label('choose'), 'primary')}${state.file ? button('refresh', label('refresh')) : ''}</div>`;
      }

      content.innerHTML = markup;
      const name = element('[data-file-name]');
      if (name) { name.textContent = state.result?.name ?? state.file?.name; }

      const checksum = element('[data-file-hash]');
      if (checksum) { checksum.textContent = state.result?.sha256 ?? state.preview?.sha256; }

      const source = element('#migration-source-sha');
      if (source) {
        source.value = state.hash;
        element(`input[value="${state.mode}"]`).checked = true;
        element('#migration-hash-details').open = Boolean(state.hash);
      }

      feedback.textContent = state.busy ? text(state.busy) : state.message;
      busyControls(state);
    }

    // 文件读取和确认窗口都可能晚于导航完成，仅仍有效的会话可以接收结果。
    async function perform(state, busy, work) {
      if (current !== state || state.busy) { return; }

      const { navigation } = state;
      const active = () => current === state && state.navigation === navigation && settings.classList.contains('active');

      state.busy = busy;
      state.message = '';
      feedback.textContent = text(busy);
      busyControls(state);
      try {
        await work(active);
      } catch (error) {
        if (current !== state) { return; }

        state.message = error.message || String(error);
        if (error.committed || error.code === 'outcome_unknown') {
          state.complete = true;
          state.committedError = Boolean(error.committed);
          state.unknown = !error.committed;
          state.receipt = error.receipt;
          state.file = null;
          state.preview = null;
        } else if (busy === 'applying' && !state.complete) {
          state.preview = null;
          state.hash = '';
        } else if (busy === 'exporting' && ['generation_conflict', 'revision_conflict'].includes(error.code)) {
          state.prepared = null;
        }
      } finally {
        if (current === state) {
          state.busy = '';
          state.writing = false;
          render(state);
          if (settings.classList.contains('active') && !screen.contains(document.activeElement)) {
            element('h2').focus({ preventScroll: true });
          }
        }
      }
    }

    function prepare(state) {
      return perform(state, 'preparing', async (active) => {
        const prepared = await actions.prepareExport();
        if (active()) { state.prepared = prepared; }
      });
    }

    // 只从活动的设置页创建会话，确保关闭预览再打开时不沿用旧文件选择。
    function open(page) {
      if (current || !settings.classList.contains('active')) { return; }

      const state = { page, mode: 'overwrite', hash: '', message: '', navigation: 0 };
      current = state;
      settings.dataset.migrationView = page;
      screen.hidden = false;
      i18n.bindText(element('h2'), `migration.${page}`);
      render(state);
      const main = settings.closest('.main');
      if (main) { main.scrollTop = 0; }

      element('h2').focus({ preventScroll: true });
      if (page === 'export') { void prepare(state); }
    }

    // 重读与换文件共用预览流程，重新核对之前清空旧校验码和恢复方式。
    function read(state, choose) {
      return perform(state, 'reading', /* 只有仍然可见的会话才能接收文件并显示对比。 */ async (active) => {
        const file = choose ? await actions.chooseFile() : state.file;
        if (!active() || !file) { return; }

        state.file = file;
        state.preview = null;
        state.hash = '';
        state.mode = 'overwrite';
        const preview = await actions.preview(file);
        if (active()) { state.preview = preview; }
      });
    }

    // 按确认时的预览和模式写入，摘要不匹配或确认期间已经离开时保留目标数据。
    function restore(state) {
      const status = hashState(state.hash, state.preview.sha256);
      if (!['hashOk', 'hashUnverified'].includes(status)) { return; }

      const { mode, preview } = state;
      const overwrite = mode === 'overwrite';
      const message = text(overwrite ? 'confirmOverwrite' : 'confirmMerge', {
        incoming: preview.counts.banks, existing: preview.currentCounts.banks, records: preview.counts.records,
      });
      void perform(state, 'applying', /* 二次确认后再锁住返回入口，回执到达前保持写入会话。 */ async (active) => {
        if (!await actions.confirm(message, { danger: overwrite, acceptLabel: text(mode) }) || !active()) { return; }

        state.writing = true;
        busyControls(state);
        state.receipt = await actions.apply(preview, mode, active);
        state.complete = true;
        state.preview = null;
        state.file = null;
      });
    }

    // 只允许从已确认的恢复回执回退，并要求用户再次确认目标电脑将被还原。
    function rollback(state) {
      if (!state.receipt?.checkpointId) { return; }

      void perform(state, 'rollingBack', /* 延迟的确认只能提交仍处于活动状态的回退请求。 */ async (active) => {
        if (!await actions.confirm(text('confirmRollback'), { danger: true, acceptLabel: text('rollback') }) || !active()) { return; }

        state.writing = true;
        busyControls(state);
        await actions.rollback(state.receipt, active);
        state.rolledBack = true;
      });
    }

    entry.querySelector('#migration-export').onclick = () => open('export');

    entry.querySelector('#migration-restore').onclick = () => open('restore');

    screen.addEventListener('input', (event) => {
      if (event.target.id === 'migration-source-sha' && current && !current.busy) {
        current.hash = event.target.value;
        syncForm(current);
      }
    });

    screen.addEventListener('change', (event) => {
      if (event.target.name === 'migration-mode' && current && !current.busy) {
        current.mode = event.target.value;
        syncForm(current);
      }
    });

    screen.addEventListener('click', /* 仅分派当前设置会话的事件，写入期间禁止重复发起。 */ (event) => {
      const id = event.target.closest('button')?.id;
      const state = current;
      if (!id || !state || !settings.classList.contains('active')) { return; }

      if (id === 'migration-back' || id === 'migration-cancel') {
        if (!state.writing) { leave(); }

        return;
      }

      if (state.busy) { return; }

      if (id === 'migration-export-read') { void prepare(state); }

      if (id === 'migration-export-save') {
        void perform(state, 'exporting', /* 保存对话框完成后仅更新原会话的结果。 */ async (active) => {
          const result = await actions.saveExport(state.prepared, active);
          if (active() && result) {
            state.result = result;
            state.prepared = null;
          }
        });
      }

      if (id === 'migration-open-file' || id === 'migration-refresh') { void read(state, id === 'migration-open-file'); }

      if (id === 'migration-restore-next') { restore(state); }

      if (id === 'migration-rollback') { rollback(state); }
    });

    // 设置与页面同寿命。离开后丢弃预览，已提交的写入则保留最终回执，供回来核对或回退。
    new globalThis.MutationObserver(() => {
      if (current && !settings.classList.contains('active')) {
        current.navigation += 1;
        if (!current.writing && !current.complete) { leave(false); }
      }
    }).observe(settings, { attributes: true, attributeFilter: ['class'] });
  }

  globalThis.ShirohaMigrationView = Object.freeze({ mount });
})();
