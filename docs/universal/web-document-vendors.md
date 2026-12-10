# PDF.js、Tesseract.js 与 MathJax 离线资源清单

本清单按同一仓库版本中的离线资源维护。Web 从 `apps/web/libs/` 加载资源，Windows 桌面构建从同一处生成资源。下表记录下载物的 SHA-256，附件按仓库路径列出全部 **343 个第三方文件**的 SHA-256，包含许可证、字体、WASM 和模型。项目自己的三个下载脚本及两份使用说明不计入。[逐文件 SHA-256 清单](./web-document-vendors.sha256)

## 版本、来源和下载物摘要

| 组件与版本 | 下载来源 | SHA-256（压缩文件原始字节） | 对应仓库内容 |
| --- | --- | --- | --- |
| PDF.js 6.5.438 | [npm · pdfjs-dist-6.5.438.tgz](https://registry.npmjs.org/pdfjs-dist/-/pdfjs-dist-6.5.438.tgz) | `7461aefcd27c4ef0dd76f9ca5760f09466eb6b3f934432670c12132e7b3d6faa` | 208 个。三个 `build/pdf*.min.mjs` 入口，以及 `cmaps/`、`standard_fonts/`、`iccs/`、`wasm/`、`image_decoders/` |
| Tesseract.js 7.0.0 | [npm · tesseract.js-7.0.0.tgz](https://registry.npmjs.org/tesseract.js/-/tesseract.js-7.0.0.tgz) | `9a93bf51c3387f945d10a24bf8b3a4bf2e45c7c7161b8242aafbaf9d3c4b606a` | 5 个文件 → `ocr/7.0.0/tesseract/`，含主脚本、Worker、两份打包许可证声明和项目许可证 |
| tesseract.js-core 7.0.0 | [npm · tesseract.js-core-7.0.0.tgz](https://registry.npmjs.org/tesseract.js-core/-/tesseract.js-core-7.0.0.tgz) | `ba584355515eaff877552022853c0e71f2cb70466e759d1d6940484929718ee0` | 原包全部 22 个文件 → `ocr/7.0.0/core/`，含普通、SIMD、relaxed SIMD 三类构建各自的完整与 LSTM 变体 |
| 简体中文模型（来源目录 4.0.0） | [Project Naptha · chi_sim.traineddata.gz](https://tessdata.projectnaptha.com/4.0.0/chi_sim.traineddata.gz) | `59388039851e4d1293d729c183fd8c1fa9bbbb959eed996e945024671e68c1d6` | `ocr/lang/chi_sim.traineddata.gz`，按仓库内 gzip 字节计算 |
| 英文模型（来源目录 4.0.0） | [Project Naptha · eng.traineddata.gz](https://tessdata.projectnaptha.com/4.0.0/eng.traineddata.gz) | `ed350f3752f81ee8f38769edc14d92d997dababe23b565c59879372cc46a2468` | `ocr/lang/eng.traineddata.gz`，按仓库内 gzip 字节计算 |
| MathJax 3.2.2 | [jsDelivr · 固定版本 es5 目录](https://cdn.jsdelivr.net/npm/mathjax@3.2.2/es5/)；[npm · 同版本对照包](https://registry.npmjs.org/mathjax/-/mathjax-3.2.2.tgz) | `1b9c0a1c44df864e915690558e72adb9cc5203360daefd385084ced3b6c64c09`（npm 对照包） | 下载脚本逐文件取 `es5/<相对路径>` → `mathjax/<相对路径>`。共 106 个，含入口、扩展、WOFF 字体与数学语音映射 |

PDF.js 6.5.438 下载物已核对 npm 注册表 SHA-512 和上表 SHA-256，208 个文件均与原包逐字节一致。MathJax 的 106 个文件也与原包一致，下载脚本列出的路径与仓库完全相符。[PDF.js 下载脚本](../../apps/web/libs/download-pdfjs.ps1) · [MathJax 下载脚本](../../apps/web/libs/download-mathjax.ps1)

Tesseract.js 7.0.0 主包（616,435 字节）和 core（16,935,308 字节）均已与 npm 注册表的 SHA-512 核对，再按下载物原始字节计算上表 SHA-256。仓库内的 5 个主包文件和 22 个 core 文件均与对应原包逐字节一致。[主包元数据](https://registry.npmjs.org/tesseract.js/7.0.0) · [core 元数据](https://registry.npmjs.org/tesseract.js-core/7.0.0) · [OCR 下载脚本](../../apps/web/libs/ocr/download-ocr.ps1)

模型 URL 沿用 5.1.1 清单记录的来源。7.0.0 下载脚本仅校验仓库内既有 gzip 文件的 SHA-256。中文和英文模型的本地摘要与基线一致，**两个模型的远端摘要均待复核**。

在 `apps/desktop` 运行 `pnpm run check:document-vendors`，可核对 Git 索引中将要提交的离线资源。命令逐项比较清单与 `apps/web/libs/` 的文件集合、SHA-256 和随包许可证，仅排除自有的三个下载脚本及两份说明。升级组件若调整许可证文件名，需要在同一改动中核对清单和检查脚本。Web CI 对检出的提交执行同一检查。[检查脚本](../../apps/desktop/scripts/check-document-vendors.mjs) · [工作流](../../.github/workflows/web-checks.yml)

附件取 Git blob 原始字节，以免 Windows 检出文本时转换 CRLF 改变摘要。复核其他历史提交时，在仓库根目录使用 Git Bash 和 `sha256sum`。

```bash
set -o pipefail
ref=HEAD  # 选择包含本清单的提交
git show "$ref:docs/universal/web-document-vendors.sha256" | while read -r expected file; do
  file=${file%$'\r'}
  actual=$(git cat-file blob "$ref:$file" | sha256sum) || exit 1
  if [ "${actual%% *}" != "$expected" ]; then echo "摘要不符 $file"; exit 1; fi
done
```

## 现有回归与逐项升级验收

以下命令均从 `apps/desktop` 运行。每次只替换一组组件，先用旧版跑同一组自建样本，再用候选版重跑。将下载物摘要、增删文件、字节数变化、测试结果和人工样本差异记在该次升级记录中；某项失败时保留样本与日志，恢复该组的资源及加载配置后复测。

### 1. PDF.js

- **先核对资源。** 主模块、Worker、沙箱、CMaps、字体、ICC 和解码器取自同一版 `pdfjs-dist`。同步核对 Web 备用的 jsDelivr 与 unpkg 地址、Worker 路径及资源基址。[加载入口](../../apps/web/pdf-import.js)
- **已有回归。** 运行 `node --test ../../test/dual-platform/document-formats.test.cjs ../../test/dual-platform/document-lifecycle.test.cjs`，检查坐标排序、文字层失败后使用轻量提取器，以及成功和失败时释放文档。再跑 `pnpm run test:documents`，验证真实文字 PDF 导入、预览、保存和重载。桌面 `pdfSmoke` 要求创建真实模块 Worker 并提取出 `DESKTOP SMOKE`，可检出 Web 轻量回退掩盖的失败。[格式测试](../../test/dual-platform/document-formats.test.cjs) · [生命周期测试](../../test/dual-platform/document-lifecycle.test.cjs) · [桌面冒烟](../../apps/desktop/scripts/smoke.mjs)
- **升级时补验。** 在阻断外网的 Web 与 WebView2 中导入自建多页中文文字 PDF，选用实际请求 CMap 或标准字体的样本；另用触发相应解码器的图像 PDF。记录命中的本地资源和加载方式，核对页序、汉字、选项及答案。纯扫描页应能进入 OCR 流程。现有最小文字样本无法覆盖所有字体、ICC 和图像编解码路径。

### 2. Tesseract.js

- **先核对资源。** 主脚本、Worker 与兼容的 core 作为一组；分别记录两个语言包的版本目录与摘要。确认本地及 Web 备用地址、`createWorker` 参数、模型加载与取消接口，比较整个 core 目录，避免旧 WASM 变体残留。[OCR 加载入口](../../apps/web/ocr-import.js)
- **已有回归。** 运行 `node --test ../../test/dual-platform/document-lifecycle.test.cjs`，检查识别失败、取消后重试、换源后迟到的结果及超大页面分配限制。`pnpm run test:documents` 会在阻断外网的 Edge 中识别真实中文扫描 PDF，使用 `chi_sim+eng`，检查原始结果含“北京”，在识别中取消并重试，再模拟人工校正、导入并核对重载后的答案。Web 用例还校验 OCR 输出的 DOCX 与回填。桌面 `ocrSmoke` 禁用英文模型缓存并断言结果非空，`documentSmoke` 另跑中文扫描导入。[生命周期测试](../../test/dual-platform/document-lifecycle.test.cjs) · [Web 页面测试](../../test/dual-platform/document-page.cjs) · [双端扫描样本](../../apps/desktop/scripts/document-smoke.mjs)
- **升级时补验。** 在断外网的 Web 和 WebView2 中，分别用新 profile 和运行过旧版的同源 profile 识别同一批英文、中文及中英混排样本。冷缓存检查本地 Worker、core 和模型请求，旧缓存升级核对实际引擎版本和模型缓存命中。分别在识别中取消并重试，对照人工校正前的文本核对题号、选项、数字与页序。记录普通、SIMD 和 relaxed SIMD 三类 core 实际命中的变体以及未覆盖的路径。

### 3. MathJax

- **先核对资源。** 离线入口为 `mathjax/tex-mml-chtml.js`。下载脚本固定 `3.2.2`，Web 备用 URL 使用浮动的 `@3`。升级时单独决定备用 URL 的版本并核对入口、加载器、扩展和字体路径。脚本遇到已有目录会跳过，单文件失败也会继续，须在空的临时目录取件并比较完整文件清单。[公式加载入口](../../apps/web/question-view.js) · [下载脚本](../../apps/web/libs/download-mathjax.ps1)
- **已有回归。** 运行 `node --test ../../test/dual-platform/question-view.test.cjs`，检查预热时保留调用方配置，并优先选择本地入口。桌面 `mathSmoke` 会调用真实 `typesetPromise` 渲染行内公式，断言产生 `mjx-container`。Web 文档导入测试只核对 DOCX 中 OMML 的文本表示，公式显示仍需独立验证。[预热测试](../../test/dual-platform/question-view.test.cjs) · [桌面冒烟](../../apps/desktop/scripts/smoke.mjs)
- **升级时补验。** 用有行内公式、块级分式和 AMS 多行公式的自建题库，在 Web 和 WebView2 断外网进入练习并切题、查看解析。检查扩展与字体均从本地加载，分式和对齐可读，反复切题没有旧公式残留或重复排版；保留同题前后截图。现有冒烟仅断言简单公式生成节点。

### 每组升级完成后

1. 用 `node --test test/prepare-web-actual.test.mjs` 核对生成的桌面资源。该用例比较第三方脚本、许可和选定离线资源的字节；全部资源的增删与摘要另按附件比对。[资源生成回归](../../apps/desktop/test/prepare-web-actual.test.mjs)
2. 运行 `pnpm test`、`pnpm run typecheck`、`pnpm run lint` 和 `pnpm run build`。Edge 已安装时运行 `pnpm run test:documents`。Web 用例使用本地 HTTP 和新浏览器上下文，仅允许同源请求。
3. 在 Windows 运行 `pnpm run build:test`，再运行 `pnpm run test:desktop`。后者使用带 `native-test` 的可执行文件和隔离的 WebView2 profile，核对远程请求、未捕获脚本错误和 CSP 违例均为零。记录运行时版本与实际断言结果。安装和覆盖升级仍按单独方案暂缓。[桌面运行说明](../../apps/desktop/README.md) · [安装验收记录](../superpowers/plans/2026-11-29-windows-install-upgrade-acceptance.md)

## 验证记录

5.7.284 基线的三个定向 Node 测试文件共 10 项通过。Edge 离线文档回归通过，中文扫描样本识别到“北京”，识别中取消后可重试，六组文档导入后均能重载。桌面资源生成回归在正常本机临时目录权限下通过。该次基线盘点未运行 WebView2 冒烟及安装验收。

PDF.js 6.5.438 的包内容、双端同样本对比、缓存及未覆盖项见[本次升级记录](../superpowers/plans/2026-11-29-pdfjs-6-5-upgrade.md)。

Tesseract.js 7.0.0 的同样本对比、Web 与 WebView2 离线 OCR、取消重试和缓存升级验收见 [Tesseract.js 7.0.0 升级记录](../superpowers/plans/2026-11-30-tesseract-7-upgrade.md)。
