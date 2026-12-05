# 列表上下分页实施计划

设计见[已确认的列表上下分页设计](../specs/2026-12-05-list-pagination-placement.md)。负责人为当前任务，分支为 `codex/web-dual-pagination`，工作树位于 `E:/Codex/worktrees/a362/shiroha-quiz-desktop`，基线为本地 `main` 的 `1f54d4a09ba0bda5b78745dd9ee26d686dfd25fe`。

1. 先扩展浏览器回归，确认顶部入口缺失。覆盖七处布局与页码同步、两处切换条数、单页和空列表、键盘焦点、窄屏换行及异步正文加载。
2. 在共享分页中为同一列表渲染两处控件，共用原有分页状态。调整复盘重绘时的分页焦点恢复，并按效果图适配窄屏。继续由桌面资源生成器获取共享代码。
3. 扩展桌面冒烟验证，在隔离的 WebView2 中分别从顶部和底部翻页，并核对按需正文与条数。执行浏览器回归、桌面 npm 测试、类型检查、lint 和桌面构建，随后执行隔离桌面冒烟验证。
4. 提交任务分支并合并到本地 `main`，记录提交与验证结果。

## 验证记录

- 新增浏览器回归在旧实现上因顶部入口缺失而失败。实现后完整 Web 回归 80 项通过，覆盖七处列表、双入口同步、底部翻页后焦点回到顶部，以及 390 和 480 像素下的分页与表格布局。
- `npm test` 的桌面与共享测试共 324 项通过，`npm run typecheck` 和 `npm run lint` 通过。新增设计和计划也通过 UTF-8、代码围栏与本地链接检查。
- `npm run build`、`npm run build:test` 和 `npm run test:desktop` 通过。隔离 WebView2 的 38 项冒烟检查验证了题库预览上下翻页、页码与条数同步、正文按需读取，以及练习结果错题一览切为单页时的顶部入口。

## 远端主线整合

用户确认在远端 `main` 的 `1c525078f25f6468d8b4f3d2afca2ee97999d692` 上重新接入已批准的七处上下分页。当前任务在 `codex/integrate-web-dual-pagination` 分支完成整合，工作树仍为 `E:/Codex/worktrees/a362/shiroha-quiz-desktop`。原任务提交 `2114033` 和本地合并 `04297b7` 保留在历史中。

1. 在新版浏览器回归中先复现顶部入口缺失，核对现有题库搜索、复盘重绘和双语切换行为。
2. 在新版共用分页模块接入上下入口，保留后台刷新时的滚动和焦点恢复。修改 SCSS 源码并用现有命令生成 CSS，沿用远端的 pnpm 锁文件和 Pages 工作流。
3. 验证完整 Web、桌面和生成样式，再合入本地 `main` 并推送，按提交 SHA 核对 Pages 部署与线上资源。

### 整合验证

- `pnpm run test:web-platform` 的 282 项及独立 `pnpm run test:shared` 的 591 项通过。验证覆盖七处双入口、双语切换、窄屏、键盘焦点、题库搜索与迟到正文请求。
- `pnpm run typecheck`、完整 JavaScript 检查、CSS/SCSS 检查、`pnpm run styles:check`、`pnpm run build` 和 `pnpm run build:test` 通过。
- `pnpm run test:desktop` 的隔离 WebView2 冒烟共 79 项通过，包括题库预览和结果错题一览的上下分页，以及多窗口和数据迁移回归。
- `pnpm test` 和 `pnpm run lint` 均在可读性配置用例中报告迁移模块 `apps/web/backup/migration-data.js` 缺少规则覆盖。涉及的模块、配置和用例与远端基线一致，远端同一检查已报告相同错误。[远端基线的 Windows 检查](https://github.com/Nancyingcode/shiroha-quiz-desktop/actions/runs/46906405296)
