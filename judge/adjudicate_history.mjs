// Historical claim adjudicator: pairwise relation between a new claim and earlier active claims.
// Usage: node adjudicate_history.mjs <claims.jsonl> <out.jsonl> [state.json]
//
// Required env:
//   JUDGE_API_URL   OpenAI-compatible /chat/completions URL (local Ollama/llama.cpp/vLLM or cloud)
//   JUDGE_MODEL     model name
// Optional env:
//   JUDGE_API_KEY / JUDGE_API_KEY_FILE   API key (not needed for local no-auth servers)
//   JUDGE_REASONING_EFFORT               e.g. minimal / off; omitted if unset
//   JUDGE_MAX_TOKENS                     default 700
//   JUDGE_TIMEOUT_MS                     default 120000
//   JUDGE_TODAY                          YYYY-MM-DD, default UTC today (used in the prompt)
//   JUDGE_RPM (12), MAX_CALLS (0=unlimited), THRESH (0.55), MAXCAND (4)
import fs from 'node:fs';
const args = process.argv.slice(2);
if (args.length < 2) { console.error('usage: adjudicate_history.mjs <claims.jsonl> <out.jsonl> [state.json]'); process.exit(2); }
const inPath = args[0], outPath = args[1], statePath = args[2] || null;
const API_URL = (process.env.JUDGE_API_URL || '').trim();
const MODEL = (process.env.JUDGE_MODEL || '').trim();
if (!API_URL || !MODEL) { console.error('JUDGE_API_URL and JUDGE_MODEL are required'); process.exit(2); }
function readJudgeKey() {
  try {
    if (process.env.JUDGE_API_KEY_FILE) return fs.readFileSync(process.env.JUDGE_API_KEY_FILE, 'utf8').trim();
  } catch (e) { console.error('failed to read JUDGE_API_KEY_FILE'); process.exit(2); }
  return (process.env.JUDGE_API_KEY || '').trim();
}
const API_KEY = readJudgeKey();
const REASONING_EFFORT = (process.env.JUDGE_REASONING_EFFORT || '').trim();
const MAX_TOKENS = Number(process.env.JUDGE_MAX_TOKENS || 700);
const TIMEOUT_MS = Number(process.env.JUDGE_TIMEOUT_MS || 120000);
const TODAY = process.env.JUDGE_TODAY || new Date().toISOString().slice(0, 10);
const RPM = Number(process.env.JUDGE_RPM || 12), MAX_CALLS = Number(process.env.MAX_CALLS || 0), THRESH = Number(process.env.THRESH || 0.55), MAXCAND = Number(process.env.MAXCAND || 4);
const GAP_MS = Math.ceil(60000 / RPM) + 100;
const rows = fs.readFileSync(inPath, 'utf8').split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l));
const claims = []; let order = 0;
for (const r of rows) for (const c of r.claims || []) claims.push({ id: order++, chunk_id: r.chunk_id, date: r.date, kind: c.kind, topic: c.topic || '', statement: c.statement || '', asserted_status: c.asserted_status, evidence_quote: c.evidence_quote || '', lifecycle: 'current', superseded_by: null, invalid_at: null, links: [] });
claims.sort((a, b) => String(a.date).localeCompare(String(b.date)) || a.order - b.order);
function norm(s) { return String(s || '').toLowerCase().replace(/[\s\p{P}\p{S}]/gu, ''); }
function bigrams(s) { s = norm(s); const m = new Map(); for (let i = 0; i < s.length - 1; i++) { const g = s.slice(i, i + 2); m.set(g, (m.get(g) || 0) + 1); } return m; }
function dice(a, b) { let inter = 0, na = 0, nb = 0; for (const v of a.values()) na += v; for (const v of b.values()) nb += v; for (const [k, v] of a) if (b.has(k)) inter += Math.min(v, b.get(k)); return na + nb ? 2 * inter / (na + nb) : 0; }
function asciiTokens(s) { return new Set((String(s || '').toLowerCase().match(/[a-z][a-z0-9_.-]{1,}/g) || []).filter(x => x.length >= 2 && !['id', 'ok', 'true', 'false', 'the', 'and', 'for'].includes(x))); }
for (const c of claims) { c.tb = bigrams(c.topic); c.sb = bigrams(c.statement); c.tok = new Set([...asciiTokens(c.topic), ...asciiTokens(c.statement)]); }
console.log('JUDGE model', MODEL);
let lastStart = 0, calls = 0, tokenIn = 0, tokenOut = 0; const sleep = ms => new Promise(r => setTimeout(r, ms)); const t0 = Date.now();
function extractJson(text) { let t = String(text || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, ''); const a = t.indexOf('{'), b = t.lastIndexOf('}'); if (a < 0 || b < a) throw new Error('no_json'); return JSON.parse(t.slice(a, b + 1)); }
async function judge(newClaim, cands) {
  const prompt = `你是记忆历史回放中的逐对判官。今天是 ${TODAY}。\n\n【新断言】日期 ${newClaim.date}，类型 ${newClaim.kind}，块内状态 ${newClaim.asserted_status}\n主题：${newClaim.topic}\n陈述：${newClaim.statement}\n\n【候选旧断言（每条都是以前记下、当前仍被当作现行的说法）】\n${cands.map((c, i) => `${String.fromCharCode(65 + i)} [id=${c.id}] ${c.date} ${c.kind} ${c.asserted_status} | ${c.topic} | ${c.statement}`).join('\n')}\n\n请对每条旧断言分别判断它和新断言的关系，只能选：\n- superseded：新断言明确更新、替代或否定了这条旧断言的同一对象同一属性（旧数值/旧状态/旧计划不再成立）\n- duplicate：新断言与这条旧断言是同一个已经记着的现行事实（同义改写；已删除/已清除/已关闭是同一终态；即使新断言顺带说了替代方案，只要旧断言已把同一对象判为删除/清除/关闭，也选 duplicate）\n- conflict：新旧都声称是现行且相互矛盾，但没有明确谁替代谁\n- unrelated：对象、属性或语境不同，不是同一件事\n- still_current：相关但可以同时为真（不同属性、不同对象、一般规律、独立工具/阈值等）\n规则：不要因为日期新就判旧；不同日子的不同事件不算矛盾；不确定时选 unrelated/still_current，别硬判 superseded；一条新断言只应取代真正同对象同属性的旧状态，不要扫一片；同义重复选 duplicate，不要用重复去 supersede。只从给的 id 里选。\n只输出 JSON 对象：{"judgments":[{"old_id":数字,"relation":"superseded|duplicate|conflict|unrelated|still_current","reason":"理由≤10字"}]}，每个候选恰好一条；理由务必极短，不要展开解释。`;
  for (let attempt = 1; attempt <= 4; attempt++) {
    const w = Math.max(0, lastStart + GAP_MS - Date.now()); if (w > 0) await sleep(w); lastStart = Date.now();
    try {
      calls++;
      const body = { model: MODEL, messages: [{ role: 'user', content: prompt }], max_tokens: MAX_TOKENS, temperature: 0 };
      if (REASONING_EFFORT) body.reasoning_effort = REASONING_EFFORT;
      const headers = { 'Content-Type': 'application/json' };
      if (API_KEY) headers.Authorization = 'Bearer ' + API_KEY;
      const r = await fetch(API_URL, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(TIMEOUT_MS) });
      const j = await r.json();
      if (r.status === 429) {
        const msg = String(j?.error?.message || '');
        if (/Daily usage limit|每天/.test(msg)) { console.log('DAILY_LIMIT', msg.slice(0, 200)); throw new Error('AJ_DAILY_LIMIT'); }
        console.log('429 wait', attempt, 'rpmRem=' + (r.headers.get('x-ratelimit-remaining-user-rpm') ?? '?'), 'rpmLim=' + (r.headers.get('x-ratelimit-limit-user-rpm') ?? '?'), msg.slice(0, 100)); await sleep(15000 * attempt); continue;
      }
      if (!r.ok) { console.log('http', r.status); await sleep(3000 * attempt); continue; }
      tokenIn += j.usage?.prompt_tokens || 0; tokenOut += j.usage?.completion_tokens || 0;
      const obj = extractJson(j.choices?.[0]?.message?.content);
      if (!Array.isArray(obj.judgments)) throw new Error('judgments missing');
      const m = new Map(); for (const it of obj.judgments) m.set(Number(it.old_id), { relation: String(it.relation || '').toLowerCase(), reason: String(it.reason || '').slice(0, 120) });
      // fill missing conservatively as still_current? better mark missing separately
      return { judgments: cands.map(c => ({ old: c, ...(m.get(c.id) || { relation: 'missing', reason: 'missing-default' }) })), usage: j.usage || {} };
    } catch (e) {
      if (String(e).includes('AJ_DAILY_LIMIT')) throw e;
      console.log('judge retry', attempt, String(e).slice(0, 100));
      if (attempt === 4) throw e;
    }
  }
  throw new Error('AJ_RETRY_EXHAUSTED');
}
function candidateScore(a, b) {
  const td = dice(a.tb, b.tb), sd = dice(a.sb, b.sb); let sc = Math.max(td, sd);
  let shared = 0; for (const t of a.tok) if (b.tok.has(t)) shared++;
  if (shared) sc = Math.min(1, sc + Math.min(0.18, 0.06 * shared));
  return { sc, td, sd, shared };
}
let counts = { claims: claims.length, no_candidate_auto_add: 0, llm_calls: 0, decisions: {}, relations: {}, errors: 0, skipped_after_limit: 0 };
let outLines = [];
let active = [];
let llmCalls = 0;
let startIdx = 0;
function saveState(processed) {
  if (!statePath) return;
  const plain = claims.map(({ tb, sb, tok, ...rest }) => rest);
  fs.writeFileSync(outPath, outLines.map(o => JSON.stringify(o)).join('\n') + '\n');
  fs.writeFileSync(statePath, JSON.stringify({ processed, counts, tokenIn, tokenOut, outLines, claims: plain }, null, 0));
}
if (statePath && fs.existsSync(statePath)) {
  try {
    const st = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    const old = st.claims || []; const P = st.processed || old.length;
    let ok = P <= claims.length;
    for (let i = 0; ok && i < P; i++) if (claims[i].id !== old[i].id || claims[i].chunk_id !== old[i].chunk_id || claims[i].statement !== old[i].statement) ok = false;
    if (ok && P > 0) {
      for (let i = 0; i < P; i++) { claims[i].lifecycle = old[i].lifecycle; claims[i].superseded_by = old[i].superseded_by ?? null; claims[i].invalid_at = old[i].invalid_at ?? null; claims[i].links = old[i].links || []; }
      active = claims.slice(0, P).filter(c => c.lifecycle === 'current' || c.lifecycle === 'conflict');
      counts = st.counts; outLines = st.outLines || []; llmCalls = counts.llm_calls || 0; tokenIn = st.tokenIn || 0; tokenOut = st.tokenOut || 0; startIdx = P;
      console.log('RESUMED', P, '/', claims.length, JSON.stringify({ decisions: counts.decisions, llm_calls: llmCalls }));
    } else if (P) { console.log('STATE_MISMATCH_START_FRESH', P, claims.length); }
  } catch (e) { console.log('state load failed', String(e).slice(0, 120)); }
}
if (startIdx === 0 && fs.existsSync(outPath)) fs.unlinkSync(outPath);
for (let idx = startIdx; idx < claims.length; idx++) {
  const x = claims[idx];
  // Scope decision: plans/deadlines are extracted but not auto-adjudicated in this full-history pass (too noisy/time-bound; A2 showed weakest).
  if (x.kind === 'plan_or_deadline') {
    x.lifecycle = 'unjudged_plan';
    counts.skipped_plan = (counts.skipped_plan || 0) + 1;
    counts.decisions.SKIP_PLAN = (counts.decisions.SKIP_PLAN || 0) + 1;
    outLines.push({ id: x.id, chunk_id: x.chunk_id, date: x.date, statement: x.statement, decision: 'SKIP_PLAN', lifecycle: 'unjudged_plan' });
    if (idx % 250 === 0) saveState(idx + 1);
    continue;
  }
  // candidate search among active (current) claims
  let cands = [];
  for (const y of active) {
    if (y.chunk_id === x.chunk_id) continue;
    // only earlier dates can supersede; same-day duplicates still allowed for duplicate detection
    const s = candidateScore(x, y);
    const strong = s.sc >= THRESH;
    const entityRelated = s.shared > 0 && (s.sc >= 0.22 || x.asserted_status === 'ended');
    if (strong || entityRelated) cands.push({ y, ...s });
  }
  cands.sort((a, b) => b.sc - a.sc || String(b.y.date).localeCompare(String(a.y.date)));
  cands = cands.slice(0, MAXCAND);
  if (!cands.length) {
    x.lifecycle = 'current'; active.push(x); counts.no_candidate_auto_add++; counts.decisions.ADD_AUTO = (counts.decisions.ADD_AUTO || 0) + 1;
    outLines.push({ id: x.id, chunk_id: x.chunk_id, date: x.date, statement: x.statement, decision: 'ADD_AUTO', lifecycle: 'current', candidates: 0 }); continue;
  }
  if (MAX_CALLS && llmCalls >= MAX_CALLS) { counts.skipped_after_limit++; continue; }
  llmCalls++; counts.llm_calls = llmCalls;
  let jr; try { jr = await judge(x, cands.map(c => c.y)); } catch (e) { llmCalls--; counts.llm_calls = llmCalls; counts.errors++; console.log('FATAL_STOP', idx, x.id, String(e).slice(0, 160)); saveState(idx); process.exit(3); }
  const js = jr.judgments; for (const j of js) counts.relations[j.relation] = (counts.relations[j.relation] || 0) + 1;
  // per-claim final decision: supersede valid only if old.date < new.date (strict later); same-day superseded downgraded to conflict/review
  const supers = js.filter(j => j.relation === 'superseded' && j.old.date < x.date);
  const sameDaySup = js.filter(j => j.relation === 'superseded' && j.old.date === x.date);
  const dups = js.filter(j => j.relation === 'duplicate');
  const conflicts = js.filter(j => j.relation === 'conflict');
  let decision, lifecycle;
  if (supers.length) {
    decision = 'SUPERSEDE'; lifecycle = 'current'; x.lifecycle = 'current';
    for (const j of supers) { j.old.lifecycle = 'superseded'; j.old.superseded_by = x.id; j.old.invalid_at = x.date; j.old.links.push({ new_claim_id: x.id, relation: 'superseded', reason: j.reason }); }
    active.push(x);
  } else if (dups.length) {
    decision = 'DUPLICATE'; lifecycle = 'duplicate'; x.lifecycle = 'duplicate'; x.superseded_by = dups[0].old.id; x.links.push({ duplicate_of: dups[0].old.id, reason: dups[0].reason });
  } else if (sameDaySup.length || conflicts.length) {
    decision = 'CONFLICT_REVIEW'; lifecycle = 'conflict'; x.lifecycle = 'conflict'; x.links.push({ conflict_with: [...sameDaySup, ...conflicts].map(j => j.old.id), reason: (sameDaySup[0] || conflicts[0]).reason }); active.push(x);
  } else {
    decision = 'ADD'; lifecycle = 'current'; x.lifecycle = 'current'; active.push(x);
  }
  counts.decisions[decision] = (counts.decisions[decision] || 0) + 1;
  outLines.push({ id: x.id, chunk_id: x.chunk_id, date: x.date, statement: x.statement, decision, lifecycle, superseded_ids: supers.map(j => j.old.id), duplicate_of: dups[0] ? dups[0].old.id : null, conflict_ids: [...sameDaySup, ...conflicts].map(j => j.old.id), judgments: js.map(j => ({ old_id: j.old.id, old_date: j.old.date, old_stmt: j.old.statement, relation: j.relation, reason: j.reason })) });
  if ((llmCalls > 0 && llmCalls % 20 === 0 && idx % 5 === 0) || idx % 250 === 0) { console.log(JSON.stringify({ idx: idx + 1, ...counts, tokenIn, tokenOut, sec: Math.round((Date.now() - t0) / 1000) })); saveState(idx + 1); }
}
fs.writeFileSync(outPath, outLines.map(o => JSON.stringify(o)).join('\n') + '\n');
const summary = { ...counts, tokenIn, tokenOut, sec: Math.round((Date.now() - t0) / 1000), activeCurrent: active.filter(a => a.lifecycle === 'current').length };
console.log('SUMMARY', JSON.stringify(summary));
if (statePath) saveState(claims.length);
