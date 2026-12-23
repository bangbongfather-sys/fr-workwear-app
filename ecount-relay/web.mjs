// NJ SAFETY — 이카운트 웹 판매조회 로봇 (맥 또는 GitHub Actions 에서 실행)
//
// GitHub Actions 에서 돌 때(.github/workflows/ecount-sales.yml — 맥이 꺼져 있어도 되게):
//  - 회사코드·아이디·비밀번호는 GitHub 저장소의 Secrets 에서 환경 변수로만 받는다
//  - 회사 앱과는 GitHub 가 그때그때 발급하는 실행 증명(OIDC)으로 통신한다 — 따로 넣어 둘 인증키가 없다
//  - 저장소가 공개라 실행 기록도 공개된다 → 화면·금액·거래처·오류 문구는 기록에 찍지 않고 회사 앱으로만 보낸다
//
// 이카운트 공개 API 에는 판매 「조회」가 없어서, 맥의 Chrome 을 화면 없이(헤드리스) 띄워 이카운트 웹에 로그인하고
// 판매조회 화면을 읽어 회사 앱으로 보낸다. 이 파일은 맥이 실행할 때마다 회사 앱에서 최신본을 받아 쓴다.
//  - 회사코드·아이디·비밀번호는 맥 키체인에서만 꺼낸다 (화면 기록·전송 내용에 넣지 않는다)
//  - 이카운트에서는 읽기만 한다 — 전표를 고치거나 지우지 않는다
//  - 「다른 곳에서 로그인 중」 같은 확인창은 누르지 않고 닫는다 (사람이 쓰던 접속을 끊지 않게)
//
// 실행: node web.mjs check            — 회사 앱에 걸린 요청이 있을 때만 실행 (1분마다 launchd 가 부름)
//       node web.mjs probe            — 지금 바로 정찰 (로그인 → 판매조회 메뉴까지 화면을 찍어 보냄)
//       node web.mjs import 2024-12-13 2024-12-31
//       node web.mjs stock            — 재고현황을 읽어 회사 앱 「재고 현황」에 반영 (맥 없이도 — GitHub 로봇)
import { chromium } from "playwright-core";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";

const VERSION = "2026-12-23-fast1";
// 기다리는 시간(시험 때만 줄인다): 인증번호 기다림 횟수(1.5초마다), 첫 화면 「판매조회」 기다림(ms)
const AUTH_POLLS = Number(process.env.NJ_AUTH_POLLS) || 0, HOME_WAIT = Number(process.env.NJ_HOME_WAIT) || 40000;
const GH = !!process.env.GITHUB_ACTIONS;   // GitHub Actions 에서 도는 중
const APP = process.env.NJ_APP || "https://fr-workwear-app.njsafety91.workers.dev";
const DIR = process.env.NJ_DIR || (GH ? join(process.env.RUNNER_TEMP || "/tmp", "nj-ecount") : join(homedir(), "Library/Application Support/nj-ecount"));
const LOGIN_URL = process.env.NJ_LOGIN_URL || "https://login.ecount.com/Login/";
const LOGIN_HOST = (() => { try { return new URL(LOGIN_URL).hostname; } catch { return ""; } })();
const CHROME = process.env.NJ_CHROME || (GH ? "/usr/bin/google-chrome" : "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome");
const DEV = GH ? "github" : "office-mac";

const ENVKEY = { "nj-ecount-key": "NJ_ECOUNT_KEY", "nj-ecount-com": "NJ_ECOUNT_COM", "nj-ecount-web-id": "NJ_ECOUNT_WEB_ID", "nj-ecount-web-pw": "NJ_ECOUNT_WEB_PW" };
const kc = (s) => { if (process.env["NJ_KC_" + s]) return process.env["NJ_KC_" + s]; if (process.env[ENVKEY[s]]) return process.env[ENVKEY[s]].trim(); if (GH) return ""; try { return execFileSync("security", ["find-generic-password", "-a", userInfo().username, "-s", s, "-w"], { encoding: "utf8" }).trim(); } catch { return ""; } };
const sha256 = async (t) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(t)))].map((b) => b.toString(16).padStart(2, "0")).join("");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const say = (...a) => console.log(new Date().toISOString().slice(0, 19).replace("T", " "), ...a);
const quiet = (t) => (GH ? "(자세한 내용은 회사 앱 기록에)" : t);   // 공개되는 실행 기록에는 자세한 내용을 찍지 않는다

const KEY = kc("nj-ecount-key");
const RELAY = process.env.NJ_RELAY || (KEY ? await sha256(KEY) : "");
// GitHub Actions 실행 증명(OIDC) — 몇 분만 유효해서 회사 앱을 부를 때마다 새로 받는다
const OIDC = GH && process.env.ACTIONS_ID_TOKEN_REQUEST_URL && process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
async function oidc() {
  const r = await fetch(`${process.env.ACTIONS_ID_TOKEN_REQUEST_URL}&audience=nj-websales`, { headers: { Authorization: `bearer ${process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}` } });
  const j = await r.json().catch(() => ({})); if (!j.value) throw new Error(`실행 증명을 받지 못했습니다 (${r.status})`); return j.value;
}
const CAN_AUTH = !!(RELAY || OIDC);
async function api(path, body, dev = DEV) {
  const H = { "Content-Type": "application/json", "X-Relay-Dev": dev };
  if (RELAY) H["X-Relay-Key"] = RELAY; else if (OIDC) { try { H.Authorization = `Bearer ${await oidc()}`; } catch (e) { return { error: e.message }; } }
  const r = await fetch(APP + path, body ? { method: "POST", headers: H, body: JSON.stringify(body) } : { headers: H });
  const t = await r.text(); try { return JSON.parse(t); } catch { return { error: `응답 읽기 실패 ${r.status}: ${t.slice(0, 200)}` }; }
}

// ── 무엇을 할지 ──
const [cmd = "check", a1 = "", a2 = ""] = process.argv.slice(2);
let job;
if (cmd === "selftest") {
  // 점검 — 회사 앱 인증 · Chrome 실행 · 이카운트 로그인 화면이 열리는지만 본다 (로그인하지 않는다. 요청도 가져가지 않는다)
  const p = await api("/api/ecount/websales/pending", null, "setup");
  say("회사 앱 인증:", p && p.setup ? "됨" : `안 됨 (${(p && p.error) || "응답 이상"})`);
  say("비밀 값:", ["nj-ecount-com", "nj-ecount-web-id", "nj-ecount-web-pw"].map((k) => (kc(k) ? "있음" : "없음")).join(" · "), "(회사코드 · 아이디 · 비밀번호)");
  let ok = !!(p && p.setup);
  try {
    if (!existsSync(CHROME)) throw new Error("Chrome 없음");
    const b = await chromium.launch({ executablePath: CHROME, headless: true, args: GH ? ["--no-sandbox"] : [] });
    const pg = await b.newPage({ locale: "ko-KR", timezoneId: "Asia/Seoul" });
    await pg.goto(LOGIN_URL, { waitUntil: "domcontentloaded", timeout: 45000 }); await pg.waitForLoadState("networkidle", { timeout: 15000 }).catch(() => {});
    const form = await pg.locator("input[type=password]").count();
    say("Chrome 실행: 됨 · 이카운트 로그인 화면:", form ? "열림" : "입력 칸이 안 보임", "· 주소:", new URL(pg.url()).hostname);
    if (!form) ok = false;
    await b.close();
  } catch (e) { say("Chrome·이카운트 화면 점검 실패:", e.message.split("\n")[0]); ok = false; }
  process.exit(ok ? 0 : 1);
}
if (cmd === "check") {
  if (!CAN_AUTH) { if (GH) { say("회사 앱과 통신할 실행 증명이 없습니다"); process.exit(1); } process.exit(0); }
  const p = await api("/api/ecount/websales/pending");
  if (GH && p && p.error) { say("회사 앱이 받아 주지 않았습니다:", p.error); process.exit(1); }
  if (!p || !p.pending) { if (GH) say(p && p.busy ? "다른 로봇이 이미 처리 중 — 끝" : "걸린 요청 없음 — 끝"); process.exit(0); }
  job = { mode: p.mode || "probe", from: p.from || "", to: p.to || "", alsoStock: !!p.alsoStock, reqAtMs: Number(p.atMs) || 0 };
  say("요청 받음", JSON.stringify(job));
  if (!GH) try {
    const self = fileURLToPath(import.meta.url);
    const r = await fetch(APP + "/ecount-relay/web.mjs", { cache: "no-store" });
    const latest = r.ok ? await r.text() : "";
    if (latest.includes("NJ SAFETY") && latest !== readFileSync(self, "utf8")) {
      writeFileSync(self, latest);
      say("최신 로봇으로 바꿔 실행");
      const rr = spawnSync(process.execPath, [self, job.mode, job.from, job.to], { stdio: "inherit", env: { ...process.env, NJ_ALSO_STOCK: job.alsoStock ? "1" : "", NJ_REQ_AT: String(job.reqAtMs || "") } });
      process.exit(rr.status == null ? 1 : rr.status);
    }
  } catch (e) { say("최신본 확인 실패(있던 것으로 계속):", e.message); }
} else job = { mode: ["import", "authcheck", "stock", "itemprobe", "items"].includes(cmd) ? cmd : "probe", from: a1, to: a2, alsoStock: process.env.NJ_ALSO_STOCK === "1", reqAtMs: Number(process.env.NJ_REQ_AT) || 0 };

const COM = kc("nj-ecount-com"), ID = kc("nj-ecount-web-id"), PW = kc("nj-ecount-web-pw");
const t0 = Date.now();
const steps = [], shots = [], net = [], dialogs = [];
// 단계마다 시작 뒤 몇 초인지 남긴다 — 어디서 시간이 걸리는지 보려고
steps.push = function (...a) { for (const x of a) if (x && typeof x === "object" && x.t == null) x.t = Math.round((Date.now() - t0) / 100) / 10; return Array.prototype.push.apply(this, a); };
let phase = 1;   // 어느 단계에서 주고받은 자료인지 (4 이상 = 판매조회 화면)
let listReq = null;   // 판매조회 목록 요청 { url, headers, body }
let loginStarted = 0;   // 로그인 단추가 먹었는지 — 누르면 이카운트가 곧바로 Zone·기기 확인 요청을 보낸다
let cap = [];         // 품목 정찰·품목 읽기 때 주고받은 자료 { url, method, reqBody, headers, rt, ct, body, phase } (phase 20 이상)
let stockCand = null; // 재고현황 목록 요청과 응답 { url, method, headers, body, list, total, keys } — phase 10~11 에 온 응답 중 품목코드(PROD_CD) 줄 목록
const cleanH = (hs) => { const h = {}; for (const [k, v] of Object.entries(hs || {})) if (!/^(cookie|host|content-length|origin|referer|user-agent|accept-encoding|connection|sec-)/i.test(k)) h[k] = v; return h; };
// 응답(JSON) 안에서 품목코드 열이 있는 가장 긴 줄 목록 찾기 — 이카운트는 열 이름 앞에 「표이름.」을 붙이기도 한다(SELL.PROD_DES 처럼)
const colOf = (k) => String(k).split(".").pop().toUpperCase();
function findRows(j) {
  let best = null;
  const walk = (o, d) => {
    if (!o || typeof o !== "object" || d > 6) return;
    if (Array.isArray(o)) {
      const f = o.find((x) => x && typeof x === "object" && !Array.isArray(x));
      if (f && Object.keys(f).some((k) => colOf(k) === "PROD_CD")) { if (!best || o.length > best.length) best = o; }
      else for (const x of o.slice(0, 5)) walk(x, d + 1);
      return;
    }
    for (const v of Object.values(o)) walk(v, d + 1);
  };
  walk(j, 0);
  const D = j && j.Data;
  return best ? { list: best, total: D && D.TotalCount != null && Number.isFinite(Number(D.TotalCount)) ? Number(D.TotalCount) : null } : null;
}
// 이카운트 메뉴 목록 자료(GetNavigationSearchMenuAction) — 「__$KeyPack」 모양(짧은 이름 → 긴 이름 사전 + 본문)을 풀어 메뉴 경로를 찾는다
let menuRaw = "";
function unpackKeys(d) {
  if (!Array.isArray(d) || d[0] !== "__$KeyPack" || !d[1] || typeof d[1] !== "object") return d;
  const dict = d[1];
  const dec = (x) => Array.isArray(x) ? x.map(dec) : x && typeof x === "object" ? Object.fromEntries(Object.entries(x).map(([k, v]) => [dict[k] ?? k, dec(v)])) : typeof x === "string" && x.length <= 3 && x in dict ? dict[x] : x;
  return d.length > 3 ? d.slice(2).map(dec) : dec(d[2]);
}
// 메뉴 자료에서 이름이 label 인 메뉴의 경로(위 메뉴부터) — 예: ["재고 I", "출력물", "재고현황"]
function menuPathOf(label) {
  try {
    const j = JSON.parse(menuRaw); const root = unpackKeys(j && j.Data !== undefined ? j.Data : j);
    const nodes = new Map(); const walk = (o, d) => { if (!o || typeof o !== "object" || d > 8) return; if (!Array.isArray(o) && o.sid && (o.label || o.name)) nodes.set(o.sid, o); for (const v of Object.values(o)) walk(v, d + 1); };
    walk(root, 0);
    const hits = [...nodes.values()].filter((n) => String(n.label || n.name).trim() === label);
    const leaf = hits.find((n) => n.is_menu) || hits[0];
    if (!leaf) return { path: [], why: `메뉴 자료 ${nodes.size}개 중 「${label}」 없음` };
    const path = []; let cur = leaf;
    for (let k = 0; cur && k < 8; k++) { path.unshift(String(cur.label || cur.name).trim()); cur = cur.parent_sid ? nodes.get(cur.parent_sid) : null; }
    return { path, prg: leaf.prg_id || "", url: leaf.url || "", sid: leaf.sid };
  } catch (e) { return { path: [], why: `메뉴 자료를 풀지 못함: ${e.message}` }; }
}
const unb64 = (raw) => { if (/^[A-Za-z0-9+/=\s]{40,}$/.test(String(raw).slice(0, 200))) { try { const t = Buffer.from(raw, "base64").toString("utf8"); if (/^[\[{]/.test(t.trim())) return t; } catch {} } return raw; };
let browser = null, page = null;
const out = { mode: job.mode, from: job.from, to: job.to, ok: false, error: "", version: VERSION, ...(job.reqAtMs ? { reqAtMs: job.reqAtMs } : {}) };   // reqAtMs = 어느 요청을 맡은 것인지 (다른 요청의 결과로 적히지 않게)

const pack = () => { out.steps = steps; out.shots = shots; out.net = net; out.dialogs = dialogs; out.took = Math.round((Date.now() - t0) / 1000); return out; };
async function finish() {
  pack();
  try { if (browser) await browser.close(); } catch {}
  const r = CAN_AUTH ? await api("/api/ecount/websales/push", out) : { error: "인증키 없음" };
  say(out.ok ? "끝" : `실패: ${quiet(out.error)}`, "→ 회사 앱:", GH ? (r && r.saved ? "받음" : `못 받음 (${(r && r.error) || "응답 이상"})`) : JSON.stringify(r).slice(0, 300));
  process.exit(out.ok || (GH && r && r.saved) ? 0 : 1);   // GitHub 에서는 결과를 회사 앱에 넘겼으면 「실패」로 끝내지 않는다 — 실패할 때마다 GitHub 가 실패 메일을 보내서
}

// 화면 기록 — 글자·입력칸·단추 목록 (입력칸에 넣은 값은 기록하지 않는다)
async function snap(name, note = "", shot = true) {
  if (!page) return;
  try {
    const d = await page.evaluate(() => {
      const vis = (e) => { const r = e.getBoundingClientRect(); const s = getComputedStyle(e); return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none"; };
      const inputs = [...document.querySelectorAll("input, select, textarea")].filter(vis).slice(0, 40)
        .map((e) => ({ tag: e.tagName.toLowerCase(), type: e.type || "", id: e.id || "", name: e.name || "", ph: e.placeholder || "", title: e.title || "" }));
      const buttons = [...document.querySelectorAll("button, a, input[type=button], input[type=submit], [role=button]")].filter(vis)
        .map((e) => (e.innerText || e.value || e.title || e.id || "").trim().replace(/\s+/g, " ")).filter(Boolean).slice(0, 60);
      return { title: document.title, text: (document.body ? document.body.innerText : "").replace(/\n{2,}/g, "\n").slice(0, 4000), inputs, buttons };
    });
    steps.push({ name, url: page.url(), note, frames: page.frames().map((f) => f.url()).filter((u) => u && u !== "about:blank"), ...d });
    if (shot && shots.length < (job.mode === "items" ? 14 : 8)) shots.push({ name, data: (await page.screenshot({ type: "jpeg", quality: 45 })).toString("base64") });
  } catch (e) { steps.push({ name, note: `기록 실패: ${e.message}` }); }
}
const fail = async (msg) => { out.error = msg; await snap("실패한 화면", msg); await finish(); };

// 모든 프레임에서 첫 번째로 보이는 요소 찾기
async function findVisible(selectors) {
  for (const f of page.frames()) for (const sel of selectors) {
    try { const loc = f.locator(sel); const n = await loc.count(); for (let i = 0; i < n; i++) { const el = loc.nth(i); if (await el.isVisible()) return el; } } catch {}
  }
  return null;
}

// 붙잡은 목록 요청을 기간만 바꿔 다시 보낸다 — 화면 안에서 보내므로 로그인 상태(쿠키)를 그대로 쓴다. 읽기만.
// tweak: 기간을 바꾼 요청 본문을 한 번 더 고치는 함수 (작성일 조건 넣기 등) — 없으면 그대로
async function fetchRange(from, to, dm, tweak = null, keepRaw = false) {
  const raws = [];   // keepRaw: 이카운트가 준 줄 그대로 (rows 와 같은 순서)
  if (!dm) return { error: "화면에서 기본 조회 기간을 찾지 못했습니다" };
  const [, y1, m1, d1, y2, m2, d2] = dm;
  const fmts = (y, m, d) => [`${y}${m}${d}`, `${y}-${m}-${d}`, `${y}/${m}/${d}`];
  const [fy, fmo, fd] = from.split("-"), [ty, tmo, td] = to.split("-");
  let body = listReq.body, how = [];
  const swap = (olds, news) => { olds.forEach((o, i) => { if (body.includes(o)) { body = body.split(o).join(news[i]); how.push(`${o}→${news[i]}`); } }); };
  swap(fmts(y1, m1, d1), fmts(fy, fmo, fd));
  swap(fmts(y2, m2, d2), fmts(ty, tmo, td));
  if (!how.length) return { error: "요청 본문에서 기간 날짜를 찾지 못했습니다", how: "" };
  // 한 쪽에 많이 받기 — 쪽 크기처럼 보이는 값을 크게
  const sizeRe = /("(?:PAGE_?SIZE|PageSize|pageSize|ROW_?COUNT|RowCount|rowCount|PAGE_ROW_CNT|LIMIT_?CNT)"\s*:\s*)(\d+)/g;
  if (sizeRe.test(body)) { body = body.replace(sizeRe, (_, k) => `${k}1000`); how.push("쪽 크기 1000"); }
  if (tweak) { try { body = tweak(body); } catch (e) { return { error: `요청 본문을 고치지 못했습니다: ${e.message}`, how: how.join(", ") }; } }
  const pageRe = /("(?:PAGE_?CURRENT|PAGE_?NO|PageNo|pageNo|PAGE_?INDEX|PageIndex|pageIndex|CURRENT_?PAGE|CurrentPage)"\s*:\s*)(\d+)/;
  const rows = []; let total = null, outside = 0, keys = "";
  for (let pg = 1; pg <= 40; pg++) {
    const b = pageRe.test(body) ? body.replace(pageRe, (_, k) => `${k}${pg}`) : body;
    const txt = await page.evaluate(async ({ url, headers, b }) => { const r = await fetch(url, { method: "POST", headers, body: b, credentials: "include" }); return `${r.status}\n` + await r.text(); }, { url: listReq.url, headers: listReq.headers, b });
    const st = txt.slice(0, txt.indexOf("\n")); let raw = txt.slice(txt.indexOf("\n") + 1);
    if (/^[A-Za-z0-9+/=\s]{40,}$/.test(raw.slice(0, 200))) { try { raw = Buffer.from(raw, "base64").toString("utf8"); } catch {} }
    let j; try { j = JSON.parse(raw); } catch { return { error: `목록 응답을 읽지 못했습니다 (${st}): ${raw.slice(0, 200)}`, how: how.join(", ") }; }
    const D = j && j.Data; const list = (D && Array.isArray(D.Data)) ? D.Data : [];
    if (keepRaw && !(D && Array.isArray(D.Data))) return { error: `목록 응답에 전표 자료가 없습니다 (${st})`, how: how.join(", ") };   // 품목 읽기 — 「전표 0장」과 오류 응답을 헷갈리면 저장해 둔 품목이 지워진다
    if (D && D.TotalCount != null) total = Number(D.TotalCount);
    if (pg === 1 && list[0]) keys = Object.keys(list[0]).join(", ").slice(0, 600);
    for (const x of list) {
      const dn = String(x["SELL.IO_DATE_NO"] || x.IO_DATE_NO || "");
      const m = dn.match(/(\d{4})[\/.-](\d{2})[\/.-](\d{2})\s*-?\s*(\d*)/); if (!m) continue;
      const d = `${m[1]}-${m[2]}-${m[3]}`;
      if (d < from || d > to) { outside++; continue; }
      // w = 마지막 입력·수정 시각(이카운트 WDATE), v = 고친 횟수+1(VERSION_NO) — v 가 1 이면 w 가 곧 처음 입력한 시각
      if (keepRaw) raws.push(x);
      const wd = String(x.WDATE || "").replace("T", " ").slice(0, 16);
      rows.push({ d, no: m[4] || "", c: String(x["SELL.CUST_DES"] || x.CUST_DES || ""), name: String(x["SELL.PROD_DES"] || x.PROD_DES || "판매"), total: Number(x["SELL.TOT_AMT"] ?? x.TOT_AMT ?? 0) || 0, slip: true,
        ...(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(wd) ? { w: wd } : {}), ...(Number(x.VERSION_NO) > 0 ? { v: Number(x.VERSION_NO) } : {}) });
    }
    if (!list.length || !pageRe.test(body) || (total != null && rows.length + outside >= total)) break;
  }
  return { rows, total, outside, keys, how: how.join(", "), raws };
}

// 붙잡은 재고현황 요청을 쪽 크기만 크게(·재고 0 품목도 포함) 해 다시 보내 전부 받는다 — 화면 안에서, 읽기만.
// 다시 받기가 안 되면 화면이 처음 받은 목록으로(그게 전부일 때만). 결과는 서버의 재고 반영(buildStockItems)이 읽는 모양으로 바꿔 보낸다.
async function stockAll(c) {
  let body = c.body || ""; const how = [];
  const sizeRe = /("(?:PAGE_?SIZE|PageSize|pageSize|ROW_?COUNT|RowCount|rowCount|PAGE_ROW_CNT|LIMIT_?CNT)"\s*:\s*)(\d+)/g;
  const zeroRe = /("(?:ZERO_?FLAG|ZERO_?YN|ZERO_?QTY_?YN|ZERO_?QTY_?INCLUDE_?YN|ZERO_?CHK\w*|INCLUDE_?ZERO\w*)"\s*:\s*)"N"/gi;
  const pageRe = /("(?:PAGE_?CURRENT|PAGE_?NO|PageNo|pageNo|PAGE_?INDEX|PageIndex|pageIndex|CURRENT_?PAGE|CurrentPage)"\s*:\s*)(\d+)/;
  // 쪽 크기는 늘리기만 한다 — 실제 재고현황은 처음부터 5000 이라 1000 으로 줄이면 오히려 여러 쪽이 된다
  if (sizeRe.test(body)) { let up = false; body = body.replace(sizeRe, (m, k, v) => (Number(v) < 1000 ? ((up = true), `${k}1000`) : m)); if (up) how.push("쪽 크기 1000"); }
  // 기준일 = 이번 달 말일 (대표님 요청 2026-12-07) — 화면은 오늘 날짜로 부르므로 요청 본문의 오늘 날짜를 말일로 바꾼다
  const kst = new Date(Date.now() + 9 * 3600e3), td = kst.toISOString().slice(0, 10);
  const me = new Date(Date.UTC(kst.getUTCFullYear(), kst.getUTCMonth() + 1, 0)).toISOString().slice(0, 10);
  let base = td;
  if (td !== me) {
    const f3 = (d) => [d.replace(/-/g, ""), d, d.replace(/-/g, "/")];
    const [a, b] = [f3(td), f3(me)]; let hit = false;
    a.forEach((x, i) => { if (body.includes(x)) { body = body.split(x).join(b[i]); hit = true; } });
    if (hit) { base = me; body = body.replace(/("BASE_DATE_SELECT"\s*:\s*)"today"/, '$1""'); how.push(`기준일 ${td} → ${me}(월말)`); }   // 「오늘」 고름 표시도 풀어 직접 고른 날짜로 else how.push("기준일 칸을 못 찾아 화면 기본(오늘) 그대로");
  }
  if (zeroRe.test(body)) { body = body.replace(zeroRe, (_, k) => `${k}"Y"`); how.push("재고 0 품목 포함"); }
  let rows = [], total = null, replayErr = "";
  if (c.method === "POST" && body) {
    for (let pg = 1; pg <= 40; pg++) {
      const b = pageRe.test(body) ? body.replace(pageRe, (_, k) => `${k}${pg}`) : body;
      const txt = await page.evaluate(async ({ url, headers, b }) => { const r = await fetch(url, { method: "POST", headers, body: b, credentials: "include" }); return `${r.status}\n` + await r.text(); }, { url: c.url, headers: c.headers, b });
      const st = txt.slice(0, txt.indexOf("\n")); const raw = unb64(txt.slice(txt.indexOf("\n") + 1));
      let got = null; try { got = findRows(JSON.parse(raw)); } catch {}
      if (!got) { replayErr = `${pg}쪽 응답을 읽지 못함 (${st})`; break; }
      if (got.total != null) total = got.total;
      rows.push(...got.list);
      if (!got.list.length || !pageRe.test(body) || (total != null && rows.length >= total)) break;
    }
  } else replayErr = "다시 보낼 수 없는 요청";
  if (replayErr) { rows = c.list.slice(); total = c.total; base = td; how.push(`다시 받기 안 됨(${replayErr}) — 화면이 받은 목록 그대로(기준일 오늘)`); }
  const R = rows.map((o) => { const n = {}; for (const [k, v] of Object.entries(o || {})) { const kk = colOf(k); if (!(kk in n) || n[kk] === "" || n[kk] == null) n[kk] = v; } return n; });
  const first = R.find((x) => String(x.PROD_CD ?? "").trim()) || {};
  const keys = Object.keys(first).join(", ").slice(0, 600);
  if (total != null && rows.length < total) return { error: `이카운트는 ${total}줄이라는데 ${rows.length}줄만 받았습니다 — 반영하지 않았습니다`, keys, how: how.join(", ") };
  if (total == null && [10, 15, 20, 25, 30, 40, 50, 100, 200, 300, 500, 1000].includes(rows.length)) return { error: `받은 줄 수(${rows.length})가 한 쪽 크기와 같아 전부인지 알 수 없습니다 — 반영하지 않았습니다`, keys, how: how.join(", ") };
  const qtyKey = ["BAL_QTY", "STOCK_QTY", "INV_QTY", "QTY", "TOT_QTY", "BAL_QTY_SUM"].find((k) => k in first);
  if (!qtyKey) return { error: `재고 목록에서 수량 열을 찾지 못했습니다 — 열 이름: ${keys}`, keys, how: how.join(", ") };
  const num = (v) => Number(String(v ?? "").replace(/[,\s]/g, ""));
  const inv = [], whs = new Map();
  for (const x of R) {
    const code = String(x.PROD_CD ?? "").trim(); if (!code) continue;      // 합계 줄 등
    const qv = String(x[qtyKey] ?? "").trim(), q = num(qv); if (qv === "" || !Number.isFinite(q)) continue;
    const wh = String(x.WH_CD ?? x.WH_DES ?? "").trim();
    // 같은 품목이 여러 줄이면 창고가 서로 달라야 합친다 — 창고 구분이 없으면(소계 줄 등) 두 번 세게 되므로 반영하지 않는다
    const s = whs.get(code);
    if (s && (!wh || s.has(wh) || s.has(""))) return { error: `같은 품목이 창고 구분 없이 여러 줄 와서 합칠 수 없습니다 (품목코드 ${code}) — 반영하지 않았습니다`, keys, how: how.join(", ") };
    whs.set(code, (s || new Set()).add(wh));
    inv.push({ PROD_CD: code, BAL_QTY: q, PROD_DES: String(x.PROD_DES ?? x.PROD_NM ?? "").trim(), SIZE_DES: String(x.SIZE_DES ?? x.PROD_SIZE ?? x.SPEC ?? "").trim(), UNIT: String(x.UNIT ?? x.UNIT_DES ?? "").trim(), ...(wh ? { WH: wh } : {}) });
  }
  if (!inv.length) return { error: "재고 목록에 품목 줄이 없습니다 — 반영하지 않았습니다", keys, how: how.join(", ") };
  return { inv, rows: rows.length, total, qtyKey, keys, base, how: how.join(", ") };
}

try {
  if (!COM || !ID || !PW) { out.error = GH ? "GitHub 저장소 Secrets 에 이카운트 회사코드·아이디·비밀번호(ECOUNT_COM_CODE · ECOUNT_WEB_ID · ECOUNT_WEB_PW)가 없습니다" : "맥 키체인에 이카운트 회사코드·아이디·비밀번호가 없습니다 — 판매 로봇 설치를 다시 실행하세요"; await finish(); }
  if (!existsSync(CHROME)) { out.error = `Chrome 을 찾지 못했습니다: ${CHROME}`; await finish(); }
  const prof = join(DIR, "web-profile"); mkdirSync(prof, { recursive: true });
  const ctx = await chromium.launchPersistentContext(prof, { executablePath: CHROME, headless: true, viewport: { width: 1440, height: 900 }, locale: "ko-KR", timezoneId: "Asia/Seoul", acceptDownloads: true, args: ["--disable-blink-features=AutomationControlled", ...(GH ? ["--no-sandbox"] : [])] });
  browser = ctx;
  page = ctx.pages()[0] || await ctx.newPage();
  ctx.on("page", (p) => { steps.push({ name: "새 창 열림", url: p.url() }); });
  // 판매조회 목록 요청(GetListXFormSlipCommon)을 붙잡아 둔다 — 같은 요청을 기간만 바꿔 다시 보내려고
  page.on("request", (q) => { try { if (/GetZoneAction|SetDeviceKeyCookie|erp_login|second_auth/i.test(q.url())) loginStarted = Date.now(); } catch {} });
  page.on("request", (q) => {
    try { if (/GetListXFormSlipCommon/i.test(q.url()) && q.method() === "POST" && !listReq) {
      listReq = { url: q.url(), headers: cleanH(q.headers()), body: q.postData() || "" };
    } } catch {}
  });
  page.on("dialog", async (d) => { dialogs.push(`[${d.type()}] ${d.message()}`); try { await d.dismiss(); } catch {} });
  // 이카운트 화면이 주고받는 자료(JSON) 기록 — 판매조회 자료가 어떤 모양으로 오는지 보려고
  page.on("response", async (r) => {
    try {
      const rt = r.request().resourceType(); if (!["xhr", "fetch", "document"].includes(rt)) return;
      const u = r.url(); let host = ""; try { host = new URL(u).hostname; } catch {}
      if (!(/(^|\.)ecount\.com$/.test(host) || host === LOGIN_HOST) || /resource(v3)?\.ecount\.com/.test(host)) return;   // LOGIN_HOST: 시험(가짜 이카운트) 때
      // 메뉴 목록 자료는 기록 한도와 상관없이 붙잡는다 — 첫 화면에서 일찍 와서 기록이 80개로 찰 때 이미 지나가 버릴 수 있다(2026-12-07 실제로 80번째)
      if (/GetNavigationSearchMenuAction/i.test(u)) { try { const t = unb64(await r.text()); if (t.length > menuRaw.length) menuRaw = t; } catch {} }
      if (phase === 29) return;   // 품목을 한꺼번에 다시 받는 중 — 기록하지 않는다
      if (phase >= 20) {   // 품목 — 요청 본문까지 통째로 붙잡는다(기록에는 앞부분만)
        let bd = ""; try { bd = unb64(await r.text()); } catch {}
        const q = r.request(); if (cap.length < 300) cap.push({ url: u, method: q.method(), reqBody: q.postData() || "", headers: cleanH(q.headers()), rt, ct: r.headers()["content-type"] || "", status: r.status(), body: bd, phase });
        return;
      }
      if (net.length >= 80 && phase < 9) return;   // 기록은 80개까지 — 재고현황을 찾고 여는 동안(phase 9~)은 자료를 붙잡고 따로 더 남긴다
      const ct = r.headers()["content-type"] || "";
      let body = ""; if (/json|text\/plain|keypack/.test(ct) && rt !== "document") { body = await r.text(); }
      // 이카운트는 응답을 base64 로 감싸 보내는 경우가 많다 — 풀어서 기록
      if (/^[A-Za-z0-9+/=\s]{40,}$/.test(body.slice(0, 200))) { try { const t = Buffer.from(body, "base64").toString("utf8"); if (/^[\[{]/.test(t.trim())) body = t; } catch {} }
      if (/passwd|password|PWD/i.test(body)) body = "(비밀번호 관련 응답 — 기록 안 함)";
      // 재고현황 화면을 여는 중(phase 10~11)이면 품목코드 줄 목록이 든 응답을 붙잡는다 (가장 긴 것)
      if ((phase === 10 || phase === 11) && rt !== "document" && /^[\[{]/.test(body.trim())) {
        try { const got = findRows(JSON.parse(body)); if (got && got.list.length && (!stockCand || got.list.length > stockCand.list.length)) { const q = r.request();
          stockCand = { url: u, method: q.method(), headers: cleanH(q.headers()), body: q.postData() || "", list: got.list, total: got.total, keys: Object.keys(got.list[0] || {}).join(", ").slice(0, 400) }; } } catch {}
      }
      const key = (phase >= 4 && phase < 9 && /Sale|ESD|ESQ|Slip|Search|GetList/i.test(u)) || (phase >= 9 && /Inventory|Stock|Bal|GetList|ESZ|ESA|Prod|Menu|Search|ECERP/i.test(u)) || /second_auth/i.test(u);
      if (net.length < 80 || (phase >= 9 && net.length < 120)) net.push({ url: u, status: r.status(), type: `${rt} ${ct.split(";")[0]}`, body: body.slice(0, key ? 6000 : 500), key, phase });
    } catch {}
  });

  // ── 1. 로그인 ──
  // 정해 둔 시간만큼 쉬지 않고, 다음 화면에 필요한 것이 보이는 즉시 넘어간다 (예전엔 쉬는 시간만 1분 가까이 됐다)
  const until = async (fn, ms, step = 300) => { const t = Date.now(); for (;;) { let v = null; try { v = await fn(); } catch {} if (v) return v; if (Date.now() - t > ms) return null; await sleep(step); } };
  // 로그인이 끝났는지 — 주소가 로그인 화면(…/Login/, …/login/erp_login, …/erp_login_processor)을 벗어났는가
  const loggedIn = () => { try { const u = new URL(page.url()); return /^https?:$/.test(u.protocol) && !/login/i.test(u.pathname); } catch { return false; } };
  // ── 재고현황 읽기 (mode "stock", 또는 판매 반영 끝에 「재고도 같이」) ──
  // 이카운트 웹 「재고현황」을 열면 화면이 스스로 목록을 불러온다 — 그 응답 중 품목코드·수량 줄 목록을 붙잡아(stockCand) 전부 받는다.
  // 읽기만 한다. 반영 전 검사(품목 수·총 수량·기존 품목과 겹치는 정도)는 회사 앱 서버가 한 번 더 한다. afterLogin = 막 로그인해 첫 화면을 기다려야 함
  // 누르기 — 보통으로 눌러 보고(5초), 다른 것에 가려 안 눌리면 그 요소에 직접 누름 신호를 보낸다
  //   (2026-12-03 사무실 맥: 메뉴 목록의 「재고현황」이 보이는데 30초 동안 눌리지 않아 두 번 실패)
  const tap = async (loc) => {
    try { await loc.click({ timeout: 5000 }); return "보통"; } catch {}
    try { await loc.evaluate((e) => { e.scrollIntoView({ block: "center" }); e.click(); }); return "직접"; } catch {}
    try { await loc.click({ force: true, timeout: 3000 }); return "강제"; } catch {}
    return "";
  };
  const readStock = async (afterLogin) => {
    const t1 = Date.now();
    stockCand = null; phase = 9;
    const exact = (label) => async () => { for (const f of page.frames()) { try { const l = f.getByText(label, { exact: true }); const n = await l.count(); for (let i = 0; i < n; i++) if (await l.nth(i).isVisible()) return l.nth(i); } catch {} } return null; };
    // 「재고현황」 메뉴 찾기 — 첫 화면의 「My위젯선택」 목록(li ep-type=…)에도 같은 글자가 있는데, 그건 위젯 고르기라 눌러도 화면이 안 열린다
    //   (2026-12-03 맥 두 번 · 2026-12-07 GitHub 로봇 모두 그걸 눌러 실패). 위젯 쪽 글자는 건너뛴다.
    const findMenu = async () => { for (const f of page.frames()) { try {
      const l = f.locator("a, li, span, div, button, td, [role=option], [role=menuitem]").filter({ hasText: /^\s*재고현황\s*$/ }); const n = await l.count();
      for (let i = n - 1; i >= 0; i--) { const el = l.nth(i); if (!(await el.isVisible().catch(() => false))) continue;
        if (await el.evaluate((e) => !!(e.closest("[ep-type], .wrapper-widget-list, .widget-list-body"))).catch(() => true)) continue;
        return el; }
    } catch {} } return null; };
    // 「재고현황」 글자가 화면 어디에 어떤 모양으로 있는지 기록 (다음에 정확히 맞추려고 — 글자·위치만, 값은 없음)
    const recon = async (name) => { const out = [];
      for (const f of page.frames()) { try { out.push(...await f.evaluate(() => [...document.querySelectorAll("body *")].filter((e) => (e.textContent || "").trim() === "재고현황" && ![...e.children].some((c) => (c.textContent || "").trim() === "재고현황")).slice(0, 15).map((e) => {
        const r = e.getBoundingClientRect(); const chain = []; let p = e;
        for (let k = 0; p && k < 6; k++, p = p.parentElement) chain.push(`${p.tagName.toLowerCase()}${p.id ? "#" + p.id : ""}${typeof p.className === "string" && p.className.trim() ? "." + p.className.trim().split(/\s+/).slice(0, 3).join(".") : ""}${p.getAttribute("ep-type") ? `[ep-type=${p.getAttribute("ep-type")}]` : ""}${p.getAttribute("data-menu-id") || p.getAttribute("prg-id") ? `[${p.getAttribute("data-menu-id") || p.getAttribute("prg-id")}]` : ""}`);
        return `${r.width > 0 && r.height > 0 ? "보임" : "숨김"} ${chain.join(" < ")}`; }))); } catch {} }
      steps.push({ name, text: out.join("\n").slice(0, 3800) || "(「재고현황」 글자 없음)" }); };
    if (afterLogin) {
      const ready = async () => (await exact("판매조회")()) || (await findVisible(["#inputFavMSearch"]));
      let ok = await until(ready, HOME_WAIT, 400);
      if (!ok && loggedIn()) { await snap("S1 첫 화면 (1번째)", "메뉴가 안 보여 새로 고침", true); await page.reload({ waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {}); ok = await until(ready, HOME_WAIT, 400); }
    }
    let link = await until(findMenu, 1500, 300);
    let route = link ? "첫 화면" : "";
    await snap("S1 재고현황 찾기", link ? "" : "첫 화면에 (위젯 말고) 「재고현황」 메뉴가 없어 메뉴 검색으로", !link);
    // 1) 메뉴 검색에 「재고현황」을 친다 — 이카운트는 이때 메뉴 목록 자료(GetNavigationSearchMenuAction)를 내려받고 검색 목록(jQuery UI 자동완성)을 띄운다
    const search = !link ? await findVisible(["#inputFavMSearch", "input[placeholder*='메뉴']"]) : null;
    if (!link && search) {
      await search.click().catch(() => {}); await search.fill("").catch(() => {}); await search.type("재고현황", { delay: 120 });
      link = await until(findMenu, 8000, 300);
      if (!link) {   // 경로가 붙거나 글자가 쪼개진 항목 — 「재고현황」으로 끝나는 짧은 항목
        link = await until(async () => { for (const f of page.frames()) { try { const l = f.locator("li, a, [role=option], [role=menuitem]").filter({ hasText: /재고현황\s*$/ }); const n = await l.count();
          for (let i = n - 1; i >= 0; i--) { const el = l.nth(i); if (!(await el.isVisible().catch(() => false))) continue; const t = (await el.innerText().catch(() => "")).trim();
            if (t.length > 40 || /창고별|재고현황\s*\(/.test(t)) continue; if (await el.evaluate((e) => !!e.closest("[ep-type], .wrapper-widget-list, .widget-list-body")).catch(() => true)) continue; return el; } } catch {} } return null; }, 2000, 400);
      }
      await recon("S1 메뉴 검색 뒤 「재고현황」 글자들");
      await snap("S1 메뉴 검색 목록", link ? "" : "검색 목록에서 「재고현황」 메뉴를 못 찾음");
      if (link) route = "메뉴 검색";
    }
    // 2) 메뉴 자료의 경로대로 위 메뉴부터 차례로 누른다 — 예: 「재고 I」 → 「출력물」(접힌 묶음 펼치기) → 「재고현황」
    if (!link) {
      await page.keyboard.press("Escape").catch(() => {});
      if (!menuRaw) await until(() => menuRaw, 5000, 250);
      const mp = menuPathOf("재고현황");
      steps.push({ name: "S1 메뉴 자료 경로", note: `${mp.path.length ? `${mp.path.join(" › ")} (${mp.prg} ${mp.url})` : (mp.why || "경로 없음")} · 메뉴 자료 ${menuRaw.length}자` });
      if (mp.path.length >= 2) {
        const visibleExact = async (label) => { for (const f of page.frames()) { try { const l = f.getByText(label, { exact: true }); const n = await l.count(); for (let i = 0; i < n; i++) { const el = l.nth(i); if (!(await el.isVisible().catch(() => false))) continue; if (await el.evaluate((e) => !!e.closest("[ep-type], .wrapper-widget-list, .widget-list-body")).catch(() => true)) continue; return el; } } catch {} } return null; };
        for (const label of mp.path.slice(0, -1)) { const el = await until(() => visibleExact(label), 6000, 300); if (!el) { steps.push({ name: "S1 메뉴 경로", note: `「${label}」 메뉴가 안 보임` }); break; } await tap(el); await sleep(700); }
        link = await until(findMenu, 6000, 300);
        await recon("S1 메뉴 경로대로 연 뒤 「재고현황」 글자들");
        if (link) route = `메뉴 경로 (${mp.path.join(" › ")})`;
      }
    }
    // 3) 그래도 없으면 검색 칸에서 Enter — 이카운트는 검색 결과 첫 메뉴를 연다 (재고현황이 아니면 아래에서 목록을 못 찾아 실패로 끝남)
    if (!link && search) {
      await search.click().catch(() => {}); await search.fill("").catch(() => {}); await search.type("재고현황", { delay: 80 });
      phase = 10; await sleep(1200); await search.press("Enter").catch(() => {});
      await until(() => stockCand, 15000, 250);
      if (stockCand) route = "메뉴 검색 Enter";
    }
    if (!link && !stockCand) { await snap("S1 실패", "「재고현황」 메뉴를 찾지 못함"); return { error: "「재고현황」 메뉴를 찾지 못했습니다 — 첫 화면·메뉴 검색·위 메뉴 모두 (위젯 말고는) 없었습니다" }; }
    steps.push({ name: "S1 재고현황 가는 길", note: route });
    if (link) {
    await link.scrollIntoViewIfNeeded().catch(() => {});
    phase = 10;
    const how = await tap(link);
    if (!how) return { error: "「재고현황」 메뉴를 누르지 못했습니다 (화면 사진을 보고 맞춰야 함)" };
    if (how !== "보통") steps.push({ name: "S1 재고현황 누름", note: `보통 누르기가 안 돼 ${how} 누름` });
    await until(() => stockCand, 8000, 250);
    }
    if (!stockCand) {   // 스스로 안 불러오면 검색(F8)을 눌러 본다 (읽기만)
      await snap("S2 재고현황 화면 (검색 전)", "목록 자료가 안 와서 검색(F8)을 눌러 봄");
      phase = 11;
      const b = await findVisible(["button:has-text('검색(F8)')", "a:has-text('검색(F8)')", "button:has-text('검색')", "button:has-text('조회')"]);
      if (b) await b.click().catch(() => {}); else await page.keyboard.press("F8").catch(() => {});
      await until(() => stockCand, 20000, 250);
    }
    await sleep(800);   // 더 긴 목록이 뒤따라 오면 그걸 쓴다
    phase = 12;
    await snap("S2 재고현황 화면");
    if (!stockCand) return { error: "재고현황 화면에서 품목코드·수량이 든 목록 자료를 찾지 못했습니다 (주고받은 자료 기록을 보고 맞춰야 함)" };
    const r = await stockAll(stockCand);
    let path = ""; try { path = new URL(stockCand.url).pathname; } catch {}
    steps.push({ name: "S3 재고 자료", note: r.error || "", text: `${Math.round((Date.now() - t1) / 1000)}초 · 요청: ${path} (${stockCand.method})\n바꾼 곳: ${r.how || "-"}\n받은 줄: ${r.rows ?? "?"} · 품목 줄: ${r.inv ? r.inv.length : 0} · 이카운트 전체: ${r.total ?? "?"} · 수량 열: ${r.qtyKey || "?"}\n열 이름: ${r.keys || stockCand.keys}\n요청 본문: ${String(stockCand.body).slice(0, 1500)}` });
    if (r.error) return { error: r.error };
    return { stock: { inv: r.inv, total: r.total, qtyKey: r.qtyKey, keys: r.keys, how: r.how, base: r.base } };
  };
  await page.goto(LOGIN_URL, { waitUntil: "domcontentloaded", timeout: 45000 });
  await until(async () => loggedIn() || (await findVisible(["input[type=password]"])), 15000);
  await snap("1 로그인 화면");
  const pw = await findVisible(["input[type=password]"]);
  if (pw) {
    const com = await findVisible(["#com_code", "input[name=com_code]", "input[name=COM_CODE]", "input[placeholder*='회사코드']", "input[title*='회사코드']"]);
    const id = await findVisible(["#id", "input[name=id]", "input[name=USER_ID]", "input[placeholder*='아이디']", "input[placeholder*='ID']", "input[title*='아이디']"]);
    if (!com || !id) await fail("로그인 화면에서 회사코드·아이디 칸을 찾지 못했습니다 (화면 사진을 보고 맞춰야 함)");
    // 로그인 화면이 다 준비되기 전에 누르면 아무 일도 안 일어난다(2026-12-07 16:36·16:37 GitHub, 2026-12-08 11:37 맥 — 누른 뒤 오간 자료가 없음)
    // 다 조용해질 때까지 10초씩 기다리지 않는다 — 2.5초만 보고 누르고, 안 먹었으면(로그인 요청이 안 나감) 곧바로 다시 누른다
    await page.waitForLoadState("networkidle", { timeout: 2500 }).catch(() => {});
    const pressLogin = async (how) => {
      const c2 = (await findVisible(["#com_code", "input[name=com_code]", "input[name=COM_CODE]", "input[placeholder*='회사코드']", "input[title*='회사코드']"])) || com;
      const i2 = (await findVisible(["#id", "input[name=id]", "input[name=USER_ID]", "input[placeholder*='아이디']", "input[placeholder*='ID']", "input[title*='아이디']"])) || id;
      const p2 = (await findVisible(["input[type=password]"])) || pw;
      await c2.fill(COM); await i2.fill(ID); await p2.fill(PW);
      const btn = await findVisible(["#save", "button:has-text('로그인')", "input[type=submit]", "a:has-text('로그인')", "[role=button]:has-text('로그인')"]);
      if (how === "enter" || !btn) await p2.press("Enter"); else await btn.click();
    };
    await pressLogin("click");
    // 로그인 결과를 기다린다 — 비밀번호 칸이 사라지면 성공, 「추가 보안 인증」 창이 뜨면 새 기기·새 위치 확인 (늦게 뜨기도 해서 20초까지 본다)
    const bodyText = async () => { let t = ""; for (const f of page.frames()) { try { t += "\n" + (await f.evaluate(() => (document.body ? document.body.innerText : ""))); } catch {} } return t; };
    // ※ 「비밀번호 칸이 안 보인다」를 성공으로 보면 안 된다 — 로그인을 누르면 이카운트가 다른 주소의 로그인 화면으로 한 번 옮겨 가는데,
    //   그 사이 잠깐 칸이 없다(2026-11-19 이걸 성공으로 잘못 보고 세 번 실패). 주소가 로그인 화면을 벗어났는지로 판단한다.
    let extra = false, inside = 0;
    let retried = 0;
    // 「비밀번호 정기 변경 및 관련정보 알림」(3개월마다 바꾸라는 안내) 창 — 「다음에변경」을 눌러 넘긴다. 비밀번호는 절대 바꾸지 않는다.
    //   (2026-12-16 12:41·12:42 GitHub: 로그인 뒤 이 창이 떠서 로그인 화면에 머물러 실패)
    let pwLater = 0;
    const skipPwNotice = async (txt) => {
      if (pwLater >= 3 || !/비밀번호\s*정기\s*변경/.test(txt == null ? await bodyText() : txt)) return false;
      const b = await findVisible(["button:has-text('다음에변경')", "a:has-text('다음에변경')", "[role=button]:has-text('다음에변경')", "button:has-text('다음에 변경')", "a:has-text('다음에 변경')", "[role=button]:has-text('다음에 변경')"]);
      if (!b) return false;
      pwLater++;
      await b.click().catch(() => {});
      steps.push({ name: "2 비밀번호 변경 알림 넘김", note: `「다음에변경」 누름 (${pwLater}번째) — 비밀번호는 그대로` });
      return true;
    };
    // 이카운트 「접속국가설정」이 이 로봇의 나라(GitHub = 미국)를 막은 경우 — 다시 눌러도 소용없으니 바로 멈추고 이유를 정확히 알린다
    //   (2026-12-22 22:52부터 GitHub 네 번: 「접속국가설정으로 인해 로그인할 수 없습니다」 창이 떴는데 못 알아보고 50초 기다린 뒤 「로그인이 안 됐습니다」로만 알림)
    let notice = "";
    for (let i = 0; i < 90 && inside < 2; i++) {
      await sleep(400);
      const txt = await bodyText();
      if (/접속\s*국가\s*설정/.test(txt) && !loggedIn()) {
        out.block = "country"; await snap("2 로그인 뒤", "접속국가설정에 막힘");
        await fail(GH ? "이카운트 「접속국가설정」이 해외 접속을 막아서, 미국에 있는 문자 인증 로봇이 로그인하지 못했습니다 (비밀번호·문자 문제 아님)" : "이카운트 「접속국가설정」이 이 맥의 접속 위치를 막아서 로그인하지 못했습니다 (비밀번호·문자 문제 아님)");
      }
      notice = (txt.match(/[^\n]*(?:할 수 없습니다|일치하지 않습니다|초과하였습니다|잠[겼김]|차단)[^\n]*/) || [""])[0].trim().slice(0, 150);   // 그 밖의 거절 안내 문구
      if (/추가\s*보안\s*인증|2단계\s*인증/.test(txt)) { extra = true; break; }
      if (await skipPwNotice(txt)) { inside = 0; continue; }
      inside = loggedIn() ? inside + 1 : 0;
      // 3초·8초·18초가 지나도 로그인이 시작조차 안 됐으면(누른 게 안 먹음) 다시 넣고 다시 누른다 — 처음엔 Enter, 그다음 단추
      if (!loginStarted && !loggedIn() && (i === 7 || i === 18 || i === 45) && retried < 3) { retried++; steps.push({ name: "2 로그인 다시 누름", note: `${retried}번째 — 누른 뒤 ${Math.round((i + 1) * 0.4)}초 동안 로그인이 시작되지 않음` }); await pressLogin(retried === 1 ? "enter" : "click").catch(() => {}); }
    }
    await snap("2 로그인 뒤", dialogs.length ? `확인창: ${dialogs.join(" / ")}` : "");
    // 「추가 보안 인증」(처음 보는 기기·위치) — 문자(SMS) 인증을 골라 놓고, 대표님이 회사 앱에 인증번호를 넣어 주면 이어서 진행한다.
    // 인증번호는 대표님만 받는다 — 로봇은 넣어 준 번호를 그대로 한 번 입력할 뿐이고, 기록에 남기지 않는다.
    if (extra) {
      // 인증 수단 목록은 늦게 채워진다 — 「모바일 기기등록」이 먼저 보이고 문자·메일은 서버에서 받아 온 뒤에 붙는다(2026-11-20 이걸 기다리지 않아 실패).
      // 그래서 「SMS」 칸이 보일 때까지 기다린다(최대 30초).
      const smsLoc = () => page.locator(".auth-method").filter({ hasText: /SMS|문자|휴대폰/ }).first();
      const smsAt = Date.now();
      await until(async () => (await smsLoc().count()) > 0 && (await smsLoc().isVisible().catch(() => false)), 30000, 300);
      steps.push({ name: "2-0 인증 수단 기다림", note: `${Math.round((Date.now() - smsAt) / 100) / 10}초` });
      await snap("2-1 추가 보안 인증", "", true);
      // 점검(authcheck) — 인증 창까지 오는지만 보고 멈춘다. 문자를 보내지 않는다.
      if (job.mode === "authcheck") {
        const okSms = (await smsLoc().count()) > 0;
        out.ok = okSms; out.error = okSms ? "" : `점검: 인증 창에 문자(SMS) 인증이 안 보입니다 — 보이는 방식: ${(await page.locator(".auth-method").allInnerTexts().catch(() => [])).map((x) => x.replace(/\s+/g, " ").trim()).join(" / ") || "없음"}`;
        steps.push({ name: "점검 끝", note: okSms ? "인증 창·문자(SMS) 칸까지 정상 — 문자는 보내지 않고 멈춤" : out.error }); await finish();
      }
      // 인증 화면 구조 기록 — 인증번호 칸(또는 「인증」 글자)을 감싼 상자를 찾아 적어 둔다 (넣은 값은 빼고)
      const struct = async (name) => { try { const html = await page.evaluate(() => {
        const ins = [...document.querySelectorAll("input")].filter((e) => e.id !== "com_code" && e.id !== "id" && !["checkbox", "radio", "hidden", "password"].includes(e.type) && e.getBoundingClientRect().width > 0);
        let e = ins[0] || [...document.querySelectorAll(".wrapper-page-inform")].pop() || null;
        for (let k = 0; e && k < 7 && e.parentElement && !/인증/.test(e.innerText || ""); k++) e = e.parentElement;
        for (let k = 0; e && k < 2 && e.parentElement && (e.parentElement.innerText || "").length < 600; k++) e = e.parentElement;
        if (!e) return "";
        const c = e.cloneNode(true); c.querySelectorAll("script,style,svg,path").forEach((x) => x.remove());
        return c.outerHTML.replace(/\s+/g, " ").replace(/ (style|value|data-[\w-]+|aria-[\w-]+)="[^"]*"/g, "").slice(0, 3900); }); steps.push({ name, text: html }); } catch (e) { steps.push({ name, note: `읽기 실패: ${e.message}` }); } };
      const hint = ((await bodyText()).match(/01\d\*{2,}\d{2,4}/) || [""])[0];
      const sms = smsLoc();
      if (!(await sms.count())) {
        const shown = await page.locator(".auth-method").allInnerTexts().catch(() => []);
        await struct("2-3 추가 보안 인증 화면 구조");
        out.error = `이카운트 인증 창에 문자(SMS) 인증이 30초가 지나도 안 보입니다 — 보이는 방식: ${shown.map((x) => x.replace(/\s+/g, " ").trim()).filter(Boolean).join(" / ") || "없음"}`;
        await finish();
      }
      // 인증번호 칸 — 이카운트는 숫자 한 칸씩 6칸(이름 없는 글자 칸)을 띄운다. 로그인 칸(회사코드·아이디)은 뺀다.
      const codeInputs = async () => { const loc = page.locator("input"); const list = []; const n = await loc.count();
        for (let k = 0; k < n; k++) { const el = loc.nth(k); try { const a = await el.evaluate((e) => ({ id: e.id, type: e.type })); if (a.id === "com_code" || a.id === "id" || ["checkbox", "radio", "hidden", "password"].includes(a.type)) continue; if (await el.isVisible()) list.push(el); } catch {} }
        return list; };
      await sms.click();
      await until(async () => (await codeInputs()).length > 0, 12000);
      await snap("2-4 문자 인증 고른 뒤");
      if (!(await codeInputs()).length) { await struct("2-5 문자 인증 화면 구조"); out.error = "문자 인증을 골랐지만 인증번호 넣는 칸을 찾지 못했습니다 (화면 구조 기록을 보고 맞춰야 함)"; await finish(); }
      let passed = false, why = "";
      for (let attempt = 0; attempt < 2 && !passed; attempt++) {
        const need = await api("/api/ecount/websales/auth", { hint, error: attempt ? "인증번호가 맞지 않았어요 — 다시 넣어 주세요" : "" });
        if (need && need.cancelled) { why = "요청이 취소됐습니다"; break; }
        say("문자 인증번호를 기다리는 중");
        let code = "";
        // 이카운트 번호는 5분만 유효하다 — 4분 40초까지만 기다린다. GitHub 는 12분이면 끊기므로 시작 뒤 9분도 넘기지 않는다 (AUTH_POLLS 는 시험용 횟수)
        const stop = Math.min(Date.now() + 280e3, GH ? t0 + 540e3 : Infinity);
        for (let k = 0; (AUTH_POLLS ? k < AUTH_POLLS : Date.now() < stop) && !code && !why; k++) { await sleep(800); const r = await api("/api/ecount/websales/auth"); if (r && r.code) code = String(r.code); else if (r && r.cancelled) why = "요청이 취소됐습니다"; }   // 이카운트 유효시간 5분 — 4분 30초까지 기다린다
        if (why) break;
        if (!code) { why = "시간 안에 인증번호가 들어오지 않았습니다"; break; }
        const ins = await codeInputs();
        if (!ins.length) { why = "인증번호 칸이 사라졌습니다"; break; }
        if (ins.length >= code.length && ins.length > 1) {          // 한 칸에 한 숫자
          for (let k = 0; k < code.length; k++) { await ins[k].click().catch(() => {}); await ins[k].fill("").catch(() => {}); await page.keyboard.type(code[k], { delay: 40 }); await sleep(60); }
        } else { await ins[0].click().catch(() => {}); await ins[0].fill("").catch(() => {}); await page.keyboard.type(code, { delay: 90 }); }
        code = "";
        await sleep(300);
        const okBtn = (await findVisible(["button:has-text('인증번호확인')", "a:has-text('인증번호확인')", "[role=button]:has-text('인증번호확인')", "button:has-text('인증번호 확인')", "a:has-text('인증번호 확인')"]))
          || (await findVisible(["button:has-text('인증 완료')", "button:has-text('확인')"]));
        if (okBtn) await okBtn.click().catch(() => {}); else await page.keyboard.press("Enter");
        for (let k = 0, ok2 = 0; k < 50; k++) { await sleep(400); if (!loggedIn() && await skipPwNotice()) { k = Math.min(k, 30); continue; } ok2 = loggedIn() ? ok2 + 1 : 0; if (ok2 >= 2) { passed = true; break; } }
        await snap(`2-8 인증번호 넣은 뒤 (${attempt + 1}번째)`, "", !passed);
        if (!passed) await struct("2-9 인증번호 넣은 뒤 화면 구조");
      }
      if (!passed) { out.error = `문자 인증을 마치지 못했습니다 — ${why || "인증번호를 넣었지만 로그인으로 넘어가지 않았습니다"}`; await finish(); }
      say("문자 인증 통과");
    }
    // 마지막으로 한 번 더 — 알림 창이 늦게 떠서 위에서 못 넘긴 경우
    if (!loggedIn() && await skipPwNotice()) { for (let k = 0, ok3 = 0; k < 40 && ok3 < 2; k++) { await sleep(400); ok3 = loggedIn() ? ok3 + 1 : 0; } }
    if (!loggedIn()) await fail(`로그인이 안 됐습니다${dialogs.length ? ` — ${dialogs.join(" / ")}` : notice ? ` — 이카운트 안내: ${notice}` : " — 화면 사진의 안내 문구를 확인해 주세요"}`);
  } else await snap("2 이미 로그인돼 있음", "", false);

  // ── 품목 정찰 (mode "itemprobe") — 전표 한 장을 열 때와 「판매현황」을 조회할 때 품목 줄이 어떤 모양으로 오는지 기록만 한다 (읽기만, 저장·수정 단추는 누르지 않는다) ──
  const capNote = (name, from) => {
    const list = cap.slice(from).filter((x) => !/\.(js|css|png|gif|svg|woff2?)(\?|$)/i.test(x.url));
    const short = (u) => { try { return new URL(u).pathname; } catch { return u.slice(0, 120); } };
    steps.push({ name: `${name} 주고받은 목록`, text: list.map((x) => `${x.phase} ${x.method} ${x.status} ${short(x.url)} [${x.rt}] 요청 ${x.reqBody.length}자 · 응답 ${x.body.length}자${/PROD_DES|품목명/.test(x.body) ? " ★품목" : ""}${/"[\w.]*QTY"/.test(x.body) ? " ★수량" : ""}`).join("\n").slice(0, 3900) });
    const hot = list.filter((x) => /PROD_CD|PROD_DES|품목명/.test(x.body) && /QTY|수량/.test(x.body)).sort((a, b) => b.body.length - a.body.length).slice(0, 3);
    hot.forEach((x, i) => {
      const at = Math.max(0, x.body.search(/PROD_CD|PROD_DES|품목명/) - 700);
      steps.push({ name: `${name} 품목 자료 ${i + 1} 요청`, url: x.url, text: `머리글: ${JSON.stringify(x.headers).slice(0, 500)}\n본문: ${x.reqBody.slice(0, 3300)}` });
      steps.push({ name: `${name} 품목 자료 ${i + 1} 응답`, url: x.url, note: `${x.ct} · ${x.body.length}자 · ${at}번째부터`, text: x.body.slice(at, at + 3900) });
    });
  };
  const labelAt = (label) => async () => { for (const f of page.frames()) { try { const l = f.getByText(label, { exact: true }); const n = await l.count(); for (let i = n - 1; i >= 0; i--) { const el = l.nth(i); if (!(await el.isVisible().catch(() => false))) continue; if (await el.evaluate((e) => !!e.closest("[ep-type], .wrapper-widget-list, .widget-list-body")).catch(() => true)) continue; return el; } } catch {} } return null; };
  // 메뉴 열기 — 보이는 글자 → 메뉴 검색 → 메뉴 자료의 경로대로 위에서부터
  const openMenu = async (label) => {
    let link = await until(labelAt(label), 600, 200), route = link ? "첫 화면" : "";
    // 메뉴 자료를 이미 받아 뒀으면 경로대로 바로 연다 — 메뉴 검색부터 해 보면 10초 넘게 헛걸음한다(2026-12-23 실제: 품목 화면 여는 데 55초)
    const byPath = async () => {
      const mp = menuPathOf(label); if (!mp.path.length) return `메뉴 경로 ${mp.why}`;
      for (const x of mp.path.slice(0, -1)) { const el = await until(labelAt(x), 6000, 200); if (!el) break; await tap(el); await sleep(250); }
      link = await until(labelAt(label), 6000, 200);
      return `메뉴 경로 ${mp.path.join(" › ")}`;
    };
    if (!link && menuRaw) route = await byPath();
    if (!link) {
      const search = await findVisible(["#inputFavMSearch", "input[placeholder*='메뉴']"]);
      if (search) { await search.click().catch(() => {}); await search.fill("").catch(() => {}); await search.type(label, { delay: 120 }); link = await until(labelAt(label), 8000, 300); if (link) route = "메뉴 검색"; }
    }
    if (!link) {
      await page.keyboard.press("Escape").catch(() => {});
      if (!menuRaw) await until(() => menuRaw, 5000, 250);
      route = await byPath();
    }
    const how = link ? await tap(link) : "";
    return { ok: !!how, route: `${route} · ${how || "못 누름"}` };
  };
  // ── 전표별 품목 읽기 (mode "items") — 판매조회 전표 목록(list)을 받은 뒤, 각 전표에 나간 품목 줄을 읽는다. 읽기만 한다 ──
  // 길 ① 「판매현황 › 라인별」 한 번 조회로 기간 전체의 품목 줄 (빠름)
  // 길 ② ①로 안 맞은 전표는 — 전표 두 장을 열어 본 요청에서 「어디가 전표마다 바뀌는지」를 찾아, 나머지 전표도 같은 조회 요청으로 받는다
  // 품목 줄 합계가 판매조회의 전표 금액과 1원까지 같은 전표만 쓴다 — 자료를 잘못 읽으면 저장되지 않는다.
  const nextDay = (d) => new Date(Date.parse(d) + 864e5).toISOString().slice(0, 10), midDay = (a, z) => new Date(Date.parse(a) + Math.floor((Date.parse(z) - Date.parse(a)) / 864e5 / 2) * 864e5).toISOString().slice(0, 10);
  // from~to 를 n달씩 — 끝은 늘 달의 마지막 날
  const spans = (from, to, n) => { const P = []; for (let a = from; a <= to;) { const e = new Date(Date.UTC(Number(a.slice(0, 4)), Number(a.slice(5, 7)) - 1 + n, 0)).toISOString().slice(0, 10), z = e < to ? e : to; P.push([a, z]); a = nextDay(z); } return P; };
  const itemKey = (k) => String(k).split(/[$.]/).pop().toLowerCase();
  // 「__$KeyPack」 풀기 — 짧은 열 이름만 되돌린다. 값은 그대로 둔다(규격 「95」 같은 값이 열 이름으로 바뀌면 안 된다)
  const unpackDeep = (o, d = 0) => {
    if (!o || typeof o !== "object" || d > 40) return o;
    if (Array.isArray(o)) {
      if (o[0] === "__$KeyPack" && o[1] && typeof o[1] === "object") { const D = o[1]; const dec = (x) => Array.isArray(x) ? x.map(dec) : x && typeof x === "object" ? Object.fromEntries(Object.entries(x).map(([k, v]) => [D[k] ?? k, dec(v)])) : x; const r = o.slice(2).map(dec); return unpackDeep(r.length > 1 ? r : r[0], d + 1); }
      return o.map((x) => unpackDeep(x, d + 1));
    }
    return Object.fromEntries(Object.entries(o).map(([k, v]) => [k, unpackDeep(v, d + 1)]));
  };
  // 판매현황 응답은 숫자를 「∬N:42000.0000000000∬」 모양으로 감싸 보낸다(2026-12-22 실제 응답)
  const numOf = (v) => { const x = Number(String(v ?? "").replace(/∬(?:[A-Z]:)?|[,\s원]/g, "")); return Number.isFinite(x) ? x : 0; };
  // 한 줄을 납작하게 — 「품목」 칸이 {code, name} 묶음으로 오기도 한다
  const flatRow = (o) => { const n = {}; for (const [k, v] of Object.entries(o)) { const kk = itemKey(k); const put = (a, b) => { if (b != null && b !== "" && (n[a] == null || n[a] === "")) n[a] = b; };
    if (v && typeof v === "object" && !Array.isArray(v)) { if ("value" in v && (v.value == null || typeof v.value !== "object")) put(kk, v.value); const q = v.value && typeof v.value === "object" ? v.value : v; put(`${kk}_cd`, q.code ?? q.cd); put(`${kk}_nm`, q.name ?? q.nm); if (q.dt || q.date) put(kk, `${q.dt || q.date} -${q.no ?? ""}`); } else put(kk, v); } return n; };
  const pickOf = (n, ks) => { for (const k of ks) if (n[k] != null && n[k] !== "") return n[k]; return ""; };
  const isItemRow = (o) => { if (!o || typeof o !== "object" || Array.isArray(o)) return false; const ks = Object.keys(o).map(itemKey); return ks.some((k) => /^(prod|prod_cd|prod_nm|prod_des|prod_spec_nm)$/.test(k)) && ks.some((k) => /^(qty|io_qty|sale_qty)$/.test(k)); };
  const slipAt = (s) => { const m = String(s || "").match(/(20\d{2})[\/.-]?(\d{2})[\/.-]?(\d{2})(?:\D+(\d+))?/); return m ? { d: `${m[1]}-${m[2]}-${m[3]}`, no: String(Number(m[4] || 0) || "") } : null; };
  const toItem = (o) => {
    const n = flatRow(o);
    const at = slipAt(pickOf(n, ["data_dt_no", "trx_dt_no", "io_date_no", "date_no"])) || {}, dt = slipAt(pickOf(n, ["data_dt", "trx_dt", "io_date"])) || {};
    const supply = numOf(pickOf(n, ["supply_amt"])), vat = numOf(pickOf(n, ["vat_amt"])), tot = pickOf(n, ["amt", "tot_amt", "total_amt", "sum_amt"]);
    return { d: at.d || dt.d || "", no: at.no || String(Number(pickOf(n, ["data_no", "trx_no", "io_no"])) || ""), c: String(pickOf(n, ["cust_nm", "cust_des"])),
      code: String(pickOf(n, ["prod_cd"])), name: String(pickOf(n, ["prod_nm", "prod_des", "prod_spec_nm"])), spec: String(pickOf(n, ["spec_nm_qty", "spec_nm_prod", "spec_nm", "size_des", "spec"])),
      qty: numOf(pickOf(n, ["qty", "io_qty", "sale_qty"])), price: numOf(pickOf(n, ["apply_price_amt", "price_amt", "price", "price_excl_vat", "price_vat_excluded"])), supply, vat, total: tot !== "" ? numOf(tot) : supply + vat };
  };
  // 응답 안의 품목 줄 묶음들 (여러 개면 다 — 어느 게 맞는지는 전표 금액으로 가린다)
  const itemLists = (body) => {
    let j; try { j = JSON.parse(body); } catch { return []; }
    const outs = [], seen = new Set();
    const walk = (o, d) => {
      if (typeof o === "string" && d < 30 && o.length > 200 && /^[\[{]/.test(o)) { try { o = unpackDeep(JSON.parse(o)); } catch { return; } }
      if (!o || typeof o !== "object" || d > 30 || seen.has(o)) return; seen.add(o);
      const vals = Array.isArray(o) ? o : Object.values(o), hit = vals.filter(isItemRow);
      if (hit.length && hit.length >= vals.filter((v) => v && typeof v === "object").length / 2) { const L = hit.map(toItem).filter((x) => (x.name || x.code) && (x.qty || x.total || x.supply || (x.d && x.no))); if (L.length) outs.push(L); return; }
      for (const v of vals) walk(v, d + 1);
    };
    walk(unpackDeep(j), 0);
    return outs;
  };
  // 화면 표에서 품목 줄 읽기 — 머리글 글자로 열을 찾는다
  const domItems = async () => {
    let best = [];
    for (const f of page.frames()) { try {
      const tables = await f.evaluate(() => [...document.querySelectorAll("table")].map((t) => [...t.rows].map((r) => [...r.cells].map((c) => (c.innerText || "").replace(/\s+/g, " ").trim()))).filter((t) => t.length));
      let head = null;
      for (const t of tables) {
        const hi = t.findIndex((r) => r.some((c) => /^품목/.test(c)) && r.some((c) => /^수량/.test(c)));
        if (hi >= 0) { const H = t[hi], ix = (re) => H.findIndex((c) => re.test(c)); head = { n: H.length, d: ix(/^일자/), c: ix(/^거래처명?$/), code: ix(/^품목(코드)?$/), name: ix(/^품목명/), spec: ix(/^규격/), qty: ix(/^수량/), price: ix(/^단가/), supply: ix(/^공급가액/), vat: ix(/^부가세/), total: ix(/^(합계|금액합계|총액)/) }; }
        if (!head || head.d < 0) continue;
        const L = [], g = (r, i) => (i >= 0 ? r[i] || "" : "");
        for (const r of t.slice(hi >= 0 ? hi + 1 : 0)) {
          if (r.length !== head.n) continue; const at = slipAt(g(r, head.d)); if (!at || !at.no) continue;
          const supply = numOf(g(r, head.supply)), vat = numOf(g(r, head.vat)), name = g(r, head.name) || g(r, head.code);
          if (name) L.push({ ...at, c: g(r, head.c), code: head.name >= 0 ? g(r, head.code) : "", name, spec: g(r, head.spec), qty: numOf(g(r, head.qty)), price: numOf(g(r, head.price)), supply, vat, total: supply || vat ? supply + vat : numOf(g(r, head.total)) });
        }
        if (L.length > best.length) best = L;
      }
    } catch {} }
    return best;
  };
  const within = (pr, ms, why) => { let t; return Promise.race([pr, new Promise((_, no) => { t = setTimeout(() => no(new Error(why)), Math.max(0, ms)); })]).finally(() => clearTimeout(t)); };
  const inPage = (c, b, ms = 25000) => within(page.evaluate(async ({ url, method, headers, b, ms }) => { const r = await fetch(url, { method, headers, body: method === "GET" ? undefined : b, credentials: "include", signal: AbortSignal.timeout(ms) }); return await r.text(); }, { url: c.url, method: c.method, headers: c.headers, b, ms }), ms + 3000, "응답이 늦어 건너뜀").then(unb64);
  // 응답이 「어느 전표의 것」인지 — 같은 묶음에 든 날짜+번호를 모두 모은다 ("2026-12-22|7")
  const slipIds = (body) => { const S = new Set(); let j; try { j = JSON.parse(body); } catch { return S; }
    const walk = (o, d) => { if (typeof o === "string" && d < 30 && o.length > 200 && /^[\[{]/.test(o)) { try { o = unpackDeep(JSON.parse(o)); } catch { return; } } if (!o || typeof o !== "object" || d > 30) return;
      if (!Array.isArray(o)) { const r = toItem(o); if (r.d && r.no) S.add(`${r.d}|${r.no}`); } for (const v of Object.values(o)) if (v && (typeof v === "object" || typeof v === "string")) walk(v, d + 1); };
    walk(unpackDeep(j), 0); return S; };
  // from~to 의 전표(slips)에 나간 품목 줄. sampleSlips() = 판매조회 화면이 기본으로 보여 주는 기간의 전표 목록(요청 기간이 지난달이어도 화면에는 최근 전표가 보인다)
  const readItems = async (from, to, slips, deadline, sampleSlips = null) => {   // sampleSlips 가 없으면 ②(전표 열기)는 하지 않는다
    const T1 = Date.now(), how = [], got = new Map(), key = (d, no) => `${d}|${Number(no) || no}`;
    const want = new Map(slips.map((s) => [key(s.d, s.no), s]));
    // 전표마다 합이 맞는 것만 채택
    const take = (rows, via) => {
      const by = new Map(); for (const r of rows) { const k = key(r.d, r.no); if (want.has(k) && !got.has(k)) (by.get(k) || by.set(k, []).get(k)).push(r); }
      // 0원 전표는 금액을 못 읽은 줄도 「합계 0」으로 맞아 보인다 — 같은 자료에서 금액 있는 전표가 하나라도 맞았을 때만 믿는다
      let n = 0; for (const zero of [false, true]) for (const [k, L] of by) { const s = want.get(k); if (!s.total !== zero || (zero && !n)) continue; if (Math.round(L.reduce((t, x) => t + x.total, 0) - s.total) === 0) { got.set(k, L); n++; } }
      how.push(`${via}: ${rows.length}줄 · 전표 ${by.size}장 중 합계 맞음 ${n}`); return n;
    };
    const left = () => slips.filter((s) => !got.has(key(s.d, s.no)));
    // 저장·삭제로 보이는 요청은 보내지 않는다 — 전표를 여는 화면이 「판매입력(수정)」이라 만일을 막아 둔다
    const blocked = [];
    const guard = (route) => { const q = route.request(); let p = ""; try { p = new URL(q.url()).pathname; } catch {} if (q.method() !== "GET" && /(save|insert|delete|remove|update|modify|create|confirm|copy|send)[^/]*$/i.test(p)) { blocked.push(p); return route.abort(); } return route.continue(); };
    await browser.route("**/*", guard);   // 새 창까지 모두 · 브라우저를 닫을 때까지 풀지 않는다
    let over = false; const T = (ms) => (over ? 0 : Math.max(0, Math.min(ms, deadline - Date.now())));   // 기다림은 남은 시간까지만
    const work = async () => {
      // ① 판매현황 라인별
      if (T(1e9) > 75000) try {
        phase = 20;
        // 앞서 연 판매조회 화면에도 「검색(F8)」이 있다 — 지금 있는 단추에 표시해 두고, 새로 생긴 단추만 누른다
        const F8 = ["button:has-text('검색(F8)')", "a:has-text('검색(F8)')", "[role=button]:has-text('검색(F8)')"];
        for (const f of page.frames()) for (const q of F8) try { await f.locator(q).evaluateAll((L) => L.forEach((e) => { e.njOld = true; })); } catch {}
        const m = await openMenu("판매현황");
        const find8 = async () => { for (const f of page.frames()) for (const q of F8) try { const l = f.locator(q); for (let i = (await l.count()) - 1; i >= 0; i--) { const el = l.nth(i); if (await el.isVisible() && !(await el.evaluate((e) => !!e.njOld))) return el; } } catch {} return null; };
        const b = await until(async () => (await labelAt("라인별")()) && (await find8()), T(40000), 400);
        await sleep(800); await snap("I1 판매현황 화면", `${m.route}${b ? "" : " · 검색(F8) 단추가 안 보임"}`);
        if (b) {
          phase = 21; const n0 = cap.length; await tap(b);
          let hit = null, dom = [];
          const findHit = () => cap.slice(n0).map((x) => ({ x, L: itemLists(x.body).sort((p, q) => q.length - p.length)[0] })).filter((y) => y.L && y.L.some((r) => r.d && r.no)).sort((p, q) => q.L.length - p.L.length)[0] || null;
          await until(async () => { hit = findHit(); if (hit) return true; dom = await domItems(); return dom.length > 0; }, T(45000), 1000);
          // 화면 표가 먼저 보여도 응답을 더 기다린다 — 큰 응답은 표가 그려진 뒤에야 붙잡히기도 하고, 응답이 있어야 지난 달도 받을 수 있다
          if (!hit) hit = await until(findHit, T(15000), 300);
          await sleep(500); dom = hit ? [] : await domItems();
          // 화면 표의 수량은 반올림된 값이다(1.5 → 2) — 수량 × 단가가 공급가액과 다른 줄이 있는 전표는 쓰지 않는다
          const off = new Set(dom.filter((r) => r.qty && r.price && Math.abs(r.qty * r.price - r.supply) >= 1).map((r) => `${r.d}|${r.no}`)); dom = dom.filter((r) => !off.has(`${r.d}|${r.no}`));
          await snap("I2 판매현황 조회 뒤", hit ? `응답에서 ${hit.L.length}줄` : `화면 표에서 ${dom.length}줄`);
          capNote("I2 판매현황", n0);
          if (dom.length) take(dom, "판매현황 화면 표");
          if (hit) {
            if (hit.L.length < 4900) take(hit.L, "판매현황 첫 조회");   // 5,000줄에 걸린 응답은 끝 전표가 잘렸을 수 있다
            // 같은 조회를 원하는 기간으로 — 요청 본문에 든 날짜가 딱 둘(시작·끝)일 때만, 한 달씩
            const DT = /(?<!\d)20\d{2}([-\/]?)\d{2}\1\d{2}(?!\d)/g, norm = (x) => x.replace(/\D/g, ""), uniq = [...new Set((hit.x.reqBody.match(DT) || []).map(norm))].sort();
            // 날짜가 세 가지 이상이거나 시작=끝이면 칸 이름(from/to · start/end)으로 가른다. 이름으로도 모르면 바꾸지 않는다
            const NAMED = /(\\?"[\w$.]*?(from|start|begin|bgn|_fr|_st|to|end|_ed)(?:_?(?:dt|date|ymd))?\\?"\s*:\s*\\?")(20\d{2}([-\/]?)\d{2}\4\d{2})(?!\d)/gi;
            const put = (t, like) => (/\D/.test(like) ? t.replace(/-/g, like[4]) : t.replace(/-/g, ""));
            const isTo = (w) => /^(to|end|_ed)$/i.test(w), named = [...hit.x.reqBody.matchAll(NAMED)].map((q) => isTo(q[2]));
            const moved = uniq.length === 2 ? (a, z) => hit.x.reqBody.replace(DT, (x) => put(norm(x) === uniq[0] ? a : z, x))
              : named.includes(true) && named.includes(false) ? (a, z) => hit.x.reqBody.replace(NAMED, (_, h, w, x) => h + put(isTo(w) ? z : a, x)) : null;
            if (left().length && moved) {
              phase = 29;
              // 받는 길 둘 — ㉠ 잡아 둔 요청을 기간만 바꿔 다시 보내기  ㉡ ㉠이 거절되면 화면의 「검색(F8)」을 다시 누르고, 나가는 요청의 기간만 바꾸기
              const where = new URL(hit.x.url).pathname, same = (u) => { try { return new URL(u).pathname === where; } catch { return false; } };
              const byReplay = (a, z) => inPage(hit.x, moved(a, z), T(45000));
              const byButton = async (a, z) => {
                const turn = (route) => (route.request().method() === "POST" ? route.fallback({ postData: moved(a, z) }) : route.fallback());
                await page.route((u) => same(u.href), turn);
                try {
                  let b2 = await find8();
                  if (!b2) { const f3 = await findVisible(["button:has-text('Search(F3)')", "a:has-text('Search(F3)')", "[role=button]:has-text('Search(F3)')"]); if (f3) await tap(f3); b2 = await until(find8, T(8000), 300); }
                  if (!b2) throw new Error("검색(F8) 단추가 다시 안 보임");
                  const [r] = await Promise.all([page.waitForResponse((x) => same(x.url()) && x.request().method() === "POST", { timeout: Math.max(1, T(45000)) }), tap(b2)]);
                  return unb64(await r.text());
                } finally { await page.unroute((u) => same(u.href), turn).catch(() => {}); await page.unrouteAll({ behavior: "ignoreErrors" }).catch(() => {}); }
              };
              const month = async (via, a, z, depth = 0) => {
                const t = await via(a, z), L = itemLists(t).sort((p, q) => q.length - p.length)[0] || [], all = Number((t.match(/"total_count"\s*:\s*(\d+)/) || [])[1]);
                if (over) return;
                if (!L.length && all !== 0) throw new Error(`응답 ${t.length}자: ${t.slice(0, 250)}`);
                if (a < z && depth < 4 && (all >= 4900 || L.length >= 4900 || all > L.length + 20)) { const m = midDay(a, z); await month(via, a, m, depth + 1); await month(via, nextDay(m), z, depth + 1); return; }
                if (L.some((r) => r.d && (r.d < a || r.d > z))) throw new Error("기간이 바뀌지 않은 응답");
                take(L, `판매현황 ${a}~${z}${all > L.length ? ` (전체 ${all}줄)` : ""}`);
              };
              const todo = () => spans(from, to, 1).filter(([a, z]) => left().some((s) => s.d >= a && s.d <= z));
              const run = async (via, name, list, wide) => { const q = [...list], bad = []; await Promise.all(Array.from({ length: wide }, async () => { while (q.length && T(1) > 0) { const [a, z] = q.shift(); try { await month(via, a, z); } catch (e) { bad.push([a, z]); if (!over) how.push(`${name} ${a}~${z} 오류 ${e.message.slice(0, 300)}`); } } })); return bad; };
              // 첫 달 하나로 ㉠이 통하는지 보고, 통하면 나머지는 세 달씩 한꺼번에. 실패한 달은 ㉡으로
              const first = todo().slice(0, 1); let bad = await run(byReplay, "다시 보내기", first, 1);
              if (!bad.length) bad = await run(byReplay, "다시 보내기", todo().filter(([a]) => a !== first[0][0]), 3); else bad = todo();
              if (bad.length && T(1) > 0) { how.push(`화면 검색으로 받기: ${bad.length}달`); await run(byButton, "화면 검색", bad, 1); }
            } else if (left().length) how.push(`판매현황 요청의 날짜가 ${uniq.length}가지라 기간을 못 바꿈`);
          }
        }
      } catch (e) { steps.push({ name: "I2 오류", note: e.message }); }
      // ② 전표 두 장을 열어 본 요청으로 나머지 전표 받기
      if (sampleSlips && got.size < slips.length / 2 && T(1e9) > 60000) try {   // 대부분 읽혔으면 전표 수정 화면은 열지 않는다
        phase = 22;
        // 눌러 볼 전표 — 요청 기간 밖이어도 화면에 보이는 전표면 된다(저장은 요청 기간 전표만)
        const pool = new Map((await within(sampleSlips(), T(30000), "기본 기간 목록이 늦음").catch((e) => { how.push(`기본 기간 목록: ${e.message}`); return []; })).map((s) => [key(s.d, s.no), s]));
        for (const [k, s] of want) pool.set(k, s);
        const m = await openMenu("판매조회"); let seen = [];
        const links = async () => { const r = []; for (const f of page.frames()) { try { const l = f.locator("a").filter({ hasText: /^\s*\d{4}\/\d{2}\/\d{2}\s*-\s*\d+\s*$/ }); for (let i = 0, n = Math.min(await l.count(), 60); i < n; i++) { const at = slipAt(await l.nth(i).innerText()); const s = at && pool.get(key(at.d, at.no)); if (s && s.total && (await l.nth(i).isVisible())) r.push({ el: l.nth(i), s }); } } catch {} } seen = r; return r.length > 1 ? r : null; };
        const L = (await until(links, T(20000), 500)) || seen;
        await snap("I3 판매조회 화면", `${m.route} · 누를 수 있는 전표 ${L.length}장`);
        const A = L[0], B = A && (L.find((x) => x.s.d !== A.s.d && Number(x.s.no) !== Number(A.s.no)) || L[1]);
        const opened = [];
        for (const it of [A, B].filter(Boolean)) {
          phase = 23; const n1 = cap.length;
          // 누름 신호만 보낸다 — 앞서 연 전표 창이 덮고 있어도 되고, 글자 입력이 전표로 들어갈 일이 없다 (이 뒤로 자판은 쓰지 않는다)
          await it.el.evaluate((e) => e.click());
          let hit = null; await until(async () => { hit = cap.slice(n1).map((x) => ({ x, L: itemLists(x.body).find((r) => Math.round(r.reduce((t, y) => t + y.total, 0) - it.s.total) === 0) })).find((y) => y.L); return hit; }, T(20000), 500);
          await sleep(500); await snap(`I4 전표 ${opened.length + 1}번째 연 화면`, hit ? `품목 ${hit.L.length}줄` : "응답에서 합계가 맞는 품목 줄을 못 찾음"); capNote(`I4 전표 ${opened.length + 1}`, n1);
          if (hit && !over) { take(hit.L.map((r) => ({ ...r, d: it.s.d, no: it.s.no })), "연 전표"); opened.push({ ...hit, s: it.s }); }
        }
        if (opened.length === 2 && left().length) {
          phase = 29;
          // 전표를 가리키는 값들 — 판매조회 목록의 모든 칸 + 날짜·번호 모양들
          const cands = (s) => { const o = {}; for (const [k, v] of Object.entries(s.raw || {})) if (v != null && typeof v !== "object" && String(v).length) o[k] = String(v); const p = s.d.replace(/-/g, ""), n = String(Number(s.no)); return { "@ymd": p, "@y-m-d": s.d, "@y/m/d": s.d.replace(/-/g, "/"), "@no": n, "@ymd-no": `${p}-${n}`, "@ymdno": p + n, ...o }; };
          const c1 = cands(opened[0].s), c2 = cands(opened[1].s), names = Object.keys(c1).filter((k) => c2[k] != null && c1[k] !== c2[k]).sort((a, b) => (b[0] === "@") - (a[0] === "@") || c1[b].length - c1[a].length);   // 날짜·번호가 먼저 — 고친 횟수 같은 칸이 번호와 우연히 같을 수 있다
          const swap = (v, ks, x, y) => ks.reduce((t, k) => t.split(x[k]).join(y[k]), v);
          const solve = (a, b) => { for (const k of names) if (c1[k] === a && c2[k] === b) return [k]; for (const k of names) if (swap(a, [k], c1, c2) === b) return [k]; for (const k of names) for (const k2 of names) if (k !== k2 && swap(a, [k, k2], c1, c2) === b) return [k, k2]; return null; };
          const rules = [], unknown = [];
          const cmp = (a, b, path) => { if (a && b && typeof a === "object" && typeof b === "object") { for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) cmp(a[k], b[k], [...path, k]); return; } if (a === b) return; const ks = a != null && b != null ? solve(String(a), String(b)) : null; if (ks) rules.push({ path, ks, num: typeof a === "number" }); else unknown.push(path.join(".")); };
          let base = null; try { base = JSON.parse(opened[0].x.reqBody); cmp(base, JSON.parse(opened[1].x.reqBody), []); } catch { how.push("전표 요청 본문이 자료(JSON) 모양이 아님"); }
          let u1 = opened[0].x.url, urlKs = null; if (u1 !== opened[1].x.url) urlKs = solve(u1, opened[1].x.url);
          how.push(`전표 요청에서 바뀌는 곳 ${rules.map((r) => `${r.path.join(".")}←${r.ks.join("+")}`).join(", ") || "없음"}${unknown.length ? ` · 모르는 곳 ${unknown.slice(0, 6).join(", ")}` : ""}`);
          // 받은 응답이 정말 그 전표 것인지 가릴 표지 — 합계만 같으면 다른 전표의 품목이 붙을 수 있다
          //   ㉠ 응답 안의 날짜+번호  ㉡ 전표마다 다른 긴 고유값(목록 칸) 가운데, 연 두 전표의 응답에 제 것만 들어 있던 칸
          const all = [...pool.values()], has = (t, v) => { for (let i = t.indexOf(v); i >= 0; i = t.indexOf(v, i + 1)) if (!/\w/.test(t[i - 1] || "") && !/\w/.test(t[i + v.length] || "")) return true; return false; };
          const R1 = opened[0].x.body, R2 = opened[1].x.body, idOf = (s) => `${s.d}|${Number(s.no) || s.no}`;
          const byId = [[R1, opened[0].s, opened[1].s], [R2, opened[1].s, opened[0].s]].every(([t, me, other]) => { const S = slipIds(t); return S.has(idOf(me)) && !S.has(idOf(other)); });
          const marks = names.filter((k) => c1[k].length >= 7 && !/^@y/.test(k) && has(R1, c1[k]) && !has(R1, c2[k]) && has(R2, c2[k]) && !has(R2, c1[k]) && new Set(all.map((s) => cands(s)[k])).size === all.length);
          const sure = (t, s) => { if (byId) { const S = slipIds(t); if (!S.has(idOf(s))) return false; } const c = cands(s); return marks.every((k) => c[k] != null && has(t, c[k])); };
          how.push(`전표 확인 표지: ${byId ? "날짜+번호 " : ""}${marks.join(", ") || (byId ? "" : "없음 — 다시 받지 않음")}`);
          if (base && (rules.length || urlKs) && (byId || marks.length)) {
            const one = async (s) => {
              const c = cands(s); if (rules.some((r) => r.ks.some((k) => c[k] == null))) return 0;
              const b = JSON.parse(opened[0].x.reqBody);
              for (const r of rules) { let o = b; for (const k of r.path.slice(0, -1)) o = o[k]; const last = r.path[r.path.length - 1], v = r.ks.length === 1 && String(o[last]) === c1[r.ks[0]] ? c[r.ks[0]] : swap(String(o[last]), r.ks, c1, c); o[last] = r.num ? Number(v) : v; }
              const t = await inPage({ ...opened[0].x, url: urlKs ? swap(u1, urlKs, c1, c) : u1 }, JSON.stringify(b), T(20000)); if (over || !sure(t, s)) return 0;
              const L2 = itemLists(t).find((r) => Math.round(r.reduce((t, y) => t + y.total, 0) - s.total) === 0);
              if (L2) got.set(key(s.d, s.no), L2.map((r) => ({ ...r, d: s.d, no: s.no }))); return L2 ? 1 : 0;
            };
            const rest = left(); let ok = 0, bad = 0;
            for (const s of rest.slice(0, 3)) if (T(1) > 0) (await one(s).catch(() => 0)) ? ok++ : bad++;
            if (ok) { const q = rest.slice(3); await Promise.all([0, 1, 2, 3].map(async () => { while (q.length && T(1) > 0) (await one(q.shift()).catch(() => 0)) ? ok++ : bad++; })); }
            how.push(`전표마다 다시 받기: 맞음 ${ok} · 안 맞음 ${bad}`);
          }
        }
      } catch (e) { steps.push({ name: "I4 오류", note: e.message }); }
    };
    // 시간이 다 되면 그때까지 맞은 전표만 가지고 끝낸다 — GitHub 로봇은 12분에 끊겨 결과를 하나도 못 보낸다
    await within(work(), deadline - Date.now(), "시간이 다 됨").catch((e) => { how.push(e.message); });
    over = true; phase = 29;
    const rows = []; for (const [k, L] of got) { const s = want.get(k); for (const r of L) rows.push({ ...r, d: s.d, no: String(s.no), c: s.c }); }
    const miss = left();
    steps.push({ name: "I5 품목 결과", note: miss.length ? `못 읽은 전표 ${miss.length}장` : "", text: `${Math.round((Date.now() - T1) / 1000)}초 · 전표 ${slips.length}장 중 ${got.size}장 · 품목 ${rows.length}줄\n못 읽은 전표: ${miss.slice(0, 40).map((s) => `${s.d}-${s.no}(${s.total})`).join(", ")}\n${how.join("\n")}${blocked.length ? `\n막은 요청: ${[...new Set(blocked)].slice(0, 8).join(", ")}` : ""}` });
    if (got.size < slips.length / 2) out.dump = cap.filter((x) => x.phase >= 21 && x.phase < 29 && !/fetch_entity|\.(js|css|png|gif|svg|woff2?)(\?|$)/i.test(x.url)).sort((a, b) => b.body.length - a.body.length).slice(0, 14).map((x) => ({ url: x.url, method: x.method, phase: x.phase, ct: x.ct, headers: JSON.stringify(x.headers), reqBody: x.reqBody.slice(0, 20000), body: x.body.slice(0, 600000) }));
    return got.size ? { rows, slips: slips.map((s) => ({ d: s.d, no: String(s.no), c: s.c, total: s.total, v: s.v || 0 })) } : { error: "전표의 품목 줄을 읽지 못했습니다 (주고받은 자료 기록을 보고 맞춰야 함)" };
  };
  if (job.mode === "itemprobe") {
    await until(labelAt("판매조회"), HOME_WAIT, 400);
    try {
      phase = 20; let n0 = cap.length;
      const m = await openMenu("판매현황");
      await sleep(6000); await snap("P1 판매현황 화면", m.route);
      phase = 21;
      const b = await findVisible(["button:has-text('검색(F8)')", "a:has-text('검색(F8)')", "button:has-text('검색')"]);
      if (b) await tap(b); else await page.keyboard.press("F8").catch(() => {});
      await sleep(12000); await snap("P2 판매현황 조회 뒤", b ? "" : "검색 단추를 못 찾아 F8");
      for (const f of page.frames()) { try { const h = await f.evaluate(() => { const t = [...document.querySelectorAll("table")].filter((x) => /품목|수량/.test(x.innerText || "")).sort((a, b) => b.rows.length - a.rows.length)[0]; return t ? `${t.rows.length}줄\n${t.outerHTML.replace(/ style="[^"]*"/g, "").slice(0, 3700)}` : ""; }); if (h) steps.push({ name: "P2 판매현황 표", url: f.url(), text: h }); } catch {} }
      capNote("P2 판매현황", n0);
    } catch (e) { steps.push({ name: "P2 오류", note: e.message }); }
    try {
      phase = 22; const n1 = cap.length;
      const m = await openMenu("판매조회"); await sleep(5000); await snap("P3 판매조회 화면", m.route);
      phase = 23; const n2 = cap.length;
      const slip = await until(async () => { for (const f of page.frames()) { try { const l = f.locator("a").filter({ hasText: /^\s*\d{4}\/\d{2}\/\d{2}\s*-\s*\d+/ }); const n = await l.count(); for (let i = 0; i < n; i++) if (await l.nth(i).isVisible()) return l.nth(i); } catch {} } return null; }, 8000, 400);
      if (slip) await tap(slip);
      await sleep(9000); await snap("P4 전표 연 화면", slip ? "" : "전표 번호 링크를 못 찾음");
      capNote("P4 전표", n2);
      if (n2 === n1) steps.push({ name: "P3 자료 없음", note: "" });
    } catch (e) { steps.push({ name: "P4 오류", note: e.message }); }
    out.ok = true; await finish();
  }

  if (job.mode === "stock") {
    const r = await readStock(true);
    if (r.error) await fail(r.error);
    out.stock = r.stock; out.ok = true;
    await finish();
  }

  // ── 2. 판매조회 찾아가기 (정찰) — 첫 화면 「이카운트 시작하기」의 「판매조회」 글자를 누른다 ──
  const closeAlert = async () => { const ok = await findVisible(["button:has-text('확인')", "a:has-text('확인')"]); if (ok) await ok.click().catch(() => {}); };
  phase = 3;
  // 로그인 직후에는 첫 화면이 아직 그려지는 중일 수 있다(특히 문자 인증을 막 통과했을 때) — 「판매조회」 글자가 보일 때까지 40초까지 기다린다
  const findLink = async () => { for (const f of page.frames()) { try { const l = f.getByText("판매조회", { exact: true }); const n = await l.count(); for (let i = 0; i < n; i++) if (await l.nth(i).isVisible()) return l.nth(i); } catch {} } return null; };
  let link = await until(findLink, HOME_WAIT, 400);
  if (!link && loggedIn()) {   // 첫 화면이 덜 그려진 채 멈춘 경우 — 새로 고쳐 한 번 더 (로그인은 유지된다)
    await snap("3 첫 화면 (1번째)", "「판매조회」 글자가 안 보여 새로 고침", true);
    await page.reload({ waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
    link = await until(findLink, HOME_WAIT, 400);
  }
  await snap("3 첫 화면", link ? "" : "「판매조회」 글자가 안 보임");
  if (!link) {   // 안 보이면 메뉴 검색 → 뜨는 목록에서 고르기
    const search = await findVisible(["#inputFavMSearch", "input[placeholder*='메뉴']"]);
    if (search) { await search.click().catch(() => {}); await search.type("판매조회", { delay: 120 }); await sleep(2500); await snap("3 메뉴 검색 목록");
      link = await findVisible(["li:has-text('판매조회')", "a:has-text('판매조회')", "[role=option]:has-text('판매조회')"]); }
  }
  if (!link) await fail("판매조회로 가는 글자·메뉴를 찾지 못했습니다");
  await link.scrollIntoViewIfNeeded().catch(() => {});
  phase = 4;
  await tap(link);
  // 판매조회 화면은 열리면서 기본 기간 목록을 스스로 한 번 불러온다 — 그 요청이 잡히는 즉시 다음으로 (예전엔 7초씩 두 번 쉬고 검색도 한 번 더 눌렀다)
  await until(() => listReq, 25000, 250);
  if (!listReq) { const again = await findLink(); if (again) { await again.click().catch(() => {}); await until(() => listReq, 20000, 250); } }
  await sleep(400);
  await snap("4 판매조회 화면");
  phase = 5;
  if (!listReq) {   // 스스로 안 불러오면 조회(검색) 단추를 눌러 본다 (읽기만)
    const search2 = await findVisible(["button:has-text('검색(F8)')", "button:has-text('검색')", "a:has-text('검색(F8)')", "button:has-text('조회')", "#search", "[data-cid='search']"]);
    if (search2) await search2.click().catch(() => {}); else await page.keyboard.press("F8").catch(() => {});
    await until(() => listReq, 20000, 250);
    await snap("5 판매조회 검색 뒤", search2 ? "" : "검색 단추를 못 찾아 F8 을 눌러 봄");
  }
  await closeAlert();

  // ── 3. 기간을 바꿔 판매 목록 받기 ──
  phase = 6;
  if (!listReq) await fail("판매조회 목록 요청을 붙잡지 못했습니다");
  const tmplText = (steps.find((s) => /판매조회 화면/.test(s.name)) || {}).text || "";
  const dm = listReq.body.match(/"BASE_DATE_FROM"\s*:\s*"(\d{4})(\d{2})(\d{2})"[\s\S]*?"BASE_DATE_TO"\s*:\s*"(\d{4})(\d{2})(\d{2})"/)   // 요청 본문의 기본 기간 (화면 글자를 기다리지 않아도 됨)
    || tmplText.match(/(\d{4})\/(\d{2})\/(\d{2})\s*~\s*(\d{4})\/(\d{2})\/(\d{2})/);
  steps.push({ name: "6 목록 요청 내용", url: listReq.url, text: `기본 기간: ${dm ? `${dm[1]}/${dm[2]}/${dm[3]} ~ ${dm[4]}/${dm[5]}/${dm[6]}` : "못 찾음"}\n머리글: ${JSON.stringify(listReq.headers).slice(0, 600)}\n본문:\n${listReq.body.slice(0, 3200)}` });
  const today = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
  const want = { from: /^\d{4}-\d{2}-\d{2}$/.test(job.from) ? job.from : new Date(Date.now() + 9 * 3600e3 - 6 * 864e5).toISOString().slice(0, 10), to: /^\d{4}-\d{2}-\d{2}$/.test(job.to) ? job.to : today };
  // 이카운트는 한 번에 5,000장까지만 준다(전체 건수도 5001 로만 알려 준다 — 2026-12-22 실제) → 석 달씩 받고, 그래도 걸리면 반으로 나눈다
  const listSpan = async (a, z) => {
    const q = await fetchRange(a, z, dm, null, true); if (q.error) return { ...q, error: `${a}~${z}: ${q.error}` };
    if (a < z && q.total != null && (q.total >= 5000 || q.rows.length + q.outside < q.total)) { const m = midDay(a, z); return joinList([await listSpan(a, m), await listSpan(nextDay(m), z)]); }
    return q;
  };
  const joinList = (L) => L.find((q) => q.error) || { rows: L.flatMap((q) => q.rows), raws: L.flatMap((q) => q.raws), total: L.some((q) => q.total == null) ? null : L.reduce((t, q) => t + q.total, 0), outside: L.reduce((t, q) => t + q.outside, 0), keys: L[0].keys, how: L[0].how };
  const listAll = async () => { const L = []; for (const [a, z] of spans(want.from, want.to, 3)) { const q = await listSpan(a, z); if (q.error) return q; L.push(q); } return joinList(L); };
  const res = job.mode !== "items" ? await fetchRange(want.from, want.to, dm)
    : await within(listAll(), 120e3, "전표 목록 응답이 120초 넘게 오지 않았습니다").catch((e) => ({ error: e.message }));
  steps.push({ name: "7 기간 바꿔 받기", note: res.error || "", text: `요청 기간 ${want.from} ~ ${want.to}\n바꾼 곳: ${res.how || "-"}\n전체 건수(이카운트): ${res.total ?? "?"} · 받은 줄: ${res.rows ? res.rows.length : 0} · 합계: ${res.rows ? res.rows.reduce((t, r) => t + r.total, 0) : 0}\n기간 밖 줄: ${res.outside || 0}\n처음 3줄: ${JSON.stringify((res.rows || []).slice(0, 3))}\n마지막 3줄: ${JSON.stringify((res.rows || []).slice(-3))}\n원본 첫 줄 열 이름: ${res.keys || ""}` });
  if (res.error) await fail(res.error);
  if (job.mode === "items") {
    if (res.total != null && res.rows.length < res.total) await fail(`이카운트는 ${res.total}건이라는데 ${res.rows.length}건만 받았습니다 — 반영하지 않았습니다`);
    if (res.outside) await fail(`요청 기간 밖 날짜가 ${res.outside}줄 섞여 왔습니다 — 반영하지 않았습니다`);
    out.from = want.from; out.to = want.to;
    if (!res.rows.length) await fail(`${want.from} ~ ${want.to} 에 이카운트 전표가 없습니다 — 품목은 그대로 두었습니다`);
    const asSlips = (q) => q.rows.map((x, i) => ({ d: x.d, no: x.no, c: x.c, total: x.total, v: x.v, raw: q.raws[i] }));
    // GitHub 로봇은 준비 시간까지 12분이면 끊긴다 — 시작 뒤 8분 30초에는 결과를 보내기 시작한다
    const until1 = GH ? Math.min(Date.now() + 390e3, t0 + 510e3) : Date.now() + 6 * 60e3;
    if (until1 - Date.now() < 60e3) await fail("로그인·인증에 시간이 오래 걸려 품목을 읽을 시간이 모자랐습니다 — 다시 눌러 주세요");
    const base = dm ? [`${dm[1]}-${dm[2]}-${dm[3]}`, `${dm[4]}-${dm[5]}-${dm[6]}`] : null;
    const r = await readItems(want.from, want.to, asSlips(res), until1, async () => { if (!base) return []; const q = await fetchRange(base[0], base[1], dm, null, true); return q.error ? [] : asSlips(q); });
    if (r.error) { out.itemsErr = r.error; await fail(r.error); }
    // 석 달씩 나눠 보낸다 — 2년치를 한 번에 보내면 서버가 버거울 수 있고, 한 묶음이 실패해도 나머지는 저장된다
    const parts = spans(want.from, want.to, 3);
    if (parts.length === 1) out.items = { from: want.from, to: want.to, rows: r.rows, slips: r.slips };
    else {
      const sum = { slips: 0, lines: 0, bad: 0, of: 0 }, errs = [];
      for (const [a, z] of parts) {
        const inn = (x) => x.d >= a && x.d <= z, sl = r.slips.filter(inn); if (!sl.length) continue;
        const body = { mode: "itemspart", items: { from: a, to: z, rows: r.rows.filter(inn), slips: sl } };
        let q = null; for (let k = 0; k < 2 && !(q && q.items); k++) q = await api("/api/ecount/websales/push", body).catch((e) => ({ error: e.message }));
        const it = (q && q.items) || { ok: false, error: (q && q.error) || "응답 이상" };
        if (it.ok) { for (const k of ["slips", "lines", "bad", "of"]) sum[k] += Number(it[k]) || 0; } else errs.push(`${a}~${z}: ${it.error}`);
      }
      steps.push({ name: "I6 나눠 저장", note: errs.length ? `${errs.length}묶음 실패` : "", text: `전표 ${sum.of}장 중 ${sum.slips}장 · 줄 ${sum.lines}\n${errs.join("\n")}` });
      out.itemsSum = { ok: !errs.length, error: errs.length ? `일부 기간을 저장하지 못했습니다 — ${errs.join(" / ").slice(0, 200)}` : "", ...sum };
    }
    out.ok = true; await finish();
  }
  if (job.mode === "import") {
    // 판매 내역은 이미 반영됐다(m.logAt = 그 기록) — 바뀐 전표의 품목을 읽어 따로 보내고 끝낸다. 여기서 무엇이 잘못돼도 판매 반영은 그대로다.
    const sendLater = async (m, a, z, mine) => {
      const late = { mode: "itemspart", ...(m.logAt ? { late: m.logAt } : {}) };   // logAt 이 없으면(배포 직전의 옛 서버) 품목만 저장된다
      if (m.result && m.result.ok === false) late.itemsErr = "판매 내역이 반영되지 않아 품목은 읽지 않았습니다";
      else try {
        const end = Math.min(Date.now() + 150e3, t0 + (GH ? 510e3 : 600e3)), part = mine.filter((x) => x.d >= a && x.d <= z);
        const r = end - Date.now() < 80e3 ? { error: "로그인·인증에 시간이 오래 걸려 품목은 읽지 못했습니다" } : await readItems(a, z, part, end);
        if (r.error) late.itemsErr = r.error; else late.items = { from: a, to: z, rows: r.rows, slips: r.slips };
      } catch (e) { late.itemsErr = `품목 읽기 오류: ${e.message}`; }
      steps.push({ name: "9 바뀐 전표 품목", note: late.itemsErr || "", text: `판매 내역을 먼저 반영한 뒤 이어서 읽음 · ${a} ~ ${z}` });
      const p = pack(); Object.assign(late, { steps: p.steps, shots: p.shots, took: p.took, ...(out.dump ? { dump: out.dump } : {}) });
      let r = null; if (late.late || late.items) for (let k = 0; k < 2 && !(r && (r.saved || (!late.late && r.items))); k++) r = await api("/api/ecount/websales/push", late).catch((e) => ({ error: e.message }));
      try { if (browser) await browser.close(); } catch {}
      say("판매 반영 끝 · 품목:", late.itemsErr ? quiet(late.itemsErr) : "읽음", "→ 회사 앱:", r && r.saved ? "받음" : "못 받음");
      process.exit(0);
    };
    if (res.total != null && res.rows.length < res.total) await fail(`이카운트는 ${res.total}건이라는데 ${res.rows.length}건만 받았습니다 — 반영하지 않았습니다`);
    if (res.outside) await fail(`요청 기간 밖 날짜가 ${res.outside}줄 섞여 왔습니다 — 기간 바꾸기가 안 먹은 것 같아 반영하지 않았습니다`);
    out.rows = res.rows; out.from = want.from; out.to = want.to; out.fileName = `${GH ? "문자 인증 로봇" : "맥 로봇"} 판매조회 ${today}`;
    // ── 날짜별 「그날 이카운트에 처음 입력한 전표」 — 전표 날짜와 상관없이 (오늘 입력한 매출 카드용) ──
    // 판매조회 요청에 있는 「최초 작성일」 조건(WRITE_DATE_*)을 넣어 하루씩 받아 본다. 이 조건이 정말 먹는지 오늘 것으로 먼저 확인한다:
    //   고친 적 없는 전표(v=1)는 w 가 처음 입력 시각이므로, 오늘 입력한 v=1 전표는 다 들어 있어야 하고 다른 날 입력한 v=1 전표는 없어야 한다.
    const ent = { ok: false, how: "", why: "", days: {} };
    try {
      const addD = (d, k) => new Date(Date.parse(d) + k * 864e5).toISOString().slice(0, 10);
      const key = (r) => `${r.d}|${r.no}`;
      const wide = [addD(today, -400), addD(today, 200)];
      const v1Today = res.rows.filter((r) => r.v === 1 && r.w && r.w.slice(0, 10) === today).map(key);
      const v1Other = new Set(res.rows.filter((r) => r.v === 1 && r.w && r.w.slice(0, 10) !== today).map(key));
      const mk = (day, form) => (b) => { const o = JSON.parse(b); const D = o && o.Request && o.Request.Data; if (!D || !("WRITE_DATE_FROM" in D)) throw new Error("작성일 조건 칸이 없음");
        const f = form === "dash" ? day : day.replace(/-/g, ""); D.WRITE_DATE_SELECT = "Y"; D.WRITE_DATE_DATECHK = 1; D.WRITE_DATE_FROM = f; D.WRITE_DATE_TO = f; return JSON.stringify(o); };
      let form = "";
      for (const fm of ["plain", "dash"]) {
        const r = await fetchRange(wide[0], wide[1], dm, mk(today, fm));
        if (r.error) { ent.why = r.error; continue; }
        const got = new Set(r.rows.map(key));
        const miss = v1Today.filter((k) => !got.has(k)).length, wrong = r.rows.filter((x) => v1Other.has(key(x))).length;
        ent.how += `[${fm}] 받은 ${r.rows.length} · 오늘 새 전표 빠짐 ${miss} · 다른 날 전표 섞임 ${wrong}; `;
        if (!miss && !wrong && v1Other.size > 0) { form = fm; ent.days[today] = r.rows; break; }   // 다른 날 전표가 하나도 없으면 확인할 수 없어 쓰지 않는다
      }
      if (form) {
        // 지난 6일은 세 날씩 한꺼번에 받는다 (하루씩 차례로 받던 것보다 빠름 — 읽기만)
        const past = [1, 2, 3, 4, 5, 6].map((k) => addD(today, -k));
        for (let i = 0; i < past.length; i += 3) {
          const part = past.slice(i, i + 3);
          const rs = await Promise.all(part.map((day) => fetchRange(wide[0], wide[1], dm, mk(day, form)).catch((e) => ({ error: e.message }))));
          part.forEach((day, j) => { if (!rs[j].error) ent.days[day] = rs[j].rows; });
        }
        ent.ok = true;
      } else if (!ent.why) ent.why = "작성일 조건이 먹지 않음";
    } catch (e) { ent.why = `작성일 조회 오류: ${e.message}`; }
    out.entered = ent;
    steps.push({ name: "8 날짜별 입력 전표", note: ent.ok ? "" : ent.why, text: `${ent.how}\n${Object.entries(ent.days).map(([d, r]) => `${d}: ${r.length}건`).join(" · ")}` });
    // 「재고도 같이」 — 판매 반영 요청에 재고 새로고침이 붙었으면(시작 때 또는 도는 중에) 같은 로그인으로 재고현황도 읽는다. 실패해도 판매 반영은 그대로.
    let also = !!job.alsoStock;
    if (!also && CAN_AUTH) { const q = await api("/api/ecount/websales/auth").catch(() => null); also = !!(q && q.alsoStock); }
    if (also) { try { const r = await readStock(false); if (r.error) out.stockErr = r.error; else out.stock = r.stock; } catch (e) { out.stockErr = `재고 읽기 오류: ${e.message}`; } }
    // 새로 생겼거나 고쳐진 전표의 품목도 같은 로그인으로 읽는다 — 안 읽으면 전표 합계만 새것이고 품목은 옛것으로 남는다(2026-12-22). 못 읽어도 판매 반영은 그대로.
    if (CAN_AUTH && res.rows.length) try {
      const mine = res.rows.map((x) => ({ d: x.d, no: x.no, c: x.c, total: x.total, v: x.v || 0 }));
      const q = await api("/api/ecount/websales/push", { mode: "itemspart", items: { ask: true, from: want.from, to: want.to, rows: [], slips: mine.map(({ d, no, total, v }) => ({ d, no, total, v })) } }).catch((e) => ({ error: e.message }));
      const known = !!(q && q.need != null), a = known ? q.from : want.from, z = known ? q.to : want.to;   // 답을 못 받으면 이번에 받은 기간 전부
      // 판매 내역부터 먼저 반영한다 — 품목 화면을 여는 데 1분쯤 더 걸려서, 그동안 대표님이 기다리지 않게. 품목은 이어서 읽어 따로 보낸다.
      if (!known || q.need) {
        out.ok = true; const m = await api("/api/ecount/websales/push", { ...pack(), later: known ? q.need : mine.length }).catch(() => null);
        if (m && m.saved) await sendLater(m, a, z, mine);   // 여기서 끝난다. 먼저 보내기가 안 됐으면 아래에서 예전처럼 품목까지 읽고 한 번에 보낸다
        const until2 = Math.min(Date.now() + 150e3, t0 + (GH ? 510e3 : 600e3)), part = mine.filter((x) => x.d >= a && x.d <= z);
        const r = until2 - Date.now() < 80e3 ? { error: "로그인·인증에 시간이 오래 걸려 품목은 읽지 못했습니다" } : await readItems(a, z, part, until2);
        if (r.error) out.itemsErr = r.error; else out.items = { from: a, to: z, rows: r.rows, slips: r.slips };
      }
      steps.push({ name: "9 바뀐 전표 품목", note: out.itemsErr || "", text: known ? (q.need ? `품목을 읽을 전표 ${q.need}장 · ${a} ~ ${z}` : "품목이 모두 맞아 읽지 않음") : `서버 답 없음(${(q && q.error) || "-"}) — ${a} ~ ${z} 전부` });
    } catch (e) { out.itemsErr = `품목 읽기 오류: ${e.message}`; }
  }
  out.ok = true;
  await finish();
} catch (e) {
  await fail(`실행 중 오류: ${e.message}`);
}
