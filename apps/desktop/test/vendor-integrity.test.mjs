import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../scripts/check-document-vendors.mjs', import.meta.url));
const project = fileURLToPath(new URL('../../../', import.meta.url));
const manifest = 'docs/universal/web-document-vendors.sha256';

test('离线组件按索引原字节验证摘要、完整文件集合与许可证', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'shiroha-vendor-integrity-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  // 即使从 Git 钩子运行，测试也只更新本次临时仓库的索引。
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^git_/i.test(name)));
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.GIT_CONFIG_GLOBAL = path.join(root, '.gitconfig');
  /** @param {...string} args */
  const git = (...args) => execFileSync('git', args, { cwd: root, env, stdio: 'pipe' });
  const check = () => execFileSync(process.execPath, [script], { cwd: root, env, stdio: 'pipe' });
  git('init', '--quiet');
  git('config', 'core.autocrlf', 'true');
  const recorded = await readFile(path.join(project, manifest), 'utf8');
  const licenses = recorded.trim().split(/\r?\n/).map((line) => line.slice(66)).filter((file) => /license/i.test(file));
  const sample = 'apps/web/libs/example.js';
  const files = [...licenses, sample];
  const hash = createHash('sha256').update('data\n').digest('hex');
  /** @param {string[]} names */
  const saveManifest = (names) => writeFile(path.join(root, manifest), names.map((file) => `${hash}  ${file}\n`).join(''));
  await mkdir(path.join(root, 'docs/universal'), { recursive: true });
  for (const file of files) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), 'data\r\n');
  }
  await saveManifest(files);
  git('add', '.');
  assert.match(check().toString(), /已核对/);
  await writeFile(path.join(root, sample), 'changed\r\n');
  git('add', sample);
  assert.throws(check, /摘要不符/);
  await saveManifest(licenses);
  git('add', manifest);
  assert.throws(check, /清单遗漏/);
  git('rm', '-f', sample);
  await saveManifest(files);
  git('add', manifest);
  assert.throws(check, /资源缺失/);
  git('rm', '-f', licenses[0]);
  await saveManifest(licenses.slice(1));
  git('add', manifest);
  assert.throws(check, /许可证缺失/);
});
