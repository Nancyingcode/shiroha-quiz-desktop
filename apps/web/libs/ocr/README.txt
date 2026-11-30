OCR 离线扩展说明

Web 与 Windows 桌面共用 Tesseract.js 7.0.0 和 tesseract.js-core 7.0.0。
扫描 PDF 可在导入页使用 OCR；核对识别结果后可填回导入框，或下载可编辑的 DOCX。

随包资源：
  - 7.0.0/tesseract/：主脚本、Worker 与许可证
  - 7.0.0/core/：WASM 引擎，含普通、SIMD 和 relaxed SIMD 构建
  - lang/chi_sim.traineddata.gz：简体中文模型
  - lang/eng.traineddata.gz：英文模型，用于字母选项、数字与中英混排

需要重新获取引擎时运行 .\download-ocr.ps1。脚本只下载两个固定版本的 npm 包，
校验压缩包 SHA-256 后再替换版本目录。两个仓库模型按本地 SHA-256 校验并保留。
模型远端副本的摘要待复核。已有上述随包资源即可断网识别。

OCR 结果可能有错字、漏字和段落错位，导入题库前需人工核对。
扫描 PDF 导出的 DOCX 使用识别后的文本，不保证还原原始排版。
部分浏览器限制 file:// 页面加载 Worker，测试 Web 离线运行时请通过本地 HTTP 服务打开。
