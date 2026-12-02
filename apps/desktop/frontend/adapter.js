// @ts-check
(function () {
  'use strict';
  /** @typedef {import('../../web/platform/contracts').Snapshot} Snapshot */
  /** @typedef {import('../../web/platform/runtime').LibraryVersion} LibraryVersion */
  /** @typedef {import('../../web/platform/runtime').MigrationReceipt} MigrationReceipt */
  /** @typedef {{pickGroupNameFromJson(bank:import('../../web/platform/contracts').Bank):string}} BankMetadata */
  const scope = /** @type {typeof globalThis & import('../../web/platform/runtime').BrowserGlobals & Partial<import('../../web/platform/runtime').LocaleGlobals> & {ShirohaDesktopHost?: {invoke<T>(command:string,args?:Record<string,unknown>):Promise<T>},ShirohaBankMetadata?:BankMetadata}} */ (globalThis);
  const KEY = 'shiroha_quiz_state_v28_4_c1';
  // 原生修订归当前页面，持久操作结果归数据库；初始化失败始终阻止写入。
  let revision = 0;
  let generation = '';
  let confirmed = 0;
  let readSequence = 0;
  /** @type {{revision:number,generation:string,snapshot:Snapshot|null}|undefined} */ let initial;
  let ready = false;
  // 迁移成功、回执已返回而页面仍显示旧题库时，只允许核对及回退。新摘要落到页面后恢复普通写入。
  let awaitingMigrationRead = false;
  let selecting = false;
  /** @type {Snapshot|null} */ let baseline = null;
  // 索引和已加载正文分别归本页面；回滚必须同时恢复两者，不能把未加载题目当作空题写入。
  let loadedQuestions = new Set();
  let loadedRecords = new Set();
  /** @param {string} bankId @param {string} questionId */
  const questionKey = (bankId, questionId) => JSON.stringify([bankId, questionId]);
  /** @param {unknown} a @param {unknown} b */
  const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  /** @param {Snapshot} snapshot */
  function indexSnapshot(snapshot) {
    /** @type {Map<string,{bank:import('../../web/platform/contracts').Bank,questions:Map<string,import('../../web/platform/contracts').Question>}>} */
    const banks = new Map();
    /** @type {Map<string,Map<string,import('../../web/platform/contracts').Question>>} */
    const firstBankQuestions = new Map();
    for (const bank of snapshot.banks) {
      const questions = new Map(bank.questions.map((question) => [question.id, question]));
      // 异常重复题库 ID 的回执判断沿用原有首次匹配语义。
      if (!firstBankQuestions.has(bank.id)) { firstBankQuestions.set(bank.id, questions); }
      banks.set(bank.id, { bank, questions });
    }
    const records = new Map(snapshot.records.map((record) => [record.id, record]));
    return { banks, firstBankQuestions, records };
  }
  /** @param {unknown} value @returns {Record<string,unknown>} */
  function fields(value) {
    return value && typeof value === 'object' && !Array.isArray(value) ? /** @type {Record<string,unknown>} */ (value) : {};
  }
  /** @param {unknown} before @param {unknown} next */
  function keys(before, next) {
    return new Set([...Object.keys(fields(before)), ...Object.keys(fields(next))]);
  }
  /** @param {Snapshot} before @param {Snapshot} next @param {readonly import('../../web/platform/runtime').AnswerAction[]} answers @param {boolean} merging */
  function headerChanges(before, next, answers, merging) {
    /** @type {Record<string,unknown>[]} */ const result = [];
    const answeredBanks = new Set(answers.map((answer) => answer.bankId));
    const favoriteTargets = new Set();
    for (const bank of keys(before.favorites, next.favorites)) {
      // 完整迁移允许保留原题已删除的历史收藏；严格修订保证整组写入不能覆盖其他窗口的收藏。
      if (merging) {
        diff(['favorites', bank], before.favorites[bank], next.favorites[bank]);
        continue;
      }
      if (!Object.hasOwn(next.favorites, bank)) {
        result.push({ kind: 'header_field', path: ['favorites', bank], before: [before.favorites[bank]], after: [] });
        continue;
      }
      const original = before.favorites?.[bank] || [];
      const updated = next.favorites?.[bank] || [];
      const from = new Set(Array.isArray(original) ? original : []);
      const to = new Set(Array.isArray(updated) ? updated : []);
      if (from.size === to.size && [...from].every((id) => to.has(id)) && !equal(before.favorites?.[bank], next.favorites[bank])) {
        result.push({ kind: 'header_field', path: ['favorites', bank], before: Object.hasOwn(before.favorites, bank) ? [original] : [], after: [updated] });
      }
      for (const id of new Set([...from, ...to])) {
        if (from.has(id) === to.has(id)) { continue; }
        favoriteTargets.add(JSON.stringify([bank, id]));
        const metadata = fields(fields(fields(next.crossPlatformMeta?.favoriteQuestions)[bank])[String(id)]);
        result.push({ kind: 'set_favorite', bank_id: bank, question_id: id, enabled: to.has(id), metadata: Object.keys(metadata).length ? metadata : null });
      }
    }
    /** @param {string[]} path @param {unknown} oldValue @param {unknown} value */
    function diff(path, oldValue, value) {
      if (equal(oldValue, value)) { return; }
      const [field, scopeName, bank, id] = path;
      if (field === 'wrongBook' && answeredBanks.has(scopeName)) { return; }
      if (field === 'crossPlatformMeta' && scopeName === 'favoriteQuestions' && id && favoriteTargets.has(JSON.stringify([bank, id]))) { return; }
      const byKey = (['wrongBook', 'settings', 'crossPlatformMeta'].includes(field) && path.length === 1)
        || (scopeName === 'favoriteQuestions' && field === 'crossPlatformMeta' && path.length < 4)
        || (field === 'settings' && scopeName === 'practiceProgressV58916' && path.length === 2);
      if (byKey && value !== undefined && value !== null && typeof value === 'object' && !Array.isArray(value) && keys(oldValue, value).size) {
        for (const k of keys(oldValue, value)) { diff([...path, k], fields(oldValue)[k], fields(value)[k]); }
      } else {
        result.push({ kind: 'header_field', path, before: oldValue === undefined ? [] : [oldValue], after: value === undefined ? [] : [value] });
      }
    }
    for (const field of keys(before, next)) {
      if (!['banks', 'records', 'favorites'].includes(field)) { diff([field], before[field], next[field]); }
    }
    return result;
  }
  /** @param {Snapshot} before @param {Snapshot} next @param {ReturnType<typeof indexSnapshot>} index @param {readonly import('../../web/platform/runtime').AnswerAction[]} answers @param {boolean} [merging] */
  function changes(before, next, index, answers, merging = false) {
    /** @type {Record<string,unknown>[]} */ const result = [];
    /** @param {unknown} a @param {unknown} b */
    const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);
    /** @param {import('../../web/platform/contracts').Bank} value */
    const metadata = (value) => Object.fromEntries(Object.entries(value).filter(([key]) => key !== 'questions'));
    result.push(...headerChanges(before, next, answers, merging));
    const nextBankOrder = next.banks.map((bank) => bank.id);
    const nextBanks = new Set(nextBankOrder);
    for (const bank of next.banks) {
      const indexed = index.banks.get(bank.id);
      const previous = indexed?.bank;
      if (!previous) {
        result.push({ kind: 'put_bank', bank });
      } else {
        const previousMeta = metadata(previous);
        const nextMeta = metadata(bank);
        // 旧库打开时会补空分组或沿用旧分组别名，并补更新时间；这些显示默认值不独占题库元数据。
        const changedMeta = [...keys(previousMeta, nextMeta)].filter((key) => !equal(previousMeta[key], nextMeta[key])
          && !(key === 'groupName' && typeof nextMeta[key] === 'string' && nextMeta[key] === scope.ShirohaBankMetadata?.pickGroupNameFromJson(previous)));
        if (changedMeta.length) {
          if (changedMeta.length === 1 && changedMeta[0] === 'updatedAt' && bank.updatedAt !== undefined) {
            result.push({ kind: 'touch_bank', bank_id: bank.id, updated_at: bank.updatedAt });
          } else { result.push({ kind: 'put_bank_metadata', bank: nextMeta }); }
        }
        const { questions } = indexed;
        const nextQuestionOrder = bank.questions.map((question) => question.id);
        const nextQuestions = new Set(nextQuestionOrder);
        for (const question of bank.questions) {
          if (!equal(questions.get(question.id), question)) {
            if (questions.has(question.id) && !loadedQuestions.has(questionKey(bank.id, question.id))) { throw new Error('题目正文尚未读取，已阻止保存。'); }
            result.push({ kind: 'put_question', bank_id: bank.id, question });
          }
        }
        for (const question of previous.questions) { if (!nextQuestions.has(question.id)) { result.push({ kind: 'delete_question', bank_id: bank.id, question_id: question.id }); } }
        if (!equal(previous.questions.map((q) => q.id), nextQuestionOrder)) { result.push({ kind: 'question_order', bank_id: bank.id, ids: nextQuestionOrder }); }
      }
    }
    for (const bank of before.banks) { if (!nextBanks.has(bank.id)) { result.push({ kind: 'delete_bank', bank_id: bank.id }); } }
    if (!equal(before.banks.map((b) => b.id), nextBankOrder)) { result.push({ kind: 'bank_order', ids: nextBankOrder }); }
    const { records } = index;
    const nextRecordOrder = next.records.map((record) => record.id);
    const nextRecords = new Set(nextRecordOrder);
    const prefix = next.records.length - before.records.length;
    const prependOnly = prefix > 0 && next.records.slice(0, prefix).every((record) => !records.has(record.id))
      && before.records.every((record, i) => record.id === next.records[i + prefix].id);
    if (prependOnly) {
      for (const record of next.records.slice(0, prefix).reverse()) { result.push({ kind: 'prepend_record', record }); }
    }
    for (const record of next.records) {
      if (!equal(records.get(record.id), record)) {
        if (prependOnly && !records.has(record.id)) { continue; }
        if (records.has(record.id) && !loadedRecords.has(record.id)) { throw new Error('记录详情尚未读取，已阻止保存。'); }
        result.push({ kind: 'put_record', record });
      }
    }
    for (const record of before.records) { if (!nextRecords.has(record.id)) { result.push({ kind: 'delete_record', record_id: record.id }); } }
    if (!prependOnly && !equal(before.records.map((r) => r.id), nextRecordOrder)) { result.push({ kind: 'record_order', ids: nextRecordOrder }); }
    for (const action of answers) { result.push({ kind: 'answer', action }); }
    return result;
  }
  /** @template T @param {string} command @param {Record<string,unknown>} [args] @returns {Promise<T>} */
  async function invoke(command, args) {
    if (!scope.ShirohaDesktopHost) { throw new Error(scope.ShirohaI18n?.text('native.serviceMissing') ?? '桌面服务不可用，请重新启动应用。'); }
    try { return await scope.ShirohaDesktopHost.invoke(command, args); } catch (error) {
      const nativeCode = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
      const code = nativeCode || 'storage_unavailable';
      const messages = { cancelled: '请求已取消。', timeout: '请求超时，请检查服务连接。', network_unavailable: '无法连接服务，请检查地址、证书和网络。', binding_required: '服务绑定已变化，请重新输入凭据。', credential_pending: '凭据保存尚未完成，请重试保存设置。', credential_unavailable: '系统凭据不可用，未确认清除或保存成功。', configuration_not_committed: '配置尚未保存，凭据尚未生效。', result_unknown: '远端写入结果尚不确定，请先刷新远端列表核对备份。' };
      const localMessages = {
        storage_in_use: '本地数据正在被其他 Shiroha Quiz 窗口使用，原数据已保留。请关闭其他 Shiroha Quiz 窗口后重试。',
        permission_denied: '当前窗口的本地访问未授权，原数据已保留。请关闭当前窗口并重新启动正确的 Shiroha Quiz 桌面程序。',
        corrupt_data: '本地数据校验失败，原数据已保留。请在恢复入口选择已校验的恢复副本。',
        unsupported_version: '当前程序不支持此本地数据版本，原数据已保留。请使用支持该版本的 Shiroha Quiz 桌面程序打开。',
      };
      const windowMessages = {
        quota_exceeded: '磁盘可用空间不足，请腾出空间后重试。',
        export_space: '所选磁盘的可用空间不足，请更换保存位置。',
        restore_space: '本机磁盘剩余空间不足，无法保存迁移数据及恢复点。',
        restore_space_after_invalidation: '空间不足，本机学习数据尚未替换。请腾出空间并检查服务授权。',
        restore_after_invalidation: '本机学习数据尚未替换。请检查磁盘空间和服务授权，再重新预览。',
        revision_conflict: '内容已在其他窗口修改或删除。请核对最新版后重新保存。',
        generation_conflict: '本机题库已恢复或替换。请保留本窗输入并重新加载题库。',
        restore_window_busy: '其他窗口有未保存内容或正在执行任务，请先处理后重试。',
        restore_in_progress: '正在恢复本机题库，请等待恢复完成后重试。',
      };
      const serviceMessages = { invalid_service_config: '接口地址配置无效，请使用完整的 HTTP(S) 地址，不含账号、查询参数或片段。', invalid_input: '请求参数无效，请检查服务配置。', redirect_denied: '服务返回了不允许的重定向，请填写最终的 API 接口地址。', network_scope_denied: '请求超出已配置服务的允许范围，请检查接口地址和服务重定向。', network_denied: '当前运行环境不允许访问该网络服务。', response_too_large: '服务响应超过允许大小，请减少本次请求内容。', payload_too_large: '请求内容超过允许大小，请减少本次发送的内容。', invalid_response: '服务响应格式无效，请检查 API 接口地址。' };
      // 只使用显式错误码映射，未知值不能命中对象原型或透出原生错误内容。
      const message = Object.hasOwn(messages, code) ? /** @type {Record<string,string>} */ (messages)[code] : '';
      const localMessage = command === 'local_initialize' && Object.hasOwn(localMessages, code) ? /** @type {Record<string,string>} */ (localMessages)[code] : '';
      const serviceMessage = ['service_request', 'service_credential'].includes(command) && Object.hasOwn(serviceMessages, code) ? /** @type {Record<string,string>} */ (serviceMessages)[code] : '';
      if (command === 'local_file' && code === 'response_too_large') {
        throw Object.assign(new Error('所选文件超过桌面文件操作的 256 MiB 上限。'), { code });
      }
      if (Object.hasOwn(windowMessages, code)) {
        throw Object.assign(new Error(/** @type {Record<string,string>} */ (windowMessages)[code]), { code });
      }
      const known = message || localMessage || serviceMessage;
      const key = known ? `native.${code}` : 'native.operationFailed';
      const display = scope.ShirohaI18n?.text(key) ?? (known || '本地操作未完成，原数据已保留。请检查权限、空间或重新启动。');
      throw Object.assign(new Error(display), { code, missingReply: !nativeCode, name: code === 'cancelled' && command === 'service_request' ? 'AbortError' : 'Error' });
    }
  }
  /** @param {string} type */
  function questionType(type) {
    const value = String(type).trim().toLowerCase().replace(/[\s-]+/g, '_');
    const groups = { single: ['single', 'single_choice', 'singlechoice', 'choice', 'radio'], multiple: ['multiple', 'multi', 'multiple_choice', 'multiplechoice', 'checkbox'], judge: ['judge', 'judgement', 'judgment', 'true_false', 'truefalse', 'boolean'], blank: ['blank', 'fill', 'fill_blank', 'fillblank', 'fill_in_blank'], short: ['short', 'short_answer', 'essay', 'qa', 'subjective', 'question_answer'] };
    return Object.entries(groups).find(([,aliases]) => aliases.includes(value))?.[0] || type;
  }
  /** @param {number} expected @param {string} epoch */
  function assertReadRevision(expected, epoch) {
    if (revision !== expected || generation !== epoch) {
      throw new Error(scope.ShirohaI18n?.text('native.revisionChanged') ?? '数据修订已变化，请重试读取。');
    }
  }
  // 写入已提交但当前窗口仍保有旧表单和摘要，此时回退及查询可用，普通写入须等待重新读取。
  function waitForMigrationRead() {
    awaitingMigrationRead = true;
    readSequence += 1;
    initial = undefined;
    baseline = null;
    loadedQuestions.clear();
    loadedRecords.clear();
  }
  /** 宿主将替换结果与请求摘要一起持久化。回包丢失时必须沿用同一操作号和原始基线。
   * @param {string} command @param {Record<string,unknown>} args @param {boolean} [requiresCheckpoint]
   * @returns {Promise<MigrationReceipt>}
   */
  async function replaceLibrary(command, args, requiresCheckpoint = false) {
    if (!ready) { throw new Error('本地数据尚未就绪。'); }
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const receipt = /** @type {MigrationReceipt|null} */ (await invoke(command, args));
        if (receipt && Number.isSafeInteger(receipt.revision) && typeof receipt.generation === 'string' && receipt.generation
          && (!requiresCheckpoint || (typeof receipt.checkpointId === 'string' && receipt.checkpointId))) {
          revision = receipt.revision;
          generation = receipt.generation;
          confirmed += 1;
          if (requiresCheckpoint) {
            // UI 尚未换入新代摘要，清掉旧基线，防止间隙内按新版本提交旧页面的编辑。
            waitForMigrationRead();
          }
          return receipt;
        }
      } catch (error) {
        const unknown = error && typeof error === 'object'
          && (('missingReply' in error && error.missingReply) || ('code' in error && error.code === 'outcome_unknown'));
        if (!unknown) { throw error; }
      }
    }
    ready = false;
    throw Object.assign(new Error('未能确认恢复结果，请重新打开窗口核对本机题库。'), { code: 'outcome_unknown' });
  }
  const storage = {
    async initialize() {
      ready = false;
      readSequence += 1;
      initial = undefined;
      baseline = null;
      loadedQuestions.clear(); loadedRecords.clear();
      try {
        const state = await invoke('local_initialize');
        revision = state.revision;
        generation = state.generation;
        if (Object.hasOwn(state, 'snapshot')) { initial = state; }
        if (!state.hasData) {
          const legacy = localStorage.getItem(KEY);
          if (legacy !== null) {
            throw Object.assign(new Error('检测到旧原型数据。请先导出恢复副本，再通过迁移入口确认导入；原数据未修改。'), { code: 'migration_required' });
          }
        }
        ready = true;
        return { state: 'ready', revision, hasData: state.hasData };
      } catch (error) { return { state: 'recovery_required', error: error instanceof Error ? error : new Error('本地数据无法读取。') }; }
    },
    /** @param {import('../../web/platform/runtime').WindowNavigation} [navigation] @param {()=>boolean} [canApply] */
    async read(navigation, canApply) {
      if (!ready) { throw new Error('本地数据尚未就绪。'); }
      readSequence += 1;
      const request = readSequence;
      const startGeneration = generation;
      const result = initial || /** @type {{revision:number,generation:string,snapshot:Snapshot|null}} */ (await invoke('local_query', { query: { kind: 'summary' } }));
      initial = undefined;
      if (request !== readSequence || startGeneration !== generation || (result.generation === generation && result.revision < revision)) {
        if (canApply) { return undefined; }
        throw Object.assign(new Error('读取期间数据已变化，请重新读取。'), { code: 'revision_conflict' });
      }
      if (canApply && !canApply()) { return undefined; }
      const { snapshot } = result;
      revision = result.revision;generation = result.generation;
      for (const bank of snapshot?.banks || []) {
        for (const q of bank.questions) { Object.assign(q, { type: questionType(q.type) }); }
      }
      if (snapshot && navigation && snapshot.banks.some((bank) => bank.id === navigation.activeBankId)) {
        Object.assign(snapshot, { activeBankId: navigation.activeBankId });
        Object.assign(snapshot.settings, { practiceScope: structuredClone(navigation.practiceScope) });
      }
      loadedQuestions.clear();loadedRecords.clear();baseline = structuredClone(snapshot);
      awaitingMigrationRead = false;
      return snapshot;
    },
    /** @param {Snapshot} snapshot @returns {Promise<Snapshot|null>} */
    async seed(snapshot) {
      initial = await invoke('local_query', { query: { kind: 'seed', generation, snapshot } });
      return (await storage.read()) ?? null;
    },
    lazy: true,
    /** @param {string} bankId @param {string} questionId */
    isQuestionLoaded(bankId, questionId) {
      return loadedQuestions.has(questionKey(bankId, questionId)) || !baseline?.banks.find((bank) => bank.id === bankId)?.questions.some((q) => q.id === questionId);
    },
    checkpointView() {
      const saved = structuredClone(baseline); const questions = new Set(loadedQuestions); const records = new Set(loadedRecords);
      return () => {
        baseline = saved; loadedQuestions = questions; loadedRecords = records;
      };
    },
    /** @param {Snapshot} snapshot @param {{bankId:string,questionId:string}[]} refs */
    async ensureQuestions(snapshot, refs) {
      const expected = revision;
      const epoch = generation;
      const groups = new Map();
      for (const ref of refs) {
        if (!storage.isQuestionLoaded(ref.bankId, ref.questionId)) {
          if (!groups.has(ref.bankId)) { groups.set(ref.bankId, new Set()); } groups.get(ref.bankId).add(ref.questionId);
        }
      }
      for (const [bankId, ids] of groups) {
        const all = [...ids];
        for (let offset = 0;offset < all.length;offset += 200) {
          const items = /** @type {import('../../web/platform/contracts').Question[]} */ (await invoke('local_query', { query: { kind: 'details', collection: 'questions', bank_id: bankId, ids: all.slice(offset, offset + 200), revision: expected, generation: epoch } }));
          assertReadRevision(expected, epoch);
          for (const item of items) {
            Object.assign(item, { type: questionType(item.type) });
            const target = snapshot.banks.find((b) => b.id === bankId)?.questions.find((q) => q.id === item.id);
            const original = baseline?.banks.find((b) => b.id === bankId)?.questions.find((q) => q.id === item.id);
            if (!target || !original) { throw new Error('读取期间题库已变化。'); }
            Object.assign(target, item);Object.assign(original, structuredClone(item));loadedQuestions.add(questionKey(bankId, item.id));
          }
        }
      }
    },
    /** @param {Snapshot} snapshot @param {string[]} ids */
    async ensureRecords(snapshot, ids) {
      const expected = revision;const missing = ids.filter((id) => !loadedRecords.has(id) && baseline?.records.some((r) => r.id === id));
      const epoch = generation;
      for (let offset = 0;offset < missing.length;offset += 200) {
        const items =/** @type {import('../../web/platform/contracts').StudyRecord[]} */ (await invoke('local_query', { query: { kind: 'details', collection: 'records', bank_id: '', ids: missing.slice(offset, offset + 200), revision: expected, generation: epoch } }));
        assertReadRevision(expected, epoch);
        for (const item of items) { const target = snapshot.records.find((r) => r.id === item.id); const original = baseline?.records.find((r) => r.id === item.id);if (!target || !original) { throw new Error('读取期间记录已变化。'); }Object.assign(target, item);Object.assign(original, structuredClone(item));loadedRecords.add(item.id); }
      }
    },
    /** @param {Snapshot} snapshot */
    async ensureAll(snapshot) {
      await storage.ensureQuestions(snapshot, snapshot.banks.flatMap((b) => b.questions.map((q) => ({ bankId: b.id, questionId: q.id }))));
      await storage.ensureRecords(snapshot, snapshot.records.map((r) => r.id));
      const expected = revision;
      const epoch = generation;
      for (const key of ['wrongBook', 'crossPlatformMeta']) {
        const value = await invoke('local_query', { query: { kind: 'hydrate', value: snapshot[key], revision: expected, generation: epoch } });
        assertReadRevision(expected, epoch);
        if (baseline && equal(baseline[key], snapshot[key])) { Object.assign(baseline, { [key]: structuredClone(value) }); }
        Object.assign(snapshot, { [key]: value });
      }
    },
    /** @param {Snapshot} snapshot @param {{bankId:string,questionId:string}[]} keep */
    releaseView(snapshot, keep) {
      if (!baseline) { return; }
      const retained = new Set(keep.map((ref) => questionKey(ref.bankId, ref.questionId)));
      for (const bank of snapshot.banks) {
        const previous = baseline.banks.find((item) => item.id === bank.id);if (!previous) { continue; }
        const replacements = new Map();
        for (const question of bank.questions) {
          const key = questionKey(bank.id, question.id);
          if (loadedQuestions.has(key) && !retained.has(key) && equal(question, previous.questions.find((q) => q.id === question.id))) {
            replacements.set(question.id, { id: question.id, type: question.type, number: question.number, question: '', options: [], answer: [] });loadedQuestions.delete(key);
          }
        }
        Object.assign(bank, { questions: bank.questions.map((q) => replacements.get(q.id) || q) });
        Object.assign(previous, { questions: previous.questions.map((q) => structuredClone(replacements.get(q.id) || q)) });
      }
      const keys = ['id', 'mode', 'name', 'bankName', 'date', 'total', 'answered', 'correct', 'wrong', 'accuracy', 'score', 'totalScore', 'passScore', 'passed', 'duration', 'scopeType', 'reviewSummary'];
      const summaries = new Map();
      for (const record of snapshot.records) { if (loadedRecords.has(record.id) && equal(record, baseline.records.find((r) => r.id === record.id))) { summaries.set(record.id, Object.fromEntries(Object.entries(record).filter(([key]) => keys.includes(key))));loadedRecords.delete(record.id); } }
      Object.assign(snapshot, { records: snapshot.records.map((r) => summaries.get(r.id) || r) });
      Object.assign(baseline, { records: baseline.records.map((r) => structuredClone(summaries.get(r.id) || r)) });
    },
    /** @param {Snapshot} snapshot @param {string} operationId @param {readonly import('../../web/platform/runtime').AnswerAction[]} [answers] @param {boolean} [strictRevision] @param {number} [expectedRevision] */
    prepareWrite(snapshot, operationId, answers = [], strictRevision = false, expectedRevision = revision) {
      if (!ready) { throw new Error('本地数据尚未就绪。'); }
      if (awaitingMigrationRead) { throw Object.assign(new Error('请先重新读取迁移后的题库。'), { code: 'revision_conflict' }); }
      const indexedSnapshot = baseline;
      const index = indexedSnapshot ? indexSnapshot(indexedSnapshot) : null;
      const epoch = generation;
      const delta = indexedSnapshot && index ? changes(indexedSnapshot, snapshot, index, structuredClone(answers)) : null;
      // 仅改密码或切回既有 API 配置也要有持久回执，宿主凭它决定暂存凭据能否生效。
      if (delta && ((strictRevision && delta.length) || operationId.startsWith('credential-'))) {
        delta.unshift({ kind: 'strict_revision' });
      }
      // 参数在入队时固定，迟到的通知和队首的较新修订不能改变用户编辑时的依据。
      return async () => {
        if (awaitingMigrationRead) { throw Object.assign(new Error('请先重新读取迁移后的题库。'), { code: 'revision_conflict' }); }
        if (!ready || epoch !== generation) { throw Object.assign(new Error('题库已切换，请重新加载。'), { code: 'generation_conflict' }); }
        if (delta && !delta.length) { return { revision }; }
        return storage.submit(snapshot, operationId, expectedRevision, epoch, delta, indexedSnapshot, index);
      };
    },
    /** @param {Snapshot} snapshot @param {string} operationId @param {number} expectedRevision */
    async write(snapshot, operationId, expectedRevision) {
      return storage.prepareWrite(snapshot, operationId, [], false, expectedRevision)();
    },
    /** @param {Snapshot} snapshot @param {string} operationId @param {number} expectedRevision @param {string} expectedGeneration @param {Record<string,unknown>[]|null} delta @param {Snapshot|null} indexedSnapshot @param {ReturnType<typeof indexSnapshot>|null} index */
    async submit(snapshot, operationId, expectedRevision, expectedGeneration, delta, indexedSnapshot, index) {
      /** @type {{revision:number}|null} */ let receipt;
      try {
        if (delta) {
          receipt = await invoke('local_commit', { changes: delta, operationId, expectedRevision, expectedGeneration });
        } else {
          receipt = await invoke('local_write', { snapshot, operationId, expectedRevision, expectedGeneration });
        }
      } catch (error) {
        if (error && typeof error === 'object' && 'code' in error && ['duplicate_operation', 'revision_conflict', 'generation_conflict', 'restore_in_progress', 'restore_window_busy'].includes(String(error.code))) { throw error; }
        // IPC 回包丢失不代表事务失败；先查持久回执，避免把已保存编辑回滚为旧状态。
        try { receipt = await invoke('local_operation', { operationId, expectedGeneration }); } catch { ready = false; throw Object.assign(new Error('保存结果暂时无法确认，请重新启动以读取本机数据，暂勿重复导入。'), { code: 'outcome_unknown' }); }
        if (!receipt) { throw error; }
      }
      if (!receipt) { throw new Error('本地保存未返回有效回执。'); }
      confirmed += 1;
      if (generation !== expectedGeneration) { return receipt; }
      // 跳过了外部事务时，本地仍缺那些数据，只能在重取摘要后推进读取基线。
      if (receipt.revision === expectedRevision + 1 && revision === expectedRevision) { revision = receipt.revision; }
      const currentIndex = baseline !== indexedSnapshot && baseline ? indexSnapshot(baseline) : index;
      for (const bank of snapshot.banks) {
        const previousQuestions = currentIndex?.firstBankQuestions.get(bank.id);
        for (const question of bank.questions) { if (!previousQuestions?.has(question.id)) { loadedQuestions.add(questionKey(bank.id, question.id)); } }
      }
      for (const record of snapshot.records) { if (!currentIndex?.records.has(record.id)) { loadedRecords.add(record.id); } }
      baseline = structuredClone(snapshot);
      return receipt;
    },
    /** @param {string} operationId @returns {Promise<{revision:number}|null>} */
    async getOperation(operationId) {
      return invoke('local_operation', { operationId, expectedGeneration: generation });
    },
    revision: () => revision,
    version: () => ({ revision, generation }),
    /** @returns {Promise<import('../../web/platform/runtime').LibraryVersion>} */
    latestVersion: () => invoke('local_query', { query: { kind: 'version' } }),
    /** @param {string} bankId @param {string[]} ids @returns {Promise<import('../../web/platform/contracts').Question[]>} */
    latestQuestions(bankId, ids) {
      return invoke('local_query', { query: { kind: 'latest_questions', bank_id: bankId, ids } });
    },
    /** @returns {Promise<Snapshot|null>} */
    exportSnapshot: () => invoke('local_read'),
    blockMigrationWrites: waitForMigrationRead,
    /** @returns {Promise<LibraryVersion & {snapshot:Snapshot|null}>} */
    readMigrationSnapshot: () => invoke('local_query', { query: { kind: 'migration_snapshot' } }),
    /** @param {Snapshot} snapshot @param {LibraryVersion} expected @param {string} operationId */
    async replaceMigrationSnapshot(snapshot, expected, operationId) {
      return replaceLibrary('local_replace', { snapshot, expectedGeneration: expected.generation, expectedRevision: expected.revision, operationId }, true);
    },
    /** @param {string} checkpointId @param {LibraryVersion} expected @param {string} operationId */
    async restoreMigrationCheckpoint(checkpointId, expected, operationId) {
      return replaceLibrary('local_query', { query: { kind: 'restore', snapshot_id: checkpointId, expected_revision: expected.revision, expected_generation: expected.generation, operation_id: operationId } }, true);
    },
    /** @param {Snapshot} before @param {Snapshot} after @param {LibraryVersion} expected @param {string} operationId */
    async commitMigrationMerge(before, after, expected, operationId) {
      if (!ready) { throw new Error('本地数据尚未就绪。'); }
      const index = indexSnapshot(before);
      const delta = changes(before, after, index, [], true);
      // 合并确认针对预览时的整库，即使另一窗只改了无冲突字段也必须让用户重看。
      delta.unshift({ kind: 'migration_merge' });
      const receipt = await storage.submit(after, operationId, expected.revision, expected.generation, delta, before, index);
      waitForMigrationRead();
      return { generation: expected.generation, revision: receipt.revision };
    },
    lastCommit: () => confirmed,
    invalidate() {
      ready = false;
    },
    recoveryText() {
      const raw = localStorage.getItem(KEY); if (raw === null) { throw new Error('没有旧浏览器数据可导出，请使用已保留的本地恢复点。'); } return raw;
    },
    async checkpoint() {
      await invoke('local_checkpoint');
    },
    /** @returns {Promise<string[]>} */
    async snapshots() {
      return invoke('local_query', { query: { kind: 'snapshots' } });
    },
    /** @returns {Promise<string[]>} */
    async recoverySnapshots() {
      return invoke('local_query', { query: { kind: 'recovery_snapshots' } });
    },
    /** @param {string} snapshotId */
    async recover(snapshotId) {
      await invoke('local_query', { query: { kind: 'recover', snapshot_id: snapshotId } });
    },
    /** @param {Snapshot} snapshot */
    async recoverImport(snapshot) {
      await invoke('local_query', { query: { kind: 'recover_import', snapshot } });
    },
    /** @param {string} snapshotId */
    async restoreSnapshot(snapshotId) {
      await replaceLibrary('local_query', { query: { kind: 'restore', snapshot_id: snapshotId, expected_revision: revision, expected_generation: generation, operation_id: `restore-${globalThis.crypto.randomUUID()}` } });
    },
    async migrate() {
      const raw = localStorage.getItem(KEY);
      if (raw === null) { throw new Error('没有可迁移的旧数据。'); }
      const parsed = JSON.parse(raw);
      const snapshot = { schemaVersion: 1, activeBankId: '', wrongBook: {}, favorites: {}, records: [], settings: {}, crossPlatformMeta: {}, ...parsed };
      const config = scope.ShirohaBrowserCredentials.readDav();
      if (config) { snapshot.serviceConfigurations = { webdav: config }; }
      await invoke('local_migrate', { snapshot });
    },
    async reset() {
      /** @type {Snapshot} */ const snapshot = { schemaVersion: 1, banks: [], activeBankId: '', wrongBook: {}, favorites: {}, records: [], settings: {}, crossPlatformMeta: {} };
      await storage.replaceSnapshot(snapshot);
    },
    /** @param {Snapshot} snapshot */
    async replaceSnapshot(snapshot) {
      await replaceLibrary('local_replace', { snapshot, expectedRevision: revision, expectedGeneration: generation, operationId: `replace-${globalThis.crypto.randomUUID()}` });
      baseline = structuredClone(snapshot);loadedQuestions.clear();loadedRecords.clear();
      for (const bank of snapshot.banks) { for (const q of bank.questions) { loadedQuestions.add(questionKey(bank.id, q.id)); } }
      for (const record of snapshot.records) { loadedRecords.add(record.id); }
    },
  };
  /** @param {Record<string,unknown>} request */
  async function file(request) {
    return invoke('local_file', { request });
  }
  /** @param {string} name @param {Blob} blob */
  async function download(name, blob) {
    const grant = await file({ kind: 'choose_export', name, size_bytes: blob.size, locale: scope.ShirohaI18n?.locale() });
    if (!grant) { throw new Error(scope.ShirohaI18n?.text('native.saveCanceled') ?? '已取消保存。'); }
    try {
      for (let offset = 0; offset < blob.size; offset += 262144) {
        const bytes = new Uint8Array(await blob.slice(offset, offset + 262144).arrayBuffer());
        await file({ kind: 'append', token: grant.token, offset, bytes: Array.from(bytes) });
      }
      await file({ kind: 'finish', token: grant.token, size: blob.size });
      return grant.name;
    } finally { await file({ kind: 'release', token: grant.token }); }
  }
  /** 在调用方获得文件前释放本页临时授权，否则原生恢复屏障会认为仍在读取文件。 */
  async function chooseMigrationFile() {
    if (selecting) { return null; }
    selecting = true;
    try {
      const grant = await file({ kind: 'choose_import', locale: scope.ShirohaI18n?.locale() });
      if (!grant) { return null; }
      try {
        const parts = [];
        for (let offset = 0; offset < grant.sizeBytes;) {
          const bytes = new Uint8Array(await file({ kind: 'read', token: grant.token, offset }));
          if (!bytes.length) { throw new Error(scope.ShirohaI18n?.text('native.fileIncomplete') ?? '文件读取未完成。'); }
          parts.push(bytes); offset += bytes.length;
        }
        return new File(parts, grant.name);
      } finally { await file({ kind: 'release', token: grant.token }); }
    } finally { selecting = false; }
  }
  /** @param {HTMLInputElement} input */
  async function chooseImport(input) {
    try {
      const selected = await chooseMigrationFile();
      if (!selected) { return; }
      const transfer = new DataTransfer();
      transfer.items.add(selected); input.files = transfer.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
    } catch (error) {
      const status = document.getElementById('platform-status');
      if (status) { status.hidden = false; status.textContent = error instanceof Error ? error.message : '文件读取失败。'; }
    }
  }
  if (typeof document !== 'undefined') {
    document.addEventListener('click', (event) => {
      if (event.target instanceof HTMLInputElement && event.target.type === 'file') {
        event.preventDefault(); void chooseImport(event.target);
      }
    }, true);
  }
  /** @typedef {{endpoint:string,username?:string,remoteDir?:string,rememberKey?:boolean,rememberPassword?:boolean,apiKey?:string}} ServiceConfig */
  const MARKER = '[已保存的凭据]';
  // 这里只缓存非敏感状态；秘密只在用户输入的单次 IPC 参数中出现，不保存页面副本。
  const credentialStates = new Map();
  const staged = new Map();
  const requestContexts = new WeakMap();
  let networkGeneration = 0;
  /** @type {Record<string,unknown>|null} */ let davConfig = null;
  /** @param {'ai'|'webdav'} service @param {ServiceConfig} config */
  function nativeConfig(service, config) {
    return { service, endpoint: config.endpoint, username: config.username || '', remoteDir: service === 'webdav' ? config.remoteDir || 'ShirohaQuiz/Web' : '' };
  }
  /** @param {'ai'|'webdav'} service @param {ServiceConfig} config */
  function binding(service, config) {
    return JSON.stringify(nativeConfig(service, config));
  }
  /** @param {Record<string,unknown>} request */
  async function credential(request) {
    return invoke('service_credential', { request });
  }
  /** @param {'ai'|'webdav'} service @param {ServiceConfig} config */
  async function refreshCredential(service, config) {
    if (!config.endpoint) { return; }
    const result = await credential({ kind: 'status', config: nativeConfig(service, config) });
    credentialStates.set(binding(service, config), result.state);
  }
  /** @param {'ai'|'webdav'} service @param {ServiceConfig} config @param {string} secret @param {Record<string,unknown>} request @param {AbortSignal} [signal] */
  async function requestService(service, config, secret, request, signal) {
    if (!requestContexts.has(config)) { requestContexts.set(config, networkGeneration); }
    if (requestContexts.get(config) !== networkGeneration) { throw new Error('服务配置或任务已改变，请重新发起操作。'); }
    const generation = networkGeneration;
    if (signal?.aborted) { throw Object.assign(new Error('请求已取消。'), { name: 'AbortError', code: 'cancelled' }); }
    const requestId = globalThis.crypto.randomUUID();
    const abort = () => {
      void credential({ kind: 'cancel', request_id: requestId }).catch(() => {});
    };
    signal?.addEventListener('abort', abort, { once: true });
    try {
      const response = await invoke('service_request', { requestId, config: nativeConfig(service, config), secret: secret === MARKER ? null : secret, request });
      if (signal?.aborted || generation !== networkGeneration) { throw Object.assign(new Error('请求已取消。'), { name: 'AbortError', code: 'cancelled' }); }
      return new globalThis.Response([204, 205, 304].includes(response.status) ? null : response.body, { status: response.status, headers: { 'Content-Type': 'application/json' } });
    } finally { signal?.removeEventListener('abort', abort); }
  }
  const network = {
    async cancelAll() {
      networkGeneration += 1; await credential({ kind: 'cancel_all' });
    },
    /** @param {ServiceConfig} config @param {unknown} payload @param {AbortSignal} [signal] */
    ai(config, payload, signal) {
      return requestService('ai', config, config.apiKey || '', { kind: 'ai', payload }, signal);
    },
    /** @param {ServiceConfig} config @param {string} password @param {string} path @param {Parameters<import('../../web/platform/runtime').BrowserNetwork['webdav']>[3]} [options] */
    async webdav(config, password, path, options = {}) {
      const directory = config.remoteDir || 'ShirohaQuiz/Web';
      const method = (options.method || 'GET').toUpperCase();
      /** @type {Record<string,unknown>} */ let operation;
      // eslint-disable-next-line prefer-template -- 外部值可能是对象，保留 + 的默认转换；输入类型受约束后移除此例外。
      if (method === 'PROPFIND' && !path) { operation = { kind: 'probe' }; } else if (method === 'PROPFIND' && path === directory) { operation = { kind: 'list' }; } else if (method === 'MKCOL' && (path === directory || directory.startsWith(path + '/'))) { operation = { kind: 'ensure_directory', depth: path.split('/').length }; } else if (['GET', 'PUT'].includes(method) && path.startsWith(directory + '/') && !path.slice(directory.length + 1).includes('/')) {
        const name = path.slice(directory.length + 1);
        if (method === 'GET') { operation = { kind: 'download', name }; } else {
          const body = typeof options.body === 'string' ? options.body : await new globalThis.Response(options.body).text();
          operation = { kind: 'upload', name, body };
        }
      } else { throw new Error('不允许的 WebDAV 操作或目录。'); }
      const response = await requestService('webdav', config, password, { kind: 'webdav', operation }, options.signal);
      if (!(options.acceptStatuses || [200, 201, 204, 207]).includes(response.status)) { throw Object.assign(new Error(`WebDAV 返回 HTTP ${response.status}。`), { code: 'http', status: response.status, method }); }
      return response;
    },
  };
  const credentials = {
    ...network,
    native: true,
    /** @param {ServiceConfig} ai @param {Record<string,unknown>} [configurations] */
    async initialize(ai, configurations) {
      davConfig = configurations?.webdav && typeof configurations.webdav === 'object' ? /** @type {Record<string,unknown>} */ (configurations.webdav) : null;
      credentialStates.clear();
      try {
        await credential({ kind: 'reconcile' });
        await refreshCredential('ai', ai);
        if (davConfig) { await refreshCredential('webdav', /** @type {ServiceConfig} */ (davConfig)); }
      } catch { credentialStates.clear(); }
    },
    async migrateLegacy() {
      const raw = localStorage.getItem(KEY);
      if (!raw) { return; }
      const legacy = JSON.parse(raw);
      const legacyDav = scope.ShirohaBrowserCredentials.readDav();
      /** @type {Array<{service:'ai'|'webdav',config:ServiceConfig,local:string,session:string,remember:boolean}>} */
      const sources = [
        { service: 'ai', config: legacy.settings?.aiImportV99 || { endpoint: '' }, local: 'shiroha_ai_key_local_v99', session: 'shiroha_ai_key_session_v99', remember: !!legacy.settings?.aiImportV99?.rememberKey },
        { service: 'webdav', config: /** @type {ServiceConfig} */ (legacyDav || { endpoint: '' }), local: 'shiroha_webdav_password_local_v378', session: 'shiroha_webdav_password_session_v378', remember: !!legacyDav?.rememberPassword },
      ];
      for (const source of sources) {
        const store = source.remember ? localStorage : sessionStorage;
        const key = source.remember ? source.local : source.session;
        const secret = store.getItem(key);
        if (!secret || !source.config.endpoint) { continue; }
        const result = await credential({ kind: 'migrate', config: nativeConfig(source.service, source.config), secret, remember: source.remember });
        // 只清理已成功迁移且尚未被用户替换的同一个旧值；清理失败保留来源供重试。
        if (result.allowCleanup && store.getItem(key) === secret) { store.removeItem(key); }
        await refreshCredential(source.service, source.config);
      }
    },
    /** @param {'ai'|'webdav'} service @param {ServiceConfig} config */
    status(service, config) {
      return ['remembered', 'session'].includes(credentialStates.get(binding(service, config))) ? MARKER : '';
    },
    /** @param {'ai'|'webdav'} service @param {ServiceConfig} config @param {string} secret @param {boolean} remember */
    async set(service, config, secret, remember) {
      networkGeneration += 1;
      let input;
      if (secret === MARKER) {
        input = { kind: 'keep' };
      } else if (secret) {
        input = { kind: 'replace', value: secret };
      } else {
        input = { kind: 'clear' };
      }
      const result = await credential({ kind: 'stage', config: nativeConfig(service, config), input, remember });
      const undo = async () => {
        await credential({ kind: 'rollback', id: result.id }); staged.delete(undo);
      };
      staged.set(undo, { id: result.id, service, config });
      return undo;
    },
    /** @param {()=>void|Promise<void>} undo */
    operationId(undo) {
      const pending = staged.get(undo); return pending ? `credential-${pending.id}` : undefined;
    },
    /** @param {()=>void|Promise<void>} undo */
    async finalize(undo) {
      const pending = staged.get(undo); if (!pending) { return; }
      await credential({ kind: 'commit', id: pending.id });
      await refreshCredential(pending.service, pending.config); staged.delete(undo);
    },
    /** @param {ServiceConfig} _config @param {string} text */
    redact(_config, text) {
      return text;
    },
    /** @param {[Storage,string][]} _entries */
    checkpoint(_entries) {
      return () => {};
    },
    readDav() {
      return davConfig;
    },
    /** @param {ServiceConfig} config @param {string} password @param {boolean} storePassword */
    async saveDav(config, password, storePassword) {
      if (!storePassword) { return; }
      const undo = await credentials.set('webdav', config, password, !!config.rememberPassword);
      return undo;
    },
    async clearDav() {
      if (!davConfig) { return; }
      return credentials.set('webdav', /** @type {ServiceConfig} */ (davConfig), '', false);
    },
    /** @param {Record<string,unknown>|null} config */
    updateDav(config) {
      davConfig = config;
    },
    async reset() {
      networkGeneration += 1; await credential({ kind: 'invalidate' }); credentialStates.clear(); davConfig = null;
      await scope.ShirohaPlatform?.harness?.initialize({ restored: true });
    },
  };
  scope.ShirohaPlatform = {
    ...scope.ShirohaBrowser,
    allowOcrCdn: false,
    storage,
    saves: scope.ShirohaSaveQueue.create(storage),
    files: { ...scope.ShirohaBrowser.files, chooseMigrationFile },
    download,
    network,
    credentials,
  };
})();
