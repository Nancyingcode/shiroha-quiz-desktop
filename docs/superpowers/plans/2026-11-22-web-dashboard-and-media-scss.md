# 第 5 批首页仪表盘与题干图片 SCSS 实施计划

第 5 批实施者在共享工作树 `21c4/shiroha-quiz-desktop` 的 `codex/web-remaining-scss` 分支实施，沿用本地 `main` 基线 `da3d753` 及前批成果。[本批设计](../specs/2026-11-22-web-dashboard-and-media-scss.md)

1. 从基线迁移整表，在四处相同的图片适配声明位置调用同一个 mixin。SCSS 就位时通知整合负责人。
2. 使用桌面项目锁定的 Dart Sass，以 expanded、关闭 charset 和 source map 的参数分别编译 Git 基线 CSS 与新 SCSS，在内存中逐字节比较并记录 SHA-256。
3. 在 `apps/desktop/.reports/scss-remaining/dashboard-and-media.mjs` 导出双端共用探针。通过真实 UI 导入带图 DOCX，比较预览、练习、考试及回到首页后的状态。按设计采样实际存在的节点。
4. 本批独立核对 SCSS、探针语法、DOCX 测试数据和文档。整合负责人登记映射、生成产物、运行双端探针、检查原生窗口裁切并执行完整套件。

## 独立验证记录

- Dart Sass 1.108.2 编译两份源码，输出正文逐字节相同，均为 25,499 字节，SHA-256 为 `5c3238c5d932cc0cb4d0aa94a35d8878bd009c26f1ff7c28a8c918e5e7cef438`。将四处 mixin 调用原位展开并统一为 LF 后，源码与 Git 基线全文相同，保留了 25 条注释、146 条选择器规则、12 个媒体查询和 430 条声明。单表 SCSS Stylelint 通过。
- 在仓库根目录直接运行 `node apps/desktop/.reports/scss-remaining/dashboard-and-media.mjs`，使用与桌面文档回归相同的 ZIP 构造器生成并解析 3,076 字节 DOCX。恢复了 92 字题干、完整的内嵌 PNG 及单选答案 A。探针语法检查通过，已有 `document-formats.test.cjs` 的 3 项测试通过。
- 用页面替身核对调用参数和 CSS 选择器语法。按边角插图可切换的路径，Edge 有 37 个采样标签，WebView2 有 27 个；每端 71 个不同的采样选择器。桌面请求的最小宽度为 900 像素，高度均为 860 像素。
- 探针通过四张首页卡实际进入设置、导入、题库和练习。新库有 1 题；练习答错后检查错题数、今日作答数、练习次数和记录数，考试答对交卷后检查单独新增的考试记录。实页采样、图片显示、原生窗口裁切及完整套件由整合负责人执行。

## 整合验收记录

- 实页采样在 Edge 158.0.4370.33 采集 35 组样式样本，WebView2 157.0.4341.60 采集 25 组，两端哈希均为 `33ee869425b54daedc5d083e2dcde5e5715da61f91640e841da9656121042b9b`，与生成产物一致。计划里的 37 组和 27 组来自页面替身的静态预估，实页只记录实际存在且能切换到的节点，实测少 2 组属于这一口径差异。
- WebView2 在导入页按 1280×860、1200×860、900×640、1600×1000、1280×860 的顺序调整真实窗口，采集 5 帧客户区截图，`whiteRight` 全为 0，右侧无白边、无横向溢出。
- CSSOM 比对 158 个节点，`bad` 与 `changes` 都为空，结构差异与值序列化差异均为零。产物 25,614 字节含生成脚本添加的文件头，Sass 正文为 25,499 字节，两者对应同一份源码。
- Web 完整套件 275 项全部通过，`fail 0`、`skipped 0`、`cancelled 0`，退出码 0，耗时 518,003.55 ms。
- Windows 完整套件用本批冻结产物 `exe-dashboard-and-media/shiroha-quiz-desktop.exe` 串行执行，65 项全部通过，末项「简中与英文界面在离线 WebView2 中切换、作答并重启」通过，`remoteRequests` 与 `jsErrors` 均为 0。
