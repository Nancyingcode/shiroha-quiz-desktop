// 换机只采纳可离线恢复的已提交业务数据，保留原题、历史记录及合法扩展。
(() => {
  'use strict';

  const FULL_KIND = 'shiroha_quiz_web_full_backup';
  const MAX_IMAGE_BYTES = 32 * 1024 * 1024;
  const MAX_SNAPSHOT_BYTES = 256 * 1024 * 1024;
  const MAX_ID_BYTES = 1024;
  const learningFields = ['wrongBook', 'favorites', 'records', 'settings'];
  const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

  // SQLite 可能改变对象字段的排列。数组的顺序则是题序、复盘和作答的一部分。
  function equal(left, right) {
    if (left === right) {
      return true;
    }

    if (!left || !right || typeof left !== 'object' || typeof right !== 'object'
      || Array.isArray(left) !== Array.isArray(right)) {
      return false;
    }

    const keys = Object.keys(left);
    return keys.length === Object.keys(right).length
      && keys.every((key) => Object.hasOwn(right, key) && equal(left[key], right[key]));
  }

  // 平台绑定和本机 UI 设置不属于可携带状态。只将经过白名单的设置交给普通备份生成器。
  function portable(state) {
    if (!isObject(state) || !isObject(state.settings)) {
      throw new Error('尚未读到完整的本机学习数据。');
    }

    const {
      schemaVersion,
      banks,
      activeBankId,
      wrongBook,
      favorites,
      records,
      crossPlatformMeta,
    } = state;
    const settings = globalThis.ShirohaBackupExport.exportSettingsV1(state.settings);
    return { schemaVersion, banks, activeBankId, wrongBook, favorites, records, settings, crossPlatformMeta };
  }

  // 对象键用于错题、收藏及合并时的身份映射。拒绝不能由两端原样处理的标识。
  function validId(id) {
    return typeof id === 'string' && !!id.trim() && !['__proto__', 'prototype', 'constructor'].includes(id)
      && id.length <= MAX_ID_BYTES && (id.length <= MAX_ID_BYTES / 4 || new TextEncoder().encode(id).length <= MAX_ID_BYTES);
  }

  // 迁移校验统一检查各集合的身份，避免重复或非法 ID 在后续映射中覆盖数据。
  function checkUnique(items, getId, label) {
    if (!Array.isArray(items)) {
      throw new Error(`${label}的数据格式不完整。`);
    }

    const ids = new Set();
    for (const item of items) {
      const id = getId(item);
      if (!validId(id) || ids.has(id)) {
        throw new Error(`${label}含缺失、重复或不可用的 ID。`);
      }

      ids.add(id);
    }
  }

  // 导入训练记录前核对复盘引用，详情和独立快照都必须能还原对应试题。
  function checkReview(record, index) {
    const { review, details, reviewSummary } = record;
    if ((details != null && (!Array.isArray(details) || details.some((item) => !isObject(item))))
      || (reviewSummary != null && reviewSummary.version !== 1)) {
      throw new Error('训练记录的明细格式或复盘版本不受支持。');
    }

    if (review == null) {
      return;
    }

    if (review?.version !== 1 || !Array.isArray(review.items)) {
      throw new Error('训练记录的复盘版本不受支持。');
    }

    for (const item of review.items) {
      const detail = details?.[item?.detailIndex];
      const questionId = item?.questionId;
      const validDetail = Number.isInteger(item?.detailIndex) && detail && detail.questionId === questionId
        && (!item.sourceBankId || !detail.sourceBankId || item.sourceBankId === detail.sourceBankId);
      const validStandalone = item?.detailIndex === undefined && isObject(item?.question)
        && item.question.id === questionId;
      if (!validId(questionId) || (!validDetail && !validStandalone)) {
        throw new Error(`第 ${index + 1} 条训练记录含无法还原的逐题复盘引用。`);
      }
    }
  }

  // 旧 Web 可保存带鉴权参数的自定义地址。桌面只接受独立凭据，迁移时不得复制或回显这些地址。
  function checkAiConfig(config) {
    if (config === undefined) {
      return;
    }

    if (!isObject(config) || ['provider', 'endpoint', 'model'].some((key) => config[key] !== undefined && typeof config[key] !== 'string')
      || (config.rememberKey !== undefined && typeof config.rememberKey !== 'boolean')
      || (config.timeoutSeconds !== undefined && !Number.isFinite(config.timeoutSeconds))) {
      throw new Error('AI 配置字段格式不受支持，请检查来源电脑的 AI 设置。');
    }

    if (!config.endpoint) {
      return;
    }

    let url;
    try {
      url = new URL(config.endpoint);
    } catch {
      throw new Error('AI 接口地址无效，请检查来源电脑的 AI 设置。');
    }

    // 原始地址中的查询或片段分隔符即使没有内容，也不能随迁移传给目标电脑。
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || /[?#]/.test(config.endpoint)) {
      throw new Error('请在来源电脑使用不含登录信息、查询参数或片段的 HTTP 或 HTTPS 接口地址，再生成迁移文件。');
    }
  }

  // 通用备份结构通过后再校验换机所需的身份、设置和引用，导出和恢复共用这条边界。
  function validateSnapshot(snapshot) {
    checkAiConfig(snapshot.settings?.aiImportV99);
    const check = globalThis.ShirohaPlatformValidation.validateBackup({ ...snapshot, kind: FULL_KIND });
    if (!check.ok) {
      throw new Error('迁移数据的结构、版本、图片路径或敏感字段校验未通过。');
    }

    if (!isObject(snapshot.crossPlatformMeta) || !isObject(snapshot.wrongBook) || !isObject(snapshot.favorites)
      || !isObject(snapshot.settings) || typeof snapshot.activeBankId !== 'string'
      || (snapshot.activeBankId && !snapshot.banks.some((bank) => bank.id === snapshot.activeBankId))) {
      throw new Error('设置、学习数据或选中的题库不完整。');
    }

    const metadata = snapshot.crossPlatformMeta.favoriteQuestions;
    if (metadata !== undefined && (!isObject(metadata) || Object.values(metadata).some((byId) => (
      !isObject(byId) || Object.values(byId).some((entry) => !isObject(entry))
    )))) {
      throw new Error('收藏快照格式不完整。');
    }

    checkUnique(snapshot.banks, (bank) => bank.id, '题库');

    for (const [index, bank] of snapshot.banks.entries()) {
      checkUnique(bank.questions, (question) => question.id, `第 ${index + 1} 个题库`);

      for (const question of bank.questions) {
        if (!globalThis.ShirohaQuizCore.normalizeWebQuestionType(question.type)) {
          throw new Error(`第 ${index + 1} 个题库含不支持的题型。`);
        }
      }
    }

    checkUnique(snapshot.records, (record) => record?.id, '训练记录');

    snapshot.records.forEach(checkReview);
    for (const entries of Object.values(snapshot.wrongBook)) {
      checkUnique(entries, (entry) => (typeof entry === 'string' ? entry : entry?.id), '错题本');
    }

    for (const entries of Object.values(snapshot.favorites)) {
      checkUnique(entries, (entry) => entry, '收藏夹');
    }
  }

  // 标签和数组索引用于指出坏图所在位置，避免报错时输出用户题干或图片数据。
  function imageMap(snapshot) {
    const images = new Map();
    // 提取正文中支持的内嵌位图和 Base64 内容，供大小校验与按内容去重。
    const inline = /data:image\/(png|jpe?g|gif|webp|bmp);base64,([A-Za-z0-9+/=]+)/gi;
    // 匹配完整的位图数据 URL，用于校验 Markdown 链接与附件字段，而不是只认前缀。
    const imageSource = /^data:image\/(?:png|jpe?g|gif|webp|bmp);base64,[A-Za-z0-9+/]+={0,2}$/i;
    // 取出可解析的 Markdown 插图地址，确认题干里的图片不依赖来源电脑。
    const markdown = /!\[[^\]\n]{0,120}\]\(([^()\n]*)\)/g;

    // 遍历快照各字段时，错误只带字段类型和位置，避免回显原题和媒体内容。
    function visit(value, location) {
      if (typeof value === 'string') {
        if (value.includes('shiroha-media:')) {
          throw new Error(`${location} 含尚未展开的本机图片。`);
        }

        for (const match of value.matchAll(markdown)) {
          if (!imageSource.test(match[1])) {
            throw new Error(`${location} 引用无法随文件迁移的图片。`);
          }
        }

        let occurrences = 0;
        for (const match of value.matchAll(inline)) {
          occurrences += 1;
          const [, mime, body] = match;
          if (body.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4 || body.length % 4 !== 0
            || !imageSource.test(match[0])) {
            throw new Error(`${location} 的图片超限或编码损坏。`);
          }

          const normalizedMime = mime.toLowerCase() === 'jpg' ? 'jpeg' : mime.toLowerCase();
          const known = images.get(body);
          if (known && known.mime !== normalizedMime) {
            throw new Error(`${location} 的图片格式与相同内容的其他引用不一致。`);
          }

          if (!known) {
            images.set(body, { mime: normalizedMime, location });
          }
        }

        // 分别统计全部图片前缀与有效编码，发现前一轮匹配跳过的损坏或不支持格式。
        if (occurrences !== (value.match(/data:image\//gi) || []).length) {
          throw new Error(`${location} 含不支持或损坏的内嵌图片。`);
        }

        return;
      }

      if (!value || typeof value !== 'object') {
        return;
      }

      if (Object.hasOwn(value, 'images')) {
        if (!Array.isArray(value.images) || value.images.some(/* 附件的多个历史地址字段必须表示同一份内嵌数据。 */ (image) => {
          if (!isObject(image)) {
            return true;
          }

          const sources = [image.dataUrl, image.dataUri, image.src, image.localPath].filter((source) => source != null && source !== '');
          return !sources.length || sources.some((source) => !imageSource.test(source) || source !== sources[0]);
        })) {
          throw new Error(`${location} 的图片附件缺少有效内容。`);
        }
      }

      for (const [index, child] of Object.values(value).entries()) {
        visit(child, Array.isArray(value) ? `${location}[${index + 1}]` : location);
      }
    }

    for (const [key, label] of Object.entries({
      banks: '题库',
      records: '训练记录',
      wrongBook: '错题本',
      favorites: '收藏夹',
      crossPlatformMeta: '收藏元数据',
      settings: '设置',
      activeBankId: '选中的题库',
    })) {
      visit(snapshot[key], label);
    }

    return images;
  }

  // 浏览器解码器检查完整图片；按内容顺序解码并及时释放位图，避免同时展开整库媒体。
  async function decodeImage(blob) {
    const bitmap = await globalThis.createImageBitmap(blob);
    bitmap.close();
  }

  // WebView2 会按字节嗅探部分图片，原生存储还会核对声明的 MIME 与文件头。
  function matchesImageType(binary, mime) {
    switch (mime) {
      case 'png': return binary.startsWith('\x89PNG\r\n\x1a\n');
      case 'jpeg': return binary.startsWith('\xff\xd8\xff');
      case 'gif': return binary.startsWith('GIF87a') || binary.startsWith('GIF89a');
      case 'webp': return binary.startsWith('RIFF') && binary.slice(8, 12) === 'WEBP';
      case 'bmp': return binary.startsWith('BM');
      default: return false;
    }
  }

  // 预览和导出都要在写入前验证位图字节，结构合法的 Base64 仍可能无法解码。
  async function verifyImages(snapshot, decode = decodeImage) {
    const images = imageMap(portable(snapshot));
    for (const [body, { mime, location }] of images) {
      try {
        const binary = globalThis.atob(body);
        if (binary.length > MAX_IMAGE_BYTES || !matchesImageType(binary, mime) || globalThis.btoa(binary) !== body) {
          throw new Error('无效的位图编码');
        }

        const bytes = new Uint8Array(binary.length);
        for (let index = 0; index < bytes.length; index += 1) {
          bytes[index] = binary.charCodeAt(index);
        }

        await decode(new Blob([bytes], { type: `image/${mime}` }));
      } catch {
        throw new Error(`${location} 的图片未能解码，请检查来源文件。`);
      }
    }
  }

  // 旧导出器为题干内图片留下独占一行的名称及有序 ID，可用它们找回插图在题干中的位置。
  function legacyStem(question) {
    let text = question.question;
    if (!Array.isArray(question.images) || !question.images.length) {
      return text;
    }

    const { safeImageIdV83, markdownImageRegexV83 } = globalThis.ShirohaRichContent;
    const present = new Set(Array.from(text.matchAll(markdownImageRegexV83()), (match) => match[2]));
    const replaced = new Set();
    for (const [index, image] of question.images.entries()) {
      const source = image?.dataUrl || image?.dataUri || image?.src || image?.localPath;
      if (typeof source !== 'string' || !source) {
        throw new Error('历史题目的图片缺少内容。');
      }

      const name = String(image.sourceName || image.name || image.alt || (`题目图片${index + 1}`));
      const inlineId = safeImageIdV83('web', question.id, index + 1);
      // 历史内嵌图的占位名不含位图扩展名，去除末尾扩展名后才能匹配原位置。
      const label = image.id === inlineId ? name.replace(/\.(?:png|jpe?g|gif|webp|bmp)$/i, '') : name;
      // 处理会闭合标签或换行的字符，避免恢复后的图片说明破坏 Markdown 结构。
      const markdown = `![${label.replace(/[\]\r\n]/g, '').slice(0, 120)}](${source})`;
      const marker = `\n【${label}】\n`;
      const padded = `\n${text}\n`;
      if (image.id === inlineId && padded.includes(marker)) {
        text = padded.replace(marker, () => `\n${markdown}\n`).slice(1, -1);

        replaced.add(`【${label}】`);
      } else if (!present.has(source)) {
        text = text ? `${text}\n${markdown}` : markdown;
      }

      present.add(source);
    }

    if (replaced.size && text.split('\n').some((line) => replaced.has(line))) {
      throw new Error('历史题干的同名占位无法确定图片位置，请从来源电脑重新生成迁移文件。');
    }

    return text;
  }

  // 旧完整备份使用跨端题型枚举和分离的题干附件，只补回本端显示需要的两项。
  function legacyBanks(banks) {
    return banks.map(/* 逐库保留原字段，同库的题目在各自的历史上下文中还原。 */ (bank) => ({
      ...bank,
      questions: bank.questions.map(/* 逐题核对历史题型，并把分离的附件放回题干。 */ (question) => {
        const type = globalThis.ShirohaQuizCore.normalizeWebQuestionType(question.type);
        if (!type) {
          throw new Error('历史题库的题型不受支持。');
        }

        return { ...question, type, question: legacyStem(question) };
      }),
    }));
  }

  // 校验新文件中的原库与标准交换库互相对应，旧应用仍可按原格式读取标准表示。
  function restoredBanks(payload) {
    if (!Object.hasOwn(payload.webState || {}, 'banks')) {
      return legacyBanks(payload.banks);
    }

    const original = payload.webState.banks;
    if (!Array.isArray(original) || original.length !== payload.banks.length) {
      throw new Error('原始题库与交换题库数量不一致。');
    }

    const { serializeBankForCrossExportV53 } = globalThis.ShirohaBackupExport;
    const { normalizeGroupName } = globalThis.ShirohaBankMetadata;
    for (const [index, bank] of original.entries()) {
      if (!equal(serializeBankForCrossExportV53(bank, normalizeGroupName), payload.banks[index])) {
        throw new Error('原始题库与交换题库内容不一致。');
      }
    }

    return original;
  }

  // 早期完整备份只在跨端收藏列表中保存来源题快照，不能因原题已删除而丢弃。
  function favoriteMeta(payload, web) {
    if (Object.hasOwn(web, 'crossPlatformMeta')) {
      return web.crossPlatformMeta;
    }

    if (Object.hasOwn(payload, 'crossPlatformMeta')) {
      return payload.crossPlatformMeta;
    }

    const favoriteQuestions = {};
    for (const entry of payload.crossPlatform?.favoriteQuestions || []) {
      const bankId = entry?.bankId;
      const questionId = entry?.question?.id;
      if (!validId(bankId) || !validId(questionId)) {
        throw new Error('历史收藏快照缺少来源标识。');
      }

      if (!Object.hasOwn(favoriteQuestions, bankId)) {
        favoriteQuestions[bankId] = {};
      }

      if (Object.hasOwn(favoriteQuestions[bankId], questionId)) {
        throw new Error('历史收藏快照的标识重复。');
      }

      const metadata = { ...entry };
      delete metadata.bankId;
      delete metadata.bankName;
      favoriteQuestions[bankId][questionId] = metadata;
    }

    return { favoriteQuestions };
  }

  // 换机预览和导出复核只接收完整 JSON，两份学习数据表示一致后才重建快照。
  function readBackup(payload) {
    if (payload?.kind !== FULL_KIND) {
      throw new Error('换机需要 Web 完整备份 JSON。旧 ZIP 和单题库文件请使用普通导入。');
    }

    if ((payload.version !== undefined && payload.version !== 3)
      || (payload.exportType !== undefined && payload.exportType !== 'all_data')) {
      throw new Error('不支持此迁移备份的版本或数据范围。');
    }

    const check = globalThis.ShirohaPlatformValidation.validateBackup(payload);
    if (!check.ok) {
      throw new Error('完整备份校验失败，请检查格式版本、题库结构和数据字段。');
    }

    const web = payload.webState || {};
    const data = {};
    for (const key of learningFields) {
      if (!Object.hasOwn(web, key) && !Object.hasOwn(payload, key)) {
        throw new Error('备份缺少完整的学习数据或设置。');
      }

      if (Object.hasOwn(web, key) && Object.hasOwn(payload, key) && !equal(web[key], payload[key])) {
        throw new Error('备份中的两份学习数据不一致。');
      }

      data[key] = Object.hasOwn(web, key) ? web[key] : payload[key];
    }

    const snapshot = {
      schemaVersion: payload.schemaVersion,
      banks: restoredBanks(payload),
      activeBankId: payload.activeBankId,
      ...data,
      crossPlatformMeta: favoriteMeta(payload, web),
    };
    validateSnapshot(snapshot);
    if (new Blob([JSON.stringify(snapshot)]).size > MAX_SNAPSHOT_BYTES) {
      throw new Error('展开后的学习数据超出桌面快照 256 MiB 的上限。');
    }

    imageMap(snapshot);
    return snapshot;
  }

  function assertEquivalent(expected, actual) {
    if (!equal(portable(expected), portable(actual))) {
      throw new Error('迁移复核未通过，题库、学习记录或设置与预期不一致。');
    }
  }

  // 删除题库后，错题、收藏和历史记录仍可保留来源身份，不能让它们误指向新加入的题库。
  function bankReferences(state) {
    const present = new Set(state.banks.map((bank) => bank.id));
    const orphans = new Set();
    function collect(id) {
      if (id && !present.has(id)) {
        orphans.add(id);
      }
    }

    for (const table of [state.wrongBook, state.favorites, state.crossPlatformMeta.favoriteQuestions || {}]) {
      Object.keys(table).forEach(collect);
    }

    for (const record of state.records) {
      collect(record.bankId);
      for (const detail of record.details || []) {
        collect(detail.sourceBankId);
      }

      for (const item of record.review?.items || []) {
        collect(item.sourceBankId);
      }
    }

    return { present, orphans };
  }

  // 按新题库身份合并学习数据表，遇到同键时拒绝覆盖目标电脑已有的学习记录。
  function mergeEntryMap(current, incoming, identities) {
    const result = { ...current };
    for (const [bankId, entries] of Object.entries(incoming)) {
      const id = identities[bankId]?.id || bankId;
      if (Object.hasOwn(result, id)) {
        throw new Error('存在来源身份冲突的学习数据，请选择整机替换或分别保留两份备份。');
      }

      result[id] = entries;
    }

    return result;
  }

  // 普通合并会修复题目并重设时间。只借用它为碰撞的库选择名称和 ID，题目保持原始形态。
  function mergedBankIdentities(target, incoming, mergeBanks) {
    const names = (bank) => ({ id: bank.id, name: bank.name, groupName: bank.groupName, questions: [] });

    const plan = { banks: target.banks.map(names), crossPlatformMeta: {}, wrongBook: {}, favorites: {}, records: [] };
    mergeBanks(plan, { banks: incoming.banks.map(names), records: [] });
    return plan.banks.slice(target.banks.length);
  }

  // 来源 ID 始终重映射；快照中已经与当前库不同的名称记录了历史更名，需要逐项保留。
  function remapHistory(record, identities, originalNames) {
    const mapped = globalThis.ShirohaBackupCore.remapBackupRecord(record, identities);
    function restoreName(original, next, idKey, nameKey) {
      if (identities[original[idKey]] && original[nameKey] !== originalNames.get(original[idKey])) {
        next[nameKey] = original[nameKey];
      }
    }

    restoreName(record, mapped, 'bankId', 'bankName');
    for (const [index, detail] of (record.details || []).entries()) {
      restoreName(detail, mapped.details[index], 'sourceBankId', 'sourceBankName');
    }

    for (const [index, item] of (record.review?.items || []).entries()) {
      restoreName(item, mapped.review.items[index], 'sourceBankId', 'sourceBankName');
    }

    if (record.details == null) {
      mapped.details = record.details;
    }

    // 旧记录可能没有名称、明细或来源字段。移除兼容映射产生的 undefined，保持可落盘的 JSON 形态。
    return JSON.parse(JSON.stringify(mapped));
  }

  // 合并模式只构建待写入快照，验证历史来源和目标身份不会串库后再交给原生写入。
  function mergeSnapshot(target, incoming, mergeBanks) {
    validateSnapshot(portable(target));
    validateSnapshot(incoming);
    const recordIds = new Set(target.records.map((record) => record.id));
    if (incoming.records.some((record) => recordIds.has(record.id))) {
      throw new Error('两边有相同 ID 的训练记录，无法安全合并。请整机替换或分别保留两份备份。');
    }

    const local = bankReferences(target);
    const imported = bankReferences(incoming);
    const allocated = mergedBankIdentities(target, incoming, mergeBanks);
    const taken = new Set([...local.present, ...local.orphans, ...imported.orphans]);
    if (allocated.some((bank) => taken.has(bank.id))
      || [...imported.orphans].some((id) => local.present.has(id) || local.orphans.has(id))) {
      throw new Error('已删除题库的历史来源与另一边关联的题库冲突，请整机替换或分别保留两份备份。');
    }

    const identities = Object.create(null);
    const banks = incoming.banks.map(/* 记录分配结果以便同步重映射题库和历史来源。 */ (bank, index) => {
      const { id, name } = allocated[index];
      if (id !== bank.id || name !== bank.name) {
        identities[bank.id] = { id, name };
      }

      return { ...bank, id, name };
    });
    const crossPlatformMeta = { ...target.crossPlatformMeta };
    for (const [key, value] of Object.entries(incoming.crossPlatformMeta)) {
      if (key === 'favoriteQuestions') {
        crossPlatformMeta[key] = mergeEntryMap(crossPlatformMeta[key] || {}, value, identities);
      } else if (!equal(value, crossPlatformMeta[key])) {
        throw new Error('备份含无法无损合并的学习扩展，请整机替换或分别保留两份备份。');
      }
    }

    const originalNames = new Map(incoming.banks.map((bank) => [bank.id, bank.name]));
    const remapped = Object.keys(identities).length
      ? incoming.records.map((record) => remapHistory(record, identities, originalNames))
      : incoming.records;
    const candidate = {
      ...target,
      banks: [...target.banks, ...banks],
      records: [...target.records, ...remapped],
      wrongBook: mergeEntryMap(target.wrongBook, incoming.wrongBook, identities),
      favorites: mergeEntryMap(target.favorites, incoming.favorites, identities),
      crossPlatformMeta,
    };
    validateSnapshot(portable(candidate));
    if (new Blob([JSON.stringify(candidate)]).size > MAX_SNAPSHOT_BYTES) {
      throw new Error('合并后的学习数据超出桌面快照 256 MiB 的上限。');
    }

    return candidate;
  }

  // 导出沿用完整备份格式，只有从生成结果回读的数据等价时才允许生成迁移文件。
  function createBackup(snapshot, buildFullBackup) {
    const state = portable(snapshot);
    validateSnapshot(state);
    imageMap(state);
    const payload = buildFullBackup(state);
    // 旧序列化会重排内嵌图片或重建富文本，仅在有差异时额外保留原题。
    let restored;
    try {
      restored = legacyBanks(payload.banks);
    } catch {
      // 旧占位格式可能无法区分原文和同名图片，此时必须保留原库，并在回读时复核交换表示。
    }

    if (!equal(state.banks, restored)) {
      payload.webState = { ...payload.webState, banks: state.banks };
    }

    assertEquivalent(state, readBackup(payload));
    return payload;
  }

  // 对比界面用相同的可携带快照口径统计两边数据，排除本机设置和平台绑定。
  function summary(snapshot) {
    const state = portable(snapshot);
    validateSnapshot(state);
    const entries = (byBank) => Object.values(byBank).reduce((total, items) => total + items.length, 0);

    return {
      banks: state.banks.length,
      questions: state.banks.reduce((total, bank) => total + bank.questions.length, 0),
      images: imageMap(state).size,
      wrong: entries(state.wrongBook),
      favorites: entries(state.favorites),
      records: state.records.length,
    };
  }

  globalThis.ShirohaMigrationData = Object.freeze({
    createBackup, readBackup, summary, assertEquivalent, verifyImages, mergeSnapshot,
  });
})();
