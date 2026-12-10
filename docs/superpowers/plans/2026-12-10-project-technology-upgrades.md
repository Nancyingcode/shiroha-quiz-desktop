# 项目技术升级分批实施计划

用户于 2026-12-10 确认[技术升级路线图](../specs/2026-12-10-project-technology-roadmap.md)。实施起点为 `511112b`，当前工作树为 `d530/shiroha-quiz-desktop`，分支为 `codex/shared-technology-upgrades`。每批由独立的 gpt-6.2-sol（xhigh）负责，主会话负责整合与验证。

## 第一批

1. 记录五组答案解析回归的基线。为现有答案解析模块接入严格类型检查，保留脚本加载路径及解析语义。用相同的双文件样本验证 HTTP、本地 HTML 和 WebView2 的预览、保存和重载。
2. 为 Pages 的检查依赖、制品提交身份、旧运行和 PR 权限补回归，再接入同一提交的 Web 检查。验证现有增量 lint 和桌面发布草稿的调用方式。
3. 执行桌面 typecheck、lint、test、Web 页面与文档检查、WebDAV、发行构建和隔离桌面冒烟。正式站点部署待下一次获准发布时回读运行记录。

### 第一批交付记录

Pages 使用同次 Web 检查输出的提交 SHA 创建制品，写权限仅用于部署。串行部署拿到执行机会后再次核对主线顶端。PR、合并队列和桌面草稿复用只读检查。定向回归覆盖成功、失败、过期运行及 GitHub API 失败，线上结果待下一次获准发布后回读。

答案解析通过原有浏览器 `strict checkJs`，独立规则回调、歧义题号索引、候选条目和可空返回均受检查。接入前实际复现隐式类型及全局对象错误，补上类型后通过。五组定向回归前后均为 33/33。第一批桌面测试 337 项通过、1 项按既有条件跳过，共享测试 591 项通过。全量 lint、类型检查、发行 EXE、native-test 构建均通过。Edge 离线文档 2/2、WebDAV 10/10、WebView2 79/79 通过。三端导入比较同一组题目、选项、答案、解析及保存重载结果。

首次 Edge 全量运行跨越了测试源码与预期文件的修改，两个双文件用例混用了旧的选项投影与新预期。固定工作树版本后，两项定向复跑通过，完整 `pnpm run test:web-platform` 复跑通过 282/282。

## 第二批

1. 在固定的合成题库和训练记录上测摘要查询、首次可用、第二窗刷新及内存，按同机五轮协议复测候选。仅在收益可复现且摘要、顺序、修订与完整导出等价时保留优化。
2. 单独测量离线 OCR 在正常、主动取消和多次缺件后同页重试的 Worker 数及内存，核对结果与人工校正。以实测决定修复范围。
3. 建立受管离线资源全清单检查，验证文件集合、摘要、许可证和 Git 原始字节的换行语义，并验证相关 CI 入口。

离线组件检查已接入 Web CI。使用当前索引核对 343 个资源的集合、SHA-256 和许可证，通过。隔离 Git 夹具验证了 Windows CRLF 检出、内容变更、清单遗漏、资源缺失，以及资源与清单同时删除许可证。[离线资源核验方法](../../universal/web-document-vendors.md)

大库摘要与 OCR 的固定环境、逐轮结果和复跑步骤见[专项实测记录](./2026-12-10-desktop-library-ocr-measurements.md)。

### 两批联合验证

| 工作树最终检查 | 实际结果 |
| --- | --- |
| Node 与浏览器类型、全量 lint、CSS 生成一致性、离线组件 | 全部通过，343 个资源的摘要和集合匹配 |
| 桌面与共享 Node 测试 | 桌面 338 项通过、1 项按文件系统条件跳过，共享 592 项通过 |
| Rust | rustfmt 及默认、`native-test` 两组 Clippy 通过。两组测试分别为 363 项通过、6 项按原有配置忽略 |
| Edge | 平台回归 282/282，真实离线文档及故障恢复 2/2。另跑 WebDAV 请求回归 10/10 |
| Windows | 发行 EXE 和隔离测试 EXE 构建通过。WebView2 既有流程 66/66、多窗口 10/10、迁移 3/3 |

## Windows 发行验收

核实可用的隔离 Windows 快照、候选制品和旧版安装器，按[已有方案](./2026-11-29-windows-install-upgrade-acceptance.md)分别登记联网新装、断网新装和带旧数据升级。换机使用双实体机和测试数据另验。按现场条件区分已验证、失败与阻塞。

### 2026-12-10 制品与环境核查

本轮 0.1.3 x64 NSIS 来自 `511112b` 加本次工作树的两批升级改动。`candidate-source.sha256` 登记了 621 个源文件，清单自身的 SHA-256 为 `3f1c4458a7d5207486d32bc1df794b225d1f3cf64cd5b4d22e9d1858c1429055`。两份候选已通过安装包完整性检查，签名状态均为 `NotSigned`。0.1.2 普通包取自原方案指定草稿，`release-metadata.json` 确认源提交为 `f1000634c6dcd8b8ddd00449c02a80391594e405`，`SHA256SUMS.txt` 和 GitHub 附件摘要均与本地回读一致。历史 `fee69fd` 制品属于上一批次。[历史验收记录](./2026-11-29-windows-install-upgrade-acceptance.md#2026-11-29-执行记录)

| 安装包 | 字节数 | SHA-256 |
| --- | ---: | --- |
| `Shiroha-Quiz_0.1.3_windows-x64-setup.exe` | 59,636,683 | `5e05f9dd984a92688a438f317b9495c4ccf2d7982f2c407ae8a9f5ab1e375ffc` |
| `Shiroha-Quiz_0.1.3_windows-x64-offline-setup.exe` | 358,182,545 | `466f26359422a7f1085c096eed0fcff6d1911d4c97bfcc8069cec8d3d8344c9a` |
| `Shiroha-Quiz_0.1.2_windows-x64-setup.exe` | 54,178,355 | `95c0be78818a7f8f918bd92eed261239309ca81f5fced1ba2c81dfa446dfd8aa` |

本地证据及安装器位于 `apps/desktop/.reports/install-acceptance/2026-12-10-technology-upgrades/`。三份安装器和包含三道合成题及内嵌图片的 JSON 已制成只读传输 ISO，逐项拆包回读的文件大小和摘要与源文件一致。

宿主为 Windows x64 `26300.9974`，系统级 WebView2 为 `158.0.4370.61`。VirtualBox `7.2.22r175245` 支持硬件虚拟化与嵌套分页。环境核查开始时仅有一台已关机的 Windows 7 x64 项目客体，带两份快照。Windows 10 评估镜像未在 VirtualBox 已登记介质或现存项目验收路径中找到，重新从微软端点获取。[微软镜像校验表](https://download.microsoft.com/download/c/1/1/c11d2ca5-967c-45c0-bc7d-2d9ca3f1fe07/Windows10Enterprise22H2HashValues.pdf)

分段下载并回读了 Windows 10 Enterprise LTSC 2021 Evaluation EN-US x64 镜像，共 4,898,582,528 字节，SHA-256 `e4ab2e3535be5748252a8d5d57539a6e59be8d6726345ee10e7afd2cb89fefb5` 与微软校验表一致。VirtualBox 识别出安装镜像。新建的 `Shiroha-Win10-20261210-Acceptance` 配置了专用动态磁盘并断开全部客体网卡。无界面和图形命令入口都在启动客体前退出，`VBoxHardening.log` 记录 `Error -104 in supR3HardenedWinReSpawn` 和 `Error relaunching VirtualBox VM process: 5`。驱动与服务当时均在运行，重查客体仍关机。

便携 QEMU 使用官网收录的 Windows x64 `20261205` 制品，按发布方 SHA-512 核验后仅解包到验收目录。初次探针退出 `0xC0000135`，导入表查出缺两项 OpenSSL 3 DLL。用本机 Git for Windows 的同名库补齐便携副本后，`qemu-img` 建成独立 qcow2，QEMU 系统进程仍停在 `Error` 窗口，宿主回环的监视端口拒绝连接。对话框正文未能读取，无法进一步定位。已核对进程路径及来宾参数并结束本次测试进程，未进入来宾 Windows 安装向导。[QEMU Windows 制品来源](https://www.qemu.org/download/#windows)

### 本轮结果

| 场景 | 状态 | 阻塞点 |
| --- | --- | --- |
| A · 普通包联网新装 | 阻塞，未执行 | 尚无能启动且可还原、经注册表检测缺少 WebView2 的 Windows x64 基线。未能检查微软引导下载、首启和持久保存。 |
| B · 离线包断网新装 | 阻塞，未执行 | 新客体配置已断网，但未进入 Windows，无法取得干净快照及安装前后 WebView2、断网首启和重开证据。 |
| C · 从 0.1.2 带数据覆盖升级 | 阻塞，未执行 | 旧包、新包和合成题库已备齐。缺可启动的独立 Windows x64 环境，无法创建旧版安装及数据快照，也未执行同用户覆盖升级和内容对照。 |

恢复时使用可还原且无真实用户数据的 Windows x64 客体。A、B 共用一份缺少 WebView2 的干净基线并分别从快照开始，C 可使用另一个干净客体或快照。从来宾内读回包摘要后，按现有安装方案登记 Windows 构建、WebView2 和应用数据证据。[场景步骤和通过条件](./2026-11-29-windows-install-upgrade-acceptance.md)

双实体机换机验收阻塞。当前环境只提供一台宿主，未见可移动逻辑卷，已连接磁盘设备清单中未识别到 USB 存储。真实 USB 复制、另一台 Windows 电脑恢复、系统文件对话框及两端应用重启需要实物环境。[既有同机迁移验证](./2026-12-02-desktop-data-migration.md#实施与验证记录)
