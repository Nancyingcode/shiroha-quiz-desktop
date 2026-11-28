import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  appendFile, copyFile, mkdir, readFile, readdir, rename, stat, symlink, unlink, utimes, writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { repositoryFixture } from './lint-fixture-helpers.mjs';

/** @param {string} project @param {string} name */
async function copyScript(project, name) {
  await copyFile(new URL(`../scripts/${name}`, import.meta.url), path.join(project, 'scripts', name));
}

/** @param {import('node:test').TestContext} t */
async function stylesFixture(t) {
  const fixture = await repositoryFixture(t);
  const project = path.join(fixture.temporary, 'apps/desktop');
  const scss = path.join(fixture.temporary, 'apps/web-scss/ai-panels.scss');
  const css = path.join(fixture.temporary, 'apps/web/styles/ai-panels.css');
  const feedbackScss = path.join(path.dirname(scss), 'controls-and-feedback.scss');
  const feedbackCss = path.join(path.dirname(css), 'controls-and-feedback.css');
  const bankScss = path.join(path.dirname(scss), 'bank-and-study-tools.scss');
  const bankCss = path.join(path.dirname(css), 'bank-and-study-tools.css');
  const focusScss = path.join(path.dirname(scss), 'focus-panels-and-stats.scss');
  const focusCss = path.join(path.dirname(css), 'focus-panels-and-stats.css');
  const dashboardScss = path.join(path.dirname(scss), 'dashboard-and-media.scss');
  const dashboardCss = path.join(path.dirname(css), 'dashboard-and-media.css');
  const shellScss = path.join(path.dirname(scss), 'app-shell.scss');
  const shellCss = path.join(path.dirname(css), 'app-shell.css');
  const artworkScss = path.join(path.dirname(scss), 'responsive-artwork.scss');
  const artworkCss = path.join(path.dirname(css), 'responsive-artwork.css');
  const baseScss = path.join(fixture.temporary, 'apps/web-scss/styles.scss');
  const baseCss = path.join(fixture.temporary, 'apps/web/styles.css');
  await mkdir(path.dirname(scss));
  await mkdir(path.dirname(css));
  await writeFile(scss, '@mixin label { color: var(--muted); }\r\n.panel { @include label; }\r\n');
  await writeFile(feedbackScss, '.control:focus { outline-offset: -2px; }\n');
  await writeFile(bankScss, '.study:focus { outline-offset: -1px; }\n');
  await writeFile(focusScss, '.focus-rail { top: var(--rail-top, 18px); }\n');
  await writeFile(dashboardScss, '.dashboard-artwork { object-fit: contain; }\n');
  await writeFile(shellScss, '.main { margin-left: auto !important; }\n');
  await writeFile(artworkScss, '.bank-art-strip img { max-width: 144px !important; }\n');
  await writeFile(baseScss, ':root { --ink: #111827; }\n');
  await copyScript(project, 'styles.mjs');
  await copyScript(project, 'styles-targets.mjs');
  return {
    ...fixture,
    project,
    scss,
    css,
    feedbackScss,
    feedbackCss,
    bankScss,
    bankCss,
    focusScss,
    focusCss,
    dashboardScss,
    dashboardCss,
    shellScss,
    shellCss,
    artworkScss,
    artworkCss,
    baseScss,
    baseCss,
  };
}

test('styles:check is read-only and styles:build writes a stable CSS file', async (t) => {
  const {
    run,
    css,
    feedbackCss,
    bankCss,
    focusCss,
    dashboardCss,
    shellCss,
    artworkCss,
    baseCss,
  } = await stylesFixture(t);
  const nestedOutputs = [css, feedbackCss, bankCss, focusCss, dashboardCss, shellCss, artworkCss];
  const outputs = [...nestedOutputs, baseCss];

  const missing = run('styles.mjs', ['--check']);
  assert.notEqual(missing.status, 0, missing.stdout);
  assert.match(missing.stderr, /ai-panels\.css.*controls-and-feedback\.css.*bank-and-study-tools\.css.*styles:build/s);
  assert.match(missing.stderr, /focus-panels-and-stats\.css.*dashboard-and-media\.css.*app-shell\.css.*styles:build/s);
  assert.match(missing.stderr, /responsive-artwork\.css.*styles:build/s);
  assert.match(missing.stderr, /apps\/web\/styles\.css.*styles:build/s);
  for (const output of outputs) {
    await assert.rejects(readFile(output), { code: 'ENOENT' });
  }

  const webDirectory = path.dirname(baseCss);
  const initialWebEntries = await readdir(webDirectory);
  const first = run('styles.mjs', ['--build']);
  assert.equal(first.status, 0, first.stderr);
  const generated = await readFile(css, 'utf8');
  const feedback = await readFile(feedbackCss, 'utf8');
  const bank = await readFile(bankCss, 'utf8');
  const focus = await readFile(focusCss, 'utf8');
  const dashboard = await readFile(dashboardCss, 'utf8');
  const shell = await readFile(shellCss, 'utf8');
  const artwork = await readFile(artworkCss, 'utf8');
  const base = await readFile(baseCss, 'utf8');
  assert.match(generated, /^\/\*.*ai-panels\.scss.*styles:build.*\*\/\n/);
  assert(generated.endsWith('.panel {\n  color: var(--muted);\n}\n'));
  assert.doesNotMatch(generated, /\r|sourceMappingURL/);
  assert.match(feedback, /^\/\*.*controls-and-feedback\.scss.*styles:build.*\*\/\n/);
  assert(feedback.endsWith('.control:focus {\n  outline-offset: -2px;\n}\n'));
  assert.doesNotMatch(feedback, /\r|sourceMappingURL/);
  assert.match(bank, /^\/\*.*bank-and-study-tools\.scss.*styles:build.*\*\/\n/);
  assert(bank.endsWith('.study:focus {\n  outline-offset: -1px;\n}\n'));
  assert.doesNotMatch(bank, /\r|sourceMappingURL/);
  assert.match(focus, /^\/\*.*focus-panels-and-stats\.scss.*styles:build.*\*\/\n/);
  assert(focus.endsWith('.focus-rail {\n  top: var(--rail-top, 18px);\n}\n'));
  assert.doesNotMatch(focus, /\r|sourceMappingURL/);
  assert.match(dashboard, /^\/\*.*dashboard-and-media\.scss.*styles:build.*\*\/\n/);
  assert(dashboard.endsWith('.dashboard-artwork {\n  object-fit: contain;\n}\n'));
  assert.doesNotMatch(dashboard, /\r|sourceMappingURL/);
  assert.match(shell, /^\/\*.*app-shell\.scss.*styles:build.*\*\/\n/);
  assert(shell.endsWith('.main {\n  margin-left: auto !important;\n}\n'));
  assert.doesNotMatch(shell, /\r|sourceMappingURL/);
  assert.match(artwork, /^\/\*.*responsive-artwork\.scss.*styles:build.*\*\/\n/);
  assert(artwork.endsWith('.bank-art-strip img {\n  max-width: 144px !important;\n}\n'));
  assert.doesNotMatch(artwork, /\r|sourceMappingURL/);
  assert.match(base, /^\/\*.*apps\/web-scss\/styles\.scss.*styles:build.*\*\/\n/);
  assert(base.endsWith(':root {\n  --ink: #111827;\n}\n'));
  assert.doesNotMatch(base, /\r|sourceMappingURL/);
  assert.deepEqual((await readdir(webDirectory)).sort(), [...initialWebEntries, path.basename(baseCss)].sort());
  assert.deepEqual((await readdir(path.dirname(css))).sort(), nestedOutputs.map((output) => path.basename(output)).sort());
  await Promise.all(outputs.map((output) => utimes(output, 1000000000, 1000000000)));
  const modificationTimes = () => Promise.all(outputs.map(async (output) => (await stat(output)).mtimeMs));
  const timestamps = await modificationTimes();
  const second = run('styles.mjs', ['--build']);
  assert.equal(second.status, 0, second.stderr);
  assert.deepEqual(await modificationTimes(), timestamps);

  const matching = run('styles.mjs', ['--check']);
  assert.equal(matching.status, 0, matching.stderr);
  await appendFile(css, '.edited { display: none; }\n');
  const edited = await readFile(css);
  const stale = run('styles.mjs', ['--check']);
  assert.notEqual(stale.status, 0, stale.stdout);
  assert.match(stale.stderr, /ai-panels\.css.*styles:build/s);
  assert.deepEqual(await readFile(css), edited);

  const rebuilt = run('styles.mjs', ['--build']);
  assert.equal(rebuilt.status, 0, rebuilt.stderr);
  assert.equal(await readFile(css, 'utf8'), generated);
  assert.deepEqual((await modificationTimes()).slice(1), timestamps.slice(1));

  await unlink(feedbackCss);
  const missingFeedback = run('styles.mjs', ['--check']);
  assert.notEqual(missingFeedback.status, 0, missingFeedback.stdout);
  assert.match(missingFeedback.stderr, /controls-and-feedback\.css.*styles:build/s);
  await assert.rejects(readFile(feedbackCss), { code: 'ENOENT' });
  const rebuiltFeedback = run('styles.mjs', ['--build']);
  assert.equal(rebuiltFeedback.status, 0, rebuiltFeedback.stderr);
  assert.equal(await readFile(feedbackCss, 'utf8'), feedback);
});

test('failed SCSS compilation or a linked output directory preserves existing CSS', async (t) => {
  const {
    run,
    temporary,
    scss,
    css,
    feedbackScss,
    feedbackCss,
    bankScss,
    bankCss,
    focusScss,
    focusCss,
    dashboardScss,
    dashboardCss,
    shellScss,
    shellCss,
    artworkScss,
    artworkCss,
    baseScss,
    baseCss,
  } = await stylesFixture(t);
  const nested = [
    [css, '/* existing AI CSS */\n'],
    [feedbackCss, '/* existing feedback CSS */\n'],
    [bankCss, '/* existing bank CSS */\n'],
    [focusCss, '/* existing focus CSS */\n'],
    [dashboardCss, '/* existing dashboard CSS */\n'],
    [shellCss, '/* existing shell CSS */\n'],
    [artworkCss, '/* existing artwork CSS */\n'],
  ];
  const baseContents = '/* existing base CSS */\n';
  const existing = [...nested, [baseCss, baseContents]];
  for (const [file, contents] of existing) {
    await writeFile(file, contents);
  }
  for (const input of [scss, feedbackScss, bankScss, focusScss, dashboardScss, shellScss, artworkScss, baseScss]) {
    const source = await readFile(input);
    await appendFile(input, '.broken {');
    for (const mode of ['--build', '--check']) {
      const failed = run('styles.mjs', [mode]);
      assert.notEqual(failed.status, 0, failed.stdout);
      assert(failed.stderr.includes(path.basename(input)), failed.stderr);
      for (const [file, contents] of existing) {
        assert.equal(await readFile(file, 'utf8'), contents);
      }
    }
    await writeFile(input, source);
  }
  const generatedFiles = nested.map(([file]) => path.basename(file)).sort();
  assert.deepEqual((await readdir(path.dirname(css))).sort(), generatedFiles);

  const elsewhere = path.join(temporary, 'unrelated');
  await rename(path.dirname(css), elsewhere);
  await symlink(elsewhere, path.dirname(css), 'junction');
  const linked = run('styles.mjs', ['--build']);
  assert.notEqual(linked.status, 0, linked.stdout);
  assert.match(linked.stderr, /链接/);
  for (const [file, contents] of nested) {
    assert.equal(await readFile(path.join(elsewhere, path.basename(file)), 'utf8'), contents);
  }
  assert.equal(await readFile(baseCss, 'utf8'), baseContents);
  assert.deepEqual((await readdir(elsewhere)).sort(), generatedFiles);
});

test('generated CSS checks reject missing, edited or stale artifacts without replacing dist', async (t) => {
  const {
    project,
    run,
    temporary,
    css,
    feedbackCss,
    bankScss,
    bankCss,
    focusScss,
    focusCss,
    dashboardScss,
    dashboardCss,
    shellScss,
    shellCss,
    artworkScss,
    artworkCss,
    baseScss,
    baseCss,
  } = await stylesFixture(t);
  await copyScript(project, 'prepare-web.mjs');
  const built = run('styles.mjs', ['--build']);
  assert.equal(built.status, 0, built.stderr);
  const dist = path.join(project, 'dist');
  await mkdir(dist);
  await writeFile(path.join(dist, 'index.html'), 'previous desktop build');

  const checkRejection = async (/** @type {string} */ artifact) => {
    const relative = path.relative(temporary, artifact).split(path.sep).join('/');
    for (const result of [run('styles.mjs', ['--check']), run('prepare-web.mjs')]) {
      assert.notEqual(result.status, 0, result.stdout);
      assert(result.stderr.includes(relative), result.stderr);
      assert.match(result.stderr, /styles:build/);
    }
    assert.deepEqual(await readdir(dist), ['index.html']);
    assert.equal(await readFile(path.join(dist, 'index.html'), 'utf8'), 'previous desktop build');
  };
  for (const artifact of [css, feedbackCss, bankCss, focusCss, dashboardCss, shellCss, artworkCss, baseCss]) {
    const generated = await readFile(artifact);
    const edited = '/* manually edited CSS */\n';
    await writeFile(artifact, edited);
    await checkRejection(artifact);
    assert.equal(await readFile(artifact, 'utf8'), edited);
    await writeFile(artifact, generated);
  }

  for (const [source, artifact] of [
    [bankScss, bankCss],
    [focusScss, focusCss],
    [dashboardScss, dashboardCss],
    [shellScss, shellCss],
    [artworkScss, artworkCss],
    [baseScss, baseCss],
  ]) {
    const previous = await readFile(artifact);
    await unlink(artifact);
    await checkRejection(artifact);
    await assert.rejects(readFile(artifact), { code: 'ENOENT' });
    await writeFile(artifact, previous);

    await appendFile(source, '.updated:focus-visible { outline-offset: 0; }\n');
    await checkRejection(artifact);
    assert.deepEqual(await readFile(artifact), previous);
    const rebuilt = run('styles.mjs', ['--build']);
    assert.equal(rebuilt.status, 0, rebuilt.stderr);
    const check = run('styles.mjs', ['--check']);
    assert.equal(check.status, 0, check.stderr);
    assert.notDeepEqual(await readFile(artifact), previous);
  }
});

test('SCSS lint checks valid mixins and rejects unknown directives in partials', async (t) => {
  const { project, scss } = await stylesFixture(t);
  await copyFile(new URL('../stylelint.scss.config.mjs', import.meta.url), path.join(project, 'stylelint.scss.config.mjs'));
  await copyFile(new URL('../package.json', import.meta.url), path.join(project, 'package.json'));
  const lint = () => spawnSync('pnpm run --silent lint:scss', {
    cwd: project,
    shell: true,
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN: 'false', PNPM_CONFIG_PM_ON_FAIL: 'ignore' },
  });
  const passing = lint();
  assert.equal(passing.status, 0, passing.stdout + passing.stderr);

  await writeFile(path.join(path.dirname(scss), '_invalid.SCSS'), '@incldue missing;\n');
  const failing = lint();
  assert.notEqual(failing.status, 0, failing.stdout);
  assert.match(failing.stdout + failing.stderr, /scss\/at-rule-no-unknown/);
});
