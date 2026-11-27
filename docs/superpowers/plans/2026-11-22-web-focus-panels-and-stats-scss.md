# 第 4 批：首页统计与专注侧栏 SCSS 实施计划

2026-11-22。第 4 批实施者在共享工作树 `21c4/shiroha-quiz-desktop`、分支 `codex/web-remaining-scss` 操作，基线为 `da3d753f7e9c4f08e28235b697dc354295f13c64`。[本批设计](../specs/2026-11-22-web-focus-panels-and-stats-scss.md)

## 操作与验收条件

1. 读取基线 CSS、生成脚本和两端共用的页面源码。整表移入 `apps/web-scss/focus-panels-and-stats.scss`，在三处练习导航标题的位置展开同一组声明。保留整表的媒体规则、运行时自定义属性和注释顺序。
2. 从 Git 基线读取手写 CSS，使用桌面工程锁定的 Sass、expanded 格式、无字符集标记和 source map，在内存中分别编译基线与新源码。逐字节比较输出，记录字节数及 SHA-256。按生成脚本补齐相同文件头和末尾换行可复核预期产物哈希。
3. 在 `apps/desktop/.reports/scss-remaining/focus-panels-and-stats.mjs` 编写本批探针，导出 `probe(page, { resize, desktop, sample })`。从首页和界面设置进入练习与考试，使用隔离题库。通过真实按钮与确认框完成侧栏收起、悬停、展开和退出。静态核对定位器、模块语法、文档编码及链接。
4. 整合负责人登记目标并生成 CSS，执行通用门禁和双端实页验收。分别在 Web 与桌面运行探针，按设计覆盖宽高断点。对每个标签比较同一 DOM 下的原表／产物计算样式、尺寸与焦点，记录差异或运行缺口。

## 本批静态核对记录

| 核对对象 | 字节数 | SHA-256 |
| --- | ---: | --- |
| 原 CSS，取自基线 Git blob | 52,227 | `f6878052ee94874c3aa5b66d971cf769652f80c4a2256ee04b522735800edb00` |
| Dart Sass 1.108.2 编译正文，提取前后逐字节一致 | 53,916 | `b0f6974d42d44fdb92ebc9867265754550eacd796c35b2786065a280c7e63672` |
| 按项目生成脚本添加文件头和末尾 LF | 54,034 | `1ae3fa56fbbe18c3c21ba24dfc9682064ffce19cff01145b98abc0a2601c890c` |

原表与生成表按源码顺序比较，252 条选择器规则、27 个媒体查询、964 条声明和 890 个 `!important` 均对应；唯一的 `var()` 引用保留原属性名和回退值。单表 SCSS Stylelint 和探针的 Node 语法检查通过。

探针通过题库管理激活 `default-c1`，按顺序取 3 道练习单选题、50 道不限时考试单选题。两次会话都实际选择第 1 题的答案，练习额外执行单题提交，以便同时采到作答后的统计数字与考试题号状态。收起和展开分别由带 `data-rail-toggle-v34` 的两个按钮完成，宽屏下单独采集二者的悬停和焦点。

用空操作页面替身核对探针调用清单，Web 计划采样 40 次，桌面 30 次，每端涉及 42 个不同的采样选择器，标签在端内唯一。该检查只验证调用参数、选择器语法和断点覆盖。Web／WebView2 的交互、样式、焦点和窗口结果由整合负责人在隔离环境实测记录。

## 整合执行器报告

交付时已读到整合执行器生成的 `apps/desktop/.reports/scss-remaining/focus-panels-and-stats-web.json`。Edge 158.0.4370.33 的 40 个采样均完成原表与新表对照，产物 SHA-256 与上表一致。WebView2 的 30 个计划采样及原生窗口验收由整合负责人另行记录。

## 冻结产物复验（2026-11-22）

Edge 实测 40 组，离线 WebView2 实测 30 组。导入页的 5 帧原生客户区截图与窗口尺寸一致，右侧白边计数均为零。CSSOM 对照覆盖 279 个节点，结构差异为零，唯一的值序列化差异为 `top` 的 `var()` 回退值逗号后空格。

首次完整 Web 回归中一项记录列表异步测试失败，首次 Windows 冒烟在重启时等待 WebView2 调试端口超时。本次使用第四批冻结快照和 EXE 串行补跑，Web 275/275、Windows 65/65 通过，两条命令均以 0 退出。日志位于 `apps/desktop/.reports/scss-remaining/focus-panels-and-stats-full-web-resume.log` 和 `focus-panels-and-stats-full-win-resume.log`。

## 第五批合入后的单独整合（2026-11-27）

从本地 `main` 的 `9a6166b` 建立 `codex/web-focus-panels-and-stats-scss`。从 `21c4` 源工作树提取本批 SCSS、CSS、设计和计划，在主线已有的目标清单、贡献指南和测试中补入第四批。桌面资源生成后，`dist/styles/focus-panels-and-stats.css` 与上表的 54,034 字节 Web 产物逐字节一致。

在这份同时包含第四、五批的资源上，Edge 158.0.4370.45 完成 40 组实页对照，离线 WebView2 158.0.4370.45 完成 30 组。桌面在 96 DPI 下依次缩放至 1280×860、1200×860、900×640、1600×1000、1280×860，5 帧截图均与实际客户区尺寸相符，右侧白边均为 0 像素。原始报告位于本地 `apps/desktop/.reports/scss-batch4-merge-20261127/`。

32 项样式产物与增量 CI 定向测试通过。桌面 Node 套件通过 314 项，因 Windows 临时目录大小写不敏感跳过 1 项。共享回归 538 项全部通过。类型检查、全量 lint、release 构建和原生测试 EXE 构建均通过。真实窗口探针结束后，同一测试 EXE 完成离线 Windows 冒烟 65/65。
