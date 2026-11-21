# Web 题库与学习工具样式 SCSS 迁移设计

2026-11-22 · 用户已确认 · 审查基线 `main` 的 `a9e5c7b` · [实施计划](../plans/2026-11-22-web-bank-study-tools-scss.md)

## 迁移范围

AI 面板和控件与反馈已迁移，对应 HTML 中第 7、8 份共享样式表。前两批设计按单表评估，本批建议从这两份往前接续，迁移第 6 份 `apps/web/styles/bank-and-study-tools.css`。这份表涵盖题库操作和二次编辑、导入查找替换与预览、错题和收藏、练习范围与题量、专注导航、备份区与插画。相关界面已有 Web 和 WebView2 回归可复用。[SCSS 接入设计](2026-11-21-web-scss-integration.md) · [上一批设计](2026-11-21-web-controls-feedback-scss.md) · [待迁移样式](../../../apps/web/styles/bank-and-study-tools.css)

在 `apps/web-scss/bank-and-study-tools.scss` 维护整份样式，沿用 CSS 原路径并保留其在 `focus-panels-and-stats.css` 与 `ai-panels.css` 之间的位置。Windows 继续在八份共享样式后加载 `desktop.css`。题库操作列的历次覆盖、错题与题量控件的焦点优先级、专注侧栏和插画覆盖都依赖现有级联。[Web 样式入口](../../../apps/web/index.html) · [桌面主题](../../../apps/desktop/frontend/desktop.css)

本批提取一个文件内 mixin，复用练习／错题题量控件与错题筛选的 `outline` 和 `outline-offset` 声明。普通模式和强制颜色模式各在两个原规则位置展开，保留各自的选择器、`!important` 和错题筛选独有的 `box-shadow`。[普通及强制颜色焦点规则](../../../apps/web-scss/bank-and-study-tools.scss#L354)

只读试编译使用锁定的 Dart Sass 1.108.2。原 Git blob 为 25,747 字节，含生成说明的试编译产物为 27,410 字节。规则节点仍为 147 条选择器规则和 16 条媒体查询，539 条声明中 312 条带 `!important`。Stylelint 历史诊断按规则和选择器对应，三类各 3 项。拟提取的 mixin 展开前后产物逐字节一致。查找替换面板的 `min()`、预览工具栏的网格跨列和收藏颜色透明度有序列化差异，纳入双端计算样式对照。[历史诊断](../../../apps/desktop/stylelint-suppressions.json)

## 迁移顺序

1. **采集基线。** 保存原 CSS、两份既有生成 CSS 的哈希和 Stylelint 基线。在隔离的 Edge、WebView2 中用同一组自建题库和界面状态记录 CSSOM、计算样式、元素尺寸与键盘焦点。每端固定运行时版本、字体、缩放及视口，与本端的迁移前结果比较。
2. **接入第三个生成目标。** 扩展既有门禁夹具，确认第三份源码或产物单独变化时受检。在现有映射登记新入口和产物，为新产物配置 Git LF。沿用锁定依赖、展开格式、生成说明和无 source map 配置，继续通过映射驱动生成、一致性检查和增量 CI。[目标映射](../../../apps/desktop/scripts/styles-targets.mjs) · [增量 CI](../../../apps/desktop/scripts/lint-ci.mjs)
3. **先等价编译，再提取 mixin。** 按原顺序迁移规则、注释、声明、断点与运行时 CSS 自定义属性，逐项核对编译器的序列化差异。随后提取焦点描边，在原位置展开。核对提取前后字节一致，重复生成结果稳定，前两份生成 CSS 哈希与基线一致。
4. **复演门禁并运行双端回归。** 用临时夹具验证预期失败与重建后的通过路径，再运行公共检查和双端验收。正式实施计划在设计确认后记录具体命令、夹具和结果。

## 双端表现验证

| 场景 | 两端各自对照的验收项 |
| --- | --- |
| 题库搜索、卡片和编辑 | 在 720／721px 核对筛选列数、长标题、操作按钮单行与更多菜单定位。打开二次编辑和多空答案，比较提示栏换行、字段显隐与键盘焦点。检查分组练习范围的状态标记。 |
| 导入查找替换与预览 | 在 760／761px 核对查找替换双列与单列、面板定位及滚动，额外检查宽视口的 `min()` 限宽。对照 720／721px、1080／1081px 的预览筛选与工具栏换行，验证输入、替换和关闭时的焦点行为。 |
| 错题、题量和收藏 | 对照 720／721px、1080／1081px 的错题筛选列数、控件高度和自定义题量裁切。用 Tab 对照普通和强制颜色模式的描边、偏移及阴影。在 720／721px 核对收藏卡、快捷练习按钮与长标题换行。 |
| 练习进度与专注布局 | 在 760／761px 检查续练、自选题号与自定义题量的显隐和尺寸。对照 720／721px、1279／1280px 的练习／考试专注导航，检查练习统计栏收起、展开、悬停及退出专注后的布局。 |
| 同表其余界面 | 在窄屏和宽屏抽查设置备份区间距、插画对齐，以及仅含图片的选项。 |

- **Web** 在 `apps/desktop` 执行 `pnpm run test:web-platform`。在实际 Edge 从本地仓库子路径打开页面，验证八份共享 CSS 返回 HTTP 200，核对样式表顺序和 CSSOM，并补查直接打开本地 HTML 的装载。[Web 整页回归](../../../test/dual-platform/browser-page.cjs) · [共享样式装载](../../../test/dual-platform/styles.cjs)
- **Windows** 在 `apps/desktop` 串行执行 `pnpm run prepare:web`、`pnpm run build`、`pnpm run build:test` 和 `pnpm run test:desktop`。比较 Web 与 `dist` 的三份生成 CSS 哈希，验证运行时加载的新产物与 Web 字节相同且桌面主题最后加载。上表中低于桌面最小宽度 900px 的断点由 Web 覆盖。Windows 在最小客户区和可达断点调整真实窗口，按 DPI 对照 Win32 客户区与 WebView2 视口的宽、高，并检查标题栏与正文是否贴边。导入页缩小、放大和恢复时采集整个客户区截图。[桌面资源准备](../../../apps/desktop/scripts/prepare-web.mjs) · [WebView2 冒烟](../../../apps/desktop/scripts/smoke.mjs)

## 产物门禁与验收

- 公共检查在 `apps/desktop` 执行 `pnpm run styles:check`、`pnpm run typecheck`、`pnpm run lint` 和 `pnpm test`。核对 SCSS 源码规则和最终 CSS 的历史诊断，确认 Web 发布树及桌面 `dist` 消费 CSS 产物。
- 增量 PR 用仅改第三份 SCSS、仅改或删除第三份生成 CSS 的夹具验证触发路径。用缺失、陈旧或手改的新 CSS 验证 Pages 上传前检查和 `prepare:web` 均失败，且一致性检查只读、桌面入口保全已有 `dist`。第三份 SCSS 无法编译时保全三份旧产物，重建后重跑检查。[生成回归](../../../apps/desktop/test/styles.test.mjs) · [增量 CI 回归](../../../apps/desktop/test/lint-ci.test.mjs) · [Pages 工作流](../../../.github/workflows/pages.yml)

验收要求双端各自的 CSSOM、计算样式、布局和交互与基线等价，产物检查能阻断每条失败路径。若需要回退，恢复原 CSS，撤回对应 SCSS 入口、映射和 LF 设置，再核对双端装载。
