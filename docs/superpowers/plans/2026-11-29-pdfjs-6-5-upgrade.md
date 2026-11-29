# PDF.js 5.7.284 → 6.5.438 升级验证

候选分支 `codex/web-pdfjs-6-5` 从本地 `main` 的 `2418437` 建立。两版使用相同的文字、图像和题库预期。下表中的“旧版”指该提交的原样行为。只给旧版传入绝对资源 URL 的诊断结果单列。

## 资源与调用变更

- 取自 npm 的 `pdfjs-dist-6.5.438.tgz` 为 9,144,013 字节。已核对注册表 SHA-512 integrity 和压缩包 SHA-256，下载脚本在解包前检查 SHA-256。沿用现有三个 JS 入口及五个资源目录，208 个随包文件与上游成员一致。相比旧版，15 个文件内容变化，新增两份 QuickJS 许可，字节数从 5,887,254 降到 5,798,191。Tesseract.js、MathJax 及中英文 OCR 模型沿用原摘要，模型远端摘要仍待复核。[离线清单](../../universal/web-document-vendors.md) · [逐文件摘要](../../universal/web-document-vendors.sha256)
- 本地 PDF 主模块与解析 Worker 的 URL 带相同版本参数，两组 Web CDN 备用地址亦固定到 6.5.438。OCR 继续在主线程绘制页面，解析使用同版 Worker。桌面冒烟保留并销毁 `getDocument()` 返回的 loading task，继续校验真实 Worker 和提取文字，并释放显式创建的 Worker。[PDF 导入](../../../apps/web/pdf-import.js) · [桌面冒烟](../../../apps/desktop/scripts/smoke.mjs)
- 真实样本揭示了两版均有的相对路径问题。Worker 在自己的模块目录下解析 `./libs/`，会请求 `/libs/libs/cmaps/` 或 `/libs/libs/wasm/`。候选先按 `document.baseURI` 解析资源根，再传入 CMaps、标准字体、ICC 和 WASM 四个绝对目录。保留原有桌面 CSP。[路径回归](../../../test/dual-platform/document-formats.test.cjs)

## 浏览器同样本对比

Windows 上使用 Edge 158.0.4370.45。常规用例通过本地 HTTP 导入文档，阻断外部来源；复杂样本另记录实际请求、文字内容及像素，避免轻量回退或空白绘制误判为成功。

| 同一输入 | 旧版 5.7.284 | 候选 6.5.438 |
| --- | --- | --- |
| 既有文字 PDF、中文 JPEG 扫描件及四份表格或 Word 样本 | 6 组导入并重载成功，中文扫描识别含“北京”，识别中取消后能重试 | 同样通过，中文扫描原始输出与旧版相同；人工核对后保存的题数和答案相符 |
| 两页中文 Type 0 字体 PDF，需读取 CMap | 两页提取均为空，实际请求路径含重复的 `libs/` | 读取本地 `UniGB-UCS2-H.bcmap`、`Adobe-GB1-UCS2.bcmap`，两页顺序正确，预览两题，选项与答案相符 |
| JPEG 2000 扫描 PDF | OpenJPEG 资源路径错误，画布全白 | 加载本地 `openjpeg.wasm`。1200 × 600 像素的 RGB 摘要与源图一致，OCR 识别到“北京” |
| 旧版页面缓存后，同源重载为候选 | 以一天缓存期保留旧版模块与 Worker | 重载后实际运行 6.5.438，中文页提取文本、扫描页渲染像素摘要与新浏览器上下文一致 |

旧版诊断对照仅在隔离会话中提供正确的绝对资源地址，此时两个复杂样本的正文和像素也与候选一致。新旧原样结果的差异可归因于项目的资源寻址修复。两个自建 PDF 的 SHA-256 分别为 `fc128e2dc1a3a59a802201c893ce77073693a5c0c1a7862fc7cc30b973087c38`（中文 CMap）和 `da795bdce30d9ecd05807f0f569632b26d4574994410285fb4e2376ef1c54a65`（JPEG 2000）。

两份样本已加入[测试夹具目录](../../../test/dual-platform/fixtures/README.md)，由 Web 和桌面共用的文档冒烟执行。Edge 还断言本地 CMap、OpenJPEG 请求返回成功。缓存复测让旧版和候选先后占用同一 HTTP 来源，在同一浏览器上下文保留一天有效期的第三方资源缓存，并以新上下文作为对照。

## 工程检查

在 `apps/desktop` 执行 `pnpm test`，桌面测试 323 项通过、1 项因临时目录不区分大小写而跳过，共享测试 539 项通过。定向格式与生命周期回归 10 项通过，包含新加的页面子路径和 CDN 绝对路径断言。`pnpm run test:documents`、`pnpm run typecheck`、全量 `pnpm run lint` 及 Windows x64 发行构建通过。随包的 Liberation 字体许可证保留上游原始字节，`git diff --check` 在该许可中报告行尾空格。

## WebView2 同样本对比

两版从各自源码执行 `pnpm run build:test`，使用带 `native-test` 的 EXE 和隔离 profile，在 WebView2 158.0.4370.45 验证。原样 5.7.284 使用真实解析 Worker，重复的资源路径导致两页文字均为空、扫描页深色像素为零。6.5.438 使用同一批输入，读出全部文字并预览两题，扫描页 8,537 个深色像素，RGB SHA-256 为 `da397a2c32fe5bbe30f5279442f13f093ed6e294670b6f712c5703c2e68d251f`，与源图逐像素一致。中文 OCR 包含“北京”，该页置信度 82%。候选固定样本实测远程请求、未捕获 JS 错误和 CSP 违例均为零。WebView2 调试连接未稳定报告子 Worker 的成功请求 URL，具体资源路径另由 Edge 的成功响应断言核对。

完整 `pnpm run test:desktop` 在 Windows 10 Pro 19045.6466 上执行。旧版首轮有一条通知在键盘检查前消失，原样重试通过 65/65。候选首轮在 OCR 取消断言处中断：测试等待的“文字层提取失败”也出现在刚选中文件的提示中，导致测试提前点击。已改为等待实际的“文字层提取失败：”状态前缀，再执行原有的取消和重试断言。

**候选完整重跑通过 65/65。** 两版均使用真实 Worker 提取到 `DESKTOP SMOKE`，英文 OCR 为 `TEST`（95%），原有中文扫描样本的未校正输出逐字相同（80%），六组文档导入保存后重载成功。候选也通过新增的两页 CMap 和 JPEG 2000 用例。两版均未观察到远程请求、未捕获脚本错误或 CSP 违例。修正等待条件后已再次运行 Edge 文档回归、类型检查和改动脚本的 ESLint，均通过。

本地原始记录位于 `apps/desktop/.reports/pdfjs-6.5.438/desktop/`（两版完整日志和构建环境）与 `apps/desktop/.reports/pdfjs-upgrade/`（Web、缓存、原包及固定样本逐项结果）。

## 验证范围

Edge 及 WebView2 的离线验证使用本地资源。真实 CDN 回退、最低 WebView2 版本、Firefox、Safari、JBIG2 和 ICC 色彩样本、大文件长时间识别均未覆盖。Windows 安装及覆盖升级验收继续暂缓。
