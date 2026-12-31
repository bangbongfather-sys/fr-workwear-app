// Cloudflare Worker — 정적 자산 서빙 + 노션 To Do List 동기화 프록시 + Firebase RTDB 프록시
//                     + 입찰 모니터링 (조달청 OpenAPI 일일 폴링)
//
// 환경 변수 (Cloudflare 대시보드에서 설정):
//   NOTION_TOKEN        (Secret) — 노션 Internal Integration Token (secret_xxx)
//   NOTION_TODO_DSID    (Plain)  — To Do List 데이터베이스 ID
//                                   (현재값: 2c70e386-6388-818e-9ad9-000bfd99e1c4)
//   FIREBASE_DB_SECRET  (Secret) — Firebase Realtime Database 비밀 키 (legacy DB secret).
//                                   Firebase 콘솔 → 프로젝트 설정 → 서비스 계정 → 데이터베이스 비밀번호.
//                                   클라이언트에는 절대 노출되지 않고 이 워커만 사용.
//   G2B_SERVICE_KEY     (Secret) — 공공데이터포털 나라장터 OpenAPI Decoding 인증키.
//                                   data.go.kr 마이페이지 → 오픈API → 개발계정에서 발급.
//                                   입찰 모니터링 모듈(/api/tenders/*) 전용.
//   MATCH_THRESHOLD     (Plain)  — 입찰 매칭 임계값 (기본 7). wrangler.jsonc vars로 설정.
//
// Cron Triggers (wrangler.jsonc → triggers.crons):
//   "0 18 * * *" — UTC 18:00 = KST 03:00, 매일 입찰 폴링 자동 실행

import { handleTendersApi } from "./worker-src/tenders/router.js";
import { runDailyPoll } from "./worker-src/tenders/poll.js";
import { sendTenderNotification } from "./worker-src/tenders/notify.js";
import { runDeadlineCheck } from "./worker-src/tenders/deadline-check.js";
import { runChangeHistoryPoll } from "./worker-src/tenders/change-history.js";
import { sendWebPush } from "./worker-src/webpush.js";
import { buildIcs } from "./worker-src/ics.js";
import { salesImport, salesSummary, salesCadence, reorderMarks, salesEntered, salesMonthly } from "./worker-src/sales.js";
import { invoiceOcr } from "./worker-src/invoice.js";
import { handleMcp, ecountStatus, ecountRelayKey, ecountRelayPush, ecountRequest, ecountPending, stockMoves, ecountRobotStock, relayDevLabel } from "./worker-src/mcp.js";
import { upcomingPays, payLines } from "./worker-src/hr.js";
import { handleVoicePublic, handleVoiceApp } from "./worker-src/voice.js";
import { handleMeetingApi, handleMeetingCards, handleMeetingTranscribe } from "./worker-src/meeting.js";
import { finRead } from "./worker-src/finance.js";
import { handleAiApi, aiBudgetLine } from "./worker-src/aibook.js";
import { salesItemsDay, salesProductsMonthly, prodGroupsSet } from "./worker-src/salesitems.js";
import { websalesPending, websalesPush, websalesRequest, websalesCancel, websalesBrief, websalesGhAuth, websalesAuthNeed, websalesAuthTake, websalesAuthGive, websalesAuthState } from "./worker-src/websales.js";
import { handleFxApi } from "./worker-src/fx.js";
import { weatherHours } from "./worker-src/weather.js";
import { newsFeed } from "./worker-src/news.js";
import { handleBankApi } from "./worker-src/bank.js";
import { handleBankSmsPublic, handleBankSmsAdmin } from "./worker-src/banksms.js";
import { notionTodoCreate, notionTodoPatch, notionTodoArchive } from "./worker-src/notiontodo.js";

const NOTION_API = "https://api.notion.com/v1";
const NOTION_VERSION = "2022-06-28";
const FB_HOST = "njsafety-2ee24-default-rtdb.asia-southeast1.firebasedatabase.app";

// ─── 서버 인증 ───
// 예전엔 로그인 검증이 index.html 안(클라이언트)에만 있어서, /api/* 를 URL만 알면
// 인증 없이 전부 읽고 쓸 수 있었다. 이제 모든 /api/* 는 로그인에서 발급한
// HMAC 서명 토큰(Authorization: Bearer)을 요구한다.
//
// 필요한 Secrets (wrangler secret put):
//   AUTH_SECRET   — 토큰 서명 키 (랜덤 64 hex)
//   AUTH_ID       — 로그인 아이디
//   AUTH_PW_SALT  — 비밀번호 해시 소금 (랜덤 hex)
//   AUTH_PW_HASH  — sha256(AUTH_PW_SALT + 비밀번호) hex
//   MCP_SECRET    — /mcp 접근 키 (커넥터 URL의 ?key=)
const AUTH_TOKEN_TTL_MS = 30 * 24 * 3600 * 1000; // 30일 — 사내 도구라 매일 로그인은 과함

const _te = new TextEncoder();
const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
async function sha256Hex(s) {
  const d = await crypto.subtle.digest("SHA-256", _te.encode(s));
  return Array.from(new Uint8Array(d)).map(b => b.toString(16).padStart(2, "0")).join("");
}
async function hmacB64u(secret, data) {
  const key = await crypto.subtle.importKey("raw", _te.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64u(await crypto.subtle.sign("HMAC", key, _te.encode(data)));
}
async function makeAuthToken(env, user) {
  const payload = btoa(JSON.stringify({ u: user, exp: Date.now() + AUTH_TOKEN_TTL_MS })).replace(/=+$/, "");
  return `${payload}.${await hmacB64u(env.AUTH_SECRET, payload)}`;
}
async function verifyAuthToken(env, token) {
  if (!env.AUTH_SECRET || !token) return false;
  const i = token.lastIndexOf(".");
  if (i < 1) return false;
  const payload = token.slice(0, i), sig = token.slice(i + 1);
  const expect = await hmacB64u(env.AUTH_SECRET, payload);
  // 길이 비교 후 문자 비교 — subtle하게라도 타이밍 차이를 줄인다
  if (sig.length !== expect.length) return false;
  let diff = 0;
  for (let j = 0; j < sig.length; j++) diff |= sig.charCodeAt(j) ^ expect.charCodeAt(j);
  if (diff !== 0) return false;
  try { return (JSON.parse(atob(payload)).exp || 0) > Date.now(); } catch { return false; }
}
// 로그인 실패 제한 — isolate 메모리 기반 최선책 (5회 실패 → 10분 잠금).
// Workers isolate가 재활용되면 초기화되지만, 무차별 대입 속도를 늦추는 데는 충분.
const _loginFails = new Map(); // ip → { n, until }
function loginRateCheck(ip) {
  const rec = _loginFails.get(ip);
  if (rec && rec.until > Date.now()) return false;
  return true;
}
function loginRateHit(ip, ok) {
  if (ok) { _loginFails.delete(ip); return; }
  const rec = _loginFails.get(ip) || { n: 0, until: 0 };
  rec.n += 1;
  if (rec.n >= 5) { rec.until = Date.now() + 10 * 60 * 1000; rec.n = 0; }
  _loginFails.set(ip, rec);
}
async function handleAuthApi(request, env, url) {
  if (url.pathname === "/api/auth/login" && request.method === "POST") {
    if (!env.AUTH_SECRET || !env.AUTH_ID || !env.AUTH_PW_HASH) {
      return new Response(JSON.stringify({ error: "서버 인증 설정이 없습니다 (AUTH_* secrets 미등록)" }), { status: 500, headers: corsHeaders });
    }
    const ip = request.headers.get("CF-Connecting-IP") || "?";
    if (!loginRateCheck(ip)) {
      return new Response(JSON.stringify({ error: "로그인 시도가 너무 많습니다. 10분 후 다시 시도하세요." }), { status: 429, headers: corsHeaders });
    }
    let body = {};
    try { body = await request.json(); } catch {}
    const id = String(body.id || "").trim();
    const pw = String(body.pw || "");
    const hash = await sha256Hex((env.AUTH_PW_SALT || "") + pw);
    const ok = id === env.AUTH_ID && hash === env.AUTH_PW_HASH;
    loginRateHit(ip, ok);
    if (!ok) {
      await new Promise(r => setTimeout(r, 400)); // 실패 응답 지연 — 자동화 시도 속도 제한
      return new Response(JSON.stringify({ error: "아이디 또는 비밀번호가 일치하지 않습니다" }), { status: 401, headers: corsHeaders });
    }
    return new Response(JSON.stringify({ token: await makeAuthToken(env, id), ttlMs: AUTH_TOKEN_TTL_MS }), { status: 200, headers: corsHeaders });
  }
  return new Response(JSON.stringify({ error: "Not found" }), { status: 404, headers: corsHeaders });
}

// 실제 처리 — 아래 export default 가 예외를 잡아 감싼다
const app = {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // CORS preflight
    if (request.method === "OPTIONS") {
      return new Response(null, {
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type, Authorization",
          "Access-Control-Max-Age": "86400",
        },
      });
    }

    // ── 인증 게이트 ──
    // 정적 자산(index.html)과 아래 예외를 뺀 모든 /api/*, /mcp 는 인증 필수.
    //  - /api/auth/*      : 로그인 자체 (여기서 토큰 발급)
    //  - /api/kakao/login·callback : 카카오 OAuth 브라우저 이동 — 헤더를 못 붙임 (handleKakaoApi 가 서명 쿠키·서명 state 로 직접 검증)
    //  - /mcp             : Claude 커넥터는 로그인 토큰이 없으므로 별도 키(?key=MCP_SECRET)로 통과
    const path = url.pathname;
    if (path.startsWith("/api/auth/")) {
      return handleAuthApi(request, env, url);
    }
    const isProtected = path.startsWith("/api/") || path === "/mcp" || path === "/mcp/";
    //  - /api/ics/<토큰>.ics : 캘린더 구독 — 캘린더 앱이 헤더를 못 붙여 주소의 토큰으로 검증
    //  - /api/bank/sms/<토큰> : 아이폰 단축어가 은행 문자를 보내는 주소 — 주소의 토큰으로 검증
    const isPublic = path === "/api/kakao/login" || path === "/api/kakao/callback"
      || path.startsWith("/api/ics/") || path.startsWith("/api/bank/sms/")
    //  - /api/voice/ask/<토큰> : 아이폰 단축어(Siri)가 말로 한 질문을 보내는 주소 — 주소의 토큰으로 검증
      || path.startsWith("/api/voice/ask/")
    //  - /api/ecount/push · /api/ecount/pending : 사무실 맥(이카운트 등록 IP)이 요청 확인·재고 보내는 주소 — X-Relay-Key 로 검증
      || path === "/api/ecount/push" || path === "/api/ecount/pending"
      || path === "/api/ecount/websales/pending" || path === "/api/ecount/websales/push" || path === "/api/ecount/websales/auth";
    if (isProtected && !isPublic) {
      if (path === "/mcp" || path === "/mcp/") {
        // /mcp 는 handleMcp 안의 자체 잠금(MCP_TOKEN, ?k=)이 검증한다 — 기존 커넥터 URL 유지.
        // 단 MCP_TOKEN이 등록돼 있지 않으면 무방비이므로 여기서 차단.
        if (!env.MCP_TOKEN) {
          return new Response(JSON.stringify({ error: "unauthorized (MCP_TOKEN 미설정)" }), { status: 401, headers: corsHeaders });
        }
      } else {
        const m = (request.headers.get("Authorization") || "").match(/^Bearer\s+(.+)$/);
        if (!(m && await verifyAuthToken(env, m[1]))) {
          return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401, headers: corsHeaders });
        }
      }
    }

    // 노션 동기화 API
    if (url.pathname.startsWith("/api/notion/")) {
      return handleNotionApi(request, env, url);
    }

    // Firebase RTDB 프록시 (클라이언트가 Firebase URL/시크릿을 직접 보지 않게 우회)
    if (url.pathname === "/api/sync" || url.pathname.startsWith("/api/sync/")) {
      return handleFirebaseSync(request, env, url);
    }

    // 캘린더 구독 관리 (발급·해제 — 로그인 필요)
    if (url.pathname.startsWith("/api/calfeed/")) {
      return handleIcsAdminApi(request, env, url);
    }

    // 캘린더 구독 (.ics) — 토큰이 맞을 때만 내준다
    if (url.pathname.startsWith("/api/ics/")) {
      return handleIcsFeed(request, env, url);
    }

    // 휴대폰 웹 푸시 (구독 등록·해제·테스트)
    if (url.pathname.startsWith("/api/push/")) {
      return handlePushApi(request, env, url);
    }

    // 카카오톡 일정 알림 (나에게 보내기)
    if (url.pathname.startsWith("/api/kakao/")) {
      return handleKakaoApi(request, env, url);
    }

    // 입찰 모니터링 API (조달청 폴링 + 키워드 시드 등)
    if (url.pathname === "/api/tenders" || url.pathname.startsWith("/api/tenders/")) {
      return handleTendersApi(request, env, url);
    }

    // 하루 풍경 배경용 날씨 — ?lat&lon (도시 단위)
    if (url.pathname === "/api/weather") {
      try { const r = await weatherHours(url.searchParams.get("lat"), url.searchParams.get("lon"), ctx); return new Response(JSON.stringify(r), { status: r.ok ? 200 : 502, headers: corsHeaders }); }
      catch (e) { return new Response(JSON.stringify({ ok: false, error: e?.message ?? String(e) }), { status: 502, headers: corsHeaders }); }
    }
    // 환율 (USD/KRW 등) — 외부 제공처 프록시 + 캐시
    if (url.pathname === "/api/fx" || url.pathname === "/api/fx/") {
      return handleFxApi(request, env, url);
    }

    // 은행 입금 자동수집 (팝빌 계좌조회) — 수집함·상태·지금 수집
    // 이카운트 재고 연동 — 상태 / 지금 가져오기 (로그인 필요)
    if (url.pathname === "/api/ecount/status") {
      return new Response(JSON.stringify(await ecountStatus(env)), { headers: corsHeaders });
    }
    // 사무실 맥이 1분마다 묻는다: 새로고침 요청이 있나? (있을 때만 이카운트를 조회)
    if (url.pathname === "/api/ecount/pending") {
      const key = request.headers.get("X-Relay-Key") || "";
      if (!env.ECOUNT_API_KEY || key !== await ecountRelayKey(env)) return new Response(JSON.stringify({ error: "인증키가 맞지 않습니다" }), { status: 403, headers: corsHeaders });
      return new Response(JSON.stringify(await ecountPending(env, request.headers.get("X-Relay-Dev") || "")), { headers: corsHeaders });
    }
    if (url.pathname === "/api/ecount/push" && request.method === "POST") {
      const key = request.headers.get("X-Relay-Key") || "";
      if (!env.ECOUNT_API_KEY || key !== await ecountRelayKey(env)) {
        return new Response(JSON.stringify({ error: "인증키가 맞지 않습니다 — Cloudflare 의 ECOUNT_API_KEY 와 맥에 넣은 키가 같은지 확인하세요" }), { status: 403, headers: corsHeaders });
      }
      let b = {}; try { b = await request.json(); } catch { return new Response(JSON.stringify({ error: "본문을 읽지 못했습니다" }), { status: 400, headers: corsHeaders }); }
      try { return new Response(JSON.stringify(await ecountRelayPush(env, b, request.headers.get("X-Relay-Dev") || "")), { headers: corsHeaders }); }
      catch (e) { return new Response(JSON.stringify({ ok: false, error: `서버 처리 실패: ${e?.message ?? e}` }), { status: 500, headers: corsHeaders }); }
    }
    // 이카운트 웹 판매조회 로봇 — 요청 확인·결과 보내기. 맥: 재고 중계와 같은 X-Relay-Key / GitHub Actions: 실행 증명(OIDC)
    if (url.pathname === "/api/ecount/websales/pending" || url.pathname === "/api/ecount/websales/auth" || (url.pathname === "/api/ecount/websales/push" && request.method === "POST")) {
      const key = request.headers.get("X-Relay-Key") || "", bearer = (request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
      const okKey = !!key && !!env.ECOUNT_API_KEY && key === await ecountRelayKey(env);
      if (!okKey && !(bearer && await websalesGhAuth(env, bearer))) return new Response(JSON.stringify({ error: "인증키가 맞지 않습니다" }), { status: 403, headers: corsHeaders });
      const dev = request.headers.get("X-Relay-Dev") || "";
      if (url.pathname.endsWith("/pending")) return new Response(JSON.stringify(await websalesPending(env, dev)), { headers: corsHeaders });
      // 추가 보안 인증(문자) — POST {hint,error}: 인증번호가 필요하다고 알림 / GET: 앱에서 넣은 번호 받아 가기
      if (url.pathname.endsWith("/auth")) {
        if (request.method !== "POST") return new Response(JSON.stringify(await websalesAuthTake(env)), { headers: corsHeaders });
        let a = {}; try { a = await request.json(); } catch {}
        const need = await websalesAuthNeed(env, a);
        // 앱을 닫아 둔 사람에게도 알린다 — 문자 자동 전달(아이폰 단축어)이 몇 초 안에 번호를 넘기면 알림은 보내지 않는다.
        if (need && need.ok && !need.ready && ctx && ctx.waitUntil) ctx.waitUntil((async () => { try {
          await new Promise((r) => setTimeout(r, a && a.error ? 800 : 7000));
          if (await websalesAuthState(env) !== "need") return;
          const hint = a && a.hint ? `${String(a.hint).slice(0, 20)} 번호로 ` : "";
          await pushBroadcast(env, a && a.error ? "이카운트 인증번호가 맞지 않아요" : "이카운트 인증번호가 필요해요",
            `${hint}온 문자의 숫자 6자리를 넣어 주세요. 이 알림을 누르면 입력 칸이 열려요 (4분 안).`, "/?tab=sales", undefined, "nj-ecount-auth");
        } catch {} })());
        return new Response(JSON.stringify(need), { headers: corsHeaders });
      }
      let b = {}; try { b = await request.json(); } catch { return new Response(JSON.stringify({ error: "본문을 읽지 못했습니다" }), { status: 400, headers: corsHeaders }); }
      // 재고현황을 읽어 왔으면(재고 새로고침) 재고에 반영 — 검사는 ecountSyncStock(robot) 이 한다
      const onStock = (st) => ecountRobotStock(env, st, dev === "github" ? "GitHub 로봇" : `${relayDevLabel(dev)} 로봇`);
      try { return new Response(JSON.stringify(await websalesPush(env, b, dev, { onStock })), { headers: corsHeaders }); }
      catch (e) { return new Response(JSON.stringify({ ok: false, error: `서버 처리 실패: ${e?.message ?? e}` }), { status: 500, headers: corsHeaders }); }
    }
    // 송장 사진·PDF 읽기 (매입 현황 「송장 사진 입고」) — GET: 서버 키 있는지 / POST {images,supplier,names}: 읽은 품목 (로그인 필요)
    // 재무제표(손익계산서) PDF·사진 → 항목 읽기 (경영 대시보드 「실 순이익·종합소득세 예상」, 로그인 필요). 파일은 보관하지 않는다.
    if (url.pathname.startsWith("/api/ai/")) return handleAiApi(request, env, url);   // AI 가계부(쓴 돈·한도)와 앱의 캡쳐·세무 메일 읽기 (로그인 필요)
    if (url.pathname === "/api/fin/read" && request.method === "POST") {
      let b = {}; try { b = await request.json(); } catch { return new Response(JSON.stringify({ ok: false, error: "본문을 읽지 못했습니다" }), { status: 400, headers: corsHeaders }); }
      return new Response(JSON.stringify(await finRead(env, b)), { headers: corsHeaders });
    }
    if (url.pathname === "/api/intake/ocr") {
      if (request.method !== "POST") return new Response(JSON.stringify({ configured: !!env.ANTHROPIC_API_KEY }), { headers: corsHeaders });
      let b = {}; try { b = await request.json(); } catch { return new Response(JSON.stringify({ ok: false, error: "본문을 읽지 못했습니다" }), { status: 400, headers: corsHeaders }); }
      return new Response(JSON.stringify(await invoiceOcr(env, b)), { headers: corsHeaders });
    }
    // 이카운트 판매현황 — 앱이 엑셀을 읽어 보낸 행 저장(POST /api/sales/import) · 기간 요약(GET /api/sales?from&to) (로그인 필요)
    if (url.pathname === "/api/sales/import" && request.method === "POST") {
      let b = {}; try { b = await request.json(); } catch { return new Response(JSON.stringify({ ok: false, error: "본문을 읽지 못했습니다" }), { status: 400, headers: corsHeaders }); }
      try { return new Response(JSON.stringify(await salesImport(env, b)), { headers: corsHeaders }); }
      catch (e) { return new Response(JSON.stringify({ ok: false, error: e?.message ?? String(e) }), { status: 500, headers: corsHeaders }); }
    }
    // 판매 로봇(맥이 이카운트 판매조회를 읽어 옴) — 앱 단추용 (로그인 필요). 핸드폰에서도 누를 수 있다.
    //   GET: 짧은 상태 / POST {from,to}: 그 기간 가져오기 요청 / POST {cancel:true}: 걸린 요청 취소
    if (url.pathname === "/api/sales/robot") {
      try {
        if (request.method === "POST") {
          let b = {}; try { b = await request.json(); } catch { return new Response(JSON.stringify({ ok: false, error: "본문을 읽지 못했습니다" }), { status: 400, headers: corsHeaders }); }
          const r = b && b.cancel ? await websalesCancel(env) : b && b.code != null ? await websalesAuthGive(env, b.code)
            : await websalesRequest(env, { mode: b.items ? "items" : "import", from: String(b.from || ""), to: String(b.to || ""), by: "app", only: b.via === "sms" ? "github" : "" });
          return new Response(JSON.stringify({ ...r, status: await websalesBrief(env) }), { headers: corsHeaders });
        }
        return new Response(JSON.stringify(await websalesBrief(env)), { headers: corsHeaders });
      } catch (e) { return new Response(JSON.stringify({ ok: false, error: e?.message ?? String(e) }), { status: 500, headers: corsHeaders }); }
    }
    // 뉴스 탭 — 구글 뉴스 RSS 를 서버가 직접 받아 JSON 으로 (?feed=ko-economy | fr-safety | fr-industry | global-fr, &fresh=1 이면 캐시 무시)
    if (url.pathname === "/api/news") {
      try { const r = await newsFeed(url.searchParams.get("feed") || "ko-economy", { fresh: url.searchParams.get("fresh") === "1", env }); return new Response(JSON.stringify(r), { status: r.ok ? 200 : 502, headers: corsHeaders }); }
      catch (e) { return new Response(JSON.stringify({ ok: false, error: e?.message ?? String(e) }), { status: 502, headers: corsHeaders }); }
    }
    // 거래처 주문 주기 — 재주문 레이더 (?from&to, 기본 최근 2년)
    // 거래처별 월별 매출 — ?from=YYYY-MM-DD&to=YYYY-MM-DD (기본: 2년 전 1월 1일 ~ 오늘)
    if (url.pathname === "/api/sales/monthly") {
      const ok = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d || "");
      const today = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
      const from = ok(url.searchParams.get("from")) ? url.searchParams.get("from") : `${Number(today.slice(0, 4)) - 2}-01-01`;
      const to = ok(url.searchParams.get("to")) ? url.searchParams.get("to") : today;
      if (from > to) return new Response(JSON.stringify({ error: "기간이 거꾸로입니다" }), { status: 400, headers: corsHeaders });
      try { return new Response(JSON.stringify(await salesMonthly(env, from, to)), { headers: corsHeaders }); }
      catch (e) { return new Response(JSON.stringify({ error: e?.message ?? String(e) }), { status: 500, headers: corsHeaders }); }
    }
    if (url.pathname === "/api/sales/cadence") {
      const ok = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d || "");
      const today = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
      const from = ok(url.searchParams.get("from")) ? url.searchParams.get("from") : `${Number(today.slice(0, 4)) - 2}${today.slice(4)}`;
      const to = ok(url.searchParams.get("to")) ? url.searchParams.get("to") : today;
      try { return new Response(JSON.stringify(await salesCadence(env, from, to)), { headers: corsHeaders }); }
      catch (e) { return new Response(JSON.stringify({ error: e?.message ?? String(e) }), { status: 500, headers: corsHeaders }); }
    }
    // 재주문 레이더 표시 — GET: 전체 / POST {client, kind:"contact"|"snooze"|null, until?}
    if (url.pathname === "/api/sales/marks") {
      let b = null;
      if (request.method === "POST") { try { b = await request.json(); } catch { return new Response(JSON.stringify({ ok: false, error: "본문을 읽지 못했습니다" }), { status: 400, headers: corsHeaders }); } }
      try { return new Response(JSON.stringify(await reorderMarks(env, b)), { headers: corsHeaders }); }
      catch (e) { return new Response(JSON.stringify({ ok: false, error: e?.message ?? String(e) }), { status: 500, headers: corsHeaders }); }
    }
    // 그날 이카운트에 입력한 전표(전표 날짜와 상관없이) + 그 앞의 마지막 입력일 — ?day=YYYY-MM-DD (로그인 필요)
    if (url.pathname === "/api/sales/entered") {
      const day = url.searchParams.get("day") || "";
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return new Response(JSON.stringify({ error: "day 날짜가 필요합니다" }), { status: 400, headers: corsHeaders });
      try { return new Response(JSON.stringify(await salesEntered(env, day)), { headers: corsHeaders }); }
      catch (e) { return new Response(JSON.stringify({ error: e?.message ?? String(e) }), { status: 500, headers: corsHeaders }); }
    }
    // 「같은 제품 묶기」에서 묶고 떼어 낸 것 저장 — POST { set: { 이름: 묶음 | "=" | "" | null } } (로그인 필요)
    if (url.pathname === "/api/sales/products/groups" && request.method === "POST") {
      let b = {}; try { b = await request.json(); } catch {}
      try { const r = await prodGroupsSet(env, b && b.set); return new Response(JSON.stringify(r), { status: r.ok ? 200 : 400, headers: corsHeaders }); }
      catch (e) { return new Response(JSON.stringify({ ok: false, error: e?.message ?? String(e) }), { status: 500, headers: corsHeaders }); }
    }
    // 전표별 품목 줄 — ?day=YYYY-MM-DD (그날 전표들) / 품목별 월 매출 — ?from&to (3년까지)
    if (url.pathname === "/api/sales/items" || url.pathname === "/api/sales/products") {
      const ok = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d || ""), g = (k) => url.searchParams.get(k) || "";
      const day = url.pathname.endsWith("/items"), bad = (error) => new Response(JSON.stringify({ ok: false, error }), { status: 400, headers: corsHeaders });
      if (day ? !ok(g("day")) : !ok(g("from")) || !ok(g("to")) || g("from") > g("to")) return bad("날짜가 필요합니다");
      if (!day && Date.parse(g("to")) - Date.parse(g("from")) > 1100 * 864e5) return bad("한 번에 3년까지만 볼 수 있습니다");
      try { return new Response(JSON.stringify(day ? await salesItemsDay(env, g("day")) : await salesProductsMonthly(env, g("from"), g("to"))), { headers: corsHeaders }); }
      catch (e) { return new Response(JSON.stringify({ ok: false, error: e?.message ?? String(e) }), { status: 500, headers: corsHeaders }); }
    }
    if (url.pathname === "/api/sales") {
      const ok = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d || "");
      const from = url.searchParams.get("from"), to = url.searchParams.get("to");
      if (!ok(from) || !ok(to)) return new Response(JSON.stringify({ error: "from·to 날짜가 필요합니다" }), { status: 400, headers: corsHeaders });
      try { return new Response(JSON.stringify(await salesSummary(env, from, to)), { headers: corsHeaders }); }
      catch (e) { return new Response(JSON.stringify({ error: e?.message ?? String(e) }), { status: 500, headers: corsHeaders }); }
    }
    // 출고(판매) 추정 — ?from=YYYY-MM-DD&to=YYYY-MM-DD (로그인 필요)
    if (url.pathname === "/api/ecount/moves") {
      const ok = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d || "");
      const from = url.searchParams.get("from"), to = url.searchParams.get("to");
      if (!ok(from) || !ok(to)) return new Response(JSON.stringify({ error: "from·to 날짜가 필요합니다" }), { status: 400, headers: corsHeaders });
      try { return new Response(JSON.stringify(await stockMoves(env, from, to)), { headers: corsHeaders }); }
      catch (e) { return new Response(JSON.stringify({ error: e?.message ?? String(e) }), { status: 500, headers: corsHeaders }); }
    }
    // 새로고침 — 정해진 시간 없이, 앱의 「새로고침」 단추(또는 Claude)가 부를 때만 가져온다
    if (url.pathname === "/api/ecount/sync" && request.method === "POST") {
      let b = {}; try { b = await request.json(); } catch {}
      const r = await ecountRequest(env, "app", { cancel: !!b.cancel });
      return new Response(JSON.stringify(r), { status: r.configured === false ? 503 : 200, headers: corsHeaders });
    }

    // 은행 문자 → 입금함 (공개, 토큰 검증) / 문자 주소 발급·상태 (로그인)
    if (url.pathname.startsWith("/api/bank/sms/")) return handleBankSmsPublic(request, env, url, ctx);
    // 말로 묻는 회사 비서 — 단축어(토큰 주소) / 앱 마이크·관리(로그인)
    if (url.pathname.startsWith("/api/voice/ask/")) return handleVoicePublic(request, env, url);
    if (url.pathname.startsWith("/api/voice/")) return handleVoiceApp(request, env, url);
    // 실시간 회의록 — 회의 중 받아쓰기를 Claude 가 요약 (로그인 필요, 저장은 앱)
    if (url.pathname === "/api/meeting/summarize") return handleMeetingApi(request, env, corsHeaders);
    // 회의 녹음 조각 → 받아쓰기 (Workers AI 위스퍼, 로그인 필요, 녹음은 남기지 않음)
    if (url.pathname === "/api/meeting/transcribe") return handleMeetingTranscribe(request, env, corsHeaders);
    // 회의 카드뉴스 그림 (로그인 필요) — 회의록 자료와 따로 두고 볼 때만 내려받는다
    if (url.pathname.startsWith("/api/meeting/cards/")) return handleMeetingCards(request, env, corsHeaders, decodeURIComponent(url.pathname.slice("/api/meeting/cards/".length)));
    if (url.pathname.startsWith("/api/bank/smskey/")) return handleBankSmsAdmin(request, env, url);
    if (url.pathname.startsWith("/api/bank/")) {
      return handleBankApi(request, env, url);
    }

    // Claude 커스텀 커넥터용 MCP 서버 (Streamable HTTP, authless)
    if (url.pathname === "/mcp" || url.pathname === "/mcp/") {
      return handleMcp(request, env, url);
    }

    // 그 외 모든 요청은 정적 자산 (index.html 등)
    return env.ASSETS.fetch(request);
  },

  // Cron Trigger 자동 실행 진입점.
  // wrangler.jsonc의 triggers.crons에 등록된 스케줄이 발동하면 호출됨.
  // event.cron 값으로 어떤 스케줄이 호출됐는지 분기.
  // ctx.waitUntil은 Worker가 백그라운드 작업 완료까지 살아있도록 보장 (장기 fetch에 필수).
  async scheduled(event, env, ctx) {
    console.log(`[scheduled] cron 실행: ${event.cron} @ ${new Date(event.scheduledTime).toISOString()}`);

    // KST 03:00 (UTC 18:00) — 입찰 데이터 폴링
    if (event.cron === "0 18 * * *") {
      ctx.waitUntil(
        runDailyPoll(env)
          .then((result) => console.log(`[scheduled] 일일 폴링 완료:`, result))
          .catch((err) => console.error(`[scheduled] 일일 폴링 실패:`, err?.message ?? err))
      );
      return;
    }

    // KST 08:30 (UTC 23:30) — 이메일 알림 발송 + 카카오톡 아침 일정 브리핑
    // (카카오는 별도 cron을 추가하면 5개 한도에 걸릴 수 있어 이 아침 슬롯에 합쳐 발송)
    if (event.cron === "30 23 * * *") {
      const appUrl = "https://fr-workwear-app.njsafety91.workers.dev";
      ctx.waitUntil(
        sendTenderNotification(env, appUrl)
          .then((result) => console.log(`[scheduled] 이메일 알림 완료:`, result))
          .catch((err) => console.error(`[scheduled] 이메일 알림 실패:`, err?.message ?? err))
      );
      ctx.waitUntil(
        sendKakaoDailyBriefing(env)
          .then((r) => console.log(`[scheduled] 카카오 브리핑:`, r))
          .catch((err) => console.error(`[scheduled] 카카오 브리핑 실패:`, err?.message ?? err))
      );
      // 카카오 '나와의 채팅'은 푸시가 오지 않는다(메모 취급). 폰 알림은 웹 푸시로 따로 보낸다.
      ctx.waitUntil(
        sendPushDailyBriefing(env)
          .then((r) => console.log(`[scheduled] 웹 푸시 브리핑:`, r))
          .catch((err) => console.error(`[scheduled] 웹 푸시 브리핑 실패:`, err?.message ?? err))
      );
      return;
    }

    // KST 09:00, 14:00 (UTC 00:00, 05:00) — Phase 4A 마감 임박 점검
    if (event.cron === "0 0,5 * * *") {
      const appUrl = "https://fr-workwear-app.njsafety91.workers.dev";
      ctx.waitUntil(
        runDeadlineCheck(env, appUrl)
          .then((result) => console.log(`[scheduled] 마감 임박 점검 완료:`, result))
          .catch((err) => console.error(`[scheduled] 마감 임박 점검 실패:`, err?.message ?? err))
      );
      return;
    }

    // KST 11:00, 16:00 (UTC 02:00, 07:00) — Phase 4B 변경이력 폴링
    if (event.cron === "0 2,7 * * *") {
      const appUrl = "https://fr-workwear-app.njsafety91.workers.dev";
      ctx.waitUntil(
        runChangeHistoryPoll(env, appUrl)
          .then((result) => console.log(`[scheduled] 변경이력 폴링 완료:`, result))
          .catch((err) => console.error(`[scheduled] 변경이력 폴링 실패:`, err?.message ?? err))
      );
      return;
    }

    console.warn(`[scheduled] 등록되지 않은 cron 스케줄: ${event.cron}`);
  },
};

export default {
  // 어느 경로에서 예외가 나도 Cloudflare 오류 화면(1101) 대신 JSON 오류 + CORS 머리글로 답한다 — 앱·단축어·중계 컴퓨터가 「서버 오류」를 제대로 알아듣게
  async fetch(request, env, ctx) {
    try { return await app.fetch(request, env, ctx); }
    catch (e) {
      console.error("[fetch] 처리 중 예외:", e?.stack || e);
      return new Response(JSON.stringify({ ok: false, error: `서버 처리 중 오류: ${String(e?.message ?? e).slice(0, 300)}` }), { status: 500, headers: corsHeaders });
    }
  },
  scheduled: (event, env, ctx) => app.scheduled(event, env, ctx),
};

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Content-Type": "application/json; charset=utf-8",
};

async function handleNotionApi(request, env, url) {
  if (!env.NOTION_TOKEN || !env.NOTION_TODO_DSID) {
    return new Response(JSON.stringify({
      error: "NOTION_TOKEN 또는 NOTION_TODO_DSID 환경변수가 설정되지 않았습니다."
    }), { status: 500, headers: corsHeaders });
  }

  const notionHeaders = {
    "Authorization": `Bearer ${env.NOTION_TOKEN}`,
    "Notion-Version": NOTION_VERSION,
    "Content-Type": "application/json",
  };

  // 회의록은 별도 DB(회의 진행 내역)를 쓴다 — 라우팅을 먼저 가로챈다.
  if (url.pathname.startsWith("/api/notion/meeting")) {
    return handleNotionMeeting(request, env, url, notionHeaders);
  }

  // /api/notion/todo            → POST(생성)
  // /api/notion/todo/<pageId>   → PATCH(수정), DELETE(아카이브)
  const m = url.pathname.match(/^\/api\/notion\/todo(?:\/([a-zA-Z0-9-]+))?\/?$/);
  if (!m) {
    return new Response(JSON.stringify({ error: "Not found" }), { status: 404, headers: corsHeaders });
  }
  const pageId = m[1];

  // 생성·수정·보관은 커넥터(add_todo·update_todo)와 같은 함수를 쓴다 — worker-src/notiontodo.js
  const reply = (r, okBody) => r.ok
    ? new Response(JSON.stringify(okBody), { status: 200, headers: corsHeaders })
    : new Response(JSON.stringify({ error: r.error, ...(r.details ? { details: r.details } : {}) }), { status: r.status || 500, headers: corsHeaders });
  try {
    if (request.method === "POST" && !pageId) {
      const body = await request.json();
      const r = await notionTodoCreate(env, body);
      return reply(r, { notionPageId: r.notionPageId, url: r.url });
    }

    if (request.method === "PATCH" && pageId) {
      const body = await request.json();
      return reply(await notionTodoPatch(env, pageId, body), { ok: true });
    }

    if (request.method === "DELETE" && pageId) {
      return reply(await notionTodoArchive(env, pageId), { ok: true });
    }

    return new Response(JSON.stringify({ error: "지원하지 않는 메서드/경로" }), { status: 405, headers: corsHeaders });
  } catch (e) {
    return new Response(JSON.stringify({ error: e.message || "내부 오류" }), { status: 500, headers: corsHeaders });
  }
}

// Firebase RTDB 프록시
//
// 경로 매핑:
//   /api/sync                       → /frw.json            (메인 데이터: GET/PUT/PATCH)
//   /api/sync/sigs                  → /frw/_sigs.json      (섹션별 내용 지문: GET)
//   /api/sync/backup/YYYY-MM-DD[_HH] → /frw_backup_<slot>.json (백업 스냅샷: GET/PUT, 4시간 슬롯)
//
// 보안: FIREBASE_DB_SECRET가 Firebase RTDB ?auth= 쿼리에 자동 부착되어, Firebase 규칙은
// 'auth != null'로 잠가도 동작. 시크릿은 워커 환경에만 있고 클라이언트로 새지 않음.
async function handleFirebaseSync(request, env, url) {
  if (!env.FIREBASE_DB_SECRET) {
    return new Response(JSON.stringify({
      error: "FIREBASE_DB_SECRET 환경변수가 설정되지 않았습니다. wrangler secret put FIREBASE_DB_SECRET 로 등록하세요."
    }), { status: 500, headers: corsHeaders });
  }

  // 경로 매칭
  let fbPath;
  if (url.pathname === "/api/sync" || url.pathname === "/api/sync/") {
    fbPath = "/frw.json";
  } else if (url.pathname === "/api/sync/rev") {
    // (레거시) 전역 리비전 번호 — _revs 도입 후 미사용. 하위호환 위해 경로 유지.
    fbPath = "/frw/_rev.json";
  } else if (url.pathname === "/api/sync/backups") {
    // 백업 슬롯 목록만. 루트를 shallow 로 읽어 키 이름만 받는다(본문 미수신).
    const r = await fetch(`https://${FB_HOST}/.json?shallow=true&auth=${encodeURIComponent(env.FIREBASE_DB_SECRET)}`);
    if (!r.ok) return new Response(JSON.stringify({ error: `Firebase ${r.status}` }), { status: 502, headers: corsHeaders });
    const root = (await r.json()) || {};
    const slots = Object.keys(root).filter(k => k.startsWith("frw_backup_")).map(k => k.slice("frw_backup_".length)).sort().reverse();
    return new Response(JSON.stringify({ slots }), { status: 200, headers: corsHeaders });
  } else if (url.pathname === "/api/sync/sigs") {
    // 섹션별 내용 지문 {n,m} — 저장 전에 "사고 수준으로 줄어드는 저장"인지 판정하는 데 쓴다.
    fbPath = "/frw/_sigs.json";
  } else if (/^\/api\/sync\/section\/[A-Za-z][A-Za-z0-9]{1,40}$/.test(url.pathname)) {
    // 충돌 자동 병합용 — 그 섹션만 읽는다(GET 전용). 예전엔 입금내역·미수금 원장·플래너만 열려 있어,
    // 끊긴 동안 고친 일정·장부 등을 다시 연결됐을 때 합치지 못했다(앱이 켜진 채 연결된 경우). 이름은 글자·숫자만(_revs 등 내부 키 제외).
    if (request.method !== "GET") return new Response(JSON.stringify({ error: "GET 만 됩니다" }), { status: 405, headers: corsHeaders });
    fbPath = `/frw/${url.pathname.split("/").pop()}.json`;
  } else if (url.pathname === "/api/sync/revs") {
    // 섹션별 충돌 감지용 리비전 맵 (경량 GET). frw 전체를 받지 않고 _revs 객체만 조회.
    fbPath = "/frw/_revs.json";
  } else {
    // YYYY-MM-DD (일일) 또는 YYYY-MM-DD_HH (4시간 슬롯) 둘 다 허용
    const m = url.pathname.match(/^\/api\/sync\/backup\/(\d{4}-\d{2}-\d{2}(?:_\d{2}(?:\d{2})?)?)\/?$/);
    if (!m) {
      return new Response(JSON.stringify({ error: "Not found", path: url.pathname }), { status: 404, headers: corsHeaders });
    }
    fbPath = `/frw_backup_${m[1]}.json`;
    // 자동 백업 슬롯(하루·4시간 = 분이 없는 이름)은 한 번만, 서버가 가진 값으로 만든다.
    // 예전엔 기기마다 자기 로컬 값으로 같은 슬롯을 다시 써서, 오래된 기기 자료가 정상 백업을 덮었다.
    // (분까지 있는 _HHMM 은 사람이 누른 백업·되돌리기 직전 안전 사본 — 보낸 값을 그대로 쓴다)
    if (request.method === "PUT" && !/_\d{4}$/.test(m[1])) return syncBackupOnce(env, m[1]);
  }

  // 허용 메서드 화이트리스트
  const method = request.method;
  if (!["GET", "PUT", "PATCH"].includes(method)) {
    return new Response(JSON.stringify({ error: `메서드 ${method} 미지원 (GET/PUT/PATCH만 허용)` }), { status: 405, headers: corsHeaders });
  }
  // 메인 데이터 PATCH 에 판 번호(_revs/<섹션>)가 실려 있으면 조건부로 쓴다 — 두 기기가 같은 판 번호로 서로 덮는 것 방지
  if (method === "PATCH" && fbPath === "/frw.json") return syncPatchGuarded(request, env);

  // Firebase 호출
  const fbUrl = `https://${FB_HOST}${fbPath}?auth=${encodeURIComponent(env.FIREBASE_DB_SECRET)}`;
  const body = method === "GET" ? undefined : await request.text();
  try {
    const res = await fetch(fbUrl, {
      method,
      headers: { "Content-Type": "application/json" },
      body,
    });
    const text = await res.text();
    // Firebase 응답을 그대로 전달 (단, 시크릿이 헤더에 들어가지 않게 자체 corsHeaders로 응답)
    return new Response(text, {
      status: res.status,
      headers: corsHeaders,
    });
  } catch (e) {
    return new Response(JSON.stringify({ error: e.message || "Firebase 프록시 오류" }), { status: 502, headers: corsHeaders });
  }
}

// ── 판 번호 조건부 저장 ──
// 앱은 「서버 판 번호 확인 → 저장」 사이에 틈이 있다. 그 틈에 다른 기기가 저장하면 두 기기가 같은 판 번호(N+1)를 쓰고,
// 먼저 쓴 쪽 변경이 아무 표시 없이 사라졌다. 그래서 서버가 판 번호를 「잡고(_wip_<섹션>)」 → 데이터를 쓰고 → 판 번호를 올린다.
//  ① _revs 를 ETag 조건부(if-match)로 다시 써서 그 섹션을 잡는다. 잡는 조건: 올리려는 번호 = 서버 번호 + 1 (서버에 번호가 없으면 첫 저장),
//     그리고 다른 저장이 그 섹션을 잡고 있지 않음. 하나라도 어긋나면 아무것도 쓰지 않고 409 → 앱은 다시 읽고 합친다.
//  ② 데이터(+지문)를 PATCH.  ③ _revs 를 다시 조건부로 써서 번호를 올리고 잡은 표시를 푼다.
// 번호는 데이터보다 늦게 올라가므로, 다른 기기가 「새 번호 + 옛 데이터」를 받는 일이 없다(반대로 「옛 번호 + 새 데이터」는 한 번 더 받을 뿐 무해).
// 옛 앱도 같은 PATCH 를 보내므로 같은 보호를 받는다(거절되면 옛 앱도 다시 읽고 합치는 길로 간다).
const SYNC_WIP_TTL = 60000;   // 잡은 채 서버가 멈췄을 때 이 시간이 지나면 풀린 것으로 본다
const syncJson = (obj, status) => new Response(JSON.stringify(obj), { status, headers: corsHeaders });
async function fbRevsTagged(env) {
  const res = await fetch(`https://${FB_HOST}/frw/_revs.json?auth=${encodeURIComponent(env.FIREBASE_DB_SECRET)}`, { headers: { "X-Firebase-ETag": "true" } });
  if (!res.ok) throw new Error(`Firebase ${res.status}`);
  const v = await res.json();
  return { etag: res.headers.get("ETag"), revs: v && typeof v === "object" && !Array.isArray(v) ? v : {} };
}
async function fbRevsPutIfMatch(env, revs, etag) {
  const res = await fetch(`https://${FB_HOST}/frw/_revs.json?auth=${encodeURIComponent(env.FIREBASE_DB_SECRET)}`, {
    method: "PUT", headers: { "Content-Type": "application/json", "if-match": etag || "" }, body: JSON.stringify(revs),
  });
  if (res.status === 412) return false;
  if (!res.ok) throw new Error(`Firebase ${res.status}`);
  return true;
}
const syncWipLive = (w, now) => !!w && typeof w === "object" && Number(w.at) > now - SYNC_WIP_TTL;
async function syncPatchGuarded(request, env) {
  const text = await request.text();
  let body;
  try { body = JSON.parse(text); } catch { return syncJson({ error: "JSON 이 아닙니다" }, 400); }
  if (!body || typeof body !== "object" || Array.isArray(body)) return syncJson({ error: "객체만 됩니다" }, 400);
  const claims = {}, data = {};
  for (const [k, v] of Object.entries(body)) {
    const mm = /^_revs\/([A-Za-z][A-Za-z0-9]{0,60})$/.exec(k);
    if (mm) claims[mm[1]] = v; else data[k] = v;
  }
  const secs = Object.keys(claims);
  const S = env.FIREBASE_DB_SECRET;
  const patch = (obj) => fetch(`https://${FB_HOST}/frw.json?auth=${encodeURIComponent(S)}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(obj) });
  try {
    if (!secs.length) {   // 판 번호 없는 저장(지문만 심기 등) — 예전처럼 그대로
      const res = await patch(data);
      return new Response(await res.text(), { status: res.status, headers: corsHeaders });
    }
    for (const s of secs) if (typeof claims[s] !== "number" || !Number.isFinite(claims[s])) return syncJson({ error: `판 번호가 숫자가 아닙니다: ${s}` }, 400);
    // ① 잡기
    const id = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    let held = false;
    for (let i = 0; i < 8 && !held; i++) {
      const now = Date.now();
      const { etag, revs } = await fbRevsTagged(env);
      const bad = secs.filter((s) => syncWipLive(revs[`_wip_${s}`], now) || (revs[s] != null && revs[s] !== claims[s] - 1));
      if (bad.length) {
        const shown = {}; for (const [k, v] of Object.entries(revs)) if (!k.startsWith("_wip_")) shown[k] = v;
        return syncJson({ error: "rev_conflict", sections: bad, revs: shown }, 409);
      }
      const next = {};
      for (const [k, v] of Object.entries(revs)) if (!(k.startsWith("_wip_") && !syncWipLive(v, now))) next[k] = v;   // 오래된 잡은 표시는 치운다
      for (const s of secs) next[`_wip_${s}`] = { id, at: now, to: claims[s] };
      held = await fbRevsPutIfMatch(env, next, etag);
    }
    if (!held) return syncJson({ error: "rev_busy", sections: secs }, 409);
    // 잡은 표시 풀기 (+ 성공했으면 번호 올리기). 그 사이 MCP 가 번호를 올렸으면 그보다 하나 더 올린다(번호가 뒤로 가지 않게).
    const release = async (bump) => {
      for (let i = 0; i < 8; i++) {
        const { etag, revs } = await fbRevsTagged(env);
        const next = { ...revs };
        for (const s of secs) {
          const w = revs[`_wip_${s}`];
          if (!w || w.id !== id) continue;   // 이미 남이 가져감(시간 초과) — 손대지 않는다
          delete next[`_wip_${s}`];
          if (bump) next[s] = (revs[s] == null || revs[s] === claims[s] - 1) ? claims[s] : Math.max(Number(revs[s]) || 0, claims[s] - 1) + 1;
        }
        if (await fbRevsPutIfMatch(env, next, etag)) return true;
      }
      return false;
    };
    // ② 데이터 쓰기
    let res;
    try { res = await patch(data); } catch (e) { await release(false).catch(() => {}); throw e; }
    const out = await res.text();
    if (!res.ok) { await release(false).catch(() => {}); return new Response(out, { status: res.status, headers: corsHeaders }); }
    // ③ 번호 올리기 — 못 올리면 앱이 다시 시도하게 실패로 돌려준다(잡은 표시는 시간이 지나면 풀린다)
    if (!(await release(true))) return syncJson({ error: "rev_release_failed" }, 503);
    return new Response(out, { status: res.status, headers: corsHeaders });
  } catch (e) {
    return syncJson({ error: e.message || "Firebase 프록시 오류" }, 502);
  }
}

// 자동 백업 슬롯 — 이미 있으면 쓰지 않고, 없으면 서버의 지금 값(/frw)을 그대로 복사한다. 앱이 보낸 본문은 쓰지 않는다.
function syncBackupValid(d) {   // index.html 의 validateBackupData 와 같은 기준
  if (!d || typeof d !== "object") return false;
  if (!["materials", "products", "clients", "ledgers", "orders", "yearlyRevenue"].some((k) => d[k] !== undefined && d[k] !== null)) return false;
  if (d.yearlyRevenue != null && !Array.isArray(d.yearlyRevenue)) return false;
  return true;
}
async function syncBackupOnce(env, slot) {
  const S = encodeURIComponent(env.FIREBASE_DB_SECRET);
  try {
    const ex = await fetch(`https://${FB_HOST}/frw_backup_${slot}.json?shallow=true&auth=${S}`);
    if (!ex.ok) return syncJson({ error: `Firebase ${ex.status}` }, 502);
    if ((await ex.json()) != null) return syncJson({ ok: true, skipped: "exists" }, 200);
    const cur = await fetch(`https://${FB_HOST}/frw.json?auth=${S}`);
    if (!cur.ok) return syncJson({ error: `Firebase ${cur.status}` }, 502);
    const text = await cur.text();
    let d = null; try { d = JSON.parse(text); } catch { /* 아래에서 거른다 */ }
    if (!syncBackupValid(d)) return syncJson({ ok: false, skipped: "invalid" }, 200);
    const res = await fetch(`https://${FB_HOST}/frw_backup_${slot}.json?auth=${S}`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: text });
    return syncJson({ ok: res.ok }, res.ok ? 200 : 502);
  } catch (e) {
    return syncJson({ error: e.message || "백업 실패" }, 502);
  }
}

// 웹앱 todo → 노션 properties 매핑
//   text                → 이름 (title)
//   date / endDate      → 업무 기간 (date.start / date.end)
//                          - date 만 있으면 단일 일자 (date.end 미설정)
//                          - endDate 도 있으면 기간 (date.start ~ date.end)
//                          - date null/빈문자열이면 업무 기간 자체 제거
//   done                → 완료 (checkbox) + 상태 구분 (status: 시작 전 / 완료)


// ─── 노션 회의록 연동 (「회의 진행 내역」 DB) ───
// 일정 To Do와 다른 DB라 핸들러를 분리했다. 속성 스키마:
//   회의 제목(title) / 날짜(date) / 회의 유형(select) / 관련(multi_select)
//   주요 결정 & 액션 아이템(rich_text) / 참석자(person) / 첨부파일(file)
// 참석자·첨부파일은 노션 계정·파일 업로드가 필요해 속성으로는 못 쓴다.
//   참석자 → 본문 첫 줄("참석: …")로 기록, 첨부 → 앱에만 보관(본문에 개수만 표기).
function buildMeetingProperties(body) {
  const props = {};
  if (body.title !== undefined) {
    props["회의 제목"] = { title: [{ text: { content: String(body.title || "").slice(0, 1900) } }] };
  }
  if (body.date !== undefined) {
    props["날짜"] = body.date ? { date: { start: body.date } } : { date: null };
  }
  if (body.meetingType !== undefined) {
    props["회의 유형"] = body.meetingType ? { select: { name: body.meetingType } } : { select: null };
  }
  if (body.tags !== undefined) {
    props["관련"] = { multi_select: (body.tags || []).filter(Boolean).map((name) => ({ name })) };
  }
  if (body.summary !== undefined) {
    props["주요 결정 & 액션 아이템"] = { rich_text: [{ text: { content: String(body.summary || "").slice(0, 1900) } }] };
  }
  return props;
}

const mkText = (s) => [{ type: "text", text: { content: String(s || "").slice(0, 1900) } }];

function buildMeetingBlocks(body) {
  const blocks = [];
  const attendees = (body.attendees || []).filter(Boolean);
  if (attendees.length) {
    blocks.push({ object: "block", type: "paragraph", paragraph: { rich_text: mkText(`참석: ${attendees.join(", ")}`) } });
  }
  const items = (body.items || []).map((s) => String(s || "").trim()).filter(Boolean);
  if (items.length) {
    blocks.push({ object: "block", type: "heading_3", heading_3: { rich_text: mkText("회의록") } });
    for (const it of items.slice(0, 90)) {
      blocks.push({ object: "block", type: "numbered_list_item", numbered_list_item: { rich_text: mkText(it) } });
    }
  }
  if (body.memo && String(body.memo).trim()) {
    blocks.push({ object: "block", type: "heading_3", heading_3: { rich_text: mkText("메모") } });
    for (const line of String(body.memo).split(/\r?\n/).slice(0, 30)) {
      blocks.push({ object: "block", type: "paragraph", paragraph: { rich_text: mkText(line) } });
    }
  }
  const actions = (body.actions || []).filter((a) => a && String(a.text || "").trim());
  if (actions.length) {
    blocks.push({ object: "block", type: "heading_3", heading_3: { rich_text: mkText("액션 아이템") } });
    for (const a of actions.slice(0, 60)) {
      const meta = [a.owner, a.due].filter(Boolean).join(" · ");
      blocks.push({
        object: "block", type: "to_do",
        to_do: { checked: !!a.done, rich_text: mkText(`${a.text}${meta ? ` (${meta})` : ""}`) },
      });
    }
  }
  const attCount = Number(body.attCount || 0);
  if (attCount > 0) {
    blocks.push({ object: "block", type: "paragraph", paragraph: { rich_text: mkText(`첨부 ${attCount}개 — NJ SAFETY 앱 회의록에 보관`) } });
  }
  return blocks;
}

// 노션 페이지 → 앱 레코드. rich_text 배열을 평문으로 합친다.
const rtPlain = (rt) => (rt || []).map((t) => t.plain_text ?? t?.text?.content ?? "").join("");

function parseMeetingPage(page) {
  const p = page.properties || {};
  return {
    notionPageId: page.id,
    notionUrl: page.url || "",
    title: rtPlain(p["회의 제목"]?.title) || "(제목 없음)",
    date: p["날짜"]?.date?.start ? String(p["날짜"].date.start).slice(0, 10) : "",
    meetingType: p["회의 유형"]?.select?.name || "",
    tags: (p["관련"]?.multi_select || []).map((o) => o.name),
    summary: rtPlain(p["주요 결정 & 액션 아이템"]?.rich_text),
    lastEdited: page.last_edited_time || "",
  };
}

// 본문 블록 → { items, memo, actions, attendees }
function parseMeetingBlocks(results) {
  const items = [], memoLines = [], actions = [];
  // 기본 구획은 "items" — 앱이 만든 글은 「회의록」 제목으로 시작하지만, 사람이 노션에서
  // 직접 쓴 기존 회의록은 제목 없이 "1.납기일정…" 평문으로 바로 시작한다. ""로 두면 전부 버려짐.
  let attendees = [], section = "items";
  for (const b of results || []) {
    if (b.type === "heading_1" || b.type === "heading_2" || b.type === "heading_3") {
      const h = rtPlain(b[b.type]?.rich_text).trim();
      if (/액션|할\s*일|todo|action/i.test(h)) { section = "actions"; continue; }
      if (/메모|비고/.test(h)) { section = "memo"; continue; }
      section = "items";
      // 구획 이름이 아닌 제목은 내용이다. 노션에서 회의록을 제목 블록만으로 쓴 경우
      // (「가온 방염복 봉제 시작.」처럼) 여기서 버리면 본문이 통째로 사라진다.
      if (h && !/^(회의록|회의\s*내용|논의\s*내용)$/.test(h)) items.push(h.replace(/^\s*\d+\s*[.)]\s*/, ""));
      continue;
    }
    if (b.type === "to_do") {
      const raw = rtPlain(b.to_do?.rich_text);
      const m = raw.match(/^(.*?)\s*\(([^()]*)\)\s*$/);
      const meta = m ? m[2].split("·").map((s) => s.trim()) : [];
      const due = meta.find((s) => /^\d{4}-\d{2}-\d{2}$/.test(s)) || "";
      const owner = meta.find((s) => s && s !== due) || "";
      actions.push({ text: m ? m[1] : raw, owner, due, done: !!b.to_do?.checked });
      continue;
    }
    // 본문 줄은 블록 타입이 제각각이다 — 사람이 쓴 노션 회의록은 번호목록/불릿/문단이
    // 섞여 있다. 텍스트를 가진 블록은 한 갈래로 모아 동일하게 처리한다.
    const TEXTY = ["paragraph", "bulleted_list_item", "numbered_list_item", "quote", "callout", "toggle"];
    if (TEXTY.includes(b.type)) {
      const t = rtPlain(b[b.type]?.rich_text).trim();
      if (!t) continue;                                  // 줄 띄우기용 빈 블록은 버림
      if (/^참석:/.test(t)) { attendees = t.replace(/^참석:\s*/, "").split(",").map((s) => s.trim()).filter(Boolean); continue; }
      // 제목 대신 평문으로 쓴 구획 머리말("회의록", "액션 아이템" 등)도 구획 전환으로 처리
      if (/^(회의록|회의\s*내용|논의\s*내용)$/.test(t)) { section = "items"; continue; }
      if (/^(액션\s*아이템|할\s*일|todo)$/i.test(t)) { section = "actions"; continue; }
      if (/^(메모|비고)$/.test(t)) { section = "memo"; continue; }
      if (/^첨부 \d+개/.test(t)) continue;   // 앱이 다시 만들어주는 안내 줄
      if (section === "memo") memoLines.push(t);
      // 앱이 번호를 다시 매기므로 "1.", "2)" 같은 선행 번호는 떼어낸다(안 그러면 "1. 1.납기…").
      else items.push(t.replace(/^\s*\d+\s*[.)]\s*/, ""));
    }
  }
  return { items: items.filter(Boolean), memo: memoLines.join("\n"), actions, attendees };
}

// 노션 AI 회의노트(transcription 블록) 펼치기.
// 이 블록은 rich_text가 없어서 그냥 두면 본문이 통째로 비어 보인다.
// 실제 내용은 children.summary_block_id 아래에 heading/불릿/to_do로 들어 있으므로
// 그걸 가져와 일반 블록인 것처럼 끼워 넣는다.
async function expandTranscriptionBlocks(results, notionHeaders) {
  const out = [];
  for (const b of results || []) {
    if (b.type !== "transcription") { out.push(b); continue; }
    const title = rtPlain(b.transcription?.title);
    if (title) out.push({ type: "heading_3", heading_3: { rich_text: [{ plain_text: title }] } });
    const sid = b.transcription?.children?.summary_block_id;
    if (!sid) continue;
    const res = await fetch(`${NOTION_API}/blocks/${sid}/children?page_size=100`, { headers: notionHeaders });
    if (!res.ok) continue;
    const data = await res.json();
    for (const c of data.results || []) {
      out.push(c);
      // 요약은 불릿 아래에 하위 불릿이 한 겹 더 붙는 경우가 있다. 한 단계만 더 펼친다.
      if (!c.has_children) continue;
      const sub = await fetch(`${NOTION_API}/blocks/${c.id}/children?page_size=100`, { headers: notionHeaders });
      if (sub.ok) out.push(...((await sub.json()).results || []));
    }
  }
  return out;
}

// 앱이 직접 써 넣는 블록 타입. 본문 동기화 때 이것만 지운다 —
// 노션 AI 회의노트/이미지/파일/표처럼 앱이 만들지 않은 블록은 절대 건드리지 않는다.
const APP_BLOCK_TYPES = new Set(["paragraph", "heading_3", "numbered_list_item", "to_do"]);

// 본문 교체 — 노션은 블록 일괄 치환 API가 없어 기존 자식을 지우고 새로 붙인다.
async function replaceMeetingBlocks(pageId, blocks, notionHeaders) {
  const listRes = await fetch(`${NOTION_API}/blocks/${pageId}/children?page_size=100`, { headers: notionHeaders });
  if (listRes.ok) {
    const listed = await listRes.json();
    const results = listed.results || [];
    // 노션 AI 회의노트가 있는 페이지는 노션이 원본이다. 앱 본문으로 덮어쓰지 않는다.
    if (results.some((b) => b.type === "transcription")) return false;
    for (const b of results) {
      if (!APP_BLOCK_TYPES.has(b.type)) continue;
      await fetch(`${NOTION_API}/blocks/${b.id}`, { method: "DELETE", headers: notionHeaders });
    }
  }
  if (blocks.length) {
    await fetch(`${NOTION_API}/blocks/${pageId}/children`, {
      method: "PATCH", headers: notionHeaders, body: JSON.stringify({ children: blocks }),
    });
  }
  return true;
}

async function handleNotionMeeting(request, env, url, notionHeaders) {
  const dsid = env.NOTION_MEETING_DSID;
  if (!dsid) {
    return new Response(JSON.stringify({ error: "NOTION_MEETING_DSID 환경변수가 설정되지 않았습니다." }), { status: 500, headers: corsHeaders });
  }
  const m = url.pathname.match(/^\/api\/notion\/meeting(?:\/([a-zA-Z0-9-]+))?\/?$/);
  if (!m) return new Response(JSON.stringify({ error: "Not found" }), { status: 404, headers: corsHeaders });
  const pageId = m[1];

  try {
    // 목록 — 앱의 "노션에서 가져오기"용. 최신 회의부터.
    if (request.method === "GET" && !pageId) {
      const limit = Math.min(Number(url.searchParams.get("limit") || 25), 100);
      const res = await fetch(`${NOTION_API}/databases/${dsid}/query`, {
        method: "POST", headers: notionHeaders,
        body: JSON.stringify({ page_size: limit, sorts: [{ property: "날짜", direction: "descending" }] }),
      });
      const data = await res.json();
      if (!res.ok) return new Response(JSON.stringify({ error: data.message || `Notion HTTP ${res.status}` }), { status: res.status, headers: corsHeaders });
      return new Response(JSON.stringify({ meetings: (data.results || []).map(parseMeetingPage) }), { status: 200, headers: corsHeaders });
    }

    // 단건 상세 — 속성 + 본문 블록
    if (request.method === "GET" && pageId) {
      const [pRes, bRes] = await Promise.all([
        fetch(`${NOTION_API}/pages/${pageId}`, { headers: notionHeaders }),
        fetch(`${NOTION_API}/blocks/${pageId}/children?page_size=100`, { headers: notionHeaders }),
      ]);
      const pData = await pRes.json();
      if (!pRes.ok) return new Response(JSON.stringify({ error: pData.message || `Notion HTTP ${pRes.status}` }), { status: pRes.status, headers: corsHeaders });
      const bData = bRes.ok ? await bRes.json() : { results: [] };
      // ?raw=1 — 본문이 비어 보일 때 실제 블록 타입을 확인하는 진단용
      if (url.searchParams.get("raw") === "1") {
        return new Response(JSON.stringify({ types: (bData.results || []).map((b) => b.type), results: bData.results }), { status: 200, headers: corsHeaders });
      }
      const blocks = await expandTranscriptionBlocks(bData.results, notionHeaders);
      return new Response(JSON.stringify({ ...parseMeetingPage(pData), ...parseMeetingBlocks(blocks) }), { status: 200, headers: corsHeaders });
    }

    if (request.method === "POST" && !pageId) {
      const body = await request.json();
      if (!body.title) return new Response(JSON.stringify({ error: "title 필수" }), { status: 400, headers: corsHeaders });
      const res = await fetch(`${NOTION_API}/pages`, {
        method: "POST", headers: notionHeaders,
        body: JSON.stringify({
          parent: { database_id: dsid },
          properties: buildMeetingProperties(body),
          children: buildMeetingBlocks(body).slice(0, 100),
        }),
      });
      const data = await res.json();
      if (!res.ok) return new Response(JSON.stringify({ error: data.message || `Notion HTTP ${res.status}`, details: data }), { status: res.status, headers: corsHeaders });
      return new Response(JSON.stringify({ notionPageId: data.id, url: data.url }), { status: 200, headers: corsHeaders });
    }

    // 휴지통 복원 — 보관(archived) 처리된 페이지를 되살린다.
    // Notion은 archive를 soft delete로 다루므로 본문/속성이 그대로 남아 있고,
    // archived:false 한 번이면 원상복구된다. (30일 지나 영구삭제되면 불가)
    if (request.method === "PATCH" && pageId && url.searchParams.get("restore") === "1") {
      const res = await fetch(`${NOTION_API}/pages/${pageId}`, {
        method: "PATCH", headers: notionHeaders, body: JSON.stringify({ archived: false }),
      });
      const data = await res.json();
      if (!res.ok) return new Response(JSON.stringify({ error: data.message || `Notion HTTP ${res.status}` }), { status: res.status, headers: corsHeaders });
      return new Response(JSON.stringify({ ok: true, url: data.url }), { status: 200, headers: corsHeaders });
    }

    if (request.method === "PATCH" && pageId) {
      const body = await request.json();
      const res = await fetch(`${NOTION_API}/pages/${pageId}`, {
        method: "PATCH", headers: notionHeaders,
        body: JSON.stringify({ properties: buildMeetingProperties(body) }),
      });
      const data = await res.json();
      if (!res.ok) return new Response(JSON.stringify({ error: data.message || `Notion HTTP ${res.status}`, details: data }), { status: res.status, headers: corsHeaders });
      // 본문 동기화는 "덮어쓰기"라 기존 블록을 전부 지우고 다시 쓴다.
      // 앱 쪽 본문이 비어 있으면(가져오기 실패 등) 노션의 멀쩡한 회의록을 통째로 날리게 되므로,
      // 쓸 내용이 하나도 없을 땐 본문에 손대지 않는다. 속성만 갱신하고 끝.
      const nextBlocks = buildMeetingBlocks(body).slice(0, 100);
      let bodySynced = false;
      if (body.syncBody !== false && nextBlocks.length) {
        bodySynced = await replaceMeetingBlocks(pageId, nextBlocks, notionHeaders);
      }
      return new Response(JSON.stringify({ ok: true, bodySynced }), { status: 200, headers: corsHeaders });
    }

    if (request.method === "DELETE" && pageId) {
      const res = await fetch(`${NOTION_API}/pages/${pageId}`, {
        method: "PATCH", headers: notionHeaders, body: JSON.stringify({ archived: true }),
      });
      const data = await res.json();
      if (!res.ok) return new Response(JSON.stringify({ error: data.message || `Notion HTTP ${res.status}` }), { status: res.status, headers: corsHeaders });
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: corsHeaders });
    }

    return new Response(JSON.stringify({ error: "지원하지 않는 메서드/경로" }), { status: 405, headers: corsHeaders });
  } catch (e) {
    return new Response(JSON.stringify({ error: e.message || "내부 오류" }), { status: 500, headers: corsHeaders });
  }
}


// ─── 카카오톡 일정 알림 ───
// "나에게 보내기"(talk_message) 방식: 사장님 개인 카카오 계정으로 로그인 1회 →
// refresh token을 Firebase에 보관 → 매일 아침 cron이 오늘/내일 일정을 내 카톡으로 발송.
// 필요 시크릿: KAKAO_REST_KEY (카카오 개발자 앱의 REST API 키)
const KAKAO_TOKEN_PATH = "/frw_kakao.json";

async function fbGet(env, path) {
  const r = await fetch(`https://${FB_HOST}${path}?auth=${encodeURIComponent(env.FIREBASE_DB_SECRET)}`);
  return r.ok ? r.json() : null;
}
async function fbPut(env, path, data) {
  await fetch(`https://${FB_HOST}${path}?auth=${encodeURIComponent(env.FIREBASE_DB_SECRET)}`, {
    method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data),
  });
}

async function kakaoRefreshAccess(env) {
  const saved = await fbGet(env, KAKAO_TOKEN_PATH);
  if (!saved || !saved.refresh_token) throw new Error("카카오 미연결 — 앱 일정 탭에서 연결하세요");
  const body = new URLSearchParams({
    grant_type: "refresh_token", client_id: env.KAKAO_REST_KEY, refresh_token: saved.refresh_token,
  });
  const r = await fetch("https://kauth.kakao.com/oauth/token", {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body,
  });
  const j = await r.json();
  if (!j.access_token) throw new Error("토큰 갱신 실패: " + JSON.stringify(j).slice(0, 150));
  if (j.refresh_token) await fbPut(env, KAKAO_TOKEN_PATH, { ...saved, refresh_token: j.refresh_token, updated: Date.now() });
  return j.access_token;
}

async function kakaoSendMemo(env, text) {
  const access = await kakaoRefreshAccess(env);
  const body = new URLSearchParams({
    template_object: JSON.stringify({
      object_type: "text",
      text: text.slice(0, 950),
      link: { web_url: "https://fr-workwear-app.njsafety91.workers.dev", mobile_web_url: "https://fr-workwear-app.njsafety91.workers.dev" },
      button_title: "앱 열기",
    }),
  });
  const r = await fetch("https://kapi.kakao.com/v2/api/talk/memo/default/send", {
    method: "POST",
    headers: { "Authorization": `Bearer ${access}`, "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });
  const j = await r.json();
  if (j.result_code !== 0) throw new Error("발송 실패: " + JSON.stringify(j).slice(0, 150));
  return true;
}

// 오늘/내일 일정 + 입찰 마감 브리핑 텍스트 (KST 기준)
async function buildKakaoBriefing(env) {
  const data = await fbGet(env, "/frw.json") || {};
  const kstNow = new Date(Date.now() + 9 * 3600000);
  const day = (off) => new Date(kstNow.getTime() + off * 86400000).toISOString().slice(0, 10);
  const today = day(0), tomorrow = day(1);
  const inRange = (t, d) => {
    const s2 = (t.date || "").slice(0, 10), e2 = (t.endDate || t.date || "").slice(0, 10);
    return s2 && s2 <= d && d <= (e2 || s2);
  };
  const todos = (data.todos || []).filter(t => !t.done);
  const lines = [];
  // 급여일 2일 전·전날·당일 — 맨 위에 두어 폰 알림 미리보기에 바로 보이게
  const pays = upcomingPays(data, today, 2);
  if (pays.length) lines.push("[급여 송금]", ...payLines(pays), "");
  const tToday = todos.filter(t => inRange(t, today));
  const tTomorrow = todos.filter(t => inRange(t, tomorrow) && !inRange(t, today));
  if (tToday.length) lines.push("[오늘 일정]", ...tToday.map(t => "· " + t.text));
  if (tTomorrow.length) lines.push("", "[내일 일정]", ...tTomorrow.map(t => "· " + t.text));
  const bids = (data.bids || []).filter(b => b.status !== "종료" && (b.closeDate || "").slice(0, 10) >= today && (b.closeDate || "").slice(0, 10) <= tomorrow);
  if (bids.length) lines.push("", "[입찰 마감 임박]", ...bids.map(b => `· ${b.title} (마감 ${(b.closeDate || "").slice(5, 10)})`));
  if (!lines.some(l => l && !l.startsWith("["))) return null; // 알릴 것 없음 → 발송 생략
  const [y, m2, d2] = today.split("-");
  return `📅 NJ SAFETY ${+m2}/${+d2} 아침 브리핑\n\n` + lines.join("\n");
}

async function sendKakaoDailyBriefing(env) {
  if (!env.KAKAO_REST_KEY) return { skip: "KAKAO_REST_KEY 미설정" };
  const text = await buildKakaoBriefing(env);
  if (!text) return { skip: "오늘·내일 일정 없음" };
  await kakaoSendMemo(env, text);
  return { sent: true };
}

// ── 캘린더 구독 (.ics) ────────────────────────────────────────────
// 설정은 Firebase /frw_ics 에 { token, private, at } 로 둔다.
// 토큰을 새로 내면 이전 주소는 그 즉시 404 가 된다.
const ICS_PATH = "/frw_ics.json";

async function handleIcsFeed(request, env, url) {
  const m = /^\/api\/ics\/([A-Za-z0-9_-]{16,64})\.ics$/.exec(url.pathname);
  if (!m) return new Response("Not found", { status: 404 });
  const cfg = await fbGet(env, ICS_PATH);
  // 토큰 비교는 길이·내용이 모두 맞아야 통과 (타이밍 차이를 줄이려 한 번에 비교)
  if (!cfg || !cfg.token || cfg.token !== m[1]) return new Response("Not found", { status: 404 });

  // 섹션만 읽는다 — 애플이 기기마다 한 시간에 한 번꼴로 당겨가므로 전체 DB를 받으면 낭비다
  const todos = (await fbGet(env, "/frw/todos.json")) || [];
  const { text } = buildIcs(Array.isArray(todos) ? todos : [], {
    name: cfg.private ? "NJ SAFETY 일정(비공개)" : "NJ SAFETY 일정",
    private: !!cfg.private,
  });
  return new Response(text, {
    status: 200,
    headers: {
      "Content-Type": "text/calendar; charset=utf-8",
      "Content-Disposition": 'inline; filename="njsafety.ics"',
      "Cache-Control": "no-cache, max-age=0",
      "Access-Control-Allow-Origin": "*",
    },
  });
}

// 앱에서 쓰는 관리 API (여긴 로그인 필요 — /api/push 와 같은 게이트 뒤)
async function handleIcsAdminApi(request, env, url) {
  const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: corsHeaders });
  const cfg = (await fbGet(env, ICS_PATH)) || {};

  if (url.pathname === "/api/calfeed/status") {
    return json({ enabled: !!cfg.token, token: cfg.token || null, private: !!cfg.private, at: cfg.at || null });
  }
  // 새 주소 발급 (기존 주소는 즉시 막힌다)
  if (url.pathname === "/api/calfeed/issue" && request.method === "POST") {
    let b = {}; try { b = await request.json(); } catch {}
    const bytes = crypto.getRandomValues(new Uint8Array(24));
    const token = [...bytes].map(x => x.toString(16).padStart(2, "0")).join("").slice(0, 40);
    const next = { token, private: !!b.private, at: new Date().toISOString() };
    await fbPut(env, ICS_PATH, next);
    return json({ ok: true, ...next });
  }
  if (url.pathname === "/api/calfeed/disable" && request.method === "POST") {
    await fbPut(env, ICS_PATH, { token: "", private: !!cfg.private, at: new Date().toISOString() });
    return json({ ok: true, enabled: false });
  }
  if (url.pathname === "/api/calfeed/private" && request.method === "POST") {
    let b = {}; try { b = await request.json(); } catch {}
    await fbPut(env, ICS_PATH, { ...cfg, private: !!b.private, at: new Date().toISOString() });
    return json({ ok: true, private: !!b.private });
  }
  return json({ error: "Not found", path: url.pathname }, 404);
}

// ── 휴대폰 웹 푸시 ────────────────────────────────────────────────
// 구독은 Firebase /frw_push 에 { <id>: {endpoint, keys, label, at} } 로 둔다.
// id 는 엔드포인트의 해시라 같은 기기가 다시 구독해도 늘어나지 않는다.
const PUSH_PATH = "/frw_push.json";
const PUSH_DIR = "/frw_push";
// 실패를 알려 주는 PUT (fbPut 은 실패해도 조용하다) — 구독 등록·해제가 실제로 됐는지 앱에 정확히 알린다
async function fbPutStrict(env, path, data) {
  const r = await fetch(`https://${FB_HOST}${path}?auth=${encodeURIComponent(env.FIREBASE_DB_SECRET)}`, {
    method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data),
  });
  if (!r.ok) throw new Error(`Firebase ${r.status}`);
}

async function pushSubId(endpoint) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(endpoint));
  return [...new Uint8Array(d)].slice(0, 12).map(b => b.toString(16).padStart(2, "0")).join("");
}

// 모든 구독에 같은 글을 보내고, 만료된 구독은 지운다.
async function pushBroadcast(env, title, body, url, badge, tag) {
  const subs = (await fbGet(env, PUSH_PATH)) || {};
  const ids = Object.keys(subs);
  if (!ids.length) return { skip: "등록된 기기 없음" };
  const payload = JSON.stringify({ title, body, url: url || "/", ...(typeof badge === "number" ? { badge } : {}), ...(tag ? { tag } : {}) });
  let sent = 0, gone = 0; const errors = [];
  for (const id of ids) {
    const r = await sendWebPush(subs[id], payload, env);
    if (r.ok) sent++;
    else if (r.gone) { gone++; await fbPutStrict(env, `${PUSH_DIR}/${id}.json`, null).catch(() => {}); } // 만료된 그 기기만 지운다(목록 통째로 다시 쓰지 않음)
    else errors.push(`${(subs[id].label || id)}: ${r.status || ""} ${r.error || ""}`.trim());
  }
  return { sent, gone, total: ids.length, errors };
}

async function sendPushDailyBriefing(env) {
  const text = await buildKakaoBriefing(env);
  const ai = await aiBudgetLine(env);   // AI 비용이 한도의 75%를 넘었을 때만 한 줄
  if (!text && !ai) return { skip: "오늘·내일 일정 없음" };
  const lines = [...(text ? text.split("\n").filter(Boolean) : ["NJ SAFETY 아침 브리핑"]), ...(ai ? [ai] : [])];
  // 홈화면 아이콘 배지도 같이 맞춘다 — 앱을 안 열어도 오늘 남은 건수가 보이게
  const data = (await fbGet(env, "/frw.json")) || {};
  const today = new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 10);
  const badge = (data.todos || []).filter(t => !t.done && (t.date || "").slice(0, 10) <= today && today <= ((t.endDate || t.date || "").slice(0, 10))).length;
  // 급여일이 가까우면 제목부터 급여로 — 누르면 인사 관리 급여 화면(송금하기 버튼)으로
  const pays = upcomingPays(data, today, 2);
  if (pays.length) {
    const p0 = pays[0];
    const when = p0.daysLeft === 0 ? "오늘" : p0.daysLeft === 1 ? "내일" : `${p0.daysLeft}일 뒤`;
    const title = `💸 ${when} 급여일 · ${pays.filter(p => p.date === p0.date).map(p => p.name).join("·")}`;
    return pushBroadcast(env, title, lines.slice(1).join("\n").trim(), "/?tab=hr", badge);
  }
  return pushBroadcast(env, lines[0] || "NJ SAFETY 아침 브리핑", lines.slice(1).join("\n").trim(), "/?tab=schedule", badge);
}

async function handlePushApi(request, env, url) {
  const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: corsHeaders });

  if (url.pathname === "/api/push/key") {
    if (!env.VAPID_PUBLIC) return json({ error: "VAPID_PUBLIC 미설정" }, 500);
    return json({ key: env.VAPID_PUBLIC });
  }

  if (url.pathname === "/api/push/subscribe" && request.method === "POST") {
    let b; try { b = await request.json(); } catch { return json({ error: "잘못된 요청" }, 400); }
    const sub = b && b.subscription;
    if (!sub || !sub.endpoint || !sub.keys) return json({ error: "구독 정보가 없습니다" }, 400);
    // 이 기기 한 칸만 쓴다 — 예전엔 목록을 읽어 통째로 다시 썼는데, 읽기가 실패하면 {} 에 이 기기만 넣어 다른 기기 구독이 사라졌다
    const id = await pushSubId(sub.endpoint);
    await fbPutStrict(env, `${PUSH_DIR}/${id}.json`, { endpoint: sub.endpoint, keys: sub.keys, label: (b.label || "").slice(0, 40), at: new Date().toISOString() });
    const subs = await fbGet(env, PUSH_PATH);
    return json({ ok: true, id, devices: subs ? Object.keys(subs).length : 1 });   // 목록을 못 읽어도 적어도 이 기기는 들어갔다
  }

  if (url.pathname === "/api/push/unsubscribe" && request.method === "POST") {
    let b; try { b = await request.json(); } catch { return json({ error: "잘못된 요청" }, 400); }
    if (!b || !b.endpoint) return json({ error: "endpoint 가 없습니다" }, 400);
    await fbPutStrict(env, `${PUSH_DIR}/${await pushSubId(b.endpoint)}.json`, null);   // 이 기기 한 칸만 지운다
    const subs = await fbGet(env, PUSH_PATH);
    return json({ ok: true, devices: subs ? Object.keys(subs).length : 0 });
  }

  if (url.pathname === "/api/push/status") {
    const subs = (await fbGet(env, PUSH_PATH)) || {};
    return json({ devices: Object.values(subs).map(s => ({ label: s.label || "", at: s.at || "" })) });
  }

  // 지금 바로 한 통 — 제대로 오는지 확인용
  if (url.pathname === "/api/push/test" && request.method === "POST") {
    const r = await pushBroadcast(env, "NJ SAFETY 알림 테스트", "이렇게 아침 브리핑이 옵니다.", "/?tab=schedule");
    return json(r);
  }

  // 오늘 브리핑을 지금 보내보기 (내용 확인용)
  if (url.pathname === "/api/push/briefing" && request.method === "POST") {
    return json(await sendPushDailyBriefing(env));
  }

  return json({ error: "Not found", path: url.pathname }, 404);
}

// ─── 카카오 연결 보안 ───
// 앱의 「카카오로 연결」 단추는 /api/kakao/login 으로 브라우저를 그냥 보낸다(window.location — 로그인 헤더를 못 붙인다).
// 그래서 앱이 로그인 헤더를 붙여 부르는 /api/kakao/status 응답에 짧은 입장권 쿠키(AUTH_SECRET 서명, 30분, HttpOnly)를 심고,
// /api/kakao/login 은 그 쿠키(또는 로그인 헤더)가 있을 때만 카카오로 보낸다. 카카오에 넘기는 state 도 서명(10분)하고,
// callback 은 state 와 쿠키가 둘 다 맞을 때만 받은 토큰을 저장한다(예전엔 아무나 자기 카카오 계정을 연결할 수 있었다).
const KAKAO_COOKIE = "nj_kakao", KAKAO_TICKET_TTL = 30 * 60e3, KAKAO_STATE_TTL = 10 * 60e3;
async function signTicket(env, purpose, ttl) {
  if (!env.AUTH_SECRET) throw new Error("AUTH_SECRET 미설정");
  const payload = b64u(_te.encode(JSON.stringify({ p: purpose, exp: Date.now() + ttl, n: crypto.randomUUID() })));
  return `${payload}.${await hmacB64u(env.AUTH_SECRET, payload)}`;
}
async function checkTicket(env, purpose, tok) {
  if (!env.AUTH_SECRET || !tok) return false;
  const i = String(tok).lastIndexOf(".");
  if (i < 1) return false;
  const payload = tok.slice(0, i), sig = tok.slice(i + 1), expect = await hmacB64u(env.AUTH_SECRET, payload);
  if (sig.length !== expect.length) return false;
  let diff = 0;
  for (let j = 0; j < sig.length; j++) diff |= sig.charCodeAt(j) ^ expect.charCodeAt(j);
  if (diff !== 0) return false;
  try {
    const t = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(payload.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0))));
    return t.p === purpose && Number(t.exp) > Date.now();
  } catch { return false; }
}
function cookieOf(request, name) {
  const m = (request.headers.get("Cookie") || "").match(new RegExp(`(?:^|;\\s*)${name}=([^;]+)`));
  return m ? decodeURIComponent(m[1]) : "";
}
async function kakaoCookie(env) {
  if (!env.AUTH_SECRET) return `${KAKAO_COOKIE}=; Path=/api/kakao; Max-Age=0; HttpOnly; Secure; SameSite=Lax`;
  return `${KAKAO_COOKIE}=${await signTicket(env, "kakao-login", KAKAO_TICKET_TTL)}; Path=/api/kakao; Max-Age=${KAKAO_TICKET_TTL / 1000}; HttpOnly; Secure; SameSite=Lax`;
}
async function kakaoAllowed(request, env) {
  const m = (request.headers.get("Authorization") || "").match(/^Bearer\s+(.+)$/);
  if (m && await verifyAuthToken(env, m[1])) return true;
  return checkTicket(env, "kakao-login", cookieOf(request, KAKAO_COOKIE));
}

async function handleKakaoApi(request, env, url) {
  if (!env.KAKAO_REST_KEY) {
    return new Response(JSON.stringify({ error: "KAKAO_REST_KEY 미설정 — wrangler secret put KAKAO_REST_KEY" }), { status: 500, headers: corsHeaders });
  }
  const redirectUri = `${url.origin}/api/kakao/callback`;
  const back = (r) => Response.redirect(url.origin + `/?kakao=${r}`, 302);
  try {
    if (url.pathname === "/api/kakao/login") {
      // 로그인한 사람만 — 앱이 로그인 헤더로 부른 /api/kakao/status 가 심은 쿠키(서명, 30분) 또는 로그인 헤더가 있어야 한다
      if (!(await kakaoAllowed(request, env))) return back("fail");
      const state = await signTicket(env, "kakao-state", KAKAO_STATE_TTL);
      const auth = `https://kauth.kakao.com/oauth/authorize?client_id=${env.KAKAO_REST_KEY}&redirect_uri=${encodeURIComponent(redirectUri)}&response_type=code&scope=talk_message&state=${encodeURIComponent(state)}`;
      return new Response(null, { status: 302, headers: { Location: auth, "Set-Cookie": await kakaoCookie(env), "Cache-Control": "no-store" } });
    }
    if (url.pathname === "/api/kakao/callback") {
      const code = url.searchParams.get("code");
      if (!code) return back("fail");
      // 우리가 방금 발급한 state(서명·10분)이고, 같은 브라우저에 로그인 쿠키가 있을 때만 받아 저장한다 — 남의 카카오 계정이 끼어들지 못하게
      if (!(await checkTicket(env, "kakao-state", url.searchParams.get("state"))) || !(await checkTicket(env, "kakao-login", cookieOf(request, KAKAO_COOKIE)))) return back("fail");
      const body = new URLSearchParams({ grant_type: "authorization_code", client_id: env.KAKAO_REST_KEY, redirect_uri: redirectUri, code });
      const r = await fetch("https://kauth.kakao.com/oauth/token", {
        method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body,
      });
      const j = await r.json();
      if (!j.refresh_token) return back("fail");
      await fbPut(env, KAKAO_TOKEN_PATH, { refresh_token: j.refresh_token, connected: Date.now() });
      return back("ok");
    }
    if (url.pathname === "/api/kakao/status") {
      const saved = await fbGet(env, KAKAO_TOKEN_PATH);
      // 앱이 로그인 헤더를 붙여 부른다 — 「카카오로 연결」(브라우저 이동)이 쓸 짧은 입장권 쿠키를 같이 심는다
      return new Response(JSON.stringify({ connected: !!(saved && saved.refresh_token) }), { headers: { ...corsHeaders, "Set-Cookie": await kakaoCookie(env) } });
    }
    if (url.pathname === "/api/kakao/test" && request.method === "POST") {
      const text = (await buildKakaoBriefing(env)) || "📅 NJ SAFETY 카카오 알림 연결 테스트입니다. 오늘·내일 등록된 일정이 없어 테스트 메시지를 보냈어요.";
      await kakaoSendMemo(env, text);
      return new Response(JSON.stringify({ ok: true }), { headers: corsHeaders });
    }
    return new Response(JSON.stringify({ error: "Not found" }), { status: 404, headers: corsHeaders });
  } catch (e) {
    return new Response(JSON.stringify({ error: e.message || String(e) }), { status: 500, headers: corsHeaders });
  }
}
