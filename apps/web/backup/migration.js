// 在一次用户确认中绑定文件内容、目标修订和操作回执，不从页面摘要重建题库。
(() => {
  'use strict';

  const MAX_FILE_BYTES = 256 * 1024 * 1024;

  function requireVersion(actual, expected) {
    if (actual.generation !== expected.generation || actual.revision !== expected.revision) {
      throw Object.assign(new Error('本机数据已变化，请重新预览。'), { code: 'revision_conflict' });
    }
  }

  function requireSize(size) {
    if (size > MAX_FILE_BYTES) {
      throw new Error('完整 JSON 超出桌面文件的 256 MiB 上限。');
    }
  }

  async function sha256(bytes) {
    const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
    return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  }

  // 迁移流程从桌面适配层获取持久化和独占写入能力，备份校验继续使用共享数据模块。
  function create({
    platform,
    data,
    buildFullBackup,
    merge,
    exclusive,
    refresh,
    confirm,
  }) {
    const { storage, saves } = platform;

    // 用户可能在预览之后继续学习。主机还会在真正写入时原子地复验目标修订。
    async function readCurrent() {
      await saves.idle();
      if (saves.status().state !== 'saved') {
        throw new Error('本机还有未成功的保存，请处理后重试。');
      }

      const current = await storage.readMigrationSnapshot();
      if (!current.snapshot) {
        throw new Error('本机题库尚未初始化。');
      }

      return current;
    }

    async function prepareExport() {
      const { snapshot, generation, revision } = await readCurrent();
      return { snapshot, generation, revision, counts: data.summary(snapshot) };
    }

    // 保存前复核来源修订和导出内容，防止用户拿走过时或无法回读的迁移文件。
    async function saveExport(prepared, guard = () => true) {
      requireOpen(guard);
      requireVersion(await storage.latestVersion(), prepared);
      const payload = data.createBackup(prepared.snapshot, buildFullBackup);
      const verified = data.readBackup(payload);
      data.assertEquivalent(prepared.snapshot, verified);
      await data.verifyImages(verified);
      const blob = new globalThis.Blob([JSON.stringify(payload)], { type: 'application/json;charset=utf-8' });
      requireSize(blob.size);
      const hash = await sha256(await blob.arrayBuffer());
      const { exportedAt } = payload;
      const suggestedName = `shiroha-quiz-all-data-${exportedAt.slice(0, 10)}.json`;
      requireOpen(guard);
      const actualName = await platform.download(suggestedName, blob);
      return { name: actualName || suggestedName, size: blob.size, sha256: hash, exportedAt };
    }

    // 预览先验证文件，再记录本机修订，供确认写入时拒绝基线已经变化的操作。
    async function preview(file) {
      requireSize(file.size);
      const bytes = await file.arrayBuffer();
      const prefix = new Uint8Array(bytes, 0, Math.min(2, bytes.byteLength));
      if (prefix[0] === 0x50 && prefix[1] === 0x4b) {
        throw new Error('旧 ZIP 仅含可交换数据。请在「备份与恢复」导入，或从旧电脑重新导出完整 JSON。');
      }

      let payload;
      try {
        payload = JSON.parse(new globalThis.TextDecoder('utf-8', { fatal: true }).decode(bytes));
      } catch {
        throw new Error('无法读取完整 JSON，请重新选择从旧电脑导出的文件。');
      }

      const incoming = data.readBackup(payload);
      await data.verifyImages(incoming);
      const hash = await sha256(bytes);
      const target = await readCurrent();
      return {
        name: file.name,
        size: file.size,
        sha256: hash,
        exportedAt: payload.exportedAt,
        counts: data.summary(incoming),
        currentCounts: data.summary(target.snapshot),
        incoming,
        target,
      };
    }

    function requireOpen(guard) {
      if (!guard()) {
        throw new Error('当前迁移预览已关闭，请重新选择文件。');
      }
    }

    // 某些旧文件保存了零个题库但没有“停用默认题库”。仅在本机记录用户确认的空库，
    // 让冷启动保留这个选择；再次导出时仍由白名单保留来源设置。
    function replacement(snapshot) {
      if (snapshot.banks.length || snapshot.settings.suppressDefaultBank) {
        return snapshot;
      }

      return { ...snapshot, settings: { ...snapshot.settings, preserveMigratedEmptyLibrary: true } };
    }

    // 收到持久回执以后，即使重新读取或服务初始化失败，也不能让界面把它当作未写入重试。
    async function verifyCommit(receipt, candidate, replaced) {
      let failure;
      try {
        const stored = await readCurrent();
        requireVersion(stored, receipt);
        data.assertEquivalent(candidate, stored.snapshot);
      } catch (cause) {
        failure = cause;
      }

      try {
        await refresh(replaced);
      } catch (cause) {
        storage.blockMigrationWrites?.();
        failure ??= cause;
      }

      if (failure) {
        throw Object.assign(new Error(`数据已写入，复核或页面刷新失败：${failure.message}`, { cause: failure }), {
          committed: true, receipt, checkpointId: receipt.checkpointId,
        });
      }
    }

    // 只按预览基线执行已确认的恢复方式，写入成功后用回执复核持久化结果。
    async function apply(prepared, mode, guard = () => true) {
      if (!['overwrite', 'merge'].includes(mode)) {
        throw new Error('请选择恢复方式。');
      }

      return exclusive(/* 持有独占权后再次核对页面状态和本机修订，避免覆盖并发写入。 */ async () => {
        requireOpen(guard);
        const { incoming, target } = prepared;
        requireVersion(await storage.latestVersion(), target);
        const replaced = mode === 'overwrite';
        const candidate = replaced ? incoming : data.mergeSnapshot(target.snapshot, incoming, merge);
        const operation = `migration-${globalThis.crypto.randomUUID()}`;
        requireOpen(guard);
        const { generation, revision } = target;
        const expected = { generation, revision };
        const receipt = replaced
          ? await storage.replaceMigrationSnapshot(replacement(candidate), expected, operation)
          : await storage.commitMigrationMerge(target.snapshot, candidate, expected, operation);
        await verifyCommit(receipt, candidate, replaced);
        return receipt;
      });
    }

    // 回退使用本轮的恢复点，仅接受原回执对应的本机修订，避免抹掉之后的学习数据。
    async function rollback(receipt, guard = () => true) {
      return exclusive(/* 等待独占权期间本机可能已修改，检查时须使用最新修订。 */ async () => {
        requireOpen(guard);
        const latest = await storage.latestVersion();
        requireVersion(latest, receipt);
        requireOpen(guard);
        const restored = await storage.restoreMigrationCheckpoint(receipt.checkpointId, latest, `rollback-${globalThis.crypto.randomUUID()}`);
        try {
          await refresh(true);
        } catch (cause) {
          storage.blockMigrationWrites?.();
          throw Object.assign(new Error('已恢复迁移前的数据，请重开窗口以刷新。', { cause }), { committed: true, receipt: restored });
        }

        return restored;
      });
    }

    return Object.freeze({
      prepareExport,
      saveExport,
      preview,
      apply,
      rollback,
      confirm,
      chooseFile: () => platform.files.chooseMigrationFile(),
    });
  }

  globalThis.ShirohaMigration = Object.freeze({ create });
})();
