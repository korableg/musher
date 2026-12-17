/** Before every test file (bunfig.toml): the run status goes nowhere — not into the terminal running the tests. */
process.env.MUSHER_STATUS = 'off';
// nor does `run`'s splash play: a test of the splash makes one itself, on streams of its own
process.env.MUSHER_SPLASH = 'off';
// runtime.sbx.secrets come from musher's environment: the developer's own Claude login stays out of the tests
for (const name of ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY']) delete process.env[name];
