// ── 은행 입출금 문자 → 입금 수집함 ──
//
// 아이폰 「단축어」 자동화가 은행 문자를 받으면 POST /api/bank/sms/<토큰> 으로 본문을 보낸다.
// 여기서 날짜·시각·금액·입금자·잔액을 읽어 팝빌과 같은 수집함(/frw_bank_inbox)에 넣는다.
// 앱은 수집함을 자기 입금내역에 합치므로(mergeBankInbox) 엑셀·팝빌과 중복 없이 섞인다.
//  - 은행 로그인·인증서는 어디에도 없다. 문자 본문만 받는다.
//  - 단축어는 헤더를 붙이기 번거로워 주소 안의 토큰으로 검증한다 (캘린더 구독과 같은 방식).
//    토큰은 앱(로그인 필요)에서 발급·폐기하고, 새로 발급하면 이전 주소는 즉시 막힌다.
//  - 출금 문자는 지금은 기록만 하고 입금함에는 넣지 않는다.
import { BANK_INBOX_PATH } from "./bank.js";
import { websalesAuthFromSms } from "./websales.js";

const FB_HOST = "njsafety-2ee24-default-rtdb.asia-southeast1.firebasedatabase.app";
export const SMS_CFG_PATH = "/frw_bank_sms";
const SMS_LOG_PATH = "/frw_bank_sms_log";
// 잔액 점검용 — 입금·출금 문자를 잔액과 함께 모은다(입금함과 따로). 앞 문자 잔액 ± 이번 금액 = 이번 잔액이 아니면
// 그 사이에 문자로 안 들어온 거래가 있다는 뜻 → 앱이 「빠진 거래」로 알려 준다. 키 = ext(계좌|일시|금액|잔액)
const SMS_CHAIN_PATH = "/frw_bank_sms_chain";

const fbUrl = (env, path) => `https://${FB_HOST}${path}.json?auth=${encodeURIComponent(env.FIREBASE_DB_SECRET)}`;
async function fbGet(env, path) { const r = await fetch(fbUrl(env, path)); return r.ok ? r.json() : null; }
async function fbPut(env, path, v) { const r = await fetch(fbUrl(env, path), { method: "PUT", body: JSON.stringify(v) }); if (!r.ok) throw new Error(`Firebase ${r.status}`); }
async function fbPatch(env, path, v) { const r = await fetch(fbUrl(env, path), { method: "PATCH", body: JSON.stringify(v) }); if (!r.ok) throw new Error(`Firebase ${r.status}`); }
// 여러 곳을 한 번에 — Firebase 다중 경로 쓰기는 한 번 오가고, 전부 되거나 전부 안 된다(입금함만 들어가고 잔액 기록이 빠지는 일이 없다).
// 잠깐 끊겨도 놓치지 않게 짧게 세 번까지 다시 한다.
async function fbMulti(env, updates) {
  let last;
  for (let k = 0; k < 3; k++) {
    try { await fbPatch(env, "/", updates); return; } catch (e) { last = e; }
    await new Promise(r => setTimeout(r, 150 * (k + 1)));
  }
  throw last;
}

// 문자 받을 설정(토큰·계좌 앞자리) — 연속으로 문자가 오면 매번 읽지 않게 잠깐 기억한다.
// 앱에서 주소를 새로 만들거나 끄면 이 서버에서는 바로 잊고, 다른 서버에서도 길어야 CFG_TTL 안에 바뀐다.
const CFG_TTL = 20000;
let cfgCache = null;   // { cfg, exp }
async function getCfg(env, fresh) {
  if (!fresh && cfgCache && cfgCache.exp > Date.now()) return cfgCache.cfg;
  // 못 읽은 것(데이터베이스 잠깐 장애)과 「설정 없음」을 가른다 — 못 읽었는데 「주소가 틀렸다」고 답하면 그 문자를 버리게 된다
  const r = await fetch(fbUrl(env, SMS_CFG_PATH));
  if (!r.ok) throw new Error(`Firebase ${r.status}`);
  const cfg = (await r.json()) || {};
  cfgCache = { cfg, exp: Date.now() + CFG_TTL };
  return cfg;
}
export function forgetSmsCfg() { cfgCache = null; }

const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { "Content-Type": "application/json; charset=utf-8", "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store" },
});

const money = (s) => Number(String(s).replace(/[^\d]/g, ""));
const isMoney = (t) => /^[\d,]+원?$/.test(t) && /\d/.test(t) && (t.includes(",") || money(t) >= 100);

// 입금/출금 「표시」 토큰 — 앞에 붙는 말(전자금융·타행·인터넷…)과 표시 낱말만으로 된 것. 뒤에 금액이 붙어 와도 된다("입금 550,000").
const KIND_TOKEN = /^(?:전자금융|인터넷|모바일|스마트|폰뱅킹|펌뱅킹|타행|당행|자행|창구|ATM|CD|자동|자동이체|대체|이체|급여|FB|오픈뱅킹|체크카드)*\s*(?:입금|출금|지급|인출|승인)(?:취소)?(?:\s*[\d,]+원?)?$/;
// 은행 문자 한 통 → { kind:"in"|"out", date, time, amount, bal, name, last4 } 또는 { error }
// 은행·서비스마다 줄바꿈과 순서가 달라서 "모양"으로 찾는다:
//   [KB]10/14 13:22 / 123456**789 / 홍길동 / 전자금융입금 / 550,000 / 잔액12,345,678
//   KB국민 10/14 13:22 1234**5678 (주)다인산업 입금 550,000 잔액 1,234,567
export function parseBankSms(text, nowKst) {
  const raw = String(text || "").replace(/\r/g, "").replace(/\[Web발신\]/g, " ").trim();
  if (!raw) return { error: "빈 문자" };
  // 카드 문자(KB국민카드 승인·취소·결제 안내)는 통장 거래가 아니다 — 읽지 않고 건너뛴다
  if (/카드|국민체크|일시불|할부|누적\s*[\d,]|승인/.test(raw) && !/잔액/.test(raw)) return { kind: "card", skip: "카드 문자" };
  const dt = raw.match(/(\d{1,2})\s*\/\s*(\d{1,2})\s+(\d{1,2}):(\d{2})/) || raw.match(/(\d{1,2})\s*\/\s*(\d{1,2})/);
  if (!dt) return { error: "날짜(월/일)를 찾지 못함" };
  // 입금/출금 표시는 아래에서 「표시 낱말」만 있는 줄·토큰으로 정한다(입금자 이름 속 「출금·지급」에 속지 않게). 여기서는 있는지만 본다.
  if (!/(입금|출금|지급|인출|체크카드|승인)/.test(raw)) return { error: "입금/출금 표시를 찾지 못함" };
  const balM = raw.match(/잔액\s*:?\s*([\d,]+)/);
  const bal = balM ? money(balM[1]) : null;
  const acctM = raw.match(/(\d{2,8})[*Xx]{1,8}(\d{1,8})/);
  const last4 = acctM ? (acctM[1] + acctM[2]).slice(-4) : "";

  // 잔액·날짜·계좌를 지운 뒤 남은 조각에서 금액과 이름을 고른다
  let rest = raw.replace(/잔액\s*:?\s*[\d,]+원?/g, " ")
    .replace(dt[0], " ")
    .replace(acctM ? acctM[0] : "\u0000", " ")
    .replace(/^\s*\[?\s*KB\s*(국민은행|국민|스타뱅킹)?\s*\]?/gim, " ")   // 맨 앞 머리표만 (이름 속 'KB국민카드'는 남김)
    // 은행 이름은 머리표에서만 지운다 — 예전엔 어디서나 지워 「우리들상사」가 「들상사」가 됐다
    .replace(/\[\s*(?:KB\s*)?(?:국민은행|국민|IBK\s*기업|기업은행|기업|신한은행|신한|우리은행|우리|하나은행|하나|NH\s*농협|농협은행|농협|NH)\s*\]/g, " ")
    .replace(/^\s*(?:국민은행|IBK\s*기업은행|기업은행|신한은행|우리은행|하나은행|NH\s*농협은행|농협은행)(?=\s|$)/gm, " ")
    .replace(/^\s*(?:IBK|기업|신한|우리|하나|NH농협|농협|NH)(?=\s)/, " ");
  const parts = rest.split(/\n+/).map(s => s.trim()).filter(Boolean);
  const tokens = parts.length >= 3 ? parts : rest.split(/\s+/).filter(Boolean);
  // 종류 표시 낱말만 있는 토큰(「전자금융입금」「타행입금」「이체출금」「입금 550,000」 등) — 이름 토큰은 여기 걸리지 않는다
  let kindIdx = tokens.findIndex(t => KIND_TOKEN.test(t));
  if (kindIdx < 0) kindIdx = tokens.findIndex(t => /입금|출금|지급|인출|승인/.test(t));   // 표시 낱말 토큰이 없는 낯선 모양 — 예전처럼
  const kindWord = kindIdx >= 0 ? tokens[kindIdx] : raw;
  const kind = /입금/.test(kindWord) && !/출금|지급|인출|승인|체크카드/.test(kindWord) ? "in" : "out";
  let amtIdx = -1;
  // 입금/출금 표시 바로 뒤 → 바로 앞 → 처음 나오는 금액 모양
  for (const i of [kindIdx + 1, kindIdx - 1]) if (i >= 0 && i < tokens.length && isMoney(tokens[i])) { amtIdx = i; break; }
  if (amtIdx < 0) {
    // "입금 550,000" 처럼 한 조각에 붙어 있는 경우
    const inline = tokens.map((t, i) => [i, t.match(/(입금|출금|지급|인출)\s*([\d,]{3,})원?/)]).find(([, m]) => m);
    if (inline) { amtIdx = inline[0]; tokens[amtIdx] = inline[1][2]; }
  }
  if (amtIdx < 0) amtIdx = tokens.findIndex(isMoney);
  if (amtIdx < 0) return { error: "금액을 찾지 못함" };
  const amount = money(tokens[amtIdx]);
  if (!(amount > 0)) return { error: "금액이 0" };
  const name = tokens.filter((t, i) => i !== amtIdx && i !== kindIdx && !isMoney(t) && !/^(입금|출금|지급|인출|승인|전자금융|타행|자동이체|이체)+$/.test(t))
    .map(t => t.replace(/(전자금융|타행|자동이체)?(입금|출금|지급|인출)$/, "").trim()).filter(Boolean).join(" ").slice(0, 40);

  const [y0, m0] = [Number(nowKst.slice(0, 4)), Number(nowKst.slice(5, 7))];
  const mm = Number(dt[1]), dd = Number(dt[2]);
  const year = mm > m0 + 1 ? y0 - 1 : y0;           // 1월에 받은 12월 문자
  const date = `${year}-${String(mm).padStart(2, "0")}-${String(dd).padStart(2, "0")}`;
  const time = dt[3] != null ? `${String(dt[3]).padStart(2, "0")}:${dt[4]}` : "";
  return { kind, date, time, amount, bal, name, last4 };
}

const randomToken = () => [...crypto.getRandomValues(new Uint8Array(24))].map(x => x.toString(16).padStart(2, "0")).join("").slice(0, 40);
const kstNow = () => new Date(Date.now() + 9 * 3600e3).toISOString();

// 로그 — 최근 30통 (인식 실패를 앱에서 보고 고칠 수 있게). 계좌번호는 끝 4자리만 남긴다.
// 문자가 동시에 와도 서로 덮지 않게 한 통마다 자기 열쇠로 넣고(예전처럼 통째로 읽고 다시 쓰지 않는다), 30통 넘는 것은 나중에 정리한다.
const LOG_KEEP = 30;
let logSeq = 0;
const logKey = (ms) => `l${String(9e15 - ms).padStart(16, "0")}${String(++logSeq % 1000).padStart(3, "0")}${Math.random().toString(36).slice(2, 6)}`;
const logTs = (l) => Number(l && l.ts) || Date.parse(String((l && l.at) || "").replace(/Z?$/, "Z")) - 9 * 3600e3 || 0;
export function smsLogList(raw) {
  return (Array.isArray(raw) ? raw : raw && typeof raw === "object" ? Object.values(raw) : []).filter(Boolean).sort((a, b) => logTs(b) - logTs(a));
}
async function pruneLog(env) {
  const raw = await fbGet(env, SMS_LOG_PATH);
  if (!raw || typeof raw !== "object") return;
  const ents = Object.entries(raw).filter(([, v]) => v).sort((a, b) => logTs(b[1]) - logTs(a[1]));
  if (ents.length <= LOG_KEEP) return;
  const del = {};
  ents.slice(LOG_KEEP).forEach(([k]) => { del[k] = null; });
  await fbPatch(env, SMS_LOG_PATH, del);
}
const maskText = (t) => String(t || "").replace(/(\d{2,8})[*Xx]{1,8}(\d{1,8})/g, (m, a, b) => `****${(a + b).slice(-4)}`).slice(0, 300);

// 문자 여러 통 한 덩어리로 올 때 나누기 — 같은 분에 입금이 두 건 오면 아이폰이 두 문자를 이어 붙여 한 번에 보낼 수 있다.
// 「월/일 시:분」이 두 번 이상 나오면 그 줄마다 나눈다. 나눈 조각이 모두 거래로 읽힐 때만 나누고, 아니면 통째로 하나로 본다.
export function splitBankSms(text, nowKst) {
  const raw = String(text || "").replace(/\r/g, "");
  const re = /\d{1,2}\s*\/\s*\d{1,2}\s+\d{1,2}:\d{2}/g;
  const starts = [];
  for (const m of raw.matchAll(re)) {
    // 날짜 바로 앞의 머리말(「[Web발신]」「[KB]」 같은 대괄호 표시)까지 한 통으로 — 한 줄로 이어 붙어 와도 나뉘게
    const head = raw.slice(0, m.index).match(/(?:\[[^\]\n]{1,12}\]\s*)*$/);
    const st = head ? m.index - head[0].length : m.index;
    if (!starts.includes(st)) starts.push(st);
  }
  if (starts.length < 2) return [raw];
  starts[0] = 0;
  const segs = starts.map((st, k) => raw.slice(st, k + 1 < starts.length ? starts[k + 1] : raw.length).trim()).filter(Boolean);
  const ok = segs.every(sg => { const p = parseBankSms(sg, nowKst); return !p.error && (p.kind === "card" || p.amount > 0); });
  return ok ? segs : [raw];
}

// 문자 한 통 → { result, put } — 여기서는 쓰지 않고 「어디에 무엇을 쓸지」만 만든다. 모아서 한 번에 쓴다.
function planOneSms(cfg, text, now, multi, ms) {
  const tag = multi > 1 ? { multi } : {};
  const put = {};
  const log = (entry) => { put[`${SMS_LOG_PATH.slice(1)}/${logKey(ms)}`] = { at: now, ts: ms, ...entry, ...tag }; };
  // 계좌 앞자리를 정해 두면 그 숫자가 들어 있는 문자만 받는다 (다른 통장·카드 문자 차단)
  const hint = String(cfg.acctHint || "").replace(/\D/g, "");
  if (hint && !text.replace(/[\s-]/g, "").includes(hint)) {
    log({ ok: true, kind: "other", text: "" });
    return { result: { ok: true, kind: "other", skipped: "다른 계좌 문자는 건너뜁니다" }, put };
  }
  const p = parseBankSms(text, now.slice(0, 10));
  if (p.kind === "card") {
    log({ ok: true, kind: "card", text: "" });   // 카드 내용은 남기지 않는다
    return { result: { ok: true, kind: "card", skipped: "카드 문자는 건너뜁니다" }, put };
  }
  if (p.error) {
    log({ ok: false, error: p.error, text: maskText(text) });
    return { result: { ok: false, error: p.error }, put };
  }
  // 잔액이 있으면 계좌·일시·금액·잔액으로 한 거래가 정해진다. 잔액이 없는 문자는 같은 분·같은 금액 입금 두 건이 한 키로 겹치므로 그때만 이름을 붙인다.
  const who = p.bal == null ? `|${String(p.name || "").replace(/\s+/g, "").replace(/[\x00-\x1f\x7f]/g, "").slice(0, 20)}` : "";
  const ext = `${p.last4 || "sms"}|${p.date.replace(/-/g, "")}${p.time.replace(":", "")}|${p.amount}|${p.bal ?? ""}${who}`;
  const key = ext.replace(/[.#$/\[\]|]/g, "_");
  if (p.bal != null) {
    put[`${SMS_CHAIN_PATH.slice(1)}/${key}`] = { ext, last4: p.last4 || "", date: p.date, time: p.time, kind: p.kind === "in" ? "in" : "out", amount: p.amount, bal: p.bal, name: String(p.name || "").slice(0, 40), at: now };
  }
  if (p.kind !== "in") {
    log({ ok: true, kind: "out", date: p.date, time: p.time, amount: p.amount, name: p.name, text: maskText(text) });
    return { result: { ok: true, kind: "out", skipped: "출금은 입금함에 넣지 않습니다", amount: p.amount }, put };
  }
  put[`${BANK_INBOX_PATH.slice(1)}/${key}`] = { ext, acct: p.last4, biz: cfg.biz || "nj", date: p.date, time: p.time, amount: p.amount,
    ...(p.bal != null ? { bal: p.bal } : {}), name: p.name, memo: "", remarks: "문자", src: "sms", collectedAt: ms };
  log({ ok: true, kind: "in", date: p.date, time: p.time, amount: p.amount, name: p.name, text: maskText(text) });
  return { result: { ok: true, kind: "in", date: p.date, time: p.time, amount: p.amount, name: p.name }, put };
}

// 공개 경로: POST /api/bank/sms/<토큰>   본문 = 문자 원문(text/plain) 또는 {"text": "..."}
// 빠르게: 설정은 잠깐 기억해 두고(getCfg), 입금함·잔액 기록·로그·마지막 받은 때를 한 번에 써서(fbMulti) 데이터베이스를 한 번만 오간다.
// 저장이 끝난 뒤에 답한다 — 답이 「받았다」면 이미 입금함에 들어가 있다. 로그 30통 정리는 답한 뒤에 한다.
export async function handleBankSmsPublic(request, env, url, ctx) {
  // 어디서 예외가 나도 Cloudflare 오류 화면 대신 「잠시 뒤 다시」(503)로 답한다 — 단축어가 받은 줄로 착각하지 않게
  try { return await bankSmsPublic(request, env, url, ctx); }
  catch (e) { return json({ ok: false, error: "잠시 받을 수 없습니다 — 잠시 뒤 다시 보내 주세요", detail: String(e && e.message || e).slice(0, 120) }, 503); }
}
async function bankSmsPublic(request, env, url, ctx) {
  const m = /^\/api\/bank\/sms\/([a-f0-9]{16,64})\/?$/.exec(url.pathname);
  if (!m) return json({ error: "Not found" }, 404);
  if (request.method !== "POST") return json({ error: "POST 로 보내 주세요" }, 405);
  let cfg = await getCfg(env);
  if (cfg.token !== m[1]) cfg = await getCfg(env, true);   // 기억한 것과 다르면 새로 읽어 다시 본다(방금 주소를 바꾼 경우)
  if (!cfg.token || cfg.token !== m[1]) return json({ error: "주소가 맞지 않습니다 — 앱에서 새 주소를 확인하세요" }, 403);
  let text = "";
  const ct = request.headers.get("content-type") || "";
  try {
    if (ct.includes("application/json")) { const b = await request.json(); text = String(b.text || b.body || b.message || ""); }
    else if (ct.includes("form")) { const f = await request.formData(); text = String(f.get("text") || ""); }
    else text = await request.text();
  } catch { return json({ error: "본문을 읽지 못했습니다" }, 400); }
  text = text.slice(0, 4000);   // 여러 통이 붙어 와도 다 읽게
  // 이카운트 추가 보안 인증 문자(판매 로봇이 로그인할 때) — 판매 로봇에 건네고 끝. 은행 문자 기록에는 남기지 않는다.
  const auth = await websalesAuthFromSms(env, text);
  // 받은 때와 결과만 남긴다(번호·문자 내용은 남기지 않는다) — 앱에서 「자동 전달이 되고 있는지」 보여 주려고
  if (auth) { try { await fbPatch(env, SMS_CFG_PATH, { authAt: kstNow(), authOk: !!auth.ok, authNote: String(auth.note || "").slice(0, 60) }); } catch {} return json(auth); }
  const ms = Date.now(), now = kstNow();
  const segs = splitBankSms(text, now.slice(0, 10)).slice(0, 10);
  const plans = segs.map(sg => planOneSms(cfg, sg, now, segs.length, ms));
  const results = plans.map(x => x.result);
  const put = Object.assign({}, ...plans.map(x => x.put));
  const cfgPath = SMS_CFG_PATH.slice(1);
  if (results.some(r => r.kind === "in")) put[`${cfgPath}/lastAt`] = now;
  // 앱이 「새 문자가 왔나」만 가볍게 묻는 표시 — 입금·출금(잔액 기록)이 바뀌면 같이 바뀐다
  if (results.some(r => r.kind === "in" || r.kind === "out")) put[`${cfgPath}/seenAt`] = `${now}#${ms % 100000}`;
  try { await fbMulti(env, put); }
  catch (e) { return json({ ok: false, error: "저장하지 못했습니다 — 잠시 뒤 다시 보내 주세요", detail: String(e && e.message || e) }, 503); }
  const tidy = pruneLog(env).catch(() => {});
  if (ctx && ctx.waitUntil) ctx.waitUntil(tidy); else await tidy;
  return json(results.length === 1 ? results[0] : { ok: results.every(r => r.ok), count: results.length, items: results });
}

// 관리 경로 (로그인 필요): /api/bank/smskey/status | issue | disable
export async function handleBankSmsAdmin(request, env, url) {
  const p = url.pathname.replace(/\/+$/, "");
  // 새 문자가 왔나 — 앱이 화면을 보고 있는 동안 자주 묻는다. 마지막 받은 때 두 개만 돌려준다(가볍게).
  if (p === "/api/bank/smskey/ping") {
    const [lastAt, seenAt] = await Promise.all([fbGet(env, `${SMS_CFG_PATH}/lastAt`), fbGet(env, `${SMS_CFG_PATH}/seenAt`)]);
    return json({ lastAt: lastAt || null, seenAt: seenAt || null });
  }
  const cfg = (await fbGet(env, SMS_CFG_PATH)) || {};
  if (p === "/api/bank/smskey/status") {
    const log = (await fbGet(env, SMS_LOG_PATH)) || [];
    return json({ enabled: !!cfg.token, token: cfg.token || null, biz: cfg.biz || "nj", acctHint: cfg.acctHint || "", at: cfg.at || null, lastAt: cfg.lastAt || null, authAt: cfg.authAt || null, authOk: cfg.authOk !== false, authNote: cfg.authNote || "",
      log: smsLogList(log).slice(0, 15) });
  }
  if (p === "/api/bank/smskey/issue" && request.method === "POST") {
    let b = {}; try { b = await request.json(); } catch {}
    const next = { token: randomToken(), biz: b.biz === "corp" ? "corp" : "nj", acctHint: cfg.acctHint || "", at: kstNow() };
    await fbPut(env, SMS_CFG_PATH, next);
    forgetSmsCfg();
    return json({ ok: true, ...next });
  }
  if (p === "/api/bank/smskey/disable" && request.method === "POST") {
    await fbPut(env, SMS_CFG_PATH, { token: "", biz: cfg.biz || "nj", at: kstNow() });
    forgetSmsCfg();
    return json({ ok: true, enabled: false });
  }
  // 계좌 앞자리 (숫자 3~8자리, 빈 값이면 해제)
  if (p === "/api/bank/smskey/hint" && request.method === "POST") {
    let b = {}; try { b = await request.json(); } catch {}
    const hint = String(b.hint || "").replace(/\D/g, "").slice(0, 8);
    if (hint && hint.length < 3) return json({ error: "3자리 이상 넣어 주세요" }, 400);
    await fbPatch(env, SMS_CFG_PATH, { acctHint: hint });
    forgetSmsCfg();
    return json({ ok: true, acctHint: hint });
  }
  // 잔액 점검용 문자 묶음 — 최근 120일
  if (p === "/api/bank/smskey/chain") {
    const raw = (await fbGet(env, SMS_CHAIN_PATH)) || {};
    const since = new Date(Date.now() + 9 * 3600e3 - 120 * 86400e3).toISOString().slice(0, 10);
    const list = Object.values(raw).filter(x => x && x.date >= since && Number.isFinite(Number(x.bal)));
    return json({ biz: cfg.biz || "nj", enabled: !!cfg.token, list });
  }
  // 문자 붙여 넣고 미리 읽어 보기 (저장하지 않음)
  if (p === "/api/bank/smskey/test" && request.method === "POST") {
    let b = {}; try { b = await request.json(); } catch {}
    const day = kstNow().slice(0, 10);
    const segs = splitBankSms(String(b.text || ""), day);
    const items = segs.map(sg => parseBankSms(sg, day));
    return json(items.length > 1 ? { ...items[0], count: items.length, items } : items[0]);
  }
  return json({ error: "Not found" }, 404);
}
