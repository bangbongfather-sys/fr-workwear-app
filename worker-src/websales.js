// ── 이카운트 웹 판매조회 로봇 (맥 · GitHub Actions) ──
//
// 맥이 꺼져 있어도 되게, 요청이 걸리면 GitHub Actions(.github/workflows/ecount-sales.yml)도 같이 깨운다.
//  - 깨우기: env.GITHUB_ACTIONS_TOKEN (이 저장소의 Actions 쓰기 권한만 있는 토큰, Cloudflare Secret)
//  - GitHub 쪽 로봇의 인증: GitHub 가 발급하는 실행 증명(OIDC) — 이 저장소 main 의 그 워크플로만 받아 준다
//  - 맥과 GitHub 중 먼저 가져간 쪽이 처리하고, 다른 쪽은 「이미 처리 중」을 보고 그냥 끝낸다
//
// 이카운트 공개 API 에는 판매 「조회」가 없다. 그래서 사무실 맥이 이카운트 웹에 로그인해(헤드리스 Chrome)
// 판매조회 화면을 읽어 회사 앱 「판매 현황」에 넣는다. 이 파일은 서버 쪽 — 요청 걸기·맥이 가져가기·결과 받기.
//  - 회사코드·아이디·비밀번호는 맥의 키체인에만 있다. 서버에는 오지 않는다.
//  - 맥 인증은 재고 중계와 같은 X-Relay-Key(이카운트 API 인증키의 SHA-256)를 쓴다.
//  - 단계: probe(정찰 — 로그인·메뉴 화면을 찍어 올림) / import(판매조회를 읽어 판매 현황에 반영) / stock(재고현황을 읽어 재고 현황에 반영 — 맥·중계 컴퓨터 없이)
//
//   /frw_websales_req   = { mode, from, to, at, by, claim:{dev,ts}, alsoStock }   — 걸린 요청 (하나만). alsoStock = 판매 반영 끝에 재고도 같이 읽기
//   /frw_websales_log   = { at, mode, from, to, ok, error, steps:[…], net:[…], result }   — 마지막 실행 기록 (화면 사진 빼고)
//   /frw_websales_shots = [ { name, data(base64 jpeg) } ]                — 마지막 실행 화면 사진
//   /frw_websales_seen  = 맥이 마지막으로 요청을 확인한 시각(ms)
import { salesImport, salesEnteredSave } from "./sales.js";
import { salesItemsImport, salesItemsNeed } from "./salesitems.js";

const FB_HOST = "njsafety-2ee24-default-rtdb.asia-southeast1.firebasedatabase.app";
const REQ = "/frw_websales_req", LOG = "/frw_websales_log", SHOTS = "/frw_websales_shots", SEEN = "/frw_websales_seen", DUMP = "/frw_websales_dump";
const HIST = "/frw_websales_hist";
const CHECK = "/frw_websales_check";   // 매일 아침 로그인 점검(authcheck — 인증 창·문자 칸까지만, 문자는 안 보냄) 마지막 결과   // 최근 실행 30번의 짧은 기록 (어디서 실패하는지 한눈에)
const BLOCK = "/frw_websales_block";   // { atMs } — 이카운트 「접속국가설정」이 GitHub(미국) 로봇을 막고 있음. GitHub 로봇이 다시 로그인에 성공하면 지운다
const GH_REPO = "bangbongfather-sys/fr-workwear-app", GH_WORKFLOW = "ecount-sales.yml", GH_ISS = "https://token.actions.githubusercontent.com", GH_AUD = "nj-websales";
const CLAIM_TTL = 12 * 60e3;   // 맥이 가져간 뒤 12분 안에 결과가 없으면 다시 가져갈 수 있게
const REQ_TTL = 6 * 3600e3;    // 6시간 넘게 아무도 안 가져간 요청은 버린다 (맥이 꺼져 있던 경우)

const fbUrl = (env, p) => `https://${FB_HOST}${p}.json?auth=${encodeURIComponent(env.FIREBASE_DB_SECRET)}`;
async function fbGet(env, p) { const r = await fetch(fbUrl(env, p)); return r.ok ? r.json() : null; }
async function fbPut(env, p, v) { const r = await fetch(fbUrl(env, p), { method: "PUT", body: JSON.stringify(v) }); if (!r.ok) throw new Error(`Firebase ${r.status}`); }
// 조건부 읽기·쓰기 — 읽은 뒤 누가 바꿨으면(맥·GitHub 로봇이 동시에 가져가거나 앱이 새 요청을 건 경우) 쓰지 않는다
async function fbGetTagged(env, p) { const r = await fetch(fbUrl(env, p), { headers: { "X-Firebase-ETag": "true" } }); if (!r.ok) throw new Error(`Firebase ${r.status}`); return { etag: r.headers.get("ETag"), value: await r.json() }; }
async function fbPutIfMatch(env, p, v, etag) { const r = await fetch(fbUrl(env, p), { method: "PUT", headers: { "Content-Type": "application/json", "if-match": etag }, body: JSON.stringify(v) }); if (r.status === 412) return false; if (!r.ok) throw new Error(`Firebase ${r.status}`); return true; }
// 그 요청(atMs 가 같은 것)이 아직 걸려 있을 때만 지운다 — 그 사이 새로 건 요청을 지우지 않게
async function clearReqIf(env, same) {
  for (let i = 0; i < 3; i++) {
    const { etag, value } = await fbGetTagged(env, REQ);
    if (!value || !same(value)) return false;
    if (await fbPutIfMatch(env, REQ, null, etag)) return true;
  }
  return false;
}
const kstAt = () => new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 16).replace("T", " ");
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const clip = (s, n) => String(s == null ? "" : s).slice(0, n);

// GitHub Actions 실행 증명(OIDC 토큰) 검사 — 서명(GitHub 공개 키) · 저장소 · main 가지 · 워크플로 파일 · 유효 시간
let _jwks = null, _jwksAt = 0;
const b64u = (t) => Uint8Array.from(atob(String(t).replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(String(t).length / 4) * 4, "=")), (c) => c.charCodeAt(0));
export async function websalesGhAuth(env, token) {
  try {
    const [h, p, sg] = String(token || "").split("."); if (!h || !p || !sg) return false;
    const head = JSON.parse(new TextDecoder().decode(b64u(h))), pl = JSON.parse(new TextDecoder().decode(b64u(p)));
    const repo = (env && env.GITHUB_REPO) || GH_REPO, now = Date.now() / 1000;
    if (head.alg !== "RS256" || pl.iss !== GH_ISS || pl.aud !== GH_AUD || pl.repository !== repo || pl.ref !== "refs/heads/main") return false;
    if (!String(pl.job_workflow_ref || "").startsWith(`${repo}/.github/workflows/${GH_WORKFLOW}@refs/heads/main`)) return false;
    if (!(Number(pl.exp) > now - 30) || (pl.nbf && Number(pl.nbf) > now + 60)) return false;
    const load = async () => { const r = await fetch(`${GH_ISS}/.well-known/jwks`); if (!r.ok) return false; _jwks = (await r.json()).keys || []; _jwksAt = Date.now(); return true; };
    if (!_jwks || Date.now() - _jwksAt > 3600e3) { if (!(await load())) return false; }
    let jwk = _jwks.find((k) => k.kid === head.kid);
    if (!jwk) { if (!(await load())) return false; jwk = _jwks.find((k) => k.kid === head.kid); }
    if (!jwk || jwk.kty !== "RSA") return false;
    const key = await crypto.subtle.importKey("jwk", { kty: "RSA", n: jwk.n, e: jwk.e, alg: "RS256", ext: true }, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
    return await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64u(sg), new TextEncoder().encode(`${h}.${p}`));
  } catch { return false; }
}
// GitHub Actions 로봇 깨우기 (workflow_dispatch). 토큰이 없으면 아무것도 안 한다(맥만 쓴다).
// ※ 이카운트는 GitHub 서버(해외·처음 보는 위치)의 로그인에 매번 「추가 보안 인증」(문자 본인 인증)을 요구한다.
//   그래서 GitHub 로봇은 문자 인증을 고른 뒤 멈춰서 기다리고, 대표님이 앱에 인증번호를 넣으면 이어서 진행한다(아래 websalesAuth*).
//   맥은 평소 쓰던 인터넷이라 인증 없이 되므로, 맥이 켜져 있으면 맥에 먼저 맡긴다. 끄려면 Cloudflare 변수 WEBSALES_GH = "off".
const ghOn = (env) => !!env.GITHUB_ACTIONS_TOKEN && env.WEBSALES_GH !== "off";
const MAC_LIVE = 150e3;      // 맥은 1분마다 묻는다 — 2분 30초 안에 물었으면 켜져 있는 것으로 본다 (실패한 요청을 넘길 때)
const MAC_POLL = 80e3;       // 새 요청은 더 엄하게 — 1분마다 묻는 맥이 80초 넘게 조용하면 잠든 것으로 보고 기다리지 않는다 (2026-12-23: 잠든 맥을 1분 42초 헛기다림)
const HAND_WAIT = 180e3;     // 해외 접속이 막혀 맥에 넘긴 요청 — 맥이 이만큼 안 가져가면 거두고 실패를 알린다(끝없이 기다리지 않게)
const BLOCK_TTL = 24 * 3600e3;
const GH_FALLBACK = 75e3;   // 맥에 맡겼는데 이만큼 지나도 안 가져가면 GitHub 로봇을 깨운다
// 「깨웠다」 표시 — 깨우는 동안 취소되거나 새로 걸리거나 맥이 가져갔으면 덮어쓰지 않는다
async function markGh(env, atMs, gh) {
  try { const { etag, value } = await fbGetTagged(env, REQ); if (value && Number(value.atMs) === Number(atMs) && !value.claim) { const next = { ...value, gh }; return (await fbPutIfMatch(env, REQ, next, etag)) ? next : await fbGet(env, REQ); } return value; } catch { return undefined; }
}
async function ghWake(env) {
  if (!ghOn(env)) return null;
  try {
    const r = await fetch(`https://api.github.com/repos/${env.GITHUB_REPO || GH_REPO}/actions/workflows/${GH_WORKFLOW}/dispatches`, { method: "POST",
      headers: { Authorization: `Bearer ${env.GITHUB_ACTIONS_TOKEN}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "nj-websales", "Content-Type": "application/json" },
      body: JSON.stringify({ ref: "main", inputs: { mode: "check" } }) });
    if (r.status === 204) return { ok: true, ts: Date.now() };
    const why = r.status === 401 ? "토큰이 만료됐거나 틀렸어요" : r.status === 403 ? "토큰에 Actions 쓰기 권한이 없어요" : r.status === 404 ? "토큰이 이 저장소를 못 보거나 워크플로 파일이 없어요" : `GitHub 응답 ${r.status}`;
    return { ok: false, ts: Date.now(), error: why };
  } catch (e) { return { ok: false, ts: Date.now(), error: clip(e && e.message, 120) }; }
}

// 요청 걸기 — mode "probe" | "import", from·to (import 일 때 필수)
export async function websalesRequest(env, { mode = "probe", from = "", to = "", by = "app", only = "" } = {}) {
  if (!["probe", "import", "authcheck", "stock", "itemprobe", "items"].includes(mode)) return { ok: false, error: "mode 는 probe · import · stock(재고현황) · authcheck(로그인 단계 점검, 문자 안 보냄) 입니다" };
  if ((mode === "import" || mode === "items") && (!DAY.test(from) || !DAY.test(to) || from > to)) return { ok: false, error: "가져올 기간(from·to, YYYY-MM-DD)이 필요합니다" };
  const { etag, value: cur } = await fbGetTagged(env, REQ).catch(() => ({ etag: null, value: null }));
  const taken = !!(cur && cur.claim && Date.now() - Number(cur.claim.ts) < CLAIM_TTL);
  // 아직 안 가져간(또는 가져갔다가 끊긴) 정찰(itemprobe)은 사람이 건 요청에 자리를 내준다
  const yields = !!(cur && cur.mode === "itemprobe" && mode !== "itemprobe" && !taken);
  if (!yields && cur && cur.atMs && Date.now() - cur.atMs < REQ_TTL) {
    // 재고와 판매는 한 번 로그인(문자 인증 한 번)으로 같이 한다 —
    //  · 판매 반영이 걸려 있는데 재고를 누르면: 판매 반영 끝에 재고도 읽게 표시(로봇이 도는 중이어도 끝에서 확인한다)
    //  · 재고가 걸려 있는데(아직 안 가져감) 판매 반영을 누르면: 판매 반영으로 바꾸고 재고도 같이
    if (mode === "stock" && cur.mode === "import") {
      if (!cur.alsoStock) await fbPut(env, REQ, { ...cur, alsoStock: true }).catch(() => {});
      return { ok: true, already: true, joined: true, message: "판매 반영 요청에 재고도 같이 붙였어요 — 한 번 인증으로 둘 다 가져와요", req: { mode: cur.mode, from: cur.from, to: cur.to, at: cur.at, atMs: cur.atMs } };
    }
    if (mode === "import" && cur.mode === "stock" && !taken) {
      const next = { ...cur, mode: "import", from, to, alsoStock: true };
      await fbPut(env, REQ, next).catch(() => {});
      return { ok: true, already: true, joined: true, message: "걸려 있던 재고 요청에 판매 반영을 합쳤어요 — 한 번 인증으로 둘 다 가져와요", req: { mode: "import", from, to, at: cur.at, atMs: cur.atMs } };
    }
    // 품목 읽기는 다른 일과 합칠 수 없다 — 받아들인 척하지 않고 못 걸었다고 알린다
    const busyName = { items: "전표별 품목", import: "판매 내역", stock: "재고", itemprobe: "품목 정찰" };
    if (cur.mode !== mode && (cur.mode === "items" || mode === "items" || cur.mode === "itemprobe")) return { ok: false, busy: true, error: `로봇이 ${busyName[cur.mode] || "다른 자료"} 가져오기를 ${taken ? "하는 중" : "기다리는 중"}이에요. 끝난 뒤(또는 그 요청을 취소하고) 다시 눌러 주세요` };
    // 아직 아무도 안 가져갔고, GitHub 를 못 깨웠거나 깨운 지 10분이 넘었으면 한 번 더 깨운다
    if (!taken && cur.only !== "mac" && (!cur.gh || !cur.gh.ok || Date.now() - Number(cur.gh.ts) > 10 * 60e3)) { const gh = await ghWake(env); if (gh) await markGh(env, cur.atMs, gh); }
    return { ok: true, already: true, message: "이미 걸린 요청이 있어요 — 맥이 처리 중이거나 곧 가져갑니다", req: { mode: cur.mode, from: cur.from, to: cur.to, at: cur.at, atMs: cur.atMs } };
  }
  const req = { mode, from: DAY.test(from) ? from : "", to: DAY.test(to) ? to : "", at: kstAt(), atMs: Date.now(), by: clip(by, 30) };
  // 「문자 인증으로 반영」은 맥을 기다리지 않고 늘 바로 GitHub 로봇을 깨운다. 이카운트가 해외 접속을 막고 있으면 20초 안에 알아채고 맥으로 넘어간다(websalesPush).
  if (only === "github" || only === "mac") req.only = only;   // 점검용 — 한쪽 로봇만 가져가게
  if (yields) { if (!(await fbPutIfMatch(env, REQ, req, etag).catch(() => false))) return { ok: false, busy: true, error: "로봇이 방금 다른 일을 시작했어요. 2~3분 뒤 다시 눌러 주세요" }; }   // 그 사이 정찰을 가져갔으면 덮어쓰지 않는다
  else await fbPut(env, REQ, req);
  const seen = Number(await fbGet(env, SEEN).catch(() => 0)) || 0;
  const alive = seen && Date.now() - seen < 5 * 60e3;
  // 맥이 방금까지 묻고 있었으면 맥에 먼저 맡긴다(인증 문자 없이 됨). 아니면 GitHub 로봇을 바로 깨운다.
  const macFirst = only !== "github" && seen && Date.now() - seen < MAC_POLL;
  const gh = only === "mac" || macFirst ? null : await ghWake(env);
  if (gh) { req.gh = gh; await markGh(env, req.atMs, gh); }
  if (gh && gh.ok) return { ok: true, queued: true, req, robot: "GitHub 로봇을 깨웠어요 — 1분쯤 뒤 시작" };
  return { ok: true, queued: true, req, gh: gh ? gh.error : undefined, mac: alive ? "켜져 있음 — 1분 안에 시작" : (seen ? `마지막 확인 ${Math.round((Date.now() - seen) / 60e3)}분 전 — 맥이 꺼져 있거나 설치 전일 수 있어요` : "아직 맥이 한 번도 확인하지 않았어요 — 설치가 필요합니다") };
}
export async function websalesCancel(env) { await fbPut(env, REQ, null); return { ok: true, cancelled: true }; }

// 맥이 1분마다 묻는다 — 걸린 요청이 있으면 가져간다(claim)
export async function websalesPending(env, dev = "") {
  if (dev === "setup") return { pending: false, setup: true };   // 설치 때 인증키만 확인 — 요청을 가져가지 않는다
  if (dev !== "github") { try { await fbPut(env, SEEN, Date.now()); } catch {} }   // 「맥이 켜져 있나」는 맥이 물을 때만 갱신
  // 맥과 GitHub 로봇이 같은 때 물어도 한 쪽만 가져가게 — 읽은 그대로일 때만(ETag 조건) 「가져감」을 쓴다
  let etag, req;
  try { ({ etag, value: req } = await fbGetTagged(env, REQ)); } catch { return { pending: false }; }
  if (!req || !req.atMs) return { pending: false };
  if (Date.now() - req.atMs > REQ_TTL) { await fbPutIfMatch(env, REQ, null, etag).catch(() => {}); return { pending: false, expired: true }; }
  if (req.claim && Date.now() - Number(req.claim.ts) < CLAIM_TTL) return { pending: false, busy: true };
  if (req.only && (req.only === "github") !== (dev === "github")) return { pending: false };
  if (!(await fbPutIfMatch(env, REQ, { ...req, claim: { dev: clip(dev, 20), ts: Date.now() } }, etag))) return { pending: false, busy: true };
  return { pending: true, mode: req.mode, from: req.from, to: req.to, at: req.at, atMs: Number(req.atMs), alsoStock: !!req.alsoStock };
}

// 맥이 결과를 보낸다 — 실행 기록·화면 사진 저장, import 면 판매 현황에 반영
// hooks.onStock(stock) — 로봇이 읽어 온 재고현황을 재고에 반영하는 함수 (worker.js 가 mcp.js 의 것을 넘긴다 — 서로 가져오면 고리가 생겨서)
const cleanSteps = (L) => (Array.isArray(L) ? L : []).slice(0, 40).map((s) => ({
  name: clip(s && s.name, 60), t: Number(s && s.t) || 0, url: clip(s && s.url, 300), title: clip(s && s.title, 120), text: clip(s && s.text, 4000),
  inputs: (Array.isArray(s && s.inputs) ? s.inputs : []).slice(0, 40), buttons: (Array.isArray(s && s.buttons) ? s.buttons : []).slice(0, 60).map((x) => clip(x, 60)),
  frames: (Array.isArray(s && s.frames) ? s.frames : []).slice(0, 10).map((x) => clip(x, 200)), note: clip(s && s.note, 500),
}));
const cleanShots = (L) => (Array.isArray(L) ? L : []).slice(0, 14).filter((x) => x && typeof x.data === "string" && x.data.length < 900000).map((x) => ({ name: clip(x.name, 60), data: x.data }));
const saveDump = (env, L) => fbPut(env, DUMP, L.slice(0, 14).map((x) => ({ url: clip(x.url, 600), method: clip(x.method, 8), phase: Number(x.phase) || 0, ct: clip(x.ct, 80), headers: clip(x.headers, 1500), reqBody: clip(x.reqBody, 20000), body: clip(x.body, 600000) }))).catch(() => {});
const itemsLine = (it) => (it.ok ? `전표 ${it.slips} · 줄 ${it.lines} · 합계 안 맞음 ${it.bad}` : `실패 — ${clip(it.error, 120)}`);
const LATE_TTL = 6 * 60e3;   // 이어서 읽는 품목 — 이만큼 지나도 안 오면 로봇이 멈춘 것으로 본다

// 판매 내역을 먼저 반영한 뒤 이어서 온 품목 — 품목만 저장하고, 앞서 적은 실행 기록(late = 그 기록의 atMs)에 결과를 덧붙인다
async function websalesLate(env, b) {
  const items = b.items && Array.isArray(b.items.rows) ? await salesItemsImport(env, b.items).catch((e) => ({ ok: false, error: clip(e && e.message, 200) })) : { ok: false, error: clip(b.itemsErr || "로봇이 품목을 읽지 않았어요", 300) };
  if (Array.isArray(b.dump) && b.dump.length) await saveDump(env, b.dump);
  let noted = false;   // 「이어서 읽는 중」 표시를 풀었나 — 못 풀었으면 로봇이 다시 보내게 한다(품목 저장은 다시 해도 같다)
  for (let k = 0; k < 3 && !noted; k++) try {
    const { etag, value: L } = await fbGetTagged(env, LOG);
    if (!L || Number(L.atMs) !== Number(b.late)) noted = true;   // 그 사이 다른 실행이 새 기록을 썼으면 덮어쓰지 않는다
    else {
      const steps = cleanSteps(b.steps);
      if (await fbPutIfMatch(env, LOG, { ...L, items, later: null, took: Number(b.took) || L.took, ...(steps.length ? { steps } : {}) }, etag)) { noted = true; const shots = cleanShots(b.shots); if (shots.length) await fbPut(env, SHOTS, shots).catch(() => {}); }
    }
  } catch {}
  try {
    const h = await fbGet(env, HIST).catch(() => null);
    if (Array.isArray(h)) { const i = h.findLastIndex((x) => x && Number(x.atMs) === Number(b.late)); if (i >= 0) { h[i] = { ...h[i], items: itemsLine(items), took: Number(b.took) || h[i].took }; await fbPut(env, HIST, h); } }
  } catch {}
  return { ok: true, saved: noted, items };
}

export async function websalesPush(env, b = {}, dev = "", hooks = {}) {
  const at = kstAt();
  if (dev && dev !== "github") await fbPut(env, SEEN, Date.now()).catch(() => {});   // 맥은 일하는 동안 요청을 묻지 않는다 — 결과를 보낸 것도 「켜져 있음」으로 친다
  if (b.mode === "itemspart" && b.late) return websalesLate(env, b);
  // 품목을 석 달씩 나눠 보내는 중간 묶음 — 저장만 하고 요청·기록은 마지막 결과가 정리한다
  if (b.mode === "itemspart" && b.items && b.items.ask) return salesItemsNeed(env, b.items.slips).catch((e) => ({ ok: false, error: clip(e && e.message, 200) }));   // 묻기만 — 저장하지 않는다
  if (b.mode === "itemspart") return { ok: true, items: await salesItemsImport(env, b.items || {}).catch((e) => ({ ok: false, error: clip(e && e.message, 200) })) };
  // GitHub 로봇이 「접속국가설정」에 막혔는지 기억해 둔다 (로그인까지 간 실행이면 지운다)
  if (dev === "github") {
    if (b.block === "country") await fbPut(env, BLOCK, { at, atMs: Date.now() }).catch(() => {});
    else if (b.ok) await fbPut(env, BLOCK, null).catch(() => {});
  }
  if (b.mode === "authcheck") {
    // 점검은 사람이 건 요청·마지막 실행 기록을 건드리지 않는다 (점검용으로 건 요청이었으면 그것만 치운다)
    const chk = { at, atMs: Date.now(), ok: !!b.ok, error: clip(b.error, 300), version: clip(b.version, 30), took: Number(b.took) || 0, dev: clip(dev, 20) };
    await fbPut(env, CHECK, chk).catch(() => {});
    try { const h = await fbGet(env, HIST).catch(() => null); await fbPut(env, HIST, (Array.isArray(h) ? h : []).concat({ at, dev: chk.dev, mode: "authcheck", ok: chk.ok, error: chk.error, took: chk.took, version: chk.version, rows: 0, last: "점검" }).slice(-30)); } catch {}
    await clearReqIf(env, (r) => r.mode === "authcheck").catch(() => {});
    return { ok: true, saved: true, check: chk };
  }
  const steps = cleanSteps(b.steps);
  const net = (Array.isArray(b.net) ? b.net : []).slice(0, 120).map((x) => ({ url: clip(x && x.url, 300), status: x && x.status, type: clip(x && x.type, 60), phase: x && x.phase, key: !!(x && x.key), body: clip(x && x.body, x && x.key ? 6000 : 500) }));
  let result = null;
  if (b.mode === "import" && Array.isArray(b.rows) && b.rows.length && DAY.test(b.from || "") && DAY.test(b.to || "")) {
    result = await salesImport(env, { fileName: clip(b.fileName || `맥 로봇 판매조회 ${at}`, 100), from: b.from, to: b.to, rows: b.rows }).catch((e) => ({ ok: false, error: e.message }));
    if (result && result.ok) { const e = await salesEnteredSave(env, { entered: b.entered, rows: b.rows }).catch((er) => ({ ok: false, error: er.message })); result.entered = { ...e, src: b.entered && b.entered.ok ? "작성일" : "수정일", why: clip(b.entered && b.entered.why, 200) }; }
  }
  // 원본 자료 — 품목을 다 못 읽었을 때만 온다(왜 못 읽었는지 맞춰 보려고). "_websales:dump:N" 으로 본다
  if (Array.isArray(b.dump) && b.dump.length) await saveDump(env, b.dump);
  else if (b.mode === "items" && b.ok) await fbPut(env, DUMP, null).catch(() => {});
  // 전표별 품목 줄 — 「품목 가져오기」(mode items)이거나 판매 반영에 딸려 온 것. 전표 합계와 견준 뒤 따로 저장한다(판매 합계는 건드리지 않는다)
  let items = null;
  if (b.items && Array.isArray(b.items.rows)) items = await salesItemsImport(env, b.items).catch((e) => ({ ok: false, error: clip(e && e.message, 200) }));
  else if (b.itemsSum) items = { ok: !!b.itemsSum.ok, error: clip(b.itemsSum.error, 300), slips: Number(b.itemsSum.slips) || 0, lines: Number(b.itemsSum.lines) || 0, bad: Number(b.itemsSum.bad) || 0, of: Number(b.itemsSum.of) || 0 };
  else if (b.itemsErr || b.mode === "items") items = { ok: false, error: clip(b.itemsErr || b.error || "로봇이 품목을 읽지 않았어요", 300) };
  let cur = await fbGet(env, REQ).catch(() => null);
  if (cur && b.mode === "itemprobe" && cur.mode !== "itemprobe") cur = null;   // 정찰 결과를 사람이 건 요청의 결과로 적지 않는다
  // cur = 어느 요청의 결과인지 남긴다 (앱이 「내가 건 요청이 끝났나」를 안다)
  // 재고 — mode stock 이거나 판매 반영에 「재고도 같이」가 붙은 경우. 반영(검사 포함)은 hooks.onStock 이 한다.
  if (cur && Number(b.reqAtMs) && Number(cur.atMs) !== Number(b.reqAtMs)) cur = null;   // 그 사이 새로 걸린 다른 요청 — 이 결과로 치우거나 끝났다고 적지 않는다
  let stock = null;
  const wantStock = b.mode === "stock" || !!(cur && cur.alsoStock && b.mode === "import");
  if (b.stock && Array.isArray(b.stock.inv) && hooks.onStock) {
    const r = await hooks.onStock(b.stock).catch((e) => ({ ok: false, error: `재고 반영 실패: ${e && e.message}` }));
    stock = { ok: !!(r && r.ok), error: clip(r && (r.error || r.message), 300), items: Number(r && r["품목수"]) || 0, changed: r && r["바뀐품목"] != null ? Number(r["바뀐품목"]) : null, rows: b.stock.inv.length };
  } else if (wantStock) stock = { ok: false, error: clip(b.stockErr || (b.mode === "stock" ? b.error : "") || (b.ok ? "로봇이 재고를 읽지 않았어요" : "판매 반영이 끝나지 못해 재고도 못 가져왔어요"), 300), items: 0, changed: null, rows: 0 };
  const log = { at, atMs: Date.now(), reqAtMs: Number(b.reqAtMs) || Number(cur && cur.atMs) || 0, dev: clip(dev, 20), mode: clip(b.mode, 10), from: clip(b.from, 10), to: clip(b.to, 10), ok: !!b.ok && (!result || result.ok !== false) && (b.mode !== "stock" || !!(stock && stock.ok)) && (b.mode !== "items" || !!(items && items.ok)), stock, items,
    error: clip(b.error, 600), dialogs: (Array.isArray(b.dialogs) ? b.dialogs : []).slice(0, 10).map((x) => clip(x, 300)), steps, net,
    rows: Array.isArray(b.rows) ? b.rows.length : 0, result, version: clip(b.version, 30), took: Number(b.took) || 0, ...(Number(b.later) > 0 && !(result && result.ok === false) ? { later: Number(b.later) } : {}) };
  await fbPut(env, LOG, log);
  try {
    const h = await fbGet(env, HIST).catch(() => null);
    const list = (Array.isArray(h) ? h : []).concat({ at, atMs: log.atMs, dev: log.dev, mode: log.mode, ok: log.ok, error: clip(log.error || (result && result.ok === false && result.error) || "", 200), took: log.took, version: log.version, rows: log.rows,
      last: steps.length ? steps[steps.length - 1].name : "", entered: result && result.entered ? `${result.entered.src}${result.entered.why ? ` (${clip(result.entered.why, 60)})` : ""}` : "",
      ...(!log.ok && log.dialogs.length ? { dlg: clip(log.dialogs[0], 120) } : {}),   // 실패 때 뜬 확인창 문구 (다음에 원인 보려고)
      ...(items ? { items: itemsLine(items) } : {}),
      ...(stock ? { stock: stock.ok ? `반영 ${stock.items}개 · 바뀐 ${stock.changed ?? "?"}개` : `실패 — ${clip(stock.error, 120)}` } : {}) }).slice(-30);
    await fbPut(env, HIST, list);
  } catch {}
  const shots = cleanShots(b.shots);
  await fbPut(env, SHOTS, shots.length ? shots : null).catch(() => {});
  // 해외 접속이 막혀 실패했는데 맥이 켜져 있으면 — 요청을 지우지 않고 맥에 넘긴다 (대표님이 다시 누르지 않아도 되게)
  if (cur && cur.atMs && dev === "github" && b.block === "country" && ["import", "items", "stock"].includes(cur.mode)) {
    const sn = Number(await fbGet(env, SEEN).catch(() => 0)) || 0;
    if (sn && Date.now() - sn < MAC_LIVE) {
      const { etag, value: q } = await fbGetTagged(env, REQ).catch(() => ({ etag: null, value: null }));
      if (q && Number(q.atMs) === Number(cur.atMs) && q.claim && q.claim.dev === "github") {
        const { claim, auth, gh, ...rest } = q;
        if (await fbPutIfMatch(env, REQ, { ...rest, only: "mac", handed: Date.now() }, etag).catch(() => false)) return { ok: true, saved: true, handed: true, result, stock, items };
      }
    }
  }
  // 이 결과의 요청만 치운다 — 이 로봇(dev)이 가져간 그 요청일 때만. 결과를 보내는 사이 앱이 새 요청을 걸었거나 다른 로봇이 가져갔으면 그대로 둔다
  if (cur && cur.atMs) await clearReqIf(env, (r) => Number(r.atMs) === Number(cur.atMs) && !!r.claim && String(r.claim.dev || "") === clip(dev, 20)).catch(() => {});
  return { ok: true, saved: true, result, stock, items, logAt: log.atMs };
}

// 상태 읽기 (앱·커넥터) — 사진은 빼고
export async function websalesDump(env, i) { const a = await fbGet(env, DUMP); return i === "" ? (a || []).map((x, k) => ({ i: k, url: x.url, method: x.method, phase: x.phase, 요청: x.reqBody.length, 응답: x.body.length })) : (a && a[Number(i)]) || null; }
export async function websalesStatus(env) {
  const [req, log, seen, shots] = await Promise.all([fbGet(env, REQ).catch(() => null), fbGet(env, LOG).catch(() => null), fbGet(env, SEEN).catch(() => null), fbGet(env, SHOTS).catch(() => null)]);
  const s = Number(seen) || 0;
  return { 맥: s ? { 마지막확인: new Date(s + 9 * 3600e3).toISOString().slice(0, 16).replace("T", " "), 켜짐: Date.now() - s < 5 * 60e3 } : "아직 설치 전",
    걸린요청: req ? { mode: req.mode, from: req.from, to: req.to, at: req.at, 가져감: !!req.claim } : null,
    최근실행: (await fbGet(env, HIST).catch(() => null) || []).slice(-12).reverse(), 마지막실행: log, 사진: Array.isArray(shots) ? shots.map((x, i) => `${i}: ${x && x.name}`) : [] };
}
// ── 추가 보안 인증(문자) — 로봇이 「인증번호가 필요해요」를 알리고, 앱에서 넣은 번호를 받아 간다 ──
//   REQ.auth = { state: "need" | "given", hint: "010****3079", at, error, code }   (code 는 로봇이 받아 가는 즉시 지운다)
const AUTH_TTL = 5 * 60e3;
export async function websalesAuthNeed(env, b = {}) {          // 로봇 → 서버: 인증번호가 필요하다 (틀렸을 때 다시 부르면 error 와 함께)
  const req = await fbGet(env, REQ).catch(() => null);
  if (!req || !req.atMs) return { ok: false, cancelled: true };
  // 문자 자동 전달(아이폰 단축어)이 로봇보다 먼저 도착해 번호가 이미 와 있으면 그대로 둔다 (틀려서 다시 묻는 경우는 새로 받는다)
  const a = req.auth;
  if (!b.error && a && a.state === "given" && a.code && Date.now() - Number(a.at) < AUTH_TTL) return { ok: true, ready: true };
  await fbPut(env, REQ, { ...req, claim: req.claim ? { ...req.claim, ts: Date.now() } : req.claim, auth: { state: "need", hint: clip(b.hint, 30), at: Date.now(), error: clip(b.error, 120) } });
  return { ok: true };
}
export async function websalesAuthState(env) {                 // 지금 인증 단계 — "need"(번호 기다림) | "given" | "taken" | ""
  const req = await fbGet(env, REQ).catch(() => null);
  return req && req.atMs && req.auth ? String(req.auth.state || "") : "";
}
export async function websalesAuthTake(env) {                  // 로봇 → 서버: 넣은 번호가 있으면 받아 간다
  const req = await fbGet(env, REQ).catch(() => null);
  if (!req || !req.atMs) return { cancelled: true };
  const a = req.auth;
  if (!a || a.state !== "given" || !a.code) return { wait: true, alsoStock: !!req.alsoStock };
  await fbPut(env, REQ, { ...req, auth: { state: "taken", hint: a.hint || "", at: a.at } });
  return { code: String(a.code) };
}
export async function websalesAuthGive(env, code, { early = false } = {}) {   // 앱 → 서버: 대표님이 넣은 인증번호 (early = 문자 자동 전달)
  const c = String(code || "").replace(/\D/g, "");
  if (c.length < 4 || c.length > 8) return { ok: false, error: "인증번호는 숫자 4~8자리예요" };
  const req = await fbGet(env, REQ).catch(() => null);
  const need = !!(req && req.atMs && req.auth && req.auth.state === "need");
  // 문자는 로봇이 「인증번호 필요」를 알리기 몇 초 전에 먼저 도착할 수 있다 — 로봇이 일을 가져간 뒤(진행 중)라면 미리 받아 둔다
  const running = !!(req && req.atMs && req.claim && Date.now() - Number(req.claim.ts) < CLAIM_TTL);
  if (!need && !(early && running)) return { ok: false, error: "지금은 인증번호를 기다리고 있지 않아요" };
  if (need && Date.now() - Number(req.auth.at) > AUTH_TTL) return { ok: false, error: "시간이 지났어요 — 요청을 취소하고 다시 눌러 주세요" };
  await fbPut(env, REQ, { ...req, auth: { ...(req.auth || {}), state: "given", code: c, error: "", at: need ? req.auth.at : Date.now() } });
  return { ok: true };
}
// 아이폰 단축어가 넘긴 문자가 「인증번호 문자」면(인증 + 6자리 숫자 하나, 은행 거래 문자 아님) 판매 로봇에 건넨다.
// 로봇이 기다리는 중이 아니면 그냥 버린다. 어느 쪽이든 번호는 기록하지 않는다. 인증번호 문자가 아니면 null (은행 문자로 계속 처리).
export async function websalesAuthFromSms(env, text) {
  const t = String(text || "");
  if (!/인증/.test(t) || /입금|출금|잔액|이체/.test(t)) return null;
  const codes = t.match(/(?<!\d)\d{6}(?!\d)/g) || [];
  if (codes.length !== 1) return null;
  const r = await websalesAuthGive(env, codes[0], { early: true }).catch((e) => ({ ok: false, error: e.message }));
  return { ok: !!r.ok, kind: "ecount-auth", note: r.ok ? "판매 로봇에 인증번호를 건넸습니다" : (r.error || "건네지 못했습니다") };
}

// 앱(판매 현황 화면)용 짧은 상태 — 맥이 켜져 있나 · 걸린 요청 · 마지막 실행 결과 (기록·사진 빼고)
export async function websalesBrief(env) {
  const [req, log, seen] = await Promise.all([fbGet(env, REQ).catch(() => null), fbGet(env, LOG).catch(() => null), fbGet(env, SEEN).catch(() => null)]);
  const s = Number(seen) || 0;
  let live = req && req.atMs && Date.now() - req.atMs < REQ_TTL ? req : null;
  // 해외 접속이 막혀 맥에 넘겼는데 맥도 안 가져가면 요청을 거둔다 — 앱에는 막힌 이유와 푸는 방법이 뜬다
  if (live && live.handed && !live.claim && Date.now() - Number(live.handed) > HAND_WAIT) {
    if (await clearReqIf(env, (r) => Number(r.atMs) === Number(live.atMs) && !r.claim).catch(() => false)) live = null;
  }
  // 맥에 맡겼는데 한참 안 가져가면(잠들었거나 꺼짐) GitHub 로봇을 깨운다
  if (live && !live.claim && !live.gh && live.only !== "mac" && (Date.now() - live.atMs > GH_FALLBACK || (Date.now() - live.atMs > 8e3 && Date.now() - s > MAC_POLL)) && ghOn(env)) {
    const gh = await ghWake(env); if (gh) { const v = await markGh(env, live.atMs, gh); live = v === undefined ? { ...live, gh } : v; }
  }
  // GitHub 로봇을 깨웠는데 2분이 지나도 안 가져가면(준비 단계에서 멈춘 경우) 한 번 더 깨운다
  if (live && !live.claim && live.gh && live.gh.ok && !live.gh.again && Date.now() - Number(live.gh.ts) > 120e3 && ghOn(env)) {
    const gh = await ghWake(env); if (gh) { const g2 = { ...gh, again: true }, v = await markGh(env, live.atMs, g2); live = v === undefined ? { ...live, gh: g2 } : v; }
  }
  const au = live && live.auth;
  const [chk, bl] = await Promise.all([fbGet(env, CHECK).catch(() => null), fbGet(env, BLOCK).catch(() => null)]);
  const r = log && log.result;
  return { ok: true, now: Date.now(),
    mac: { seen: s, alive: !!s && Date.now() - s < 5 * 60e3, installed: !!s },
    gh: { on: ghOn(env), blocked: !!(bl && Date.now() - Number(bl.atMs) < BLOCK_TTL) },
    check: chk && chk.atMs ? { at: chk.at, atMs: chk.atMs, ok: !!chk.ok, error: chk.error || "" } : null,
    req: live ? { mode: live.mode, from: live.from, to: live.to, at: live.at, atMs: live.atMs, alsoStock: !!live.alsoStock, handed: !!live.handed, claimed: !!(live.claim && Date.now() - Number(live.claim.ts) < CLAIM_TTL), by: (live.claim && live.claim.dev) || "",
      gh: live.gh ? { ok: !!live.gh.ok, error: live.gh.error || "" } : null,
      auth: au ? { state: au.state, hint: au.hint || "", at: Number(au.at) || 0, error: au.error || "" } : null } : null,
    last: log ? { later: log.later && Date.now() - Number(log.atMs) < LATE_TTL ? Number(log.later) : 0, dev: log.dev || "", at: log.at, atMs: Number(log.atMs) || 0, reqAtMs: Number(log.reqAtMs) || 0, mode: log.mode, from: log.from, to: log.to, ok: !!log.ok, error: clip(log.error || (r && r.ok === false && r.error) || "", 300),
      rows: Number(log.rows) || 0, count: r && r.count != null ? r.count : null, total: r && r.total != null ? r.total : null, stock: log.stock || null, items: log.later && !log.items && Date.now() - Number(log.atMs) >= LATE_TTL ? { ok: false, error: "품목을 읽다가 로봇이 멈췄어요 — 다시 반영하면 이어서 읽어요", slips: 0, lines: 0, bad: 0 } : log.items ? { ok: !!log.items.ok, error: clip(log.items.error, 200), slips: log.items.slips || 0, lines: log.items.lines || 0, bad: typeof log.items.bad === "number" ? log.items.bad : 0 } : null } : null };
}
export async function websalesShot(env, i) {
  const shots = await fbGet(env, SHOTS).catch(() => null);
  const x = Array.isArray(shots) ? shots[Number(i) || 0] : null;
  return x && x.data ? x : null;
}

// 재고 새로고침만 취소 — 재고 요청이면 통째로, 판매 반영에 붙인 「재고도 같이」면 그 표시만 뗀다 (판매 반영은 그대로)
export async function websalesCancelStock(env) {
  const cur = await fbGet(env, REQ).catch(() => null);
  if (!cur || !cur.atMs) return { ok: true, cancelled: false };
  if (cur.mode === "stock") { await fbPut(env, REQ, null); return { ok: true, cancelled: true }; }
  if (cur.alsoStock) { const { alsoStock, ...rest } = cur; await fbPut(env, REQ, rest); return { ok: true, cancelled: true }; }
  return { ok: true, cancelled: false };
}
