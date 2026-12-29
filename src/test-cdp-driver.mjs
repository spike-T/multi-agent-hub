// DS-130 unit tests: cdp-driver generation-completion helpers (pure functions only).
// Never connects to a real Doubao CDP, never occupies port 18900, never calls runCdpTask.
import {
  isTransientOpeningReply,
  shouldConsiderGenerationDone,
  resolveTimeoutSec,
  runCdpTask,
  listWorkerProjects,
  extractTaskCode,
  isForeignTaskReply,
} from './cdp-driver.mjs';

let passed = 0;
let failed = 0;
const failures = [];
function ok(cond, name, extra = '') {
  if (cond) { passed++; console.log(`PASS  ${name}`); }
  else { failed++; failures.push(name + (extra ? ` :: ${extra}` : '')); console.log(`FAIL  ${name}${extra ? ' :: ' + extra : ''}`); }
}

// ---------- T1 isTransientOpeningReply ----------
const TRANSIENT = '我现在开始执行 DS-129，先查看工作目录和相关文件。';
const KEYWORDS = ['开始执行', '先查看', '正在查看', '先检查', '正在检查', '正在执行', '先读取', '稍等', '马上', '先备份', '先定位', '我来看看', '让我先'];

ok(typeof isTransientOpeningReply === 'function', 'T1 isTransientOpeningReply is an exported function');
ok(isTransientOpeningReply(TRANSIENT) === true, 'T1 short transitional opening reply detected', JSON.stringify(TRANSIENT));
ok(isTransientOpeningReply('') === false, 'T1 empty string is not transient');
ok(isTransientOpeningReply('   ') === false, 'T1 whitespace-only string is not transient');
ok(isTransientOpeningReply(null) === false, 'T1 null is not transient');
ok(isTransientOpeningReply(undefined) === false, 'T1 undefined is not transient');
{
  const longNoKeyword = '这是一段'.repeat(80); // length > 120, no keyword
  ok(longNoKeyword.length >= 120 && isTransientOpeningReply(longNoKeyword) === false, 'T1 long text (>=120) is not transient');
  const longWithKeyword = ('这是一段'.repeat(60)) + '开始执行';
  ok(longWithKeyword.length >= 120 && isTransientOpeningReply(longWithKeyword) === false, 'T1 >=120 chars with keyword still not transient');
}
{
  const shortNoKeyword = '你好，收到任务。';
  ok(shortNoKeyword.length < 120 && isTransientOpeningReply(shortNoKeyword) === false, 'T1 short text without keyword is not transient');
}
for (const kw of KEYWORDS) {
  ok(isTransientOpeningReply(kw) === true, `T1 keyword "${kw}" detected`);
}
ok(isTransientOpeningReply(`  ${TRANSIENT}  `) === true, 'T1 surrounding whitespace trimmed before match');

// ---------- T2 shouldConsiderGenerationDone ----------
ok(typeof shouldConsiderGenerationDone === 'function', 'T2 shouldConsiderGenerationDone is an exported function');
const doneBase = {
  seenActivity: true,
  isGenerating: false,
  isBusy: false,
  lastText: '这是模型给出的正常完整回答，包含具体内容与结论，足够长，不包含任何开场过渡词。',
  beforeLastText: '',
  quietForMs: 3000,
  stableMs: 2200,
  consecutiveIdleTicks: 3,
};

// 短过渡句 6.7s 不早停
ok(isTransientOpeningReply(doneBase.lastText) === false, 'T2 normal reply is not transient (fixture sanity)');
ok(shouldConsiderGenerationDone({ ...doneBase, lastText: TRANSIENT, quietForMs: 6700, consecutiveIdleTicks: 2 }) === false,
  'T2 short transitional reply @6.7s does NOT finish early');
// >=15s 且双空闲后结束
ok(shouldConsiderGenerationDone({ ...doneBase, lastText: TRANSIENT, quietForMs: 15000, consecutiveIdleTicks: 2 }) === true,
  'T2 transitional reply @>=15s with double-idle finishes');
// 14.9s（未满 15s）不早停
ok(shouldConsiderGenerationDone({ ...doneBase, lastText: TRANSIENT, quietForMs: 14999, consecutiveIdleTicks: 2 }) === false,
  'T2 transitional reply just under 15s still waits');
// isBusy=true 不早停
ok(shouldConsiderGenerationDone({ ...doneBase, isBusy: true }) === false, 'T2 isBusy=true does NOT finish');
// isGenerating=true 不早停
ok(shouldConsiderGenerationDone({ ...doneBase, isGenerating: true }) === false, 'T2 isGenerating=true does NOT finish');
// 单次空闲 consecutiveIdleTicks=1 不早停（minIdleTicks 默认 2）
ok(shouldConsiderGenerationDone({ ...doneBase, consecutiveIdleTicks: 1 }) === false, 'T2 single idle tick (1 < minIdleTicks=2) does NOT finish');
// 双空闲满足正常长回复 stableMs 后结束
ok(shouldConsiderGenerationDone({ ...doneBase, quietForMs: 2200, consecutiveIdleTicks: 2 }) === true,
  'T2 normal long reply with quiet>=stableMs and double-idle finishes');
// quiet 不足 stableMs 不结束
ok(shouldConsiderGenerationDone({ ...doneBase, quietForMs: 2199, consecutiveIdleTicks: 2 }) === false,
  'T2 normal reply just under stableMs does NOT finish');
// beforeLastText 相同不结束
ok(shouldConsiderGenerationDone({ ...doneBase, beforeLastText: doneBase.lastText }) === false,
  'T2 lastText === beforeLastText does NOT finish');
// seenActivity 为假不结束
ok(shouldConsiderGenerationDone({ ...doneBase, seenActivity: false }) === false, 'T2 no seenActivity does NOT finish');
// lastText 为空不结束
ok(shouldConsiderGenerationDone({ ...doneBase, lastText: '' }) === false, 'T2 empty lastText does NOT finish');
// minIdleTicks 可被显式覆盖
ok(shouldConsiderGenerationDone({ ...doneBase, consecutiveIdleTicks: 1, minIdleTicks: 1, quietForMs: 2200 }) === true,
  'T2 minIdleTicks can be explicitly overridden to 1');

// ---------- T3 resolveTimeoutSec (default 360, overridable) ----------
ok(typeof resolveTimeoutSec === 'function', 'T3 resolveTimeoutSec is an exported function');
ok(resolveTimeoutSec({}, {}) === 360, 'T3 default timeout is 360s');
ok(resolveTimeoutSec({ timeoutSec: 120 }, {}) === 120, 'T3 explicit timeoutSec wins over default');
ok(resolveTimeoutSec({}, { defaultTimeoutSec: 240 }) === 240, 'T3 workerCfg.defaultTimeoutSec used when no explicit');
ok(resolveTimeoutSec({ timeoutSec: 120 }, { defaultTimeoutSec: 240 }) === 120, 'T3 explicit timeoutSec wins over workerCfg.defaultTimeoutSec');
ok(resolveTimeoutSec({ timeoutSec: 0 }, { defaultTimeoutSec: 240 }) === 240, 'T3 non-positive explicit timeout falls through to workerCfg');
ok(resolveTimeoutSec({ timeoutSec: -5 }, {}) === 360, 'T3 negative explicit timeout falls through to default');

// ---------- T4 export surface / compatibility ----------
ok(typeof runCdpTask === 'function', 'T4 runCdpTask still exported (compat)');
ok(typeof listWorkerProjects === 'function', 'T4 listWorkerProjects still exported (compat)');

// ---------- T5 extractTaskCode (DS-131) ----------
ok(typeof extractTaskCode === 'function', 'T5 extractTaskCode is an exported function');
{
  // 优先读【任务编号】行（即便正文其它行更早出现别的任务号/文件名）
  const p1 = '一些前缀说明 DS-999 不该被选中\n【任务编号】RUST-003B [派单方: Antigravity]\n前序任务 DS-130 的历史背景';
  ok(extractTaskCode(p1) === 'RUST-003B', 'T5 prefers the 【任务编号】 line over earlier text', extractTaskCode(p1));
  ok(extractTaskCode('【任务编号】ds-131 [派单方: Antigravity] 修复 cdp-driver') === 'DS-131', 'T5 lowercase code normalized to uppercase');
  ok(extractTaskCode('【任务编号】：alg-12b 一些要求') === 'ALG-12B', 'T5 ALG code with trailing suffix letter');
  ok(extractTaskCode('【任务编号】rust-003b 收尾') === 'RUST-003B', 'T5 lowercase RUST code with suffix letter');
  ok(extractTaskCode('【任务编号】TOOL-007 做点工具') === 'TOOL-007', 'T5 TOOL code supported');
  ok(extractTaskCode('【任务编号】ALG-011 降噪') === 'ALG-011', 'T5 ALG code without suffix supported');
  ok(extractTaskCode('【任务编号】DS-131修复问题') === 'DS-131', 'T5 CJK immediately after code still matches (no ASCII \\b needed)');
  // 未命中【任务编号】行时，匹配文本开头的任务号
  ok(extractTaskCode('DS-131 修复 cdp-driver 串台') === 'DS-131', 'T5 falls back to task code at start of text');
  ok(extractTaskCode('   tool-042 做点事') === 'TOOL-042', 'T5 start-of-text match trims leading whitespace and upcases');
  ok(extractTaskCode('ALG-011A 测试') === 'ALG-011A', 'T5 start-of-text ALG code with suffix');
  // 无任务号 / 文件名误拆保护
  ok(extractTaskCode('帮我修复一下这个问题') === '', 'T5 text without task code returns empty string');
  ok(extractTaskCode('见ds-130-report.md 文件说明') === '', 'T5 filename ds-130-report.md is not mis-split');
  ok(extractTaskCode('【任务编号】ds-130-report.md') === '', 'T5 filename on 【任务编号】 line does not yield a code');
  ok(extractTaskCode('') === '' && extractTaskCode(null) === '' && extractTaskCode(undefined) === '', 'T5 empty/null/undefined return empty string');
}

// ---------- T6 isForeignTaskReply (DS-131) ----------
const RUST_003B_PROMPT = '【任务编号】RUST-003B [派单方: Antigravity]\n修复渲染层问题，前序 DS-130 已收口。';
const DS_131_PROMPT = '【任务编号】DS-131 [派单方: Antigravity]\n修复 cdp-driver 串台抓取上一单老回执。';

ok(typeof isForeignTaskReply === 'function', 'T6 isForeignTaskReply is an exported function');
ok(isForeignTaskReply('DS-130 已完成并通过验收，改动与报告见 .hub/reports/DS-130-report.md。', RUST_003B_PROMPT) === true,
  'T6 RUST-003B prompt + "DS-130 已完成并通过验收" => true (cross-talk)');
ok(isForeignTaskReply('RUST-003B 已完成，所有测试通过。', RUST_003B_PROMPT) === false,
  'T6 reply mentioning expected RUST-003B => false');
{
  const replyWithPrev = '基于 DS-130 的改动继续推进，DS-131 已完成并通过验收，汇报如下。';
  ok(replyWithPrev.toLowerCase().includes('ds-131') && isForeignTaskReply(replyWithPrev, DS_131_PROMPT) === false,
    'T6 reply citing prior DS-130 while containing DS-131 => false');
  const replyWithBoth = 'DS-131 已完成；顺带说明 DS-130 已完成并通过验收。';
  ok(isForeignTaskReply(replyWithBoth, DS_131_PROMPT) === false, 'T6 expected code present anywhere => never foreign');
}
ok(isForeignTaskReply('DS-130 已完成并通过验收', '帮我看看这个问题，没有任务编号') === false,
  'T6 prompt without task code => false');
ok(isForeignTaskReply('DS-130 已完成并通过验收', '') === false, 'T6 empty prompt => false');
ok(isForeignTaskReply('', RUST_003B_PROMPT) === false, 'T6 empty reply => false');
ok(isForeignTaskReply('   ', RUST_003B_PROMPT) === false, 'T6 whitespace reply => false');
ok(isForeignTaskReply('DS-130 完工汇报：修复完成', RUST_003B_PROMPT) === true, 'T6 "DS-130 完工汇报" => true');
ok(isForeignTaskReply('DS-130：已完成，详见报告', RUST_003B_PROMPT) === true, 'T6 colon gap between code and status word => true');
ok(isForeignTaskReply('DS-130（已完成）', RUST_003B_PROMPT) === true, 'T6 bracket gap between code and status word => true');
ok(isForeignTaskReply('DS-130 通过验收，可以封版', RUST_003B_PROMPT) === true, 'T6 "通过验收" status word => true');
ok(isForeignTaskReply('TOOL-007 DONE, merged', RUST_003B_PROMPT) === true, 'T6 English DONE status word => true');
ok(isForeignTaskReply('alg-011 completed successfully', RUST_003B_PROMPT) === true, 'T6 lowercase foreign code + completed => true');
ok(isForeignTaskReply('任务 DS-130 汇报已提交', RUST_003B_PROMPT) === true, 'T6 "汇报" shortly after foreign code => true');
ok(isForeignTaskReply('参考 DS-130 的实现思路，修复完成。', RUST_003B_PROMPT) === false,
  'T6 foreign code without status word nearby => false');
ok(isForeignTaskReply('详见 ds-130-report.md 中的结论，问题已经处理。', RUST_003B_PROMPT) === false,
  'T6 filename mentioning ds-130-report.md is not treated as foreign task code');
ok(isForeignTaskReply('参考 DS-130 的实现，问题已经处理。', DS_131_PROMPT) === false,
  'T6 unrelated old code mention (no status word) in DS-131 reply => false');
{
  const farAway = 'x'.repeat(420) + ' DS-130 已完成并通过验收';
  ok(farAway.indexOf('DS-130') > 400 && isForeignTaskReply(farAway, DS_131_PROMPT) === false,
    'T6 foreign code beyond first 400 chars => false');
  const insideWindow = 'x'.repeat(380) + ' DS-130 已完成并通过验收';
  ok(insideWindow.indexOf('DS-130') < 400 && isForeignTaskReply(insideWindow, DS_131_PROMPT) === true,
    'T6 foreign code inside first 400 chars => true');
}
ok(isForeignTaskReply('DS-131 已完成，全部通过。', DS_131_PROMPT) === false, 'T6 normal DS-131 completion reply => false');
ok(isForeignTaskReply('ds-131 已完成，全部通过。', '【任务编号】DS-131 测试') === false,
  'T6 case-insensitive expected match in reply => false');

// ---------- T7 shouldConsiderGenerationDone + promptText (DS-131) ----------
{
  const foreignBase = {
    ...doneBase,
    lastText: 'DS-130 已完成并通过验收，改动与报告均落盘，全量测试通过。',
    quietForMs: 99999,
    consecutiveIdleTicks: 10,
  };
  ok(shouldConsiderGenerationDone({ ...foreignBase, promptText: DS_131_PROMPT }) === false,
    'T7 cross-talk stale reply stays false even with seenActivity/double-idle/quiet');
  ok(shouldConsiderGenerationDone({ ...foreignBase }) === true,
    'T7 omitting promptText keeps legacy behavior (backward compatible)');
  ok(shouldConsiderGenerationDone({ ...foreignBase, promptText: '没有任务编号的旧调用' }) === true,
    'T7 promptText without task code keeps legacy behavior');
  const realReply = { ...doneBase, lastText: 'DS-131 已完成：新增 extractTaskCode / isForeignTaskReply，测试全绿。' };
  ok(shouldConsiderGenerationDone({ ...realReply, promptText: DS_131_PROMPT }) === true,
    'T7 genuine DS-131 reply finishes normally');
  ok(shouldConsiderGenerationDone({ ...foreignBase, lastText: '收到，下面开始说明具体改动内容与文件清单。', promptText: DS_131_PROMPT, quietForMs: 99999, consecutiveIdleTicks: 10 }) === true,
    'T7 text without any task code is not affected by the foreign-reply guard');
}
{
  // 兼容性：不传 promptText 时与 DS-130 既有行为一致（上组已覆盖 false→true 路径）
  ok(shouldConsiderGenerationDone({ ...doneBase, isBusy: true, promptText: DS_131_PROMPT }) === false,
    'T7 isBusy still blocks even when promptText is provided');
}

console.log(`\nSUMMARY: ${passed} passed, ${failed} failed, total ${passed + failed}`);
if (failed) {
  console.log('FAILURES:\n - ' + failures.join('\n - '));
  process.exitCode = 1;
} else {
  console.log('ALL PASS');
  process.exitCode = 0;
}
