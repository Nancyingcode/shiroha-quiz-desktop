import { constants } from 'node:buffer';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';

const manifest = 'docs/universal/web-document-vendors.sha256';
const directory = 'apps/web/libs/';
const projectFiles = new Set(['README.txt', 'download-mathjax.ps1', 'download-pdfjs.ps1', 'ocr/README.txt', 'ocr/download-ocr.ps1']);
// 即使资源和清单同时删除，随组件分发的授权文件仍须经维护者核对。
const licenses = [
  'cmaps/LICENSE', 'iccs/LICENSE',
  'standard_fonts/LICENSE_FOXIT', 'standard_fonts/LICENSE_LIBERATION',
  ...['JBIG2', 'OPENJPEG', 'PDFJS_JBIG2', 'PDFJS_OPENJPEG', 'PDFJS_QCMS', 'PDFJS_QUICKJS', 'QCMS', 'QUICKJS']
    .map((name) => `wasm/LICENSE_${name}`),
  'ocr/7.0.0/core/LICENSE', 'ocr/7.0.0/tesseract/LICENSE.md',
  'ocr/7.0.0/tesseract/tesseract.min.js.LICENSE.txt', 'ocr/7.0.0/tesseract/worker.min.js.LICENSE.txt',
];

const root = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
// 从同一次索引快照读取对象 ID，Windows 工作区的换行转换不参与第三方字节校验。
const staged = execFileSync('git', ['ls-files', '--stage', '-z', '--', manifest, directory], { cwd: root }).toString();
/** @type {Map<string, string>} */
const blobs = new Map();
for (const record of staged.split('\0').filter(Boolean)) {
  const match = /^100(?:644|755) ([a-f0-9]+) 0\t(.+)$/u.exec(record);
  if (!match) { throw new Error(`资源类型或索引状态异常 ${record}`); }
  blobs.set(match[2], match[1]);
}

/** @param {string} file */
function readBlob(file) {
  const id = blobs.get(file);
  if (!id) { throw new Error(`资源缺失 ${file}`); }
  return execFileSync('git', ['cat-file', 'blob', id], { cwd: root, maxBuffer: constants.MAX_LENGTH });
}

/** @type {Map<string, string>} */
const hashes = new Map();
for (const line of readBlob(manifest).toString('utf8').trimEnd().split(/\r?\n/)) {
  const entry = /^([a-f0-9]{64}) {2}(apps\/web\/libs\/.+)$/u.exec(line);
  if (!entry || hashes.has(entry[2]) || projectFiles.has(entry[2].slice(directory.length))) {
    throw new Error(`无效清单记录 ${line}`);
  }
  hashes.set(entry[2], entry[1]);
}
for (const license of licenses) {
  if (!hashes.has(directory + license)) { throw new Error(`许可证缺失 ${license}`); }
}
for (const file of blobs.keys()) {
  if (file !== manifest && !projectFiles.has(file.slice(directory.length)) && !hashes.has(file)) {
    throw new Error(`清单遗漏 ${file}`);
  }
}
for (const [file, expected] of hashes) {
  if (createHash('sha256').update(readBlob(file)).digest('hex') !== expected) {
    throw new Error(`摘要不符 ${file}`);
  }
}
console.log(`已核对 ${hashes.size} 个离线组件文件及随包许可证。`);
