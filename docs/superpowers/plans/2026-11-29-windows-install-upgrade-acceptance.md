# Windows 安装与升级验收方案

2026-11-29 · 候选构建完成 · 虚拟机验收暂缓

本轮使用 x64 NSIS 安装包，验证缺少 WebView2 时联网新装、缺少 WebView2 时断网新装，以及带测试题库覆盖升级。方案位于 `codex/desktop-install-acceptance`，基于本地 `main` 的 `fee69fde478906bd8bba33c340f552b89fda3955`。执行时登记验收人、日期和制品来源。 [桌面安装说明](../../../apps/desktop/README.md#候选安装包与人工升级)

## 固定安装包

| 用途 | 制品与来源 |
| --- | --- |
| 新版普通包 | 从 `fee69fd` 构建 `0.1.3` x64 NSIS，归档为 `Shiroha-Quiz_0.1.3_windows-x64-setup.exe`。使用 `downloadBootstrapper`。 |
| 新版离线包 | 从同一提交构建并归档为 `Shiroha-Quiz_0.1.3_windows-x64-offline-setup.exe`。使用 `offlineInstaller`，包含完整 WebView2 安装程序。 |
| 升级起点 | `desktop-v0.1.2` 指向 `f1000634c6dcd8b8ddd00449c02a80391594e405`，应用标识和当前用户安装方式与候选一致。优先使用该 [发布草稿](https://github.com/Nancyingcode/shiroha-quiz-desktop/releases/tag/untagged-0a0aa0bb4a0765d13532) 的 `Shiroha-Quiz_0.1.2_windows-x64-setup.exe`。无法取得附件时，在独立工作树按旧标签的 `package-lock.json` 执行 `npm ci` 和 `npm run build:nsis`，将结果登记为从旧标签本地重建。 |

新版在构建机的 `apps/desktop` 运行 `pnpm run build --target x86_64-pc-windows-msvc`，再运行 `pnpm run bundle:nsis`。立即按表另存普通包，再运行 `pnpm run bundle:offline` 并另存离线包，两次打包使用同名输出路径。公开的 `desktop-v0.1.3` 预发布对应 `e0764bf`，若另行复验该版本，按它的实际提交单独登记。 [发布构建流程](../../../.github/DESKTOP_RELEASE.md#检查与草稿) · [Tauri 安装模式](https://v2.tauri.app/distribute/windows-installer/#webview2-installation-options)

为每个包登记版本、源提交、文件名、字节数和 SHA-256，拷入虚拟机后用 `Get-FileHash -Algorithm SHA256 -LiteralPath <安装包路径>` 回读。草稿附件同时核对同批 `release-metadata.json` 与 `SHA256SUMS.txt`。证据可放在本地 `apps/desktop/.reports/install-acceptance/<验收批次>/`。

## 虚拟机基线与 WebView2 判定

- 使用独立 Windows x64 虚拟机和标准本地用户，安装入口使用正常发行 NSIS，记录 `winver` 显示的 Windows 版本、内部版本号和架构。
- 场景 A、B 分别从同一份断网制备的干净快照开始。快照中没有 Shiroha Quiz 安装登记、本应用数据或有效的 WebView2 登记，也未配置指定的 WebView2 目录或 Edge 预览渠道。可用本地挂载介质将对应安装包复制到客体磁盘。
- Windows 11 随系统提供 Evergreen WebView2。缺运行时的两项优先选择实测确实缺失 WebView2 的干净 Windows x64 镜像，例如符合条件的 Windows 10 快照。若手头镜像已有 WebView2 且缺少可用的干净基线，将 A、B 记为阻塞，保留检测输出。 [微软 WebView2 分发说明](https://learn.microsoft.com/en-us/microsoft-edge/webview2/concepts/distribution)
- 场景 C 使用一份基线干净、可安装旧版的 Windows x64 虚拟机。升级前后的应用、安装器和数据检查全部使用同一用户。

在验收用户的 **64 位 PowerShell** 运行下列只读检查，保存每次输出。两个位置都缺键，或各自的 `pv` 为空或 `0.0.0.0`，才能判为缺失。任一位置的 `pv` 大于 `0.0.0.0` 表示已安装，记录实际值和作用域。读取出错或版本格式异常时排查后再判定。 [微软 WebView2 检测方法](https://learn.microsoft.com/en-us/microsoft-edge/webview2/concepts/distribution#detect-if-a-webview2-runtime-is-already-installed)

```powershell
$runtimeId = '{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}'
$runtimeKeys = @(
  "HKLM:\SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\$runtimeId"
  "HKCU:\Software\Microsoft\EdgeUpdate\Clients\$runtimeId"
)
foreach ($runtimePath in $runtimeKeys) {
  $present = Test-Path -LiteralPath $runtimePath -ErrorAction Stop
  $version = if ($present) {
    (Get-Item -LiteralPath $runtimePath -ErrorAction Stop).GetValue('pv')
  }
  [pscustomobject]@{ Path = $runtimePath; KeyPresent = $present; Version = $version }
}
```

## A · 缺少 WebView2 时用普通包联网新装

1. 恢复干净快照，确认 Windows 和应用数据基线。接通客体网络，确认能访问微软下载服务，启动前立即重查两处 `pv`。若系统在接通网络时已经补装 WebView2，从快照重试并记录发生时机。
2. 用标准用户双击普通包，按当前用户安装。从安装详情、安装器子进程或对应的更新日志中确认 WebView2 引导程序由本次安装触发。
3. 安装后复查 `pv`，在 Windows“已安装的应用”（或“应用和功能”）核对版本为 `0.1.3`。从已安装入口启动应用，打开自带题库或本地测试题库，完成一道练习并保存，关闭重开后确认记录可见。

**通过条件**是启动安装器时 `pv` 缺失，安装器完成 WebView2 部署，随后 `pv` 有效，应用能打开、作答并持久保存。保留安装前后 `pv`、下载或引导程序证据、版本登记和应用截图。

## B · 缺少 WebView2 时用离线包断网新装

1. 恢复同一干净快照，在虚拟机管理器确认客体全部网卡已断开。将离线包和本地测试材料从挂载介质复制到客体磁盘，保存网卡状态和安装前 `pv` 输出。
2. 双击离线包，按当前用户安装。客体从安装开始到首次启动、练习和应用重开都保持断网。
3. 断网状态下复查 `pv`，核对已安装版本为 `0.1.3`，从已安装入口启动，完成一道练习并保存，关闭重开后确认记录可见。

**通过条件**是全程断网，安装前 `pv` 缺失，安装后 `pv` 有效，应用在断网状态下仍能完成本地练习与保存。保留断网证据、安装前后 `pv`、安装结果和应用截图。

## C · 带测试题库从 0.1.2 覆盖升级到 0.1.3

1. 用旧版普通包安装 `0.1.2`，从已安装入口打开。创建普通 JSON 题库“Windows 升级验收”，用 `groupName` 指定分组“安装验收”，按下表填写 3 道题，每题 1 分。给 Q03 题干添加一张写有 `Win-Q03` 的自制 PNG，题干的 Markdown 图片链接填入该 PNG 的 Base64 数据 URI。导入时确认预览可读、图片清晰，再入库。 [普通题库 JSON 示例](../../标准题库格式示例/标准题库格式示例.md#std-16)
2. 在旧版收藏 Q03，只练这 3 题，按表提交，确认生成 1 条训练记录。关闭重开旧版，核对题库、收藏、错题和复盘从磁盘恢复。在“设置/导出”导出含图片备份 ZIP，确认能打开且含题库、媒体和练习数据，另存并记录 SHA-256。
3. 退出旧版，确认旧版应用进程结束，保存升级前快照。记录旧版的安装路径、Windows 登记版本和实际数据目录。发行数据根应为 `%LOCALAPPDATA%\com.yiqiu.shirohaquiz.desktop\local-data`。保持同一 Windows 用户和旧安装登记，直接运行新版普通包，沿用原安装路径，按安装器的更新提示保留应用数据。 [桌面数据目录与恢复说明](../../../apps/desktop/README.md#资源与数据)
4. 从安装入口启动，核对原安装记录已更新为 `0.1.3`，实际程序路径与原安装位置一致。首启时先逐项核对下列旧数据，然后导出新版含图 ZIP，按题库和题目比对有效数据及媒体内容。记录两个 ZIP 的 SHA-256 以定位证据，升级结果以内容对照和应用内显示为准。
5. 关闭重开新版并复核，再收藏 Q02 并关闭重开。确认新收藏可持久写入，升级前的 Q03 收藏及原训练记录仍能打开。

| 题目 | 类型与选项 | 参考答案 | 旧版作答 |
| --- | --- | --- | --- |
| Q01 · 一加一等于多少 | 单选，A 二、B 三 | A | B |
| Q02 · 哪些是偶数 | 多选，A 二、B 三、C 四 | A、C | A、C |
| Q03 · 图片上的文字是什么 | 含图单选，A Win-Q03、B Win-Q04 | A | A |

**通过条件**是覆盖升级后仍有同一测试题库和分组、3 道题及原题型和答案、Q03 可辨认图片、Q03 收藏、Q01 错题（错误次数为 1，原选 B）、1 条训练记录（3 题、2 对 1 错，得分 2，满分 3，复盘可查看原选项和参考答案）。首启与重开均能读取，并能持久保存新增收藏。

## 结果与失败处理

| 场景 | 结果 | 最低证据 |
| --- | --- | --- |
| A 普通包缺运行时新装 | 暂缓，未执行 | Windows 版本、包 SHA-256、安装前后 `pv`、下载或引导过程、首次启动和保存。 |
| B 离线包断网新装 | 暂缓，未执行 | Windows 版本、包 SHA-256、客体断网状态、安装前后 `pv`、离线首启和保存。 |
| C 旧版带数据覆盖升级 | 暂缓，未执行 | 两个包的版本、源提交和 SHA-256，安装版本登记，升级前后题库、题图、收藏、错题、训练记录及备份证据。 |

每项按通过、失败或阻塞登记。缺干净基线、未能证明断网或制品来源不符记为阻塞。具备起点后出现安装失败、首次启动异常、漏题漏图或记录丢失记为失败，先保全错误和现场。虚拟机复位前把证据和备份移到验收目录。升级失败时另存失败快照以保全完整数据目录，使用升级前快照中的旧安装和旧数据复跑。三项都通过后，验收结论写明实际 Windows 构建、WebView2 版本和制品摘要。

## 2026-11-29 执行记录

### 构建与制品回读

构建工作树的跟踪文件与本地 `main` 的 `fee69fde478906bd8bba33c340f552b89fda3955` 一致。使用 Node.js `24.22.2`、pnpm `12.16.1` 和 Rust `1.99.1`，先编译正常 x64 发行程序，再顺序归档两种 NSIS 包。两次打包的安装包完整性检查均通过，候选签名状态均为 `NotSigned`。

| 安装包 | 字节数 | SHA-256 |
| --- | ---: | --- |
| `Shiroha-Quiz_0.1.3_windows-x64-setup.exe` | 54,500,532 | `59f8fa33592ed39cffdd35bd213b805bddbd6b008f9f0efe1b1740bdc12ed35d` |
| `Shiroha-Quiz_0.1.3_windows-x64-offline-setup.exe` | 352,675,630 | `a565073c8a2b6381ee41d01b7f5eae2766a60d50d94847493fe619675124ccb1` |

首次离线打包停在运行时下载。从 Tauri 使用的同一微软地址分段取得运行时，验证 Microsoft Authenticode 签名后填入对应缓存，再用项目原有命令打包成功。重试日志报告 `__TAURI_BUNDLE_TYPE` 标记查找警告。拆包回读确认两个应用主程序均为 AMD64、版本均为 `0.1.3`，SHA-256 都是 `1af0bd3fba1010cb11ced86e0661001cf979c168fa004b54987c18d2a1707525`。

离线包的内嵌运行时大小为 294,302,984 字节。拆出的文件与已校验的微软下载文件 SHA-256 一致，均为 `45769d66809a9652050f8a91ab5329881b65cc4123fe7c733841deefbef91bf6`。

制品和证据保存在任务工作树的 `apps/desktop/.reports/install-acceptance/2026-11-29-fee69fd/`。关键记录包括 `SHA256SUMS.txt`、`build-metadata.json`、`bundle-offline-retry.log`、`app-payloads.json` 和 `embedded-webview2.json`。

### 验收暂缓与环境记录

- 宿主为 Windows 10 Pro 22H2 `19045.6466`。读取到 Hyper-V、Windows Hypervisor Platform 和 Windows Sandbox 均处于禁用状态。用户确认当前没有可用的隔离虚拟机。便携 QEMU 和 MSYS2 的文件传输多次超时，暂缓时尚未启动 Windows 客体。
- 已取得 SHA-256 与微软 EN-US x64 记录一致的 Windows 10 LTSC 2021 评估 ISO。带三道题的普通 JSON 与题图已准备，存于证据目录的 `fixtures/`。 [微软镜像校验表](https://download.microsoft.com/download/c/1/1/c11d2ca5-967c-45c0-bc7d-2d9ca3f1fe07/Windows10Enterprise22H2HashValues.pdf)
- 已核对本机 `0.1.2` 离线包与旧版发布草稿附件的 SHA-256 一致。场景 C 方案中指定的旧版普通包尚待取用。

根据用户指示，三项虚拟机验收本轮暂缓。可用证据为构建、签名、摘要及拆包检查。安装、断网运行和升级后数据保留仍待验证。
