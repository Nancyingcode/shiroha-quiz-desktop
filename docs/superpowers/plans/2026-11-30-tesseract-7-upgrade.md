# Tesseract.js 7.0.0 离线 OCR 升级与回归记录

基线为本地 `main` 的 `a0b081a`，Tesseract.js 主包和 core 均为 5.1.1。候选分支为 `codex/web-tesseract-7`，两个包均固定到 7.0.0。两版使用相同的 PDF.js 6.5.438 和相同的英文、简体中文模型。

## 发布物和加载路径

| 项目 | 5.1.1 | 7.0.0 |
| --- | --- | --- |
| 主包 | 2 个脚本 | 2 个脚本、主许可证、2 份打包许可 |
| core | 16 个文件 | 22 个文件，增加 relaxed SIMD 和 relaxed SIMD LSTM |
| 合计（不含模型） | 30,684,876 字节 | 45,448,671 字节，增加 14,763,795 字节 |

下载脚本固定两个 npm 压缩包的 SHA-256，均核对过注册表 SHA-512 和解包后的随包文件。模拟损坏压缩包时，脚本报错并保留原安装目录。模型只做本地 SHA-256 校验，两份 gzip 的字节均与基线一致，**远端摘要仍待复核**。全部第三方文件共 343 项。[下载脚本](../../../apps/web/libs/ocr/download-ocr.ps1) · [来源与摘要](../../universal/web-document-vendors.md) · [逐文件 SHA-256](../../universal/web-document-vendors.sha256)

主脚本、Worker 和 core 改用同一个 `libs/ocr/7.0.0/` 目录，避免升级时命中同名的 5.x HTTP 资源。模型继续从 `libs/ocr/lang/` 加载，复用原 IndexedDB 缓存键。Web 本地来源失败后可尝试固定版本的 CDN。桌面只使用随包来源，准备资源时检查普通、SIMD、relaxed SIMD 三条 LSTM 路径及两个模型。[加载入口](../../../apps/web/ocr-import.js) · [桌面资源检查](../../../apps/desktop/scripts/prepare-web.mjs)

## 比较方法

- 固定输入。在两个版本、两个宿主上使用同一份[双页中英 JPEG 扫描 PDF](../../../test/dual-platform/fixtures/ocr-mixed-two-page.pdf)，SHA-256 为 `cba285cdd59e676ebedbac1ec1c5066467d948182d793c5b89c7ef79cc72a1d2`。逐页比较人工校正前的文本和引擎置信度。另跑已有的中文 JPEG 扫描题、[JPEG 2000 扫描题](../../../test/dual-platform/fixtures/scan-jpx.pdf)和桌面英文 `TEST` 图片。
- 冷缓存。通过隔离的 profile 或浏览器上下文阻断外网，从空 IndexedDB 开始识别，记录 Worker、实际选择的 core、模型 gzip 的请求和缓存键。Web 从站点子路径提供资源。
- 旧缓存升级。在同一来源用 5.1.1 识别并写入模型缓存，关闭页面或应用，再用 7.0.0 打开同一份缓存。核对引擎路径已切换、没有重新获取模型 gzip，并检查识别输出。桌面使用两个实际可执行文件和同一个隔离 WebView2 数据目录。
- 取消与重试。分别在加载语言和正在识别时取消。检查取消状态、重试入口和结果，旧 Worker 迟到后应释放且不能覆盖新一轮。另测初始化只通过 `errorHandler` 通知失败时能恢复操作并重试。[生命周期测试](../../../test/dual-platform/document-lifecycle.test.cjs)

## Edge 离线回归

Edge 158.0.4370.45 上的 `pnpm run test:documents` 在旧版通过 1/1，在候选通过 2/2。两版中文 JPEG 扫描题的原始文本逐字一致，置信度均为 80%。完成识别中取消、重试、人工校正、DOCX 导出及保存重载。候选常规回归还断言本地主包、Worker、选中的 core 和两个模型返回成功。新增用例挂起第一轮模型响应，在原页取消、重试，经历一次缺件失败并补回模型，最后放行第一轮响应，等待旧 Worker 关闭后再次核查结果。[Web 回归](../../../test/dual-platform/document-page.cjs)

在全新浏览器上下文中分别选择三种语言。下表为双页样本的第 1 页 / 第 2 页置信度，文本和页序也逐项比较。

| 语言 | 5.1.1 | 7.0.0 | 两版结果 |
| --- | --- | --- | --- |
| 英文 | 63 / 63 | 63 / 63 | 两页均为 `Jbat TEST 123`、`BV NEXT 456`，英文模型把汉字识别成了拉丁字母 |
| 简体中文 | 93 / 94 | 93 / 94 | 北京、上海、英文和数字均保留 |
| 简体中文 + 英文 | 93 / 94 | 93 / 94 | 北京、上海、英文和数字均保留 |

5.x 实际选择 SIMD-LSTM，7.x 选择 relaxed SIMD-LSTM。三种冷缓存场景均请求了各自需要的本地模型。旧版主包通过仅允许读 HTTP 缓存的请求核实已缓存。随后同源保留两个 IndexedDB 模型、关闭旧页并切换候选，只请求 7.0.0 引擎文件，模型 gzip 请求数为零。阻塞首个英文模型响应时点击取消，旧请求仍挂起时重试按钮已在 5 秒内恢复，重试后的输出与冷缓存相同。

另在 Edge 测试响应中分别模拟缺少 relaxed SIMD、同时缺少两种 SIMD 的能力探测结果。生产代码分别选到 SIMD-LSTM、普通 LSTM，两个真实 core 都完成了双页识别，与自然选择的 relaxed SIMD-LSTM 输出逐字相同。这两项是能力探针模拟，宿主 CPU 相同。

分别让本地主包、Worker、所选 core 或英文模型返回 HTTP 503。四次均按 Web 的备用策略尝试固定版本 CDN，被隔离代理拦截后显示失败。恢复本地资源后，在原页重试均成功。仅缺失 Worker 的一次记录到浏览器预期的 `importScripts` 加载错误。另在英文模型请求挂起时切换到 JPEG 2000 文件，简中识别得到“北京”（83%），放行旧响应后结果仍属于新文件。正常冷启动、暖升级和取消矩阵的应用外部请求、页面脚本异常均为零。

**故障后的资源释放仍有限制。** Worker 脚本、core 或模型缺失时，7.0.0 初始化失败前已经启动了 Worker，公开 API 没有返回可以调用 `terminate()` 的句柄。同页重试成功后，Edge 调试接口仍列出失败轮次的一个 Worker。主脚本本身缺失时计数为零。未测连续故障的进程内存增量。对于用户主动取消、随后初始化成功的旧轮次，回归已实际观察到 Worker 关闭。

## WebView2 离线回归

Windows 10 Pro x64（19045.6466），WebView2 158.0.4370.45。5.1.1 和 7.0.0 的 native-test 可执行文件 SHA-256 分别为 `39059814be07a9e8090290beff35a23ed67802b8b18d95aab1b35b36d0905275`、`7f28c9544c618447bc4cfd9fb625a44c607e98348c731cbf9f30094ef8198475`。两次启动都使用 `http://tauri.localhost`。普通 Windows x64 release 构建也已通过，可执行文件 SHA-256 为 `b78ca6cf1528393138c17c6ea937f155233cbd4caf43d17951b95fa380f90ae6`。

旧版从空库开始，冷启动时 Worker 实际请求了中英文两个本地 gzip。关闭旧版后，用候选打开同一个隔离 profile，主动阻断模型读取，候选仍完成识别。候选 Worker 和 relaxed SIMD-LSTM 均命中新版目录。两份 IndexedDB 解压模型在重开前后的长度、SHA-256 都相同。

| IndexedDB 键 | 字节数 | 解压缓存的 SHA-256 |
| --- | ---: | --- |
| `./chi_sim.traineddata` | 44,366,093 | `fc05d89ab31d8b4e226910f16a8bcbf78e43bae3e2580bb5feefd052efdab363` |
| `./eng.traineddata` | 23,466,654 | `daa0c97d651c19fba3b25e81317cd697e9908c8208090c94c3905381c23fc047` |

另用全新候选 profile 复跑，两个模型均从随包路径成功加载。冷、暖两轮在双页 JPEG 的三种语言选项上与 5.1.1 逐字一致，置信度同 Edge 表。单页 JPEG 2000 双语输出也与旧版一致（82%）。两轮都在真实语言加载和文字识别阶段分别触发取消，两次重试均成功，应用对外请求、页面脚本异常和 CSP 违例均为零。

在另一个空 profile 中使 Worker 第一次读取 `eng.traineddata.gz` 失败。界面显示模型读取错误，结果为空，开始按钮恢复。解除故障后同页重试，双语 JPEG 2000 样本识别到“北京”（82%）。全程未尝试 CDN，页面脚本异常和 CSP 违例均为零。

旧版相关桌面冒烟 5/5，候选完整 `pnpm run test:desktop` 65/65。英文 `TEST` 仍为 95%，中文 JPEG 仍为 80%，六种文档均能保存并重载。完整候选冒烟记录了 1,550 个本地请求，远程请求与页面脚本错误均为零。[桌面冒烟入口](../../../apps/desktop/scripts/smoke.mjs)

## 验证范围

严格类型检查、全量 lint、资源生成、Windows x64 release 与 native-test 两种构建通过。生命周期定向测试 8/8，包含模型初始化仅回调错误和初始化期间取消后立即重试。桌面资源回归核对了主包与 core 的脚本、三个可选 LSTM 入口、模型、许可证与打包声明。

`pnpm test` 的桌面部分通过 323 项，临时目录不区分大小写的一项按原条件跳过。共享部分首次通过 540/541，`source-loading.test.cjs` 的 `spaced-quotes` 子进程在并行构建期间触及原有 60 秒限时。该文件独立复跑通过 15/15。共享组先以两个进程完整复跑，通过 541/541。构建结束后按项目默认并发运行 `pnpm run test:shared`，再次通过 541/541。所有复跑保留原断言和超时值。

覆盖本机 Windows x64 与同版本 Edge、WebView2。普通和 SIMD core 已在 Edge 通过能力探针模拟实际执行，尚缺物理旧 CPU、最低支持的 WebView2 和其他浏览器实测。样本用于比较固定输出，未测大批量扫描的准确率、长文档峰值内存或长期反复失败的 Worker 驻留时间。安装包在干净虚拟机上的覆盖升级仍按原安排暂缓。

## 复跑入口

以下命令在 `apps/desktop` 下执行。Web 使用 Edge 和本地 HTTP 服务。桌面命令使用带 `native-test` 的原生程序及隔离 profile。

```powershell
node --test ../../test/dual-platform/document-lifecycle.test.cjs
node --test test/prepare-web-actual.test.mjs
pnpm run test:documents
pnpm run build:test
pnpm run test:desktop
```

重做跨版本对比时，让 5.1.1 基线和候选分别从独立目录提供同一份样本。冷启动为每个版本另建 profile。暖升级保留 5.1.1 写入的 profile、来源和端口，关闭旧程序，切换引擎后再录制模型请求。可以在候选的暖升级轮阻断两个 `.traineddata.gz` 来反证缓存命中。诊断日志放在本机忽略目录 `apps/desktop/.reports/tesseract-7/` 下的 `web/`、`desktop/`、`package/`。
