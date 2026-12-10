import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { releaseContext, validateVersions, initializeRelease, stageArtifact, finalizeRelease, verifyRelease, releaseDirectory, binaryNames } from '../scripts/release-artifacts.mjs';
import { createReleaseDraft } from '../scripts/release-github.mjs';
import { ensureInstallerIntegrity } from '../scripts/installer-integrity.mjs';

const input = {
  ref: 'refs/tags/desktop-v0.1.0',
  commit: 'a'.repeat(40),
  repository: 'example/quiz',
  runId: '1234',
  runAttempt: '1',
};
const executable = 'src-tauri/target/x86_64-pc-windows-msvc/release/shiroha-quiz-desktop.exe';
const installer = 'src-tauri/target/x86_64-pc-windows-msvc/release/bundle/nsis/Shiroha Quiz_0.1.0_x64-setup.exe';

/** @param {import('node:test').TestContext} t */
async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'shiroha-release-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'src-tauri'), { recursive: true });
  await writeFile(path.join(root, 'package.json'), JSON.stringify({ version: '0.1.0' }));
  await writeFile(path.join(root, 'src-tauri/tauri.conf.json'), JSON.stringify({ version: '0.1.0' }));
  await writeFile(path.join(root, 'src-tauri/Cargo.toml'), '[package]\nname = "shiroha-quiz-desktop"\nversion = "0.1.0"\n');
  await writeFile(path.join(root, 'src-tauri/Cargo.lock'), 'version = 4\n\n[[package]]\nname = "dependency"\nversion = "2.0.0"\n\n[[package]]\nname = "shiroha-quiz-desktop"\nversion = "0.1.0"\n');
  const context = releaseContext(input);
  /** @param {string} relative @param {string} contents */
  const put = async (relative, contents) => {
    const file = path.join(root, relative);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, contents);
  };
  const collect = async () => {
    await initializeRelease(root, context);
    await put(executable, 'MZ standalone');
    await stageArtifact(root, context, 'exe');
    await put(installer, 'MZ online installer');
    await stageArtifact(root, context, 'nsis');
    await put(installer, 'MZ offline installer');
    await stageArtifact(root, context, 'offline');
    await finalizeRelease(root, context);
  };
  return { root, context, put, collect, output: releaseDirectory(root, context) };
}

test('release accepts only explicit desktop version tags and safe run identities', () => {
  assert.equal(releaseContext(input).version, '0.1.0');
  for (const ref of ['refs/heads/main', 'desktop-v0.1.0', 'refs/tags/v0.1.0', 'refs/tags/desktop-v01.2.3', 'refs/tags/desktop-v0.1.0-beta', 'refs/tags/desktop-v0.1.0\n']) {
    assert.throws(() => releaseContext({ ...input, ref }));
  }
  for (const change of [{ commit: 'main' }, { runId: '../1234' }, { runAttempt: '0' }, { repository: '../quiz' }, { repository: 'example/quiz;echo' }]) {
    assert.throws(() => releaseContext({ ...input, ...change }));
  }
});

test('CLI context uses the resolved commit even when the event identifies an annotated tag object', () => {
  const moduleUrl = new URL('../scripts/release-artifacts.mjs', import.meta.url).href;
  const output = execFileSync(process.execPath, ['--input-type=module', '-e', `import { contextFromEnvironment } from ${JSON.stringify(moduleUrl)}; console.log(contextFromEnvironment().commit);`], {
    encoding: 'utf8',
    env: { ...process.env, GITHUB_REF: input.ref, GITHUB_SHA: 'c'.repeat(40), RELEASE_COMMIT: input.commit, GITHUB_REPOSITORY: input.repository, GITHUB_RUN_ID: input.runId, GITHUB_RUN_ATTEMPT: input.runAttempt },
  });
  assert.equal(output.trim(), input.commit);
});

test('release validates application versions without installed dependencies or an npm lockfile', async (t) => {
  const f = await fixture(t);
  await validateVersions(f.root, f.context);
  const files = ['package.json', 'src-tauri/tauri.conf.json', 'src-tauri/Cargo.toml', 'src-tauri/Cargo.lock'];
  for (const file of files) {
    const original = await readFile(path.join(f.root, file), 'utf8');
    const changed = original.replace('0.1.0', '0.2.0');
    await f.put(file, changed);
    await assert.rejects(validateVersions(f.root, f.context), /version|版本/i);
    assert.equal(await readFile(path.join(f.root, file), 'utf8'), changed);
    await f.put(file, original);
  }
});

test('collects each build before the shared NSIS output is overwritten and hashes final bytes', async (t) => {
  const f = await fixture(t);
  await f.collect();
  const names = binaryNames(f.context);
  assert.equal(await readFile(path.join(f.output, names.nsis), 'utf8'), 'MZ online installer');
  assert.equal(await readFile(path.join(f.output, names.offline), 'utf8'), 'MZ offline installer');
  const sums = await readFile(path.join(f.output, 'SHA256SUMS.txt'), 'utf8');
  const digest = createHash('sha256').update('MZ online installer').digest('hex');
  assert.ok(sums.includes(`${digest}  ${names.nsis}\n`));
  const assets = await verifyRelease(f.root, f.context);
  assert.equal(assets.length, 5);
  assert.ok(assets.every((file) => !file.includes('native-test')));
  const notes = await readFile(path.join(f.output, 'release-notes.md'), 'utf8');
  for (const name of Object.values(names)) {
    const url = `https://github.com/${f.context.repository}/releases/download/${f.context.tag}/${name}`;
    assert.ok(notes.includes(`| [${name}](${url}) |`), `Missing download link for ${name}`);
  }
  assert.match(notes, /未签名/);
  assert.match(notes, /尚未|未完成/);
  assert.match(notes, /CodeBuddy/);
  assert.match(notes, /SHA256/);
});

test('rejects duplicate runs and files, missing or empty output, and unexpected build kinds', async (t) => {
  const f = await fixture(t);
  await initializeRelease(f.root, f.context);
  await assert.rejects(initializeRelease(f.root, f.context), /EEXIST/);
  await f.put('src-tauri/target/release/shiroha-quiz-desktop.exe', 'MZ stale host build');
  await f.put('src-tauri/target/native-test/release/shiroha-quiz-desktop.exe', 'MZ test build');
  await assert.rejects(stageArtifact(f.root, f.context, 'exe'), /ENOENT/);
  await f.put(executable, '');
  await assert.rejects(stageArtifact(f.root, f.context, 'exe'), /empty|非空/i);
  await f.put(executable, 'MZ standalone');
  await stageArtifact(f.root, f.context, 'exe');
  await assert.rejects(stageArtifact(f.root, f.context, 'exe'), /EEXIST/);
  await assert.rejects(stageArtifact(f.root, f.context, '../native-test'), /kind|类型/i);
  await assert.rejects(finalizeRelease(f.root, f.context), /ENOENT/);
  assert.equal(await readFile(path.join(f.output, binaryNames(f.context).exe), 'utf8'), 'MZ standalone');
});

test('rejects two installer labels containing the same build', async (t) => {
  const f = await fixture(t);
  await initializeRelease(f.root, f.context);
  await f.put(executable, 'MZ standalone');
  await stageArtifact(f.root, f.context, 'exe');
  await f.put(installer, 'MZ only one installer');
  await stageArtifact(f.root, f.context, 'nsis');
  await stageArtifact(f.root, f.context, 'offline');
  await assert.rejects(finalizeRelease(f.root, f.context), /identical|相同/i);
});

test('release copies inherited low-integrity installers safely and rejects relabeled assets', {
  skip: process.platform !== 'win32',
}, async (t) => {
  const f = await fixture(t);
  await initializeRelease(f.root, f.context);
  execFileSync('icacls.exe', [f.output, '/setintegritylevel', '(OI)(CI)L'], { windowsHide: true });
  await f.put(executable, 'MZ standalone');
  await stageArtifact(f.root, f.context, 'exe');
  for (const kind of /** @type {const} */ (['nsis', 'offline'])) {
    await f.put(installer, `MZ ${kind} installer`);
    await stageArtifact(f.root, f.context, kind);
    await ensureInstallerIntegrity(path.join(f.output, binaryNames(f.context)[kind]), { repair: false });
  }
  await finalizeRelease(f.root, f.context);
  const collected = path.join(f.output, binaryNames(f.context).offline);
  execFileSync('icacls.exe', [collected, '/setintegritylevel', 'L'], { windowsHide: true });
  await assert.rejects(verifyRelease(f.root, f.context), /低完整性/);
});

test('rejects junctions in source and output paths without touching the destination', async (t) => {
  const f = await fixture(t);
  const external = await mkdtemp(path.join(os.tmpdir(), 'shiroha-release-external-'));
  t.after(() => rm(external, { recursive: true, force: true }));
  await writeFile(path.join(external, 'keep.txt'), 'keep');
  await symlink(external, path.join(f.root, '.reports'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(initializeRelease(f.root, f.context), /link|链接/i);
  await rm(path.join(f.root, '.reports'));
  await initializeRelease(f.root, f.context);
  await symlink(external, path.join(f.root, 'src-tauri/target'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(stageArtifact(f.root, f.context, 'exe'), /link|链接/i);
  assert.deepEqual(await readdir(external), ['keep.txt']);
});

test('verifier rejects tampered bytes, metadata, notes, checksums and extra files', async (t) => {
  const f = await fixture(t);
  await f.collect();
  for (const name of [binaryNames(f.context).offline, 'release-metadata.json', 'release-notes.md', 'SHA256SUMS.txt']) {
    const file = path.join(f.output, name);
    const original = await readFile(file);
    await writeFile(file, 'tampered');
    await assert.rejects(verifyRelease(f.root, f.context));
    await writeFile(file, original);
  }
  await writeFile(path.join(f.output, 'unexpected.exe'), 'MZ extra');
  await assert.rejects(verifyRelease(f.root, f.context), /files|文件/i);
});

test('release context prevents mixing commits and attempts', async (t) => {
  const f = await fixture(t);
  await f.collect();
  await assert.rejects(verifyRelease(f.root, { ...f.context, commit: 'b'.repeat(40) }), /metadata|元数据/i);
  await assert.rejects(verifyRelease(f.root, { ...f.context, runAttempt: '2' }), /ENOENT/);
});

/** @param {string} tag @param {boolean} [draft] */
const existing = (tag, draft = true) => JSON.stringify([[{ tag_name: tag, draft }]]);

test('existing draft or published release is never overwritten, including later pages', async (t) => {
  const f = await fixture(t);
  await f.collect();
  for (const draft of [true, false]) {
    /** @type {string[][]} */
    const calls = [];
    await assert.rejects(createReleaseDraft(f.root, f.context, async (args) => {
      calls.push(args);
      return JSON.stringify([[], JSON.parse(existing(f.context.tag, draft))[0]]);
    }), /exists|已存在/i);
    assert.equal(calls.length, 1);
    assert.ok(calls[0].includes('--paginate'));
  }
});

test('API errors and malformed release lists cannot become permission to create', async (t) => {
  const f = await fixture(t);
  await f.collect();
  for (const response of ['not json', '{}', '[{}]']) {
    await assert.rejects(createReleaseDraft(f.root, f.context, async () => response));
  }
  await assert.rejects(createReleaseDraft(f.root, f.context, async () => {
    throw new Error('HTTP 403');
  }), /403/);
});

test('moved remote tags and unsupported tag objects stop before creation', async (t) => {
  const f = await fixture(t);
  await f.collect();
  for (const object of [{ type: 'commit', sha: 'b'.repeat(40) }, { type: 'tree', sha: input.commit }]) {
    /** @type {string[][]} */
    const calls = [];
    await assert.rejects(createReleaseDraft(f.root, f.context, async (args) => {
      calls.push(args);
      return calls.length === 1 ? '[[]]' : JSON.stringify({ object });
    }), /tag|标签/i);
    assert.equal(calls.length, 2);
  }
});

test('creates only a verified prerelease draft with explicit assets and dereferences annotated tags', async (t) => {
  const f = await fixture(t);
  await f.collect();
  /** @type {string[][]} */
  const calls = [];
  const assets = await verifyRelease(f.root, f.context);
  await createReleaseDraft(f.root, f.context, async (args) => {
    calls.push(args);
    if (calls.length === 1) { return '[[]]'; }
    if (calls.length === 2) { return JSON.stringify({ object: { type: 'tag', sha: 'c'.repeat(40) } }); }
    if (calls.length === 3) { return JSON.stringify({ object: { type: 'commit', sha: input.commit } }); }
    if (calls.length === 4) { return 'https://github.com/example/quiz/releases/tag/desktop-v0.1.0'; }
    return JSON.stringify([[{ tag_name: f.context.tag, draft: true, prerelease: true, assets: await Promise.all(assets.map(async (file) => ({ name: path.basename(file), size: (await readFile(file)).length }))) }]]);
  });
  const create = calls[3];
  assert.deepEqual(create.slice(0, 3), ['release', 'create', f.context.tag]);
  for (const flag of ['--draft', '--prerelease', '--latest=false', '--verify-tag', '--notes-file']) { assert.ok(create.includes(flag)); }
  assert.ok(create.includes('example/quiz'));
  assert.ok(!create.includes('--clobber'));
  for (const file of assets) { assert.ok(create.includes(file)); }
  assert.equal(calls.length, 5);
});

test('upload failure is reported as a possibly incomplete draft without retry or publication', async (t) => {
  const f = await fixture(t);
  await f.collect();
  /** @type {string[][]} */
  const calls = [];
  await assert.rejects(createReleaseDraft(f.root, f.context, async (args) => {
    calls.push(args);
    if (calls.length === 1) { return '[[]]'; }
    if (calls.length === 2) { return JSON.stringify({ object: { type: 'commit', sha: input.commit } }); }
    throw new Error('upload interrupted');
  }), /不完整草稿/);
  assert.equal(calls.length, 3);
  assert.ok(calls.every((args) => !args.includes('edit') && !args.includes('delete')));
});

test('post-upload verification rejects public or incomplete releases without modifying them', async (t) => {
  const f = await fixture(t);
  await f.collect();
  for (const record of [{ draft: false, prerelease: true, assets: [] }, { draft: true, prerelease: false, assets: [] }, { draft: true, prerelease: true, assets: [] }]) {
    let calls = 0;
    await assert.rejects(createReleaseDraft(f.root, f.context, async (args) => {
      calls += 1;
      assert.ok(!args.includes('edit') && !args.includes('delete'));
      if (calls === 1) { return '[[]]'; }
      if (calls === 2) { return JSON.stringify({ object: { type: 'commit', sha: input.commit } }); }
      if (calls === 3) { return 'created'; }
      return JSON.stringify([[{ tag_name: f.context.tag, ...record }]]);
    }), /不完整草稿/);
    assert.equal(calls, 4);
  }
});

/** @param {string} name */
async function readChecksWorkflow(name) {
  const file = new URL(`../../../.github/workflows/${name}.yml`, import.meta.url);
  return (await readFile(file, 'utf8')).replace(/\r\n/g, '\n');
}

/** @param {string} workflow @param {string} name */
function workflowJob(workflow, name) {
  const jobs = workflow.split('\njobs:\n')[1];
  assert.ok(jobs, 'Missing workflow jobs');
  const job = jobs.split(/^ {2}(?=[\w-]+:$)/m).find((block) => block.startsWith(`${name}:\n`));
  assert.ok(job, `Missing workflow job: ${name}`);
  return job;
}

/** @param {string} checks */
function assertReleaseCollectionOrder(checks) {
  const releaseUpload = checks.split(/^ {6}- /m).find((step) => /^ {8}uses: actions\/upload-artifact@/m.test(step)
    && /^ {10}name: windows-release-/m.test(step));
  assert.ok(releaseUpload, 'Missing verified release upload step');
  assert.match(releaseUpload, /^ {8}if: inputs\.collect_release == true$/m);
  assert.match(releaseUpload, /^ {10}if-no-files-found: error$/m);
  const sequence = [
    'pnpm run build --target x86_64-pc-windows-msvc\n',
    'release-artifacts.mjs stage exe',
    'pnpm run bundle:nsis',
    'release-artifacts.mjs stage nsis',
    'pnpm run bundle:offline',
    'release-artifacts.mjs stage offline',
    'release-artifacts.mjs finalize',
    releaseUpload,
  ];
  let previous = -1;
  for (const step of sequence) {
    const position = checks.indexOf(step);
    assert.ok(position > previous, `Missing or misplaced build/collection step: ${step}`);
    previous = position;
  }
  return releaseUpload;
}

test('parallel Windows jobs install frozen dependencies for the same revision', async () => {
  const desktop = await readChecksWorkflow('desktop');
  for (const name of ['web-checks', 'native-checks']) {
    const caller = workflowJob(desktop, name);
    assert.doesNotMatch(caller, /^ {4}(?:needs|if):/m);
    assert.ok(caller.includes(`uses: ./.github/workflows/${name}.yml`));
    const workflow = await readChecksWorkflow(name);
    assert.match(workflow, /^ {2}DESKTOP_NODE_VERSION: '24\.17\.0'$/m);
    const job = workflowJob(workflow, name);
    assert.doesNotMatch(job, /^ {4}(?:needs|if):/m);
    assert.match(job, /^ {4}runs-on: windows-2025$/m);
    assert.match(job, /^ {10}ref: \$\{\{ inputs\.release_commit \|\| github\.sha \}\}$/m);
    assert.match(job, /^ {10}persist-credentials: false$/m);
    const pnpm = job.indexOf('      - uses: pnpm/action-setup@v4\n');
    const node = job.indexOf('      - uses: actions/setup-node@v4\n');
    const install = job.indexOf('      - run: pnpm install --frozen-lockfile\n');
    assert.ok(pnpm >= 0 && pnpm < node && node < install);
    assert.match(job, /package_json_file: apps\/desktop\/package\.json/);
    assert.match(job, /node-version: \$\{\{ env\.DESKTOP_NODE_VERSION \}\}/);
    assert.match(job, /cache: pnpm/);
    assert.match(job, /cache-dependency-path: apps\/desktop\/pnpm-lock\.yaml/);
  }
});

test('web checks retain PR history, lint, tests and browser regressions', async () => {
  const web = workflowJob(await readChecksWorkflow('web-checks'), 'web-checks');
  assert.match(web, /^ {10}fetch-depth: 0$/m);
  assert.match(web, /pnpm run commitlint --from/);
  assert.match(web, /^ {6}- run: pnpm run typecheck$/m);
  assert.match(web, /^ {6}- name: CI lint\n[\s\S]*?^ {8}run: pnpm run lint:ci$/m);
  assert.match(web, /pnpm test 2>&1 \| Tee-Object/);
  assert.match(web, /^ {6}- run: pnpm run test:web-platform$/m);
  assert.match(web, /^ {6}- run: pnpm run test:documents$/m);
  assert.match(web, /^ {6}- run: node --test \.\.\/\.\.\/test\/web-webdav\/request\.test\.cjs$/m);
});

test('the required checks job fails for every non-success upstream result', async () => {
  const checks = workflowJob(await readChecksWorkflow('desktop'), 'checks');
  assert.match(checks, /^ {4}needs: \[web-checks, native-checks\]$/m);
  assert.match(checks, /^ {4}if: always\(\)$/m);
  assert.match(checks, /^ {8}if: needs\.web-checks\.result != 'success' \|\| needs\.native-checks\.result != 'success'\n {8}run: exit 1$/m);
  assert.doesNotMatch(checks, /continue-on-error/);
});

test('workflow preserves the online build before overwrite and gates writes behind checks', async () => {
  const workflow = await readChecksWorkflow('native-checks');
  const checks = workflowJob(workflow, 'native-checks');
  const release = await readChecksWorkflow('desktop-release');
  const releaseUpload = assertReleaseCollectionOrder(checks);
  const releaseBlock = `      - ${releaseUpload}`;
  const withoutReleaseUpload = checks.replace(releaseBlock, '');
  assert.notEqual(withoutReleaseUpload, checks);
  assert.throws(() => assertReleaseCollectionOrder(withoutReleaseUpload), /Missing verified release upload step/);
  const buildStep = '      - run: pnpm run build --target x86_64-pc-windows-msvc\n';
  const earlierLogUpload = [
    '      - name: Upload test output when checks fail',
    '        if: failure()',
    '        uses: actions/upload-artifact@v4',
    '        with:',
    '          name: windows-test-log-${{ github.run_id }}-${{ github.run_attempt }}',
    '',
  ].join('\n');
  const withEarlierLogUpload = checks.replace(buildStep, `${earlierLogUpload}${buildStep}`);
  assert.notEqual(withEarlierLogUpload, checks);
  assert.equal(assertReleaseCollectionOrder(withEarlierLogUpload), releaseUpload);
  const earlyReleaseUpload = withoutReleaseUpload.replace(buildStep, `${releaseBlock}${buildStep}`);
  assert.throws(() => assertReleaseCollectionOrder(earlyReleaseUpload), /Missing or misplaced build\/collection step/);
  assert.match(workflow, /collect_release:[\s\S]*?default: false/);
  assert.match(workflow, /^permissions:\s+contents: read\s+actions: read/m);
  assert.match(release, /^permissions:\s+contents: read\s+actions: read/m);
  assert.doesNotMatch(workflow, /contents: write|release-github\.mjs/);
  assert.match(release, /tags: \['desktop-v\*'\]/);
  assert.doesNotMatch(release, /pull_request|branches:|workflow_run|secrets: inherit/);
  const webCaller = workflowJob(release, 'web-checks');
  const nativeCaller = workflowJob(release, 'native-checks');
  for (const [name, caller] of [['web-checks', webCaller], ['native-checks', nativeCaller]]) {
    assert.match(caller, /^ {4}needs: validate$/m);
    assert.ok(caller.includes(`uses: ./.github/workflows/${name}.yml`));
    assert.match(caller, /^ {6}release_commit: \$\{\{ needs\.validate\.outputs\.commit \}\}$/m);
  }
  assert.match(nativeCaller, /^ {6}collect_release: true$/m);
  assert.match(release, /draft:\s+needs: \[validate, web-checks, native-checks\][\s\S]*?permissions:\s+contents: write/);
  assert.equal((release.match(/contents: write/g) ?? []).length, 1);
  assert.doesNotMatch(release, /always\(\)|continue-on-error/);
});

test('installer packaging reuses one x64 build and only changes bundle settings', async () => {
  const checks = await readChecksWorkflow('native-checks');
  const { scripts } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal((checks.match(/- run: pnpm run build\b/g) ?? []).length, 1);
  assert.doesNotMatch(checks, /pnpm run build:(?:nsis|offline)/);
  for (const [kind, mode] of [['nsis', 'downloadBootstrapper'], ['offline', 'offlineInstaller']]) {
    assert.equal(scripts[`bundle:${kind}`], `tauri bundle --config src-tauri/tauri.${kind}.conf.json --target x86_64-pc-windows-msvc`);
    const config = JSON.parse(await readFile(new URL(`../src-tauri/tauri.${kind}.conf.json`, import.meta.url), 'utf8'));
    assert.deepEqual(Object.keys(config).sort(), ['$schema', 'bundle']);
    assert.equal(config.bundle.active, true);
    assert.deepEqual(config.bundle.targets, ['nsis']);
    assert.equal(config.bundle.windows.webviewInstallMode.type, mode);
  }
});

test('Rust dependency cache is restored after selecting the toolchain and shared with releases', async () => {
  const checks = workflowJob(await readChecksWorkflow('native-checks'), 'native-checks');
  const toolchain = checks.indexOf('rustup default 1.99.1');
  const cache = checks.indexOf('uses: Swatinem/rust-cache@');
  assert.ok(toolchain >= 0 && cache > toolchain);
  assert.ok(cache < checks.indexOf('cargo clippy'));
  assert.match(checks, /workspaces: apps\/desktop\/src-tauri -> target/);
  assert.match(checks, /shared-key: windows-2025-x64/);
  assert.match(checks, /save-if: \$\{\{ github\.ref == 'refs\/heads\/main' \}\}/);
  assert.doesNotMatch(checks, /cache-workspace-crates: ['"]?true|cache-on-failure: ['"]?true/);
});

test('native checks exercise default and native-test builds with prepared resources', async () => {
  const checks = workflowJob(await readChecksWorkflow('native-checks'), 'native-checks');
  const prepare = checks.indexOf('      - run: pnpm run prepare:web\n');
  const cargo = '--manifest-path src-tauri/Cargo.toml';
  assert.ok(prepare >= 0);
  for (const command of [
    `cargo fmt ${cargo} --all -- --check`,
    `cargo clippy ${cargo} --locked --all-targets -- -D warnings`,
    `cargo clippy ${cargo} --locked --all-targets --features native-test -- -D warnings`,
    `cargo test ${cargo} --locked`,
    `cargo test ${cargo} --locked --features native-test`,
  ]) {
    assert.ok(checks.indexOf(`      - run: ${command}\n`) > prepare, `Missing native check: ${command}`);
  }
});
