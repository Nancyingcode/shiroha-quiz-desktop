# 第 7 批响应式插画 SCSS 实施计划

第七批基于已合入第六批的本地 `main`（`96084cd81c313c0d27246b04a3a8467cafbfb3dc`），使用独立工作树 `.tmp/codex-worktrees/web-responsive-artwork-scss` 和分支 `codex/web-responsive-artwork-scss`。实施子代理负责 SCSS、产物和本批实页探针，协调者负责完整验证和本地合并。既有草稿位于 `21c4/shiroha-quiz-desktop` 的 `codex/web-remaining-scss`。[本批设计](../specs/2026-11-22-web-responsive-artwork-scss.md)

## 实施顺序与验收条件

1. 先在产物 fixture 和 CI 增量用例加入响应式插画，验证目标未登记时这些用例失败。覆盖单独改 SCSS、手改或删除 CSS，以及 `styles:check` 和 `prepare:web` 拒绝缺失、手改、过期产物并保全已有 `dist`。
2. 按基线顺序迁移整表，在题库、记录、设置插画的相同尺寸声明处调用本地 mixin。在 `styles-targets.mjs` 登记映射，在 `.gitattributes` 为 CSS 固定 LF 并更新贡献说明。在 `apps/desktop` 运行 `pnpm run styles:build`。
3. 用锁定的 Sass 以 expanded 格式编译基线与新源码，关闭 charset 和 source map，逐字节比较正文和展开 mixin 后的原始源码。记录正文、生成 CSS 的长度和 SHA-256，并核对桌面 `dist` 中的副本。
4. 在 `apps/desktop/.reports/batch7/responsive-artwork.mjs` 保存实页探针。用实际导航、插画解码、内置题库、卡片复选框、更多菜单及键盘 Tab 建立样本。Edge 和离线 WebView2 与各自基线比较 CSSOM、断点状态、尺寸、裁切和自定义属性。WebView2 通过真实窗口测量客户区、DPI 与视口，并截图核对边缘。
5. 执行定向门禁、类型检查、全量 lint、桌面 Node 和共享测试，构建 release 与原生测试 EXE。隔离数据目录串行运行 Web 回归、实页探针及 Windows 完整冒烟。本批验证通过后合入本地 `main`，随后进入第八批。

## 源码与门禁实测

- 展开三处本地 mixin 后，源码与 `96084cd` 中 60,178 字节的手写 CSS 完全一致，包括注释、空格及两段 `:root`。Dart Sass 1.108.2 编译两份输入得到相同的 63,412 字节正文，SHA-256 为 `3d85e1c7cba4a981099fc237e4a09c495e7da946e420a03dac95cd082ecd1670`。含生成头的 CSS 为 63,526 字节，Web 与桌面 `dist` 中副本的 SHA-256 均为 `68f2722f2874076784ba7d176e475ca9885579af092dd0fdc2b9707cc9edbd5f`。
- 未登记产物时，样式稳定测试及仅编辑、删除该 CSS 的增量 CI 测试按预期失败。登记并生成后，产物一致性、增量 CI 和 CSS 门禁定向测试通过 44/44。

## 双端实页验收

- Edge 158.0.4370.45 在 380／381、480／481、720／721、900／901、1179／1180／1181 和 1600 像素完成 108 组对照。静态子路径与 `file://` 入口各加载 8 份样式。CSSOM 两侧各有 416 个节点，结构相同，唯一的属性值文本差异是 `box-shadow` 中 `rgba()` 的空格与小数写法，实页计算值一致。
- Web 每个宽度验证了题库、记录、设置插画的解码、透明背景和容器边界，三页插画裁切为 0 像素。720 像素下导入插画超出容器边界 5 像素，基线与生成产物的插画尺寸、边界和裁切属性一致。实际勾选、取消题库和键盘开关更多菜单均通过。导入区通过 Tab 依次聚焦题库名称、分组、保存方式和识别模式，名称输入的内嵌焦点环及根元素自定义属性与基线一致。
- 离线 WebView2 158.0.4370.45 在 900／901、1179／1180／1181 和 1600 像素完成 54 组对照。8 份共享样式和桌面主题表按原顺序加载，CSSOM 得到与 Edge 相同的 416 个节点和一处属性值序列化差异。题库、记录、设置和导入插画的边界裁切为 0 像素，题库选择、菜单、导入焦点和根元素变量均与基线一致。
- 窗口探针在 96 DPI 下依次使用原生窗口的 1280×860、1200×860、900×640、1600×1000、1280×860 客户区。五帧的截图与 WebView2 视口尺寸完全吻合，右侧白边、横向溢出和标题栏与正文间隙均为 0 像素，正文右缘和底缘到达视口边界。
- 首轮在默认沙箱中连接 CDP 超时，测试进程关闭受限。确认首轮进程退出后，校验专用标记与路径并回收了该次临时目录。用真实桌面权限运行同一冻结测试 EXE 后，原生探针通过。测试 EXE 的 SHA-256 为 `ac5436b43795a8efef989ab93c0a7056fe3c275e1be338d47d0d849ad5cf78c6`。
- 探针与原始记录位于当前任务工作树的 `apps/desktop/.reports/batch7/`。从 `apps/desktop` 用 PowerShell 设置 `$env:SCSS_BATCH = 'responsive-artwork'`，再运行 `node .reports/batch7/compare.mjs web` 或 `node .reports/batch7/native.mjs <测试 EXE 路径>`。

## 完整验证

- 桌面 Node 测试通过 320 项，因 Windows 临时目录的大小写条件跳过 1 项。共享回归 538/538，完整 Web 平台回归 275/275。
- 类型检查、全量 lint、release 构建和 native-test 构建通过。
- 原生探针结束后，在同一冻结 EXE 上串行运行完整 Windows 冒烟，65/65 通过。已核对执行文件路径、退出码和各项结果，日志为 `apps/desktop/.reports/batch7/windows-smoke.log`。
