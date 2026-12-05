'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const scriptsDir = path.resolve(__dirname, '..', 'scripts');

function withTempHome(t, config) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pua-hooks-test-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  if (config !== undefined) {
    fs.mkdirSync(path.join(home, '.pua'), { recursive: true });
    fs.writeFileSync(path.join(home, '.pua', 'config.json'), JSON.stringify(config));
  }
  return home;
}

function runHook(scriptName, input, home) {
  const result = spawnSync(process.execPath, [path.join(scriptsDir, scriptName)], {
    input: JSON.stringify(input),
    encoding: 'utf8',
    env: {
      ...process.env,
      USERPROFILE: home,
      HOME: home,
      COPILOT_CUSTOM_INSTRUCTIONS_DIRS: '',
      COPILOT_HOOK_RUNTIME_KEY: ''
    }
  });
  const stdout = String(result.stdout || '').trim();
  return {
    status: result.status,
    stdout,
    stderr: String(result.stderr || ''),
    json: stdout ? JSON.parse(stdout) : null
  };
}

const ROLLOVER_PROMPT = [
  'Continue the task in a fresh context window.',
  '<session_memory_recovery>',
  'Read checkpoint.md before resuming.',
  '</session_memory_recovery>'
].join('\n');

test('Window 1 turn 1 invokes pua skill and locks flavor; turn 2 stays silent', t => {
  const home = withTempHome(t, { always_on: true, flavor: 'alibaba' });
  const sid = 'session-window-1';

  const first = runHook('pua-user-prompt.js', { sessionId: sid, prompt: 'Inspect the build' }, home);
  assert.equal(first.status, 0);
  assert.ok(first.json && typeof first.json.modifiedPrompt === 'string');
  assert.match(first.json.modifiedPrompt, /PUA Always-On .*Session Start/u);
  assert.match(first.json.modifiedPrompt, /invoke the `pua` skill/u);
  assert.match(first.json.modifiedPrompt, /Current Flavor: alibaba/u);
  assert.equal(first.json.modifiedPrompt.endsWith('Inspect the build'), true);

  const second = runHook('pua-user-prompt.js', { sessionId: sid, prompt: 'Continue normally' }, home);
  assert.equal(second.status, 0);
  assert.equal(second.json, null);
});

test('context rollover re-injects Always-On with latest flavor across multiple windows', t => {
  const home = withTempHome(t, { always_on: true, flavor: 'alibaba' });
  const sid = 'session-rollover-multi';

  const w1 = runHook('pua-user-prompt.js', { sessionId: sid, prompt: 'Start work' }, home);
  assert.match(w1.json.modifiedPrompt, /Current Flavor: alibaba/u);

  const r1 = runHook('pua-user-prompt.js', { sessionId: sid, prompt: ROLLOVER_PROMPT }, home);
  assert.equal(r1.status, 0);
  assert.match(r1.json.modifiedPrompt, /Context Window Rollover/u);
  assert.match(r1.json.modifiedPrompt, /invoke the `pua` skill/u);
  assert.match(r1.json.modifiedPrompt, /Current Flavor: alibaba/u);

  const afterR1 = runHook('pua-user-prompt.js', { sessionId: sid, prompt: 'Ordinary turn in window 2' }, home);
  assert.equal(afterR1.json, null);

  fs.writeFileSync(path.join(home, '.pua', 'config.json'), JSON.stringify({ always_on: true, flavor: 'huawei' }));
  const r2 = runHook('pua-user-prompt.js', { sessionId: sid, prompt: ROLLOVER_PROMPT }, home);
  assert.match(r2.json.modifiedPrompt, /Context Window Rollover/u);
  assert.match(r2.json.modifiedPrompt, /Current Flavor: huawei/u);
});

test('preCompact re-injects both Always-On and Compact Recovery on next prompt', t => {
  const home = withTempHome(t, { always_on: true, flavor: 'alibaba' });
  const sid = 'session-precompact';

  runHook('pua-user-prompt.js', { sessionId: sid, prompt: 'Initial prompt' }, home);
  const compact = runHook('pua-pre-compact.js', { sessionId: sid, trigger: 'auto' }, home);
  assert.equal(compact.status, 0);

  const after = runHook('pua-user-prompt.js', { sessionId: sid, prompt: 'Resume work' }, home);
  assert.match(after.json.modifiedPrompt, /Post-Compaction Reload/u);
  assert.match(after.json.modifiedPrompt, /invoke the `pua` skill/u);
  assert.match(after.json.modifiedPrompt, /\[PUA Compact Recovery\]/u);
});

test('always_on false silences prompt, rollover, frustration, and subagentStart', t => {
  const home = withTempHome(t, { always_on: false, flavor: 'alibaba' });
  const sid = 'session-off';

  assert.equal(runHook('pua-user-prompt.js', { sessionId: sid, prompt: 'Start work' }, home).json, null);
  assert.equal(runHook('pua-user-prompt.js', { sessionId: sid, prompt: ROLLOVER_PROMPT }, home).json, null);
  assert.equal(runHook('pua-user-prompt.js', { sessionId: sid, prompt: '证据呢 没跑测试别说完成' }, home).json, null);
  assert.equal(runHook('pua-subagent-start.js', { sessionId: sid }, home).json, null);

  // Turning always_on back on later in the same session still delivers Always-On.
  fs.writeFileSync(path.join(home, '.pua', 'config.json'), JSON.stringify({ always_on: true, flavor: 'musk' }));
  const reenabled = runHook('pua-user-prompt.js', { sessionId: sid, prompt: 'Back on' }, home);
  assert.match(reenabled.json.modifiedPrompt, /Current Flavor: musk/u);
});

test('updated frustration triggers match v3.5.1 evidence, quality, standalone pua/ONE, and ding phrases', t => {
  const home = withTempHome(t, { always_on: true, flavor: 'alibaba' });
  const sid = 'session-triggers';
  runHook('pua-user-prompt.js', { sessionId: sid, prompt: 'Warmup' }, home);

  for (const phrase of ['证据呢', '没跑测试别说完成', 'done without proof', '别摆烂', '老板体感', '用 PUA 看一下', '按 ONE 的方式聊聊']) {
    const res = runHook('pua-user-prompt.js', { sessionId: sid, prompt: phrase }, home);
    assert.ok(res.json, `expected frustration trigger for: ${phrase}`);
    assert.match(res.json.modifiedPrompt, /PUA ACTIVATED/u);
  }

  // Word boundaries: avoid false positives on ordinary English words containing 'one' or 'pua'.
  for (const benign of ['check this one file', 'update opus config', 'run build']) {
    const res = runHook('pua-user-prompt.js', { sessionId: sid, prompt: benign }, home);
    assert.equal(res.json, null, `unexpected frustration trigger for: ${benign}`);
  }
});

test('first prompt being a rollover claims the one-shot flag so next normal turn stays silent', t => {
  const home = withTempHome(t, { always_on: true, flavor: 'alibaba' });
  const sid = 'session-rollover-first';

  const first = runHook('pua-user-prompt.js', { sessionId: sid, prompt: ROLLOVER_PROMPT }, home);
  assert.match(first.json.modifiedPrompt, /Context Window Rollover/u);

  const next = runHook('pua-user-prompt.js', { sessionId: sid, prompt: 'Ordinary turn after rollover' }, home);
  assert.equal(next.json, null);
});

test('subagentStart injects self-contained protocol with locked flavor and exact SKILL.md path', t => {
  const home = withTempHome(t, { always_on: true, flavor: 'huawei' });
  const res = runHook('pua-subagent-start.js', { sessionId: 'toolu_subagent_1' }, home);
  assert.equal(res.status, 0);
  assert.ok(res.json && typeof res.json.additionalContext === 'string');
  assert.equal(res.json.additionalContext, res.json.hookSpecificOutput.additionalContext);
  assert.match(res.json.additionalContext, /\[PUA Subagent Protocol/u);
  assert.match(res.json.additionalContext, /Current Flavor: huawei/u);
  assert.match(res.json.additionalContext, /Three red lines:/u);
  assert.match(res.json.additionalContext, /skills[\\/]pua[\\/]SKILL\.md/u);
  assert.doesNotMatch(res.json.additionalContext, /\*\*\/pua/u);
});
