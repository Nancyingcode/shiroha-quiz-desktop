# Web 题库与学习工具样式 SCSS 迁移实施计划

2026-11-22 用户已确认[迁移设计](../specs/2026-11-22-web-bank-study-tools-scss.md)。任务分支为 `codex/shared-bank-study-tools-scss`，起点为本地 `main` 的 `a9e5c7b`。

## 1. 采集迁移前基线

- [x] 保存 `a9e5c7b` 中原 CSS 与两份既有生成 CSS 的 SHA-256，核对原文件规则、注释、声明顺序和 Stylelint 历史诊断。
- [x] 在隔离的 Edge 与实际 WebView2 中保存[设计约定的场景](../specs/2026-11-22-web-bank-study-tools-scss.md#双端表现验证)。用自建题库和输入，记录样式表装载、CSSOM、视口、计算样式、尺寸和焦点。基线窗体、文件和报告存于任务工作树的忽略目录。

## 2. 补回归并登记第三份产物

- [x] 扩展已有生成和增量 lint 夹具，覆盖第三份产物缺失、过期或手改，第三份 SCSS 编译失败时的文件保全，以及桌面入口失败时的 `dist` 保全。先运行相关测试确认现有映射的覆盖缺口。
- [x] 在[样式目标映射](../../../apps/desktop/scripts/styles-targets.mjs)登记第三个入口，为新 CSS 产物配置 Git LF。确认只改 SCSS、只改或删除第三份 CSS 均能触发应有的增量检查。

## 3. 迁移规则并提取描边 mixin

- [x] 按原顺序迁移整份 CSS 到 SCSS，复用 `pnpm run styles:build` 生成到原路径。先核对规则、选择器、优先级、注释和序列化差异，并记录产物字节数。
- [x] 在两个普通焦点规则和两个强制颜色规则中复用文件内 mixin。要求提取前后生成 CSS 逐字节一致。重建验证幂等，核对前两份 CSS 哈希并更新[贡献指南](../../../CONTRIBUTING.md#代码检查与提交规范)中的源码入口。

## 4. 验证门禁与双端表现

- [x] 在隔离夹具中复演 Pages 上传前的 `styles:check` 与桌面 `prepare:web`。覆盖缺失、过期和手改的产物，核对检查只读、编译失败保全和恢复重建后的结果。
- [x] 在 `apps/desktop` 运行 `pnpm run styles:check`、`pnpm run typecheck`、`pnpm run lint`、`pnpm test` 和 `pnpm run test:web-platform`。在 Edge 的仓库子路径和本地 HTML 核对样式装载，并按原采样点复测。
- [x] 串行运行 `pnpm run prepare:web`、`pnpm run build`、`pnpm run build:test` 和 `pnpm run test:desktop`。核对 `dist` 的三份生成 CSS 哈希，在实际离线 WebView2 检查装载顺序和同一组基线采样。
- [x] 记录公共检查、门禁失败路径、双端对照和实际覆盖范围。

## 5. 执行与验证记录

- 原 CSS 的 Git blob 为 25,747 字节，SHA-256 为 `ba1e4a7aa9ba7cc775a04b6c0a7ad9a254f1999b6b3a7cc713fad8f2aaeac472`。展开格式及生成说明使产物增至 27,410 字节，SHA-256 为 `1f1f145c2e94d9ddc72970182e6eaaba523b21deebda897ec4c96615d74f2234`。提取 mixin 前后产物逐字节一致，重复生成保留写入时间。AI 面板与控件和反馈的产物哈希均与基线一致。
- 核对 147 条选择器规则、16 条媒体查询、33 条原有注释和 539 条声明，其中 312 条带 `!important`。特异性顺序、重复选择器和选择器复合深度的历史诊断各 3 项，按规则和选择器对应。
- 接入映射前，扩展后的门禁回归有 5 项预期失败。接入后 26 项全部通过。隔离发布树中缺失、手改及过期产物让 Pages 上传前的 `styles:check` 和桌面 `prepare:web` 均返回非零。一致性检查保留原文件状态，桌面入口保全已有 `dist`，重建后校验通过。第三份 SCSS 编译失败时，三份既有 CSS 均保全。
- `pnpm run styles:check`、`pnpm run typecheck` 和 `pnpm run lint` 均通过。沙箱内首次 `pnpm test` 因 esbuild 无法遍历临时夹具的父目录及 `icacls` 完整性权限受限而失败。授权重跑后桌面 Node 测试 309 项中 308 项通过，因临时目录不区分大小写而跳过 1 项，共享测试 538 项全部通过。
- Edge 158.0.4370.33 在本地仓库子路径和本地 HTML 均加载八份共享样式。57 组计算样式、布局与焦点采样一致。Windows 10 19045 的正式及隔离测试构建均通过，`dist` 三份生成 CSS 与 Web 逐字节相等。离线 WebView2 157.0.4341.60 实际加载八份共享样式和最后的 `desktop.css`，实际加载的本批产物哈希与 Web 相同。首次 59 组采样使用了仿真视口，仅记录 CSS 断点表现。
- 两端各有 127 条顶层 CSSOM 规则，序列化仅有 5 条规则中的 `var()` 参数空格差异。首次 Edge 对照发现考试卡颜色采样不一致。复采统一指针位置，并等待样本的 CSS 过渡完成。窄宽专注侧栏使用键盘切换，字母选项样式用同类名的隔离 DOM 夹具采样。
- `pnpm run test:web-platform` 的 275 项和 `pnpm run test:desktop` 的 65 项全部通过。

采样、门禁复演和各套件日志保存在任务工作树的 `apps/desktop/.reports/scss-bank/`。

## 6. Windows 客户区白边复核

- 在隔离客户端打开导入页，将 WebView2 视口设为 1200×900。Win32 实测客户区仍为 1280×860（96 DPI），标题栏到 x=1200 结束，整窗截图右侧有 80 像素白边。原采样只断言网页宽度，因此漏检了客户区与视口的偏差。
- 桌面采样改用 `SetWindowPos` 调整真实窗口。常规桌面冒烟在调整后用 `GetClientRect` 读取实际宽高，按 DPI 核对目标尺寸，再按设备像素比核对 WebView2 视口。视觉回归同时检查标题栏右缘、正文右缘与底缘。小于桌面最小宽度 900px 的断点由 Web 采样覆盖。[桌面冒烟](../../../apps/desktop/scripts/smoke.mjs)
- 分别用原 CSS 和生成 CSS 构建隔离测试程序，核对运行时实际加载的字节。两个版本的导入页都按 1280×860 → 1200×860 → 900×640 → 1600×1000 → 1280×860 缩放。十张原生客户区截图右侧白边均为 0 像素，标题栏、正文和视口边界均与客户区吻合。本次实测屏幕为 96 DPI。
- 离线 WebView2 中，真实窗口下迁移前后的 43 组计算样式、布局与焦点采样最终一致。首次对照只有练习统计栏展开按钮的悬停颜色和透明度不同，复测在采样前确认按钮已命中 `:hover`，并在采样时核对悬停透明度。复测沿用各自的测试构建。原生截图和尺寸记录分别位于任务报告目录的 `client-*.png` 和 `windows-client-*.json`。
- 补入客户区断言后，完整 Windows 冒烟 65 项通过。类型检查、lint 和样式产物一致性检查通过。桌面 Node 回归 308 项通过、1 项因文件系统不区分大小写跳过。共享回归首次有 1 个子进程超时，重跑完整共享套件 538 项通过。
