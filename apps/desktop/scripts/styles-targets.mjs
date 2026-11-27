export const styleTargets = [
  'ai-panels',
  'controls-and-feedback',
  'bank-and-study-tools',
  'focus-panels-and-stats',
  'dashboard-and-media',
].map((name) => ({
  source: `apps/web-scss/${name}.scss`,
  output: `apps/web/styles/${name}.css`,
}));
