export const styleTargets = [
  'ai-panels',
  'controls-and-feedback',
  'bank-and-study-tools',
  'dashboard-and-media',
].map((name) => ({
  source: `apps/web-scss/${name}.scss`,
  output: `apps/web/styles/${name}.css`,
}));
