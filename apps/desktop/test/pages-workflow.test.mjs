import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

const workflows = new URL('../../../.github/workflows/', import.meta.url);
const execute = promisify(execFile);

/** @param {string} file */
async function readWorkflow(file) {
  return (await readFile(new URL(file, workflows), 'utf8')).replace(/\r\n/g, '\n');
}

test('Pages uploads only the checked main-push SHA and deploys that run artifact', async () => {
  const desktop = await readWorkflow('desktop.yml');
  const web = await readWorkflow('web-checks.yml');
  const pages = await readWorkflow('pages.yml');
  assert.match(desktop, /^ {2}web-checks:\n {4}uses: \.\/\.github\/workflows\/web-checks\.yml$/m);
  assert.match(desktop, /^ {2}pages:\n {4}needs: web-checks$/m);
  assert.match(desktop, /github\.event_name == 'push' && github\.ref == 'refs\/heads\/main'/);
  assert.match(desktop, /needs\.web-checks\.result == 'success'/);
  assert.match(desktop, /needs\.web-checks\.outputs\.checked_sha == github\.sha/);
  assert.match(desktop, /checked_sha: \$\{\{ needs\.web-checks\.outputs\.checked_sha \}\}/);
  assert.match(web, /value: \$\{\{ jobs\.web-checks\.outputs\.checked_sha \}\}/);
  assert.match(web, /checked_sha: \$\{\{ steps\.identity\.outputs\.sha \}\}/);
  assert.match(web, /\$commit = git rev-parse 'HEAD\^\{commit\}'/);
  assert.match(pages, /^on:\n {2}workflow_call:/m);
  assert.match(pages, /ref: \$\{\{ inputs\.checked_sha \}\}/);
  assert.match(pages, /test "\$\(git rev-parse 'HEAD\^\{commit\}'\)" = "\$GITHUB_SHA"/);
  assert.match(pages, /pnpm run styles:check[\s\S]*?uses: actions\/upload-pages-artifact@/);
  assert.match(pages, /artifact_name=github-pages-\$GITHUB_SHA-\$GITHUB_RUN_ATTEMPT/);

  const [build, deploy] = pages.split(/^ {2}deploy:\n/m);
  assert.doesNotMatch(build, /pages: write|id-token: write/);
  assert.match(deploy, /^ {4}needs: artifact$/m);
  assert.match(deploy, /artifact_name: \$\{\{ needs\.artifact\.outputs\.artifact_name \}\}/);
  assert.match(deploy, /if: steps\.head\.outputs\.current == 'true'\n {8}uses: actions\/deploy-pages@/);
  assert.match(deploy, /^ {6}group: github-pages\n {6}queue: max\n {6}cancel-in-progress: false$/m);

  const release = await readWorkflow('desktop-release.yml');
  assert.match(release, /uses: \.\/\.github\/workflows\/web-checks\.yml/);
  assert.doesNotMatch(release, /pages: write|id-token: write|workflows\/pages\.yml/);
});

test('Pages head check rejects out-of-order runs and fails closed on API errors', async (t) => {
  const pages = await readWorkflow('pages.yml');
  const step = pages.match(/^ {8}id: head\n[\s\S]*?^ {8}run: \|\n((?: {10}.*\n)+)/m);
  assert.ok(step);
  const script = step[1].replace(/^ {10}/gm, '');
  const repo = 'owner/repo';
  const oldSha = 'a'.repeat(40);
  const newSha = 'b'.repeat(40);
  const temporary = await mkdtemp(path.join(tmpdir(), 'shiroha-pages-'));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const output = path.join(temporary, 'output');
  /** @param {string} sha @param {string} head @param {number} status */
  const run = (sha, head, status) => execute('pwsh', ['-NoProfile', '-NonInteractive', '-Command', `
    function gh {
      if ($args[1] -ne 'repos/owner/repo/git/ref/heads/main') { throw 'Unexpected API request' }
      $global:LASTEXITCODE = ${status}
      '${head}'
    }
    ${script}
  `], { env: { ...process.env, GITHUB_REPOSITORY: repo, GITHUB_SHA: sha, GITHUB_OUTPUT: output } });

  await run(newSha, newSha, 0);
  await run(oldSha, newSha, 0);
  await assert.rejects(run(oldSha, oldSha, 1));
  const result = (await readFile(output, 'utf8')).trim().split(/\r?\n/);
  assert.deepEqual(result, ['current=true', 'current=false']);
});
