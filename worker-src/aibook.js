// ── AI 가계부 — 서버가 Claude 를 부르는 모든 길이 지나는 문 하나 ──
//
// 회사 비서·회의 정리·명세서·재무제표·리서치·캡쳐·세무 메일이 전부 aiCall() 로만 Claude 를 부른다. 여기서
//  ① 부르기 전에 이번 달·오늘 쓴 돈과 기능별 하루 횟수를 보고, 한도를 넘으면 부르지 않는다
//  ② 부르기 전에 예상 금액을 먼저 적고(동시에 여러 번 눌러도 한도를 지키게), 끝나면 실제 금액으로 고친다
//  ③ 실패하면 이유를 쉬운 말로 돌려주고 마지막 오류를 남긴다
// 가계부를 읽지 못하면 부르지 않는다(얼마 썼는지 모르는 채로 돈을 쓰지 않는다).
//
//   GET  /api/ai/usage   → 이번 주기·오늘 쓴 돈, 기능별 금액, 한도  (로그인)
//   POST /api/ai/limits  {monthUsd, dayUsd, resetDay, off}          (로그인)
//   POST /api/ai/read    {kind:"capture"|"taxmail", content:[…]}    (로그인) — 앱 화면이 쓰는 읽기 두 가지
// 자료: /frw_ai/limits · /frw_ai/days/<날짜>/<기능> {usd,n,in,out} · /frw_ai/lastErr
// Claude 키(ANTHROPIC_API_KEY)는 Cloudflare Secret 에만 있다.

const FB_HOST = "njsafety-2ee24-default-rtdb.asia-southeast1.firebasedatabase.app";
const ROOT = "/frw_ai";
const fbUrl = (env, p, q = "") => `https://${FB_HOST}${p}.json?auth=${encodeURIComponent(env.FIREBASE_DB_SECRET)}${q}`;
const inc = (v) => ({ ".sv": { increment: v } });
const kst = () => new Date(Date.now() + 9 * 3600e3);
export const kstDay = () => kst().toISOString().slice(0, 10);
const round = (v, d = 4) => Math.round(v * 10 ** d) / 10 ** d;

// 기능 이름 · 하루 횟수 한도 · 부르기 전에 먼저 적어 두는 예상 금액(달러)
export const AI_FEATURES = {
  voice: { name: "회사 비서", day: 60, hold: 0.05 },
  siri: { name: "시리로 묻기", day: 20, hold: 0.05 },
  meeting: { name: "회의 최종 정리", day: 12, hold: 0.3 },
  invoice: { name: "명세서 사진 읽기", day: 50, hold: 0.08 },
  finance: { name: "재무제표 읽기", day: 15, hold: 0.3 },
  research: { name: "깊은 리서치", day: 10, hold: 0.25 },
  capture: { name: "캡쳐 이미지 읽기", day: 40, hold: 0.06 },
  taxmail: { name: "세무 메일 읽기", day: 30, hold: 0.03 },
};
export const AI_DEFAULTS = { monthUsd: 80, dayUsd: 8, resetDay: 1, off: false };

// 100만 토큰당 [입력, 출력, 캐시 읽기] 달러. 모르는 모델은 가장 비싼 값으로 센다(적게 세는 것보다 안전).
const PRICES = [
  [/^claude-opus-5-[56]/, [4, 20, 0.2]], [/^claude-opus-/, [5, 25, 0.5]],
  [/^claude-sonnet-5-[56]/, [2, 10, 0.1]], [/^claude-sonnet-5/, [2, 10, 0.2]], [/^claude-sonnet-/, [3, 15, 0.3]],
  [/^claude-haiku-5-5/, [0.1, 0.5, 0.01]], [/^claude-haiku-/, [1, 5, 0.1]],
];
const DEAR = [10, 50, 1];
function usdOf(model, u) {
  if (!u) return 0;
  const n = (v) => Number(v) || 0;
  let [pi, po, pr] = (PRICES.find(([re]) => re.test(String(model || ""))) || [0, DEAR])[1];
  const input = n(u.input_tokens), read = n(u.cache_read_input_tokens), write = n(u.cache_creation_input_tokens);
  if (/^claude-haiku-5-5/.test(String(model || "")) && input + read + write > 100000) { pi *= 5; po *= 5; pr *= 5; }
  const w1h = Math.min(write, n(u.cache_creation && u.cache_creation.ephemeral_1h_input_tokens));
  return (input * pi + n(u.output_tokens) * po + read * pr + (write - w1h) * pi * 1.25 + w1h * pi * 2) / 1e6;
}
// 응답 하나의 값. 거절돼 다른 모델로 다시 한 경우 usage.iterations 에 시도마다 따로 적혀 온다 — 있으면 그것을 더한다.
export function costOf(d) {
  const u = (d && d.usage) || {};
  const its = Array.isArray(u.iterations) ? u.iterations.filter((x) => x && (x.input_tokens != null || x.output_tokens != null)) : [];
  const token = its.length ? its.reduce((s, x) => s + usdOf(x.model || d.model, x), 0) : usdOf(d && d.model, u);
  return Math.max(token, usdOf(d && d.model, u)) + (Number(u.server_tool_use && u.server_tool_use.web_search_requests) || 0) * 0.01;
}

export class AiError extends Error { constructor(code, message, status = 0) { super(message); this.code = code; this.status = status; } }

async function getStrict(env, p, q) {
  const r = await fetch(fbUrl(env, p, q)); if (!r.ok) throw new Error(`Firebase ${r.status}`);
  return r.json();
}
async function patchStrict(env, p, v) {
  const r = await fetch(fbUrl(env, p), { method: "PATCH", body: JSON.stringify(v) }); if (!r.ok) throw new Error(`Firebase ${r.status}`);
}
const limitsShape = (v) => {
  const x = v && typeof v === "object" ? v : {}, n = (k, lo, hi) => { const q = Number(x[k]); return x[k] != null && Number.isFinite(q) && q >= lo && q <= hi ? q : AI_DEFAULTS[k]; };
  return { monthUsd: n("monthUsd", 0, 1000), dayUsd: n("dayUsd", 0, 200), resetDay: Math.round(n("resetDay", 1, 28)), off: x.off === true };
};
// 이번 주기의 첫날 — 크레딧이 들어오는 날(1~28일)부터 한 달
export function cycleStart(today, resetDay) {
  const [y, m, d] = today.split("-").map(Number);
  return new Date(Date.UTC(y, d >= resetDay ? m - 1 : m - 2, resetDay)).toISOString().slice(0, 10);
}
async function readBook(env) {
  const today = kstDay();
  const limits = limitsShape(await getStrict(env, `${ROOT}/limits`));
  const start = cycleStart(today, limits.resetDay);
  const days = (await getStrict(env, `${ROOT}/days`, `&orderBy=${encodeURIComponent('"$key"')}&startAt=${encodeURIComponent(`"${start}"`)}`)) || {};
  const sum = (o) => Object.values(o || {}).reduce((s, f) => s + (Number(f && f.usd) || 0), 0);
  return { today, start, limits, days, monthUsd: Object.values(days).reduce((s, o) => s + sum(o), 0), dayUsd: sum(days[today]) };
}

// Claude 가 돌려준 오류를 대표가 알아들을 말로
function explain(status, msg) {
  if (/credit balance is too low/i.test(msg)) return ["credit", "이번 달 API 크레딧을 다 썼어요. 다음 지급일에 다시 됩니다."];
  if (status === 401) return ["key", "서버에 넣은 클로드 키가 맞지 않아요. Cloudflare 의 비밀 값을 확인해 주세요."];
  if (status === 403) return ["region", "클로드가 이 요청을 거절했어요. 키의 권한이나 서버가 돈 위치 문제일 수 있어요."];
  if (status === 429 || status === 529) return ["busy", "클로드가 지금 붐벼요. 잠시 뒤 다시 해 주세요."];
  return ["api", `클로드 응답 오류 ${status}: ${msg}`.slice(0, 260)];
}
async function noteError(env, feature, status, msg) {
  let loc = "";
  if (status === 403) { try { loc = ((await (await fetch("https://www.cloudflare.com/cdn-cgi/trace")).text()).match(/^(?:colo|loc)=.*$/gm) || []).join(" "); } catch {} }
  await patchStrict(env, `${ROOT}/lastErr`, { at: kst().toISOString().slice(0, 16).replace("T", " "), feature, status, msg: String(msg || "").slice(0, 300), loc }).catch(() => {});
}

// Claude 부르기 — 성공하면 응답 JSON, 아니면 AiError(code, 쉬운 말)
//  count:false = 한 질문 안의 이어 부르기(횟수는 안 세고 돈만 센다)
export async function aiCall(env, feature, body, { beta = "", timeoutMs = 85000, count = true } = {}) {
  const f = AI_FEATURES[feature]; if (!f) throw new AiError("feature", `모르는 기능: ${feature}`);
  if (!env.ANTHROPIC_API_KEY) throw new AiError("no_key", "서버에 Claude API 키(ANTHROPIC_API_KEY)가 없습니다");
  let book; try { book = await readBook(env); } catch { throw new AiError("book", "AI 가계부를 읽지 못해 멈췄어요. 잠시 뒤 다시 해 주세요."); }
  const { limits, today } = book;
  if (limits.off) throw new AiError("off", "AI 사용이 꺼져 있어요. 회사 비서의 「AI 가계부」에서 켤 수 있어요.");
  if (book.monthUsd + f.hold > limits.monthUsd) throw new AiError("limit", `이번 달 AI 한도 ${limits.monthUsd}달러를 다 써서 멈췄어요.`);
  if (book.dayUsd + f.hold > limits.dayUsd) throw new AiError("limit", `오늘 AI 한도 ${limits.dayUsd}달러를 다 써서 멈췄어요. 내일 다시 됩니다.`);
  const used = Number(((book.days[today] || {})[feature] || {}).n) || 0;
  if (count && used >= f.day) throw new AiError("limit", `오늘 「${f.name}」 ${f.day}번을 다 썼어요. 내일 다시 됩니다.`);
  const at = `${ROOT}/days/${today}/${feature}`;
  try { await patchStrict(env, at, { usd: inc(f.hold), ...(count ? { n: inc(1) } : {}) }); }
  catch { throw new AiError("book", "AI 가계부에 적지 못해 멈췄어요. 잠시 뒤 다시 해 주세요."); }
  // 적은 뒤 한 번 더 본다 — 여러 곳에서 동시에 부르면 위의 확인을 함께 통과할 수 있다. 내 몫까지 넣어 넘으면 되돌리고 멈춘다.
  const undo = () => patchStrict(env, at, { usd: inc(-f.hold), ...(count ? { n: inc(-1) } : {}) }).catch(() => {});
  let now; try { now = await readBook(env); } catch { await undo(); throw new AiError("book", "AI 가계부를 읽지 못해 멈췄어요. 잠시 뒤 다시 해 주세요."); }
  if (now.monthUsd > limits.monthUsd + 1e-6 || now.dayUsd > limits.dayUsd + 1e-6 || (count && (Number(((now.days[today] || {})[feature] || {}).n) || 0) > f.day)) {
    await undo(); throw new AiError("limit", "여러 요청이 겹쳐 AI 한도에 닿았어요. 잠시 뒤 다시 해 주세요.");
  }
  // 실제 금액으로 고치기 — 한 번 더 해 보고, 그래도 안 되면 예상 금액이 남는다
  const settle = async (usd, u = {}) => {
    const v = { usd: inc(round(usd - f.hold, 6)), in: inc((Number(u.input_tokens) || 0) + (Number(u.cache_read_input_tokens) || 0) + (Number(u.cache_creation_input_tokens) || 0)), out: inc(Number(u.output_tokens) || 0) };
    await patchStrict(env, at, v).catch(() => patchStrict(env, at, v).catch(() => {}));
  };
  const ctrl = new AbortController(), tm = setTimeout(() => ctrl.abort(), Math.max(1000, timeoutMs));
  let r, d;
  try {
    r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST", signal: ctrl.signal,
      headers: { "content-type": "application/json", "x-api-key": env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01", ...(beta ? { "anthropic-beta": beta } : {}) },
      body: JSON.stringify(body),
    });
    d = await r.json();
  } catch (e) {
    // 시간 초과·끊김은 클로드 쪽에서 이미 돈이 나갔을 수 있어 예상 금액을 그대로 둔다
    if (!r || r.ok) throw e && e.name === "AbortError" ? new AiError("timeout", `시간 초과(${Math.round(timeoutMs / 1000)}초)`) : new AiError("net", "클로드에 연결하지 못했어요. 잠시 뒤 다시 해 주세요.");
    d = null;
  } finally { clearTimeout(tm); }
  if (!r.ok) {
    const msg = (d && d.error && d.error.message) || "";
    const [code, say] = explain(r.status, msg);
    await Promise.all([settle(0), noteError(env, feature, r.status, msg)]);
    throw new AiError(code, say, r.status);
  }
  await settle(costOf(d), d.usage);
  return d;
}
export const aiText = (d) => ((d && d.content) || []).filter((b) => b.type === "text").map((b) => b.text).join("");

export async function aiUsage(env) {
  const b = await readBook(env), sum = {};
  const add = (o, k) => Object.entries(o || {}).forEach(([id, f]) => { const x = (sum[id] = sum[id] || { id, name: (AI_FEATURES[id] || {}).name || id, dayLimit: (AI_FEATURES[id] || {}).day || 0, usd: 0, n: 0, today: 0 }); x.usd += Number(f.usd) || 0; x.n += Number(f.n) || 0; if (k === b.today) x.today = Number(f.n) || 0; });
  Object.entries(b.days).forEach(([k, o]) => add(o, k));
  return {
    configured: !!env.ANTHROPIC_API_KEY, start: b.start, today: b.today, limits: b.limits, monthUsd: round(b.monthUsd), dayUsd: round(b.dayUsd),
    features: Object.values(sum).map((x) => ({ ...x, usd: round(x.usd) })).sort((x, y) => y.usd - x.usd),
    lastErr: (await getStrict(env, `${ROOT}/lastErr`).catch(() => null)) || null,
  };
}
// 아침 알림에 붙일 한 줄 — 한도의 75%를 넘었을 때만
export async function aiBudgetLine(env) {
  if (!env.ANTHROPIC_API_KEY) return "";
  try { const b = await readBook(env); return b.limits.monthUsd > 0 && b.monthUsd >= b.limits.monthUsd * 0.75 ? `AI 비용 ${b.monthUsd.toFixed(1)}달러 / 한도 ${b.limits.monthUsd}달러` : ""; } catch { return ""; }
}

// 앱 화면이 쓰는 읽기 두 가지 — 예전엔 브라우저가 키를 들고 직접 불렀다. 이제 키는 서버 밖으로 나가지 않는다.
const READ = { capture: { effort: "medium" }, taxmail: { effort: "low" } };
async function aiRead(env, b) {
  const k = Object.prototype.hasOwnProperty.call(READ, String(b && b.kind)) ? READ[b.kind] : null; if (!k) return { ok: false, error: "모르는 요청입니다" };
  let size = 0;
  const content = (Array.isArray(b.content) ? b.content : []).slice(0, 4).map((c) => {
    if (c && c.type === "text" && typeof c.text === "string") { size += c.text.length; return { type: "text", text: c.text.slice(0, 20000) }; }
    const s = c && c.type === "image" && c.source;
    if (s && s.type === "base64" && /^image\/(jpeg|png|webp|gif)$/.test(s.media_type || "") && typeof s.data === "string") { size += s.data.length; return { type: "image", source: { type: "base64", media_type: s.media_type, data: s.data } }; }
    return null;
  }).filter(Boolean);
  if (!content.length) return { ok: false, error: "읽을 내용이 없습니다" };
  if (size > 9_000_000) return { ok: false, error: "이미지가 너무 큽니다. 필요한 부분만 잘라서 올려 주세요" };
  try {
    const d = await aiCall(env, b.kind, { model: env.OCR_MODEL || "claude-sonnet-5-5", max_tokens: 16000, output_config: { effort: k.effort }, messages: [{ role: "user", content }] });
    if (d.stop_reason === "refusal") return { ok: false, error: "AI가 이 요청을 처리하지 않았습니다. 내용을 바꿔 다시 시도해 주세요." };
    if (d.stop_reason === "max_tokens") return { ok: false, error: "답이 너무 길어 중간에 끊겼습니다. 분량을 줄여 다시 시도해 주세요." };
    return { ok: true, text: aiText(d).trim() };
  } catch (e) { return { ok: false, code: e.code || "", error: e.message }; }
}

export async function handleAiApi(request, env, url) {
  const J = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "Content-Type": "application/json; charset=utf-8", "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store" } });
  const p = url.pathname.replace(/\/+$/, "");
  try {
    if (p === "/api/ai/usage" && request.method === "GET") return J({ ok: true, ...(await aiUsage(env)) });
    if (request.method !== "POST") return J({ ok: false, error: "Not found" }, 404);
    let b = {}; try { b = await request.json(); } catch { return J({ ok: false, error: "본문을 읽지 못했습니다" }, 400); }
    if (p === "/api/ai/read") return J(await aiRead(env, b));
    if (p === "/api/ai/limits") {
      const cur = limitsShape(await getStrict(env, `${ROOT}/limits`));
      const next = { ...cur };
      for (const [k, lo, hi, nm] of [["monthUsd", 0, 1000, "한 달 한도"], ["dayUsd", 0, 200, "하루 한도"], ["resetDay", 1, 28, "크레딧 들어오는 날"]]) {
        if (b[k] == null) continue;
        const v = typeof b[k] === "number" ? b[k] : NaN;
        if (!Number.isFinite(v) || v < lo || v > hi || (k === "resetDay" && !Number.isInteger(v))) return J({ ok: false, error: `${nm}은(는) ${lo}~${hi} 사이여야 해요` }, 400);
        next[k] = v;
      }
      if (typeof b.off === "boolean") next.off = b.off;
      await patchStrict(env, `${ROOT}/limits`, next);
      return J({ ok: true, ...(await aiUsage(env)) });
    }
    return J({ ok: false, error: "Not found" }, 404);
  } catch (e) { return J({ ok: false, error: `AI 가계부를 읽지 못했어요 (${e && e.message})` }, 502); }
}
