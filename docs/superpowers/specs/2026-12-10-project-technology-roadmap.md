# Shiroha Quiz 技术升级路线图

2026-12-10 · 已确认，按批次实施 · 基线提交 `511112b` · [实施计划与验证记录](../plans/2026-12-10-project-technology-upgrades.md)

建议第一批并行改进 GitHub Pages 发布与答案解析。Pages 只部署通过 Web 回归的提交，严格类型检查扩展到近期修复过的答案匹配逻辑。第二批用实测决定桌面摘要查询和离线 OCR 的优化范围。Windows 安装验收沿用既有方案，单独安排环境。

## 当前基线

| 范围 | 已落地的能力 | 升级切入点 |
| --- | --- | --- |
| Web 与 Windows | 两端共享 `apps/web`。Web 支持静态托管和直接打开 HTML，Windows 通过 Tauri 2 与 WebView2 加载生成资源。TypeScript 7.0.2 已对 `quiz-core.js`、平台适配和契约样例启用严格检查。 | 沿用经典脚本和 JSDoc，将检查逐个扩展到高风险业务模块。[类型配置](../../../apps/desktop/tsconfig.platform.json) · [双端加载设计](./2026-11-19-web-directory-app-split.md) |
| 原生存储 | Rust 2021、Tauri crate 2.12.5、rusqlite 0.40.2。多窗口共享 SQLite，页面接收摘要并按需读取正文。跨电脑迁移已完成同机双目录 WebView2 验证。 | 摘要在 Rust 中仍先重建完整题目与训练记录，适合先测大库启动和跨窗刷新。[存储实现](../../../apps/desktop/src-tauri/src/storage.rs) · [迁移验证](../plans/2026-12-02-desktop-data-migration.md) |
| 构建与离线资源 | pnpm 12.16.1 管理桌面工程，CI 使用 Node 24.17.0、Rust 1.99.1。PDF.js 6.5.438、Tesseract.js 7.0.0 已完成离线升级，本地 MathJax 为 3.2.2。 | 复用现有检查，把已知故障和依赖清单接入可重复的验证。[工具链清单](../../../apps/desktop/package.json) · [Windows 工作流](../../../.github/workflows/desktop.yml) · [离线组件清单](../../universal/web-document-vendors.md) |

## 第一批 · 发布保护与导入正确性

### 1. 让 Pages 发布与 Web 检查使用同一提交

现在推送 `main` 后，Pages 核对生成的 CSS 即可上传 `apps/web`。同一提交的类型、lint、共享测试、Edge 页面、文档导入和 WebDAV 检查在 Windows 工作流独立运行。若其中一项失败，当前配置仍可能发布该提交。[Pages 工作流](../../../.github/workflows/pages.yml) · [Web 检查作业](../../../.github/workflows/desktop.yml)

建议把现有 `web-checks` 的成功结果设为部署前置条件。PR、合并队列和桌面发布草稿继续复用这组检查。部署使用通过检查的同一 SHA 生成的制品，保留 CSS 一致性检查，把 Pages 写权限限定在部署作业。实施时同步验证增量 lint 能继续识别基线检查记录。[现有 CI 回归](../../../apps/desktop/test/lint-ci.test.mjs) · [GitHub Pages 工作流说明](https://docs.github.com/en/pages/getting-started-with-github-pages/using-custom-workflows-with-github-pages)

**验收**时核对部署制品记录的来源提交与通过检查的提交一致。模拟 Web 测试失败、取消和连续两次推送，验证失败时保留原站点，较早的运行不能覆盖新版。PR 只执行检查。本地先验证工作流，正式部署结果在下一次获准发布时用对应运行记录确认。

### 2. 把答案解析纳入严格类型检查

提交 `294f580` 修复了八选项、双文件解析和多行题干。首个试点选 `text-answers.js`，它对外仅提供答案解析、按题号匹配及来源题号识别三个入口。用 JSDoc 描述答案条目、匹配所需的题目字段和规则回调，加入现有 `strict checkJs`。题号缺失、答案待续及重复题号的歧义须保留各自语义。[答案解析](../../../apps/web/text-answers.js) · [双文件调用方](../../../apps/web/import/dual-answers.js)

**验收**先跑现有五组回归，记录题干、A–H 选项、答案及解析归属，再对比候选结果。严格类型检查通过后，通过 HTTP、本地 HTML 和桌面 WebView2 分别导入同一组自建题目，核对预览、保存、重载结果一致。试点通过后，再按实际调用关系决定是否纳入双文件匹配模块。[答案表](../../../test/dual-platform/text-answers.test.cjs) · [文本解析](../../../test/dual-platform/text-parser.test.cjs) · [双文件解析](../../../test/dual-platform/dual-answer-analysis.test.cjs) · [八选项](../../../test/dual-platform/eight-options.test.cjs) · [多行题干](../../../test/dual-platform/multiline-stems.test.cjs)

## 第二批 · 桌面大库与离线文档

| 任务 | 第一个交付物 | 继续实施与验收的条件 |
| --- | --- | --- |
| 缩小桌面摘要查询的读取量 | 用合成大题库和长训练记录，测首次打开与第二个窗口刷新。`Store::summary()` 目前通过 `read_raw()` 取出 `entries` 的完整负载，组装后再裁剪。分别记录摘要耗时、页面可用耗时与进程树峰值内存。 | 确认此路径占用明显后，试验用 SQLite 直接选取摘要字段，沿用现有 IPC 和存储格式。在空库、旧库和双窗写入后逐字段比对摘要、顺序及修订，核对按需正文、图片和完整导出。沿用同机每版五轮、中位数和范围，超过既有 10% 回归线时复测。无可重复收益时保留原实现。[存储实现](../../../apps/desktop/src-tauri/src/storage.rs) · [基准协议](../../../test/dual-platform/baseline-inventory.md) |
| 查清 OCR 失败重试后的资源占用 | 现有 Edge 记录中，缺 core 或模型导致初始化失败，同页重试成功后仍看到一个旧 Worker。用同一中文扫描样本，在 Edge 和 WebView2 中重复模拟缺件、恢复资源、重试，另设正常完成和主动取消作对照。 | 固定轮数与观察窗口，记录存活 Worker 数、峰值与空闲内存、识别结果及旧任务是否覆盖新结果。确认资源随轮次持续增长或影响后续导入后再设计修复。修复须在相同样本下恢复稳定，并保留断网识别、取消重试和人工校正流程。[OCR 实测记录](../plans/2026-11-30-tesseract-7-upgrade.md) · [生命周期回归](../../../test/dual-platform/document-lifecycle.test.cjs) |
| 自动核对离线依赖 | 在离线组件或清单变更时核对已登记的 343 个文件。按 Git blob 原始字节比对摘要，并检查受管目录的文件集合及许可证。首次可用现有版本验证。 | 缺失、多余、未登记的内容变更或遗漏许可证都能使检查失败。正常 Windows 换行转换可通过。下次维护 MathJax 时，将 Web 备用地址与已核验本地版本对齐，复测双端断网下的行内公式、分式及 AMS 多行公式。[文件摘要](../../universal/web-document-vendors.sha256) · [公式加载入口](../../../apps/web/question-view.js) |

## Windows 发行验收 · 恢复隔离环境后执行

11 月 29 日记录的普通包和离线包来自 `fee69fd`，早于多窗口和换机迁移。原方案的三项虚拟机验收已暂缓。恢复条件是取得可还原快照的隔离 Windows 环境，并明确要验收的候选提交。若选择当前主线或后续候选，先从选定提交重新构建两种包，分别登记 SHA-256、Windows 构建号和 WebView2 版本。[已有安装与升级方案](../plans/2026-11-29-windows-install-upgrade-acceptance.md)

复用原方案验证缺 WebView2 的联网新装、断网新装，以及从 0.1.2 带图题库覆盖升级。升级前后逐项核对题图、错题、收藏和训练记录，并验证重启后仍能保存新记录。失败时保全现场和备份，从升级前快照复跑。换机另行验收双实体机、真实介质和系统文件对话框。两项实机结果分别登记。[双端验收记录](../../../test/dual-platform/README.md) · [换机验收边界](../plans/2026-12-02-desktop-data-migration.md)

## 启动顺序与决策

1. 设计确认后，为第一批两项分别细化实施计划。建议先交付 Pages 发布保护，答案解析可同时开发并作为首批受保护的业务变更。
2. 桌面摘要与 OCR 分开安排独占测量时段，以固定样本和同机数据决定改动。离线组件清单校验可随下一次组件维护交付。
3. 以当前双端兼容为约束，维持静态 Web、Tauri 2、SQLite 及旧 JSON/ZIP 读写。全站重写、大版本迁移和自动更新留待各自出现明确需求与验收环境时单独评估。
