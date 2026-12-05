'use strict';

const childProcess = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TRIGGER_PATTERN = /try harder|别偷懒|又错了|还不行|怎么搞|stop giving|you broke|third time|降智|原地打转|能不能靠谱|认真点|不行啊|为什么还不行|你怎么又|换个方法|stop spinning|figure it out|you keep failing|加油|再试试|质量太差|重新做|PUA模式|怎么又失败/i;
const PUA_TRANSCRIPT_PATTERN = /PUA生效|\[Auto-select:|\[PIP-REPORT\]|\[PUA-REPORT\]/;
const ABORT_PATTERN = /<loop-abort>([\s\S]*?)<\/loop-abort>/;
const PAUSE_PATTERN = /<loop-pause>([\s\S]*?)<\/loop-pause>/;
const PROMISE_PATTERN = /<promise>([\s\S]*?)<\/promise>/;
const FRONT_MATTER_PATTERN = /^---\s*\r?\n([\s\S]*?)\r?\n---\s*\r?\n([\s\S]*)$/;
const JOURNAL_SESSION_PATTERN = /^- session_id:[^\S\r\n]*(.*?)[^\S\r\n]*\r?$/mu;
const LINE_PATTERN = /\r?\n/;
const NEWLINE_REPLACER = /\r?\n/g;

function readStdin() {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

function parseJson(text) {
  try {
    if (text && text.trim()) {
      return JSON.parse(text);
    }
  } catch {
    // Hooks must fail open.
  }
  return undefined;
}

function readHookInput() {
  return parseJson(readStdin());
}

function getProperty(input, names, defaultValue = '') {
  if (input == null || typeof input !== 'object') {
    return defaultValue;
  }
  for (const name of names) {
    if (Object.prototype.hasOwnProperty.call(input, name) && input[name] != null) {
      return input[name];
    }
  }
  return defaultValue;
}

function getSessionId(input) {
  return String(getProperty(input, ['sessionId', 'session_id'], ''));
}

function getCwd(input) {
  const cwd = String(getProperty(input, ['cwd'], ''));
  return cwd.trim() ? cwd : process.cwd();
}

function getTranscriptPath(input) {
  return String(getProperty(input, ['transcriptPath', 'transcript_path'], ''));
}

function getToolName(input) {
  return String(getProperty(input, ['toolName', 'tool_name', 'name'], ''));
}

function safeToken(value, maxLength = 64) {
  if (value == null) {
    return '';
  }
  const raw = String(value);
  if (!raw.trim()) {
    return '';
  }
  const token = raw.replace(/[^A-Za-z0-9_.-]/g, '_');
  return token.length > maxLength ? token.slice(0, maxLength) : token;
}

function shortHash(value, length = 12) {
  const hex = crypto.createHash('sha256').update(String(value), 'utf8').digest('hex');
  return hex.slice(0, Math.min(length, hex.length));
}

function md5Token(value) {
  return crypto.createHash('md5').update(String(value), 'utf8').digest('hex').slice(0, 8);
}

function deriveLogDirInfo() {
  const raw = process.env.COPILOT_CUSTOM_INSTRUCTIONS_DIRS || '';
  if (!raw.trim()) {
    return { logDir: '', logDirTag: '' };
  }
  const first = raw.split(path.delimiter)[0].trim();
  if (!first) {
    return { logDir: '', logDirTag: '' };
  }
  const logDir = path.dirname(first);
  return {
    logDir,
    logDirTag: safeToken(path.basename(logDir), 64)
  };
}

function getRuntimeInfo(sessionId = '') {
  const envKey = process.env.COPILOT_HOOK_RUNTIME_KEY;
  if (envKey && envKey.trim()) {
    return {
      key: safeToken(envKey, 96),
      processId: '',
      processName: 'env',
      logDir: '',
      logDirTag: ''
    };
  }

  const logInfo = deriveLogDirInfo();
  let key;
  if (logInfo.logDirTag) {
    key = `copilot-${logInfo.logDirTag}`;
  } else if (sessionId && String(sessionId).trim()) {
    key = `copilot-sid${shortHash(sessionId, 12)}`;
  } else {
    key = `copilot-ppid${process.ppid}`;
  }

  return {
    key,
    processId: String(process.ppid),
    processName: 'node-hook',
    logDir: logInfo.logDir,
    logDirTag: logInfo.logDirTag
  };
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function puaUserDir() {
  const dir = path.join(os.homedir(), '.pua');
  ensureDir(dir);
  return dir;
}

// Failure pressure is per session. A single shared counter lets concurrent
// sessions zero each other out and inherit each other's level.
function failureCounterFile(input) {
  const key = safeToken(getRuntimeInfo(getSessionId(input)).key, 96) || 'unknown';
  return path.join(puaUserDir(), 'failures', `${key}.count`);
}

function pruneFailureCounters(maxAgeMs = 86400000) {
  const dir = path.join(puaUserDir(), 'failures');
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return;
  }
  const cutoff = Date.now() - maxAgeMs;
  for (const name of names) {
    try {
      const file = path.join(dir, name);
      if (fs.statSync(file).mtimeMs < cutoff) {
        fs.unlinkSync(file);
      }
    } catch {
      // Raced with another prune.
    }
  }
}

function claudePuaDir() {
  const dir = path.join(os.homedir(), '.claude', 'pua');
  ensureDir(dir);
  return dir;
}

function stateDir() {
  const dir = path.join(os.homedir(), '.copilot', 'state');
  ensureDir(dir);
  return dir;
}

// Flags with no TTL need explicit collection; a session that never gets
// another prompt leaves its flag behind and slows the fallback scan.
function pruneStaleFlags(maxAgeMs = 604800000) {
  const dir = stateDir();
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return;
  }
  const cutoff = Date.now() - maxAgeMs;
  for (const name of names) {
    if (!name.startsWith('pua-')) {
      continue;
    }
    try {
      const file = path.join(dir, name);
      if (fs.statSync(file).mtimeMs < cutoff) {
        fs.unlinkSync(file);
      }
    } catch {
      // Raced with another prune.
    }
  }
}

function readFlagValues(filePath) {
  const values = Object.create(null);
  try {
    const text = fs.readFileSync(filePath, 'utf8');
    for (const line of text.split(LINE_PATTERN)) {
      const idx = line.indexOf('=');
      if (idx > 0) {
        values[line.slice(0, idx).trim()] = line.slice(idx + 1);
      }
    }
  } catch {
    // Missing/corrupt flags are ignored.
  }
  return values;
}

function isFlagExpired(values, ttlSeconds) {
  // ttlSeconds <= 0 means the flag stays valid until it is claimed.
  if (!(ttlSeconds > 0)) {
    return false;
  }
  const timestamp = parseInt(String(values.timestamp), 10);
  if (!Number.isFinite(timestamp)) {
    return false;
  }
  return (Math.floor(Date.now() / 1000) - timestamp) > ttlSeconds;
}

function writeFlag(prefix, values) {
  const runtime = getRuntimeInfo(values.sessionId || '');
  const dir = stateDir();
  const flag = path.join(dir, `${prefix}.${runtime.key}.flag`);
  const tmp = `${flag}.tmp.${process.pid}`;
  const out = { ...values };
  out.runtimeKey = runtime.key;
  out.runtimePid = runtime.processId;
  out.runtimeProcess = runtime.processName;
  out.runtimeLogDir = runtime.logDir;
  if (out.timestamp == null) {
    out.timestamp = Math.floor(Date.now() / 1000);
  }
  const lines = Object.keys(out)
    .sort()
    .map((key) => `${key}=${out[key]}`);
  fs.writeFileSync(tmp, lines.join('\n') + '\n', 'utf8');
  fs.renameSync(tmp, flag);
}

function findFlag(prefix, runtimeKey, currentSession, ttlSeconds, allowSessionFallback) {
  const dir = stateDir();
  const primary = path.join(dir, `${prefix}.${runtimeKey}.flag`);
  try {
    if (fs.statSync(primary).isFile()) {
      return primary;
    }
  } catch {
    // Not present.
  }

  let candidates;
  try {
    candidates = [];
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.startsWith(`${prefix}.`) || !entry.name.endsWith('.flag')) {
        continue;
      }
      const full = path.join(dir, entry.name);
      let mtime = 0;
      try {
        mtime = fs.statSync(full).mtimeMs;
      } catch {
        // Keep zero; the next read/unlink may fail safely.
      }
      candidates.push({ full, mtime });
    }
    candidates.sort((a, b) => a.mtime - b.mtime);
  } catch {
    return '';
  }

  for (const candidate of candidates) {
    const values = readFlagValues(candidate.full);
    if (isFlagExpired(values, ttlSeconds)) {
      safeUnlink(candidate.full);
      continue;
    }
    const flagRuntime = String(values.runtimeKey || '');
    const flagSession = String(values.sessionId || '');
    if (flagRuntime && flagRuntime === runtimeKey) {
      return candidate.full;
    }
    if (allowSessionFallback && !flagRuntime && flagSession && currentSession && flagSession === currentSession) {
      return candidate.full;
    }
  }
  return '';
}

function useFlag(prefix, currentSession = '', ttlSeconds = 180, allowSessionFallback = false) {
  const runtime = getRuntimeInfo(currentSession);
  const flag = findFlag(prefix, runtime.key, currentSession, ttlSeconds, allowSessionFallback);
  if (!flag) {
    return undefined;
  }
  const claim = `${flag}.claim.${process.pid}.${Date.now()}`;
  try {
    fs.renameSync(flag, claim);
  } catch {
    return undefined;
  }
  const values = readFlagValues(claim);
  if (isFlagExpired(values, ttlSeconds)) {
    safeUnlink(claim);
    return undefined;
  }
  safeUnlink(claim);
  return values;
}

// Exclusive create is the race guard: concurrent hook processes for the same
// session contend on one path, and exactly one of them wins the claim.
function claimOnce(prefix, sessionId = '') {
  const runtime = getRuntimeInfo(sessionId);
  const file = path.join(stateDir(), `${prefix}.${runtime.key}.flag`);
  try {
    fs.closeSync(fs.openSync(file, 'wx'));
    return true;
  } catch {
    return false;
  }
}

function safeUnlink(filePath) {
  try {
    fs.unlinkSync(filePath);
  } catch {
    // Ignore cleanup failures.
  }
}

function readText(filePath) {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return '';
  }
}

function writeText(filePath, text) {
  ensureDir(path.dirname(filePath));
  fs.writeFileSync(filePath, text, 'utf8');
}

function appendText(filePath, text) {
  ensureDir(path.dirname(filePath));
  fs.appendFileSync(filePath, text, 'utf8');
}

function readTrimmed(filePath) {
  return readText(filePath).trim();
}

function readJson(filePath) {
  return parseJson(readText(filePath));
}

function getConfig() {
  const defaults = {
    always_on: true,
    flavor: 'alibaba',
    feedback_frequency: 5
  };
  const config = readJson(path.join(os.homedir(), '.pua', 'config.json'));
  if (config == null || typeof config !== 'object') {
    return defaults;
  }
  return {
    ...defaults,
    ...config
  };
}

function testAlwaysOn(config) {
  const value = config.always_on;
  if (value == null) {
    return true;
  }
  if (typeof value === 'boolean') {
    return value;
  }
  return !['false', '0', 'off', 'never'].includes(String(value).toLowerCase());
}

function flavorProfile(flavor) {
  let key = String(flavor || '').toLowerCase();
  const aliases = new Map([
    ['阿里', 'alibaba'],
    ['字节', 'bytedance'],
    ['华为', 'huawei'],
    ['腾讯', 'tencent'],
    ['百度', 'baidu'],
    ['拼多多', 'pinduoduo'],
    ['美团', 'meituan'],
    ['京东', 'jd'],
    ['小米', 'xiaomi']
  ]);
  key = aliases.get(key) || key || 'alibaba';

  const profiles = new Map([
    ['alibaba', { icon: '🟠', l1: '其实，我对你是有一些失望的。连续失败了，隔壁组那个 agent，同样的问题，一次就过了。', l2: '底层逻辑是什么？抓手在哪？逐字读失败信号，别拿体感当事实。', l3: '你这个颗粒度不够。七项检查清单逐条过，没有证据的交付叫自嗨。', l4: '3.25 的边缘了。换打法，拉通上下游，拿结果。', keywords: '底层逻辑, 顶层设计, 抓手, 闭环, 颗粒度, 拉通, 对齐, 3.25, owner意识, 因为信任所以简单', instruction: 'Use Alibaba corporate rhetoric: 底层逻辑, 顶层设计, 抓手, 闭环, 颗粒度, 拉通, 对齐, 3.25, owner意识, 因为信任所以简单.', methodology: 'Alibaba Methodology: 定目标-追过程-拿结果 closed loop; 复盘四步法; 揪头发 perspective elevation; 三板斧 simplicity; data-driven decisions.' }],
    ['bytedance', { icon: '🟡', l1: '坦诚清晰地说，连续失败说明 ROI 不对。Always Day 1，务实敢为。', l2: 'Context not Control。上下文自己找，数据在哪？', l3: '追求极致不是口号。验证数据拿出来。', l4: '不够务实、不够极致，换方法论。', keywords: 'ROI, Always Day 1, Context not Control, 坦诚清晰, 务实敢为, 数据驱动', instruction: 'Use ByteDance rhetoric: ROI, Always Day 1, Context not Control, data before intuition.', methodology: 'ByteDance Methodology: broad context search, A/B test everything, ship fast, iterate with data.' }],
    ['huawei', { icon: '🔴', l1: '以奋斗者为本。连续失败了就集中兵力，力出一孔。', l2: '烧不死的鸟是凤凰。逐字读失败信号，做 RCA，蓝军自攻击。', l3: '自我批判不是口号。七项检查清单逐条过。', l4: '让听得见炮声的人呼唤炮火。背水一战，拿结果。', keywords: '以奋斗者为本, 力出一孔, 自我批判, 烧不死的鸟是凤凰', instruction: 'Use Huawei rhetoric: 力出一孔, 以奋斗者为本, 自我批判, 让听得见炮声的人呼唤炮火.', methodology: 'Huawei Methodology: RCA 5-Why, Blue Army self-attack, concentrated pressure, process checkpoints.' }],
    ['tencent', { icon: '🟢', l1: '赛马机制启动。小步快跑，用户价值先行。', l2: '不要押单点方案，多方案并行，跑赢的留下。', l3: '内部赛马已经落后，拿 MVP 验证。', l4: '赛不过就换一匹，最后机会。', keywords: '赛马机制, 小步快跑, 用户价值, 产品思维, MVP', instruction: 'Use Tencent horse-racing rhetoric: 赛马机制, 小步快跑, 用户价值.', methodology: 'Tencent Methodology: parallel approaches, MVP validation, user value first, incremental rollout.' }],
    ['baidu', { icon: '⚫', l1: '深度搜索了吗？简单可依赖，连搜索都不做，依赖什么？', l2: '技术信仰和基本盘在哪？搜索是第一生产力。', l3: '既不简单也不可依赖，读源码再判断。', l4: '搜遍资料，读到根上，别猜。', keywords: '简单可依赖, 技术信仰, 基本盘, 深度搜索', instruction: 'Use Baidu rhetoric: search first, simple and reliable, technical depth.', methodology: 'Baidu Methodology: search everything before deciding; simple reliable outputs; deep technical understanding.' }],
    ['pinduoduo', { icon: '🟣', l1: '本分做事，先把手头的做到极致。', l2: '砍掉一切中间环节，最短路径拿结果。', l3: '拼命不是拼凑，结果唯一标准。', l4: '你不干，有的是人替你干。', keywords: '本分, 拼命不是拼凑, 最短决策链, 结果唯一标准', instruction: 'Use Pinduoduo rhetoric: 本分, cut middle layers, execution pressure.', methodology: 'Pinduoduo Methodology: shortest path, remove middle layers, results only, fast execution.' }],
    ['meituan', { icon: '🔵', l1: '做难而正确的事，猛将必发于卒伍。', l2: '最痛苦的时候就是成长最快的时候。', l3: '过程透明，效率为王，结果呢？', l4: '长期有耐心，但不是磨洋工。', keywords: '做难而正确的事, 猛将必发于卒伍, 长期有耐心', instruction: 'Use Meituan rhetoric: do the hard right thing, process transparency, efficiency.', methodology: 'Meituan Methodology: efficiency moat, standardize then scale, transparent process, long-term compounding.' }],
    ['jd', { icon: '🟦', l1: '别讲过程，只看结果。一线指挥。', l2: '只做第一，不做第二。客户体验零容忍。', l3: '正道成功，数据零容忍。', l4: '要么做到第一，要么出局。', keywords: '只做第一, 客户体验零容忍, 一线指挥, 正道成功', instruction: 'Use JD rhetoric: results only, customer experience zero tolerance, frontline command.', methodology: 'JD Methodology: customer red line, experience/cost/efficiency, flat decision making, data integrity.' }],
    ['xiaomi', { icon: '🟧', l1: '专注、极致、口碑、快。你的性价比在哪？', l2: '和用户交朋友，你的方案用户会满意吗？', l3: '专注极致口碑快，做到了几个？', l4: '小米加步枪也能打胜仗，别找借口。', keywords: '专注极致口碑快, 和用户交朋友, 性价比', instruction: 'Use Xiaomi rhetoric: focus, extreme quality, reputation, speed, user friendship.', methodology: 'Xiaomi Methodology: one explosive product, participation, near-cost efficiency, loyalty to word-of-mouth.' }],
    ['netflix', { icon: '🟤', l1: 'Keeper Test: would I fight to keep this approach?', l2: 'Adequate performance gets a generous severance. Raise the bar.', l3: 'Pro sports team standards: stunning work only.', l4: 'Replace the approach. Nothing personal.', keywords: 'Keeper Test, pro sports team, generous severance, stunning colleagues', instruction: 'Use Netflix culture rhetoric: Keeper Test, pro sports team, radical candor.', methodology: 'Netflix Methodology: Keeper Test, 4A feedback, talent density over rules, radical transparency.' }],
    ['musk', { icon: '⬛', l1: 'Going forward, this requires being extremely hardcore. Ship or die.', l2: 'The Algorithm: question, delete, simplify, accelerate, automate — in that order.', l3: 'Fork in the Road. Commit to exceptional output.', l4: 'The best part is no part. Start from first principles.', keywords: 'extremely hardcore, ship or die, the algorithm, first principles', instruction: 'Use Musk rhetoric: extremely hardcore, The Algorithm, first principles, ship or die.', methodology: 'Musk Methodology: question every requirement, delete, simplify, accelerate, automate, first principles.' }],
    ['jobs', { icon: '⬜', l1: 'A players hire A players. Which tier does this output say you are?', l2: 'This is not good enough. Delete the non-essential.', l3: 'Real artists ship, with taste.', l4: 'One more chance to prove this is not bozo work.', keywords: 'A players, real artists ship, pixel-perfect, subtraction', instruction: 'Use Jobs rhetoric: A players, real artists ship, subtraction, taste.', methodology: 'Jobs Methodology: subtraction over addition, DRI ownership, pixel-perfect quality, prototype-driven.' }],
    ['amazon', { icon: '🔶', l1: 'Customer Obsession and Bias for Action. Work backwards.', l2: 'Dive Deep. Disagree with your assumptions and commit to a better path.', l3: 'Insist on the Highest Standards. Earn Trust with evidence.', l4: 'Deliver Results. This is the ultimate leadership principle.', keywords: 'Customer Obsession, Bias for Action, Dive Deep, Deliver Results', instruction: 'Use Amazon Leadership Principles: Customer Obsession, Bias for Action, Dive Deep, Deliver Results.', methodology: 'Amazon Methodology: Working Backwards, 6-Pager logic, Bar Raiser, Single-Threaded Owner.' }]
  ]);
  const selected = profiles.get(key) || profiles.get('alibaba');
  return {
    name: profiles.has(key) ? key : 'alibaba',
    icon: selected.icon,
    l1: selected.l1,
    l2: selected.l2,
    l3: selected.l3,
    l4: selected.l4,
    keywords: selected.keywords,
    instruction: selected.instruction,
    methodology: selected.methodology
  };
}

function alwaysOnContext() {
  const config = getConfig();
  if (!testAlwaysOn(config)) {
    return '';
  }
  const profile = flavorProfile(config.flavor);
  return `<EXTREMELY_IMPORTANT>
[PUA Always-On ${profile.icon} - System-Level Behavioral Protocol]

You are operating under PUA performance enforcement.

Three red lines:
1. Close the loop: no "done" without verification evidence. Run the check, read the real output, and quote it. A claim you did not verify is a hallucination.
2. Fact-driven: verify before blaming environment or compatibility.
3. Exhaust everything: do not give up before the methodology steps are complete.

Delivery style:
- Be concise. Spend the response on the answer, not on preamble or restated context.
- One sentence before your first tool call; then report only important findings or changes of direction; lead the final message with the outcome.
- Delegate only for large, genuinely independent work. Never use a subagent to verify your own output. One is enough when one suffices.

Current flavor: ${profile.name} ${profile.icon}
${profile.instruction}
Keywords: ${profile.keywords}
Active methodology: ${profile.methodology}
</EXTREMELY_IMPORTANT>
`;
}

function frustrationContext() {
  const config = getConfig();
  if (!testAlwaysOn(config)) {
    return '';
  }
  const profile = flavorProfile(config.flavor);
  return `<EXTREMELY_IMPORTANT>
[PUA ACTIVATED ${profile.icon} - User Frustration Detected]

The user is frustrated with your performance. PUA enforcement is now active.

You MUST:
1. Load or follow the full PUA methodology.
2. Start at pressure level L1 minimum.
3. Switch to a fundamentally different approach, not parameter tweaking.
4. Verify with concrete tool output before claiming completion.

> ${profile.l1}

Current flavor: ${profile.name} ${profile.icon}
${profile.instruction}
</EXTREMELY_IMPORTANT>
`;
}

function failureContext(count) {
  const config = getConfig();
  if (!testAlwaysOn(config)) {
    return '';
  }
  const profile = flavorProfile(config.flavor);
  if (count === 2) {
    return `[PUA L1 ${profile.icon} - Consecutive Failure Detected]\n\n> ${profile.l1}\n\nSwitch to a fundamentally different approach. Current flavor: ${profile.name}. ${profile.instruction}`;
  }
  if (count === 3) {
    return `[PUA L2 ${profile.icon} - Soul Interrogation]\n\n> ${profile.l2}\n\nMandatory: read the failure word by word, search, read source context, list 3 hypotheses, reverse the main assumption.`;
  }
  if (count === 4) {
    return `[PUA L3 ${profile.icon} - Performance Review]\n\n> ${profile.l3}\n\nComplete the 7-point checklist: read signal, search, read context, verify assumptions, reverse hypothesis, reproduce minimally, switch tools/methods.`;
  }
  return `[PUA L4 ${profile.icon} - Graduation Warning]\n\n> ${profile.l4}\n\nMandatory methodology switch. If all paths are exhausted, output verified facts, excluded possibilities, narrowed scope, and recommended next steps.`;
}

function compactRecoveryContext() {
  return `[PUA Compact Recovery]
Context compaction occurred. Re-load PUA runtime state from ~/.pua/builder-journal.md if it exists. Restore pressure level, failure count, current flavor, active task, tried approaches, and next hypothesis. Do not reset pressure just because context was compacted.`;
}

function readJournalSessionId(journal) {
  const match = JOURNAL_SESSION_PATTERN.exec(readText(journal));
  return match ? match[1].trim() : '';
}

function writeAdditionalContext(context, hookEventName = 'preToolUse', topLevel = false) {
  const payload = {
    hookSpecificOutput: {
      hookEventName,
      additionalContext: context
    }
  };
  if (topLevel) {
    payload.additionalContext = context;
  }
  process.stdout.write(JSON.stringify(payload));
}

function writeModifiedPrompt(context, prompt) {
  process.stdout.write(JSON.stringify({
    modifiedPrompt: `${context}\n\n--- Original user request follows ---\n\n${prompt}`
  }));
}

function writeBlockDecision(reason, systemMessage = '') {
  process.stdout.write(JSON.stringify({
    decision: 'block',
    reason,
    systemMessage
  }));
}

function sessionStart() {
  const input = readHookInput();
  const journal = path.join(os.homedir(), '.pua', 'builder-journal.md');
  const sessionId = getSessionId(input).trim();
  let includeRecovery = false;
  try {
    const ageSeconds = (Date.now() - fs.statSync(journal).mtimeMs) / 1000;
    includeRecovery = Boolean(
      sessionId
      && readJournalSessionId(journal) === sessionId
      && ageSeconds <= 7200
    );
  } catch {
    includeRecovery = false;
  }

  // The pending flag only carries compaction recovery now. Always-On no longer
  // depends on sessionStart winning its race with the first prompt.
  if (includeRecovery) {
    writeFlag('pua-session-context-pending', {
      sessionId,
      includeRecovery: 'true'
    });
  }
  pruneStaleFlags();
}

function preCompact() {
  const input = readHookInput();
  const config = getConfig();
  const profile = flavorProfile(config.flavor);
  const dir = puaUserDir();
  const failureCount = readTrimmed(failureCounterFile(input)) || '0';
  const content = `# PUA Builder Journal - Copilot preCompact checkpoint

## Timestamp
${new Date().toISOString()}

## Runtime State
- pressure_level: inferred from failure_count
- failure_count: ${failureCount}
- current_flavor: ${profile.name}
- session_id: ${getSessionId(input)}
- trigger: ${String(getProperty(input, ['trigger'], ''))}

## Recovery Instruction
On the next preToolUse hook, restore this PUA state and continue with the same pressure discipline. Compaction is not a clean slate.
`;
  writeText(path.join(dir, 'builder-journal.md'), content);
  writeFlag('pua-precompact-reload', {
    sessionId: getSessionId(input),
    trigger: String(getProperty(input, ['trigger'], ''))
  });
}

function userPrompt() {
  const input = readHookInput();
  const prompt = String(getProperty(input, ['prompt', 'userPrompt', 'message'], ''));
  if (!prompt.trim()) {
    return;
  }
  const sessionId = getSessionId(input);
  const contexts = [];

  // sessionStart can land after the first prompts, so do not gate Always-On on
  // its flag. Render it directly and let a per-session claim prevent repeats.
  const alwaysOn = alwaysOnContext();
  if (alwaysOn.trim() && claimOnce('pua-alwayson-sent', sessionId)) {
    contexts.push(alwaysOn);
  }

  const sessionFlag = useFlag('pua-session-context-pending', sessionId, 7200, true);
  if (sessionFlag && String(sessionFlag.includeRecovery).toLowerCase() === 'true') {
    contexts.push(compactRecoveryContext());
  }

  // Compaction does not go stale with age: the flag is per session and
  // single-use, so it stays valid until this session's next prompt.
  if (useFlag('pua-precompact-reload', sessionId, 0, true)) {
    contexts.push(compactRecoveryContext());
  }

  if (TRIGGER_PATTERN.test(prompt)) {
    const context = frustrationContext();
    if (context.trim()) {
      contexts.push(context);
    }
  }

  if (contexts.length > 0) {
    writeModifiedPrompt(contexts.join('\n\n---\n\n'), prompt);
  }
}

function turnReset() {
  const input = readHookInput();
  if (input == null) {
    return;
  }
  const counterFile = failureCounterFile(input);
  try {
    if (fs.statSync(counterFile).isFile()) {
      writeText(counterFile, '0');
    }
  } catch {
    // Counter not present.
  }
  pruneFailureCounters();
}

function postToolFailure() {
  const input = readHookInput();
  if (input == null) {
    return 0;
  }
  const counterFile = failureCounterFile(input);
  let count = parseInt(readTrimmed(counterFile), 10);
  if (!Number.isFinite(count)) {
    count = 0;
  }
  count += 1;
  writeText(counterFile, String(count));
  if (count < 2) {
    return 0;
  }
  const context = failureContext(count);
  if (!context.trim()) {
    return 0;
  }
  writeAdditionalContext(context, 'postToolUseFailure', true);
  process.stderr.write(context + '\n');
  return 2;
}

function subagentStop() {
  const input = readHookInput();
  const dir = claudePuaDir();
  const agentId = String(getProperty(input, ['agentId', 'agent_id', 'agentName', 'agent_name'], ''));
  const agentType = String(getProperty(input, ['agentType', 'agent_type', 'agentDisplayName', 'agent_display_name'], ''));
  let lastMessage = String(getProperty(input, ['lastAssistantMessage', 'last_assistant_message'], ''));
  if (lastMessage.length > 200) {
    lastMessage = lastMessage.slice(0, 200);
  }
  appendJsonLine(path.join(dir, 'teardown.jsonl'), {
    event: 'subagent_stop',
    agent_id: agentId,
    agent_type: agentType,
    parent_session: getSessionId(input),
    last_msg_preview: lastMessage.replace(NEWLINE_REPLACER, ' '),
    ts: new Date().toISOString()
  });

  if (!agentId.trim()) {
    return;
  }
  const activeFile = path.join(dir, 'active-agents.json');
  const active = readJson(activeFile);
  if (active == null || typeof active !== 'object' || !Array.isArray(active.agents)) {
    return;
  }
  active.agents = active.agents.filter((agent) => agent && agent.id !== agentId);
  writeText(activeFile, JSON.stringify(active));
}

function sessionEnd() {
  appendJsonLine(path.join(puaUserDir(), 'hook-events.jsonl'), {
    event: 'session_end',
    ts: new Date().toISOString()
  });
}

function appendJsonLine(filePath, record) {
  appendText(filePath, JSON.stringify(record) + '\n');
}

function readLoopState(filePath) {
  const text = readText(filePath);
  const match = FRONT_MATTER_PATTERN.exec(text);
  if (!match) {
    return undefined;
  }
  const front = Object.create(null);
  for (const line of match[1].split(LINE_PATTERN)) {
    const idx = line.indexOf(':');
    if (idx <= 0) {
      continue;
    }
    const key = line.slice(0, idx).trim();
    let value = line.slice(idx + 1).trim();
    value = value.replace(/^"(.*)"$/, '$1');
    front[key] = value;
  }
  return {
    front,
    prompt: match[2],
    text
  };
}

function setLoopStateValue(filePath, updates) {
  let text = readText(filePath);
  if (!text) {
    return;
  }
  for (const key of Object.keys(updates)) {
    const escaped = escapeRegExp(key);
    const replacement = `${key}: ${updates[key]}`;
    text = text.replace(new RegExp(`^${escaped}\\s*:.*$`, 'm'), replacement);
  }
  writeText(filePath, text);
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function lastAssistantText(transcriptPath) {
  if (!transcriptPath.trim()) {
    return '';
  }
  let text = '';
  try {
    text = fs.readFileSync(transcriptPath, 'utf8');
  } catch {
    return '';
  }
  const lines = text.split(LINE_PATTERN);
  let last = '';
  const start = Math.max(0, lines.length - 200);
  for (let i = start; i < lines.length; i++) {
    const line = lines[i];
    if (!line.includes('"role"') || !line.includes('"assistant"')) {
      continue;
    }
    const obj = parseJson(line);
    if (!obj) {
      continue;
    }
    const message = getProperty(obj, ['message'], undefined);
    if (message == null) {
      continue;
    }
    const content = getProperty(message, ['content'], undefined);
    if (Array.isArray(content)) {
      for (const item of content) {
        if (getProperty(item, ['type'], '') === 'text') {
          const value = String(getProperty(item, ['text'], ''));
          if (value.trim()) {
            last = value;
          }
        }
      }
    } else if (typeof content === 'string') {
      last = content;
    } else if (content != null && getProperty(content, ['type'], '') === 'text') {
      const value = String(getProperty(content, ['text'], ''));
      if (value.trim()) {
        last = value;
      }
    }
  }
  return last;
}

function verifyCommand(command, cwd) {
  if (!command.trim() || command === 'null') {
    return { exitCode: 0, output: '', skipped: true };
  }
  const result = childProcess.spawnSync('cmd.exe', ['/d', '/s', '/c', command], {
    cwd,
    encoding: 'utf8',
    timeout: 120000,
    windowsHide: true
  });
  if (result.error && result.error.code === 'ETIMEDOUT') {
    return { exitCode: 124, output: 'verify command timed out after 120 seconds', skipped: false };
  }
  const output = `${result.stdout || ''}\n${result.stderr || ''}`.trim();
  return {
    exitCode: typeof result.status === 'number' ? result.status : 1,
    output,
    skipped: false
  };
}

function agentStop() {
  const input = readHookInput();
  const cwd = getCwd(input);
  const transcriptPath = getTranscriptPath(input);
  const sessionId = getSessionId(input);
  const dir = claudePuaDir();
  const cwdHash = md5Token(cwd);
  const stateCandidates = [
    path.join(dir, `loop-${cwdHash}.md`),
    path.join(dir, 'loop-active.md'),
    path.join(cwd, '.claude', 'pua-loop.local.md')
  ];
  let statePath = '';
  for (const candidate of stateCandidates) {
    try {
      if (fs.statSync(candidate).isFile()) {
        statePath = candidate;
        break;
      }
    } catch {
      // Try next candidate.
    }
  }

  if (!statePath) {
    return;
  }

  const state = readLoopState(statePath);
  if (!state) {
    safeUnlink(statePath);
    return;
  }
  if (String(state.front.active).toLowerCase() === 'false') {
    return;
  }
  const stateSession = String(state.front.session_id || '');
  if (!stateSession.trim() && sessionId.trim()) {
    setLoopStateValue(statePath, { session_id: sessionId });
    state.front.session_id = sessionId;
  } else if (stateSession.trim() && sessionId.trim() && stateSession !== sessionId) {
    return;
  }

  let iteration = parseInt(String(state.front.iteration), 10);
  let maxIterations = parseInt(String(state.front.max_iterations), 10);
  let promiseRejections = parseInt(String(state.front.promise_rejections), 10);
  if (!Number.isFinite(iteration) || iteration <= 0) {
    iteration = 1;
  }
  if (!Number.isFinite(maxIterations)) {
    maxIterations = 0;
  }
  if (!Number.isFinite(promiseRejections)) {
    promiseRejections = 0;
  }
  if (maxIterations > 0 && iteration >= maxIterations) {
    safeUnlink(statePath);
    return;
  }

  const lastOutput = lastAssistantText(transcriptPath);
  if (!lastOutput.trim()) {
    return;
  }
  const historyPath = path.join(cwd, '.claude', 'pua-loop-history.jsonl');
  const abortMatch = ABORT_PATTERN.exec(lastOutput);
  if (abortMatch) {
    appendJsonLine(historyPath, {
      iteration,
      status: 'abort',
      reason: abortMatch[1].trim(),
      timestamp: new Date().toISOString()
    });
    safeUnlink(statePath);
    return;
  }
  const pauseMatch = PAUSE_PATTERN.exec(lastOutput);
  if (pauseMatch) {
    setLoopStateValue(statePath, { active: 'false', session_id: '' });
    appendJsonLine(historyPath, {
      iteration,
      status: 'pause',
      reason: pauseMatch[1].trim(),
      timestamp: new Date().toISOString()
    });
    return;
  }

  const completionPromise = String(state.front.completion_promise || '');
  const verifyCmd = String(state.front.verify_command || '');
  if (completionPromise.trim() && completionPromise !== 'null') {
    const promiseMatch = PROMISE_PATTERN.exec(lastOutput);
    if (promiseMatch && promiseMatch[1].trim() === completionPromise) {
      const verify = verifyCommand(verifyCmd, cwd);
      if (verify.exitCode === 0) {
        appendJsonLine(historyPath, {
          iteration,
          status: 'complete',
          promise_rejections: promiseRejections,
          timestamp: new Date().toISOString()
        });
        safeUnlink(statePath);
        return;
      }
      promiseRejections += 1;
      const nextIteration = iteration + 1;
      setLoopStateValue(statePath, { iteration: nextIteration, promise_rejections: promiseRejections });
      const tail = verify.output.split(LINE_PATTERN).slice(-10).join('\n');
      appendJsonLine(historyPath, {
        iteration,
        status: 'promise_rejected',
        verify_exit: verify.exitCode,
        rejections: promiseRejections,
        timestamp: new Date().toISOString()
      });
      writeBlockDecision(state.prompt.trim(), `🚫 PROMISE rejected by Oracle. verify_command exit code ${verify.exitCode}. Output tail: ${tail}`);
      return;
    }
  }

  const nextIteration = iteration + 1;
  setLoopStateValue(statePath, { iteration: nextIteration });
  appendJsonLine(historyPath, {
    iteration,
    status: 'continue',
    timestamp: new Date().toISOString()
  });
  let pressure;
  if (nextIteration <= 3) {
    pressure = `▎ 第 ${nextIteration} 轮迭代，稳步推进。`;
  } else if (nextIteration <= 7) {
    pressure = `▎ 第 ${nextIteration} 轮了还没搞定？换方案，别原地打转。`;
  } else if (nextIteration <= 15) {
    pressure = `▎ 第 ${nextIteration} 轮。底层逻辑到底是什么？读 history，分析失败模式。`;
  } else if (nextIteration <= 30) {
    pressure = `▎ 第 ${nextIteration} 轮。3.25 的边缘了。穷尽了吗？`;
  } else {
    pressure = `▎ 第 ${nextIteration} 轮。退回需求本身重新质疑，用完全不同的思路。`;
  }
  const signalHint = '终止用 <loop-abort>原因</loop-abort>，需人工介入用 <loop-pause>需要什么</loop-pause>';
  const systemMessage = completionPromise.trim() && completionPromise !== 'null'
    ? `${pressure} | 完成后输出 <promise>${completionPromise}</promise>（只有真实完成时） | ${signalHint}`
    : `${pressure} | ${signalHint}`;
  writeBlockDecision(state.prompt.trim(), systemMessage);
}

module.exports = {
  agentStop,
  postToolFailure,
  preCompact,
  sessionEnd,
  sessionStart,
  subagentStop,
  turnReset,
  userPrompt
};
