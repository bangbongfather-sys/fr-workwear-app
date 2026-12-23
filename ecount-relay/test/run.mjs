// 판매 로봇 자동 시험 — 가짜 이카운트로 여러 상황을 차례로 돌려, 하나라도 틀리면 실패로 끝난다.
//   node ecount-relay/test/run.mjs            (전부)
//   node ecount-relay/test/run.mjs 문자        (이름에 「문자」가 들어간 것만)
// 필요한 것: 이 폴더에 playwright-core (npm i playwright-core@1.49.1), Chrome (NJ_CHROME 로 경로 지정 가능)
// 로봇은 GitHub 에서 도는 모습 그대로(GITHUB_ACTIONS=true) 시험한다. 「맥」이 붙은 것만 맥 모습으로.
import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { startFake } from "./fake-ecount.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROBOT = join(HERE, "web.mjs.test.mjs");
copyFileSync(join(HERE, "..", "web.mjs"), ROBOT);   // playwright-core 를 이 폴더에서 찾도록 옆에 복사
const CHROME = process.env.NJ_CHROME || ["/usr/bin/google-chrome", "/opt/pw-browsers/chromium-1243/chrome-linux64/chrome"].find((p) => existsSync(p));
const addD = (d, k) => new Date(Date.parse(d) + k * 864e5).toISOString().slice(0, 10);
const TODAY = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
const M0 = `${TODAY.slice(0, 7)}-01`;
const FROM = addD(M0, -20).slice(0, 8) + "01", TO = (() => { const [y, m] = TODAY.split("-").map(Number); const n = new Date(Date.UTC(y, m + 1, 0)); return n.toISOString().slice(0, 10); })();

function runRobot(args, { mac = false, password = "pw1234", extra = {} } = {}) {
  const dir = join(HERE, ".work"); rmSync(dir, { recursive: true, force: true }); mkdirSync(dir, { recursive: true });
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, NJ_APP: "http://127.0.0.1:8791", NJ_LOGIN_URL: "http://127.0.0.1:8791/ecount/Login/", NJ_CHROME: CHROME, NJ_RELAY: "testkey", NJ_DIR: dir,
    NJ_ECOUNT_COM: "123456", NJ_ECOUNT_WEB_ID: "robot", NJ_ECOUNT_WEB_PW: password, NJ_AUTH_POLLS: "8", NJ_HOME_WAIT: "12000", ...(mac ? {} : { GITHUB_ACTIONS: "true", RUNNER_TEMP: dir }), ...extra };
  return new Promise((res) => { const t0 = Date.now(); const p = spawn(process.execPath, [ROBOT, ...args], { env, cwd: HERE }); let out = ""; p.stdout.on("data", (c) => (out += c)); p.stderr.on("data", (c) => (out += c));
    const kill = setTimeout(() => p.kill("SIGKILL"), 240000); p.on("close", (code) => { clearTimeout(kill); res({ code, out, secs: Math.round((Date.now() - t0) / 1000) }); }); });
}

const expRows = (ALL, f, t) => ALL.filter((x) => { const d = x["SELL.IO_DATE_NO"].slice(0, 10).replace(/\//g, "-"); return d >= f && d <= t; });
const ITF = addD(M0, -40).slice(0, 8) + "01";
const SC = [
  { name: "품목 · 판매현황 응답", fake: { twofa: false, items: "report" }, args: ["items", ITF, TODAY], check: (r, st, ALL) => [[r.ok, "성공"], [!!r.items && new Set(r.items.rows.map((x) => x.d + x.no)).size === expRows(ALL, ITF, TODAY).length, `품목 있는 전표 ${r.items ? new Set(r.items.rows.map((x) => x.d + x.no)).size : 0}/${expRows(ALL, ITF, TODAY).length}`], [!!r.items && r.items.rows.every((x) => x.name && Number.isFinite(x.total)), "규격·품목명"], [!st.ev.includes("SAVE"), "저장 안 누름"], [st.ev.some((e) => e.startsWith("report ")) && !st.ev.includes("slip"), "판매현황으로 읽음(전표를 열지 않음)"]] },
  { name: "품목 · 화면 표", fake: { twofa: false, items: "dom" }, args: ["items", M0, TODAY], check: (r, st, ALL) => [[r.ok, "성공"], [!!r.items && new Set(r.items.rows.map((x) => x.d + x.no)).size === expRows(ALL, M0, TODAY).length, `품목 있는 전표 ${r.items ? new Set(r.items.rows.map((x) => x.d + x.no)).size : 0}/${expRows(ALL, M0, TODAY).length}`], [!!r.items && r.items.rows.every((x) => ["95", "100", ""].includes(x.spec) && x.name), "규격·품목명"], [!st.ev.includes("SAVE"), "저장 안 누름"], [st.ev.some((e) => e.startsWith("report ")) && !st.ev.includes("slip"), "판매현황으로 읽음(전표를 열지 않음)"]] },
  { name: "품목 · 전표마다 열기", fake: { twofa: false, items: "slip" }, args: ["items", ITF, TODAY], check: (r, st, ALL) => [[r.ok, "성공"], [!!r.items && new Set(r.items.rows.map((x) => x.d + x.no)).size === expRows(ALL, ITF, TODAY).length, `품목 있는 전표 ${r.items ? new Set(r.items.rows.map((x) => x.d + x.no)).size : 0}/${expRows(ALL, ITF, TODAY).length}`], [!!r.items && r.items.rows.every((x) => ["95", "100", ""].includes(x.spec) && x.name), "규격·품목명"], [!st.ev.includes("SAVE"), "저장 안 누름"]] },
  { name: "품목 · 지난 기간", fake: { twofa: false, items: "slip" }, args: ["items", "2025-01-01", "2025-01-31"], check: (r, st) => [[r.ok, `성공 ${r.error || ""}`], [!!r.items && new Set(r.items.rows.map((x) => x.d + x.no)).size === 62, "지난 기간 전표 62장 모두"], [!st.ev.includes("SAVE"), "저장 안 누름"]] },
  { name: "품목 · 2년치 나눠 보내기", fake: { twofa: false, items: "report" }, args: ["items", "2025-01-01", "2026-12-31"], check: (r, st) => [[r.ok, `성공 ${r.error || ""}`], [(st.parts || []).length === 8, `묶음 ${(st.parts || []).length}개`], [!!r.itemsSum && r.itemsSum.ok && r.itemsSum.slips === 1460, `전표 ${r.itemsSum && r.itemsSum.slips}`], [!st.ev.includes("slip"), "전표를 열지 않음"]] },
  { name: "품목 · 표가 먼저 보임", fake: { twofa: false, items: "report", tableFirst: true }, args: ["items", "2025-01-01", "2026-12-31"], check: (r, st) => [[r.ok, `성공 ${r.error || ""}`], [(st.parts || []).length === 8, `묶음 ${(st.parts || []).length}개`], [!!r.itemsSum && r.itemsSum.ok && r.itemsSum.slips === 1460, `전표 ${r.itemsSum && r.itemsSum.slips}`], [!st.ev.includes("slip"), "전표를 열지 않음"]] },
  { name: "품목 · 한 번에 받는 장수 제한", fake: { twofa: false, items: "report", cap: 150, repCap: 100 }, args: ["items", "2025-01-01", "2026-12-31"], check: (r, st) => [[r.ok, `성공 ${r.error || ""}`], [(st.parts || []).length === 8, `묶음 ${(st.parts || []).length}개`], [!!r.itemsSum && r.itemsSum.ok && r.itemsSum.slips === 1460, `전표 ${r.itemsSum && r.itemsSum.slips}`], [!st.ev.includes("slip"), "전표를 열지 않음"]] },
  { name: "품목 · 다시 보내기 거절", fake: { twofa: false, items: "report", onceOnly: true }, args: ["items", "2025-01-01", "2026-12-31"], check: (r, st) => [[r.ok, `성공 ${r.error || ""}`], [(st.parts || []).length === 8, `묶음 ${(st.parts || []).length}개`], [!!r.itemsSum && r.itemsSum.ok && r.itemsSum.slips === 1460, `전표 ${r.itemsSum && r.itemsSum.slips}`], [!st.ev.includes("slip"), "전표를 열지 않음"]] },
  { name: "품목 · 판매 반영에 바뀐 전표 품목도 같이", fake: { twofa: false, items: "report", need: [addD(TODAY, -3), TODAY], alsoStock: true }, args: ["import", FROM, TO], check: (r, st, ALL) => [[r.ok, `성공 ${r.error || ""}`], [r.rows.length === expRows(ALL, FROM, TO).length, "판매 전표 수"], [!!r.stock, `재고도 읽음 ${r.stockErr || ""}`], [!!r.items && r.items.from === addD(TODAY, -3) && new Set(r.items.rows.map((x) => x.d + x.no)).size === expRows(ALL, addD(TODAY, -3), TODAY).length && r.items.slips.length === expRows(ALL, addD(TODAY, -3), TODAY).length, `품목 있는 전표 ${r.items ? new Set(r.items.rows.map((x) => x.d + x.no)).size : 0}/${expRows(ALL, addD(TODAY, -3), TODAY).length} ${r.itemsErr || ""}`], [!!r.items && r.items.slips.every((x) => x.v > 0), "고친 횟수"], [!st.ev.includes("slip") && !st.ev.includes("SAVE"), "전표를 열지 않음"]] },
  { name: "품목 · 판매 반영 — 판매 내역을 먼저 보내고 품목은 이어서", fake: { twofa: false, items: "report", need: [addD(TODAY, -3), TODAY] }, args: ["import", FROM, TO], check: (r, st) => [[r.ok && r.rows.length > 0, "판매 성공"], [st.ev.indexOf("main later") >= 0 && st.ev.indexOf("late") > st.ev.indexOf("main later"), "판매 먼저 · 품목 나중"], [st.ev.filter((e) => e.startsWith("main")).length === 1, "판매는 한 번만 보냄"], [!!r.items && r.items.slips.length > 0, `품목 ${r.itemsErr || ""}`]] },
  { name: "품목 · 판매 반영 — 먼저 보내기를 모르는 서버(배포 직전)여도 됨", fake: { twofa: false, items: "report", need: [addD(TODAY, -3), TODAY], oldServer: true }, args: ["import", FROM, TO], check: (r, st) => [[r.ok && r.rows.length > 0, "판매 성공"], [(st.parts || []).length === 1 && st.parts[0].slips.length > 0, "품목은 따로 저장"], [st.ev.filter((e) => e.startsWith("main")).length === 1, "판매는 한 번만 보냄"]] },
  { name: "품목 · 판매 반영 — 품목이 다 맞으면 읽지 않음", fake: { twofa: false, items: "report" }, args: ["import", FROM, TO], check: (r, st) => [[r.ok, "성공"], [st.ev.includes("ask"), "서버에 물음"], [!r.items && !r.itemsErr, "품목 안 읽음"]] },
  { name: "품목 · 판매 반영 — 품목을 못 읽어도 판매는 반영", fake: { twofa: false, items: "wrong", need: [TODAY, TODAY] }, args: ["import", FROM, TO], check: (r, st) => [[r.ok && r.rows.length > 0, "판매 성공"], [!r.items && !!r.itemsErr, `품목 이유: ${r.itemsErr}`], [!st.ev.includes("slip"), "전표를 열지 않음"]] },
  { name: "품목 · 전표 없는 기간", fake: { twofa: false, items: "slip" }, args: ["items", "2023-01-01", "2023-01-31"], check: (r) => [[!r.ok && !r.items, `저장하지 않음: ${r.error}`]] },
  { name: "품목 · 합계 틀림", fake: { twofa: false, items: "wrong" }, args: ["items", ITF, TODAY], check: (r, st) => [[!r.ok, "저장하지 않음"], [!r.items, "품목을 보내지 않음"], [Array.isArray(r.dump) && r.dump.length > 0, "원본 자료 남김"], [!st.ev.includes("SAVE"), "저장 안 누름"]] },
  { name: "문자 인증 · 인증 수단이 3초 늦게 붙음 · 틀린 번호 뒤 맞는 번호", fake: { smsDelay: 3000 }, args: ["import", FROM, TO],
    check: (r, st, ALL) => [[r.ok, "성공"], [r.rows.length === expRows(ALL, FROM, TO).length, `전표 수 ${r.rows.length}/${expRows(ALL, FROM, TO).length}`], [st.ev.filter((e) => e === "sms-sent").length === 1, "문자 1번만 보냄"],
      [st.ev.filter((e) => e.startsWith("code-tried")).length === 2, "번호 두 번 넣음"], [r.entered && r.entered.ok, "날짜별 입력 전표(작성일 조건)"], [r.rows.every((x) => x.w && x.v), "전표마다 입력 시각·고친 횟수"]] },
  { name: "문자 인증 · 인증 수단이 바로 보임", fake: { smsDelay: 0 }, args: ["import", FROM, TO], check: (r) => [[r.ok, "성공"]] },
  { name: "문자 인증 · 인증 수단이 12초 늦게 붙음", fake: { smsDelay: 12000 }, args: ["import", FROM, TO], check: (r) => [[r.ok, "성공"]] },
  { name: "맥 · 인증 없이 바로 들어감", fake: { twofa: false }, args: ["import", FROM, TO], mac: true, check: (r, st) => [[r.ok, "성공"], [!st.ev.includes("sms-sent"), "문자 안 보냄"]] },
  { name: "첫 화면이 9초 늦게 그려짐", fake: { homeDelay: 9000 }, args: ["import", FROM, TO], check: (r) => [[r.ok, "성공"]] },
  { name: "첫 화면이 처음엔 끝내 안 그려짐(새로 고치면 보임)", fake: { homeBlankOnce: true, homeDelay: 1000 }, args: ["import", FROM, TO], check: (r, st) => [[r.ok, "성공"], [st.homeLoads >= 2, "새로 고침"]] },
  { name: "최초 작성일 조건이 안 먹는 이카운트", fake: { noWriteFilter: true }, args: ["import", FROM, TO], check: (r) => [[r.ok, "판매 반영은 성공"], [r.entered && !r.entered.ok, "입력 전표는 대신 방식으로"]] },
  { name: "여러 쪽 — 2년치(1,400건 넘음)", fake: { smsDelay: 0 }, args: ["import", "2025-01-01", "2026-12-31"], check: (r, st, ALL) => [[r.ok, "성공"], [r.rows.length === expRows(ALL, "2025-01-01", "2026-12-31").length, `전표 수 ${r.rows.length}/${expRows(ALL, "2025-01-01", "2026-12-31").length}`]] },
  { name: "로그인 화면 준비 전엔 단추가 안 먹음(2026-12-08 맥) → 다시 누름", fake: { smsDelay: 0, slowLoginJs: true }, args: ["import", FROM, TO],
    check: (r) => [[r.ok, `성공 ${r.error || ""}`], [(r.steps || []).some((x) => x.name === "2 로그인 다시 누름"), "다시 누름"]] },
  { name: "비밀번호 정기 변경 알림 · 인증 없이(2026-12-16 GitHub 실패)", fake: { twofa: false, pwNotice: true }, args: ["import", FROM, TO],
    check: (r, st) => [[r.ok, `성공 ${r.error || ""}`], [st.ev.includes("pw-later"), "「다음에변경」 누름"], [!st.ev.includes("pw-changed"), "비밀번호는 안 바꿈"], [(r.steps || []).some((x) => x.name === "2 비밀번호 변경 알림 넘김"), "기록에 남김"]] },
  { name: "비밀번호 정기 변경 알림 · 문자 인증 뒤", fake: { smsDelay: 0, pwNotice: true }, args: ["import", FROM, TO],
    check: (r, st) => [[r.ok, `성공 ${r.error || ""}`], [st.ev.includes("pw-later"), "「다음에변경」 누름"], [!st.ev.includes("pw-changed"), "비밀번호는 안 바꿈"]] },
  { name: "실패해야 함 · 문자(SMS) 인증 수단이 없음", fake: { noSms: true }, args: ["import", FROM, TO], check: (r, st) => [[!r.ok, "실패로 끝남"], [/SMS/.test(r.error), `이유: ${r.error}`], [!st.ev.includes("sms-sent"), "문자 안 보냄"]] },
  { name: "실패해야 함 · 인증번호가 끝내 안 들어옴", fake: { noCode: true }, args: ["import", FROM, TO], check: (r) => [[!r.ok, "실패로 끝남"], [/시간 안에/.test(r.error), `이유: ${r.error}`], [!r.rows || !r.rows.length, "반영 안 함"]] },
  { name: "실패해야 함 · 접속국가설정에 막힘(2026-12-22 22:52 GitHub)", fake: { country: true }, args: ["import", FROM, TO], check: (r, st) => [[!r.ok, "실패로 끝남"], [r.block === "country", "막힌 이유 표시"], [/접속국가설정/.test(r.error) && /미국/.test(r.error), `이유: ${r.error}`], [r.took < 25, `바로 멈춤 ${r.took}초`], [!st.ev.includes("sms-sent"), "문자 안 보냄"], [!r.rows || !r.rows.length, "전표 안 보냄"]] },
  { name: "아침 점검 — 접속국가설정에 막히면 실패로 알림", fake: { country: true }, args: ["authcheck"], check: (r) => [[!r.ok, "실패로 끝남"], [r.mode === "authcheck" && r.block === "country", "점검으로 보고"]] },
  { name: "실패해야 함 · 비밀번호가 틀림", fake: {}, args: ["import", FROM, TO], password: "wrong", check: (r, st) => [[!r.ok, "실패로 끝남"], [/로그인이 안 됐습니다/.test(r.error), `이유: ${r.error}`], [!st.ev.includes("sms-sent"), "문자 안 보냄"]] },
  // 재고현황 — 맥 없이 로봇이 이카운트 웹 재고현황을 읽는다 (재고 0 품목 포함으로 바꿔 · 쪽 크기 키워 · 여러 쪽 · base64 응답 · 합계 줄 빼고)
  { name: "재고 · 문자 인증 뒤 재고현황 전부 읽기", fake: { smsDelay: 1000 }, args: ["stock"],
    check: (r, st, ALL, STOCK) => { const inv = (r.stock && r.stock.inv) || []; const want = STOCK.reduce((t, x) => t + x.qty, 0), got = inv.reduce((t, x) => t + x.BAL_QTY, 0);
      return [[r.ok, `성공 ${r.error || ""}`], [inv.length === STOCK.length, `품목 ${inv.length}/${STOCK.length} (재고 0 포함)`], [got === want, `총 수량 ${got}/${want}`],
        [inv.every((x) => x.PROD_CD && !x.PROD_CD.includes(".")), "품목코드 열 이름 정리"],
        (() => { const [y, m] = TODAY.split("-").map(Number); const me = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10); return [st.ev.includes(`stock-base ${me.replace(/-/g, "")}`) && r.stock && r.stock.base === me, `기준일 이번 달 말일(${me})로 받음`]; })(), [st.ev.includes("stock-list 1000/1/Y"), "쪽 크기 1000 · 재고 0 포함으로 다시 받음"], [!r.rows, "판매는 안 건드림"]]; } },
  { name: "재고 · 첫 화면에 「재고현황」 글자 없음 → 메뉴 검색", fake: { smsDelay: 0, noStockLink: true }, args: ["stock"],
    check: (r, st, ALL, STOCK) => [[r.ok, `성공 ${r.error || ""}`], [((r.stock && r.stock.inv) || []).length === STOCK.length, "품목 수"]] },
  { name: "재고 · 「재고현황」이 투명한 막에 가려 보통으로 안 눌림(2026-12-03 맥)", fake: { smsDelay: 0, stockCovered: true }, args: ["stock"],
    check: (r, st, ALL, STOCK) => [[r.ok, `성공 ${r.error || ""}`], [((r.stock && r.stock.inv) || []).length === STOCK.length, "품목 수"], [(r.steps || []).some((x) => /직접 누름/.test(x.note || "")), "직접 누름으로 넘어감"]] },
  { name: "재고 · 첫 화면 「My위젯선택」에도 「재고현황」(눌러도 안 열림 · 2026-12-07) · 메뉴 자료 없음 → 메뉴 검색", fake: { smsDelay: 0, noStockLink: true, widgetDecoy: true, noMenuData: true }, args: ["stock"],
    check: (r, st, ALL, STOCK) => [[r.ok, `성공 ${r.error || ""}`], [((r.stock && r.stock.inv) || []).length === STOCK.length, "품목 수"], [(r.steps || []).some((x) => x.name === "S1 재고현황 가는 길" && x.note === "메뉴 검색"), "위젯 말고 메뉴 검색으로"]] },
  { name: "재고 · 메뉴 자료 없고 메뉴 검색 목록도 안 보이면 Enter 로", fake: { smsDelay: 0, noStockLink: true, widgetDecoy: true, searchEnterOnly: true, noMenuData: true }, args: ["stock"],
    check: (r, st, ALL, STOCK) => [[r.ok, `성공 ${r.error || ""}`], [((r.stock && r.stock.inv) || []).length === STOCK.length, "품목 수"], [(r.steps || []).some((x) => x.name === "S1 재고현황 가는 길" && x.note === "메뉴 검색 Enter"), "Enter 로 열림"]] },
  { name: "재고 · 메뉴 검색도 Enter 도 안 됨 → 메뉴 자료 경로(재고 I › 출력물 › 재고현황)로 (2026-12-07 두 번째)", fake: { smsDelay: 0, noStockLink: true, widgetDecoy: true, menuTreeOnly: true }, args: ["stock"],
    check: (r, st, ALL, STOCK) => [[r.ok, `성공 ${r.error || ""}`], [((r.stock && r.stock.inv) || []).length === STOCK.length, "품목 수"], [(r.steps || []).some((x) => x.name === "S1 메뉴 자료 경로" && /재고 I › 출력물 › 재고현황/.test(x.note || "")), "메뉴 자료에서 경로 읽음"], [(r.steps || []).some((x) => x.name === "S1 재고현황 가는 길" && /메뉴 경로/.test(x.note || "")), "그 경로로 열림"]] },
  { name: "재고 · 검색 목록 상자 이름에 ui-widget(2026-12-07 21:16) · Enter 는 엉뚱한 화면 → 검색 목록에서 고르기", fake: { smsDelay: 0, noStockLink: true, widgetDecoy: true, enterWrong: true }, args: ["stock"],
    check: (r, st, ALL, STOCK) => [[r.ok, `성공 ${r.error || ""}`], [((r.stock && r.stock.inv) || []).length === STOCK.length, "품목 수"], [(r.steps || []).some((x) => x.name === "S1 재고현황 가는 길" && x.note === "메뉴 검색"), "검색 목록에서 골라 열림"]] },
  { name: "재고 · 판매 반영에 「재고도 같이」(도는 중에 붙음)", fake: { smsDelay: 0, alsoStock: true }, args: ["import", FROM, TO],
    check: (r, st, ALL, STOCK) => [[r.ok, "판매 성공"], [r.rows.length === expRows(ALL, FROM, TO).length, "판매 전표 수"], [((r.stock && r.stock.inv) || []).length === STOCK.length, `재고도 읽음 ${r.stockErr || ""}`], [st.ev.filter((e) => e === "sms-sent").length === 1, "문자는 한 번만"]] },
  { name: "실패해야 함 · 재고 — 같은 품목이 창고 구분 없이 두 줄", fake: { smsDelay: 0, stockDup: true }, args: ["stock"],
    check: (r) => [[!r.ok, "실패로 끝남"], [/창고 구분 없이/.test(r.error), `이유: ${r.error}`], [!r.stock, "재고 자료 안 보냄"]] },
  { name: "아침 점검(authcheck) — 문자 칸까지만, 문자는 안 보냄", fake: { smsDelay: 3000 }, args: ["authcheck"], check: (r, st) => [[r.ok, "성공"], [r.mode === "authcheck", "점검으로 보고"], [!st.ev.includes("sms-sent"), "문자 안 보냄"]] },
  { name: "아침 점검 — 문자 칸이 없으면 실패로 알림", fake: { noSms: true }, args: ["authcheck"], check: (r, st) => [[!r.ok, "실패로 끝남"], [/SMS/.test(r.error), `이유: ${r.error}`]] },
];

const pick = process.argv[2] || "";
let bad = 0;
for (const sc of SC.filter((x) => x.name.includes(pick))) {
  const fake = await startFake(sc.fake);
  const run = await runRobot(sc.args, { mac: sc.mac, password: sc.password });
  await fake.close();
  const r = fake.st.push || { ok: false, error: `로봇이 결과를 보내지 않음\n${run.out.slice(-800)}` };
  const res = sc.check(r, fake.st, fake.ALL, fake.STOCK);
  const ok = res.every(([v]) => v);
  if (!ok) bad++;
  console.log(`${ok ? "통과" : "실패"}  ${sc.name}  (${run.secs}초)`);
  for (const [v, label] of res) console.log(`      ${v ? "·" : "✗"} ${label}`);
  if (!ok) console.log(`      마지막 단계: ${(r.steps || []).map((x) => x.name).slice(-4).join(" → ")}\n      로봇 출력: ${run.out.split("\n").slice(-4).join(" / ")}`);
}
rmSync(ROBOT, { force: true }); rmSync(join(HERE, ".work"), { recursive: true, force: true });
console.log(bad ? `\n${bad}개 실패` : "\n모두 통과");
process.exit(bad ? 1 : 0);
