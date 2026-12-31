import { weatherHours } from "./weather.js";
import { meetingSelfTest } from "./meeting.js";
import { aiCall, aiUsage } from "./aibook.js";
import { newsFeed } from "./news.js";
import { ecountConfigured, ecountStockItems, ecountProbe, buildStockItems, ecountRows } from "./ecount.js";
import { salesSummary, salesImport, salesCadence } from "./sales.js";
import { notionTodoCreate, notionTodoPatch, notionTodoArchive, notionTodoConfigured } from "./notiontodo.js";
import { applyBase as hrApplyBase } from "./hr.js";
import { websalesRequest, websalesCancel, websalesStatus, websalesShot, websalesBrief, websalesCancelStock } from "./websales.js";
import { PL_WK, plArr, plannerNormalize, plMonday, plAdd, plDow, plMin, plWeekOf, plRangeOf, plWeekNo, plLogOf, plThemeOf, plDayBlocks, plWeekStats, plRoutineDate, plTodoBlocks } from "./planner.js";
// ── Claude 커스텀 커넥터용 MCP 서버 (토큰 잠금, stateless Streamable HTTP) ──
//
// claude.ai → 설정 → 커넥터 → 커스텀 커넥터 추가 → URL: https://<worker>/mcp
//
// 프로토콜: JSON-RPC 2.0 over HTTP POST /mcp.
//  - 세션/서버주도 스트리밍 없음(stateless). 단일 요청-응답만 처리.
//  - 클라이언트가 Accept: text/event-stream 요청 시 단일 message 이벤트(SSE)로 응답, 아니면 JSON.
//  - 쓰기 도구(납부일·일정·입고·플래너·단가표·세무·회의록·발주서 등)가 있으므로
//    MCP_TOKEN 이 설정돼 엔드포인트가 잠겨 있을 때를 전제로 한다. 토큰을 해제하면
//    누구나 회사 자료를 고칠 수 있으니 반드시 유지할 것.
//  - 단가표·단가 계산기·세무·회의록·발주서 쓰기(save_price_item·save_product·save_tax·save_meeting·save_purchase_order)는 넣기·고치기만 한다.
//    지우기는 앱 화면에서 사람이 한다. 장부·입금·미수금(MONEY_SECTIONS)은 이 도구들이 건드리지 않는다.
//
// 도구는 worker가 이미 쓰는 FIREBASE_DB_SECRET으로 RTDB를 직접 읽는다.

const FB_HOST = "njsafety-2ee24-default-rtdb.asia-southeast1.firebasedatabase.app";
const SERVER_NAME = "nj-safety";
const SERVER_VERSION = "1.5.0";   // 도구가 늘거나 바뀌면 올린다 (claude.ai 커넥터가 새 목록을 받아 가게)
const DEFAULT_PROTOCOL_VERSION = "2025-06-18";

const ALLOWED_SECTIONS = [
  "clients", "suppliers", "clientAR", "ledgers", "monthlySales", "accounts",
  "products", "materials", "laborItems", "orders", "purchaseOrders", "fabricIntakes",
  "bids", "investments", "cashFlows", "scheduledExpenses", "todos", "notes", "recurringSchedules",
  "stock", "payables", "bankDeposits", "prodTrash", "companySeal", "taxes", "meetings", "finance",
];
// 저장 자료가 아니라 서버가 계산해 주는 조회 — 판매 전표(이카운트 판매현황) · 입금↔전표 맞춰 보기(읽기 전용)
const VIRTUAL_SECTIONS = ["salesSlips", "slipMatch"];

// 단가 계산기 로직 (index.html computeProduct와 동일 공식) ──
const DEFAULT_MARGINS = { A: 50, B: 40, C: 30, D: 20 };
const GRADES = ["A", "B", "C", "D"];

function getActiveSpec(p) {
  if (!p) return null;
  if (Array.isArray(p.specs) && p.specs.length > 0) {
    return p.specs.find((s) => s.id === p.activeSpecId) || p.specs[0];
  }
  return p; // 레거시 평면 구조
}

// 견적용 요척서 — 앱에서 「납품가」로 지정한 요척서(deliverySpecId)가 있으면 그것,
// 없으면 화면에서 마지막으로 보고 있던 요척서(activeSpecId).
// activeSpecId 는 누가 무엇을 열어 봤느냐에 따라 바뀌므로 견적 기준으로는 납품가가 맞다.
function getPricingSpec(p) {
  if (p && Array.isArray(p.specs) && p.deliverySpecId != null) {
    const d = p.specs.find((s) => String(s.id) === String(p.deliverySpecId));
    if (d) return { spec: d, basis: "납품가" };
  }
  return { spec: getActiveSpec(p), basis: "화면 선택(납품가 미지정)" };
}

function computeProduct(p, materials, laborItems, specOverride) {
  const mats = materials || [];
  const labor = laborItems || [];
  const spec = specOverride || getActiveSpec(p) || p;
  // index.html fabricInfo 와 같게: 단가표 원단이 없으면 직접 입력 단가(f.price)를 쓴다
  const fCost = (spec.fabrics || []).reduce((s, f) => {
    const m = f.matId !== "" && f.matId != null ? mats.find((x) => x.id == f.matId) : null;
    const price = m ? (m.price || 0) : parseFloat(f.price || 0);
    return s + (price > 0 ? price * parseFloat(f.qty || 0) : 0);
  }, 0);
  const eCost = (spec.extras || []).reduce((s, e) => {
    const u = e.laborId !== "" && e.laborId != null ? ((labor.find((l) => l.id == e.laborId) || {}).price || 0) : parseFloat(e.price || 0);
    return s + u * parseFloat(e.qty || 1);
  }, 0);
  const base = fCost + eCost;
  const admin = base * ((spec.adminRate || 0) / 100);
  const beforeMargin = base + admin;
  const margins = spec.margins || DEFAULT_MARGINS;
  const overrides = spec.priceOverrides || {};
  const gradeList = spec.grades && spec.grades.length > 0 ? spec.grades : GRADES;
  const grades = {};
  for (const g of gradeList) {
    const auto = beforeMargin * (1 + (margins[g] ?? DEFAULT_MARGINS[g] ?? 30) / 100);
    const ov = parseFloat(overrides[g]);
    grades[g] = !isNaN(ov) && ov > 0 ? ov : auto;
  }
  return { base, admin, beforeMargin, grades, gradeList, selectedGrade: spec.selectedGrade || gradeList[0] || "A" };
}

const TOOLS = [
  {
    name: "search_tenders",
    description: "수집된 조달청(나라장터) 방염복 입찰 공고를 검색합니다. 공고명·발주기관 키워드와 상태로 필터링.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "공고명·발주기관 검색어 (선택)" },
        status: { type: "string", description: "상태 필터: new, reviewing, applied, awarded, failed, skipped (선택)" },
        limit: { type: "number", description: "최대 반환 건수 (기본 20, 최대 100)" },
      },
    },
  },
  {
    name: "search_quotes",
    description: "저장된 견적 이력을 검색합니다. 제목·거래처명으로 필터하며, 견적 본문은 제외하고 요약(제목/거래처/일자/품목/총액)만 반환합니다.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "견적 제목·거래처 검색어 (선택)" },
        limit: { type: "number", description: "최대 반환 건수 (기본 20, 최대 100)" },
      },
    },
  },
  {
    name: "get_business_section",
    description: "앱의 모든 데이터 탭 원본을 조회합니다. (단가 계산기의 등급 단가는 get_pricing이 더 정확) " +
      "자료가 크면 응답이 잘리므로 month·client·from·to·q 로 나눠 조회하세요 — 예: 장부 12월만 {section:\"ledgers\", month:\"2026-12\"}, " +
      "한 거래처의 여러 달 {section:\"ledgers\", month:\"2026-06~2026-12\", client:\"다인\"}, 12/10 입금 {section:\"bankDeposits\", from:\"2026-12-10\", to:\"2026-12-10\"}. " +
      "판매 전표(이카운트)는 {section:\"salesSlips\", client:\"다인\", month:\"2026-10\"}, 입금이 어느 전표 값인지는 {section:\"slipMatch\", client:\"다인\"}. " +
      "잘렸을 때는 응답 끝에 나눠 보는 방법과 있는 달 목록이 나옵니다.",
    inputSchema: {
      type: "object",
      properties: {
        month: { type: "string", description: "달 거르기 — \"2026-12\" 또는 \"2026-06~2026-12\". 장부는 그 달 장부, 입금내역·미수금·그 밖의 목록은 날짜가 그 달인 것" },
        client: { type: "string", description: "거래처 이름 일부 (띄어쓰기·(주)·주식회사 무시). 장부 줄·입금자/거래처·미수금 거래처로 거름" },
        from: { type: "string", description: "시작 날짜 YYYY-MM-DD (입금내역·미수금 기록·목록의 date 로 거름)" },
        to: { type: "string", description: "끝 날짜 YYYY-MM-DD" },
        q: { type: "string", description: "아무 낱말 — 그 낱말이 들어간 항목만 (목록형 자료)" },
        section: {
          type: "string",
          enum: [...ALLOWED_SECTIONS, ...VIRTUAL_SECTIONS],
          description:
            "clients(거래처별 단가), suppliers(공급처), clientAR(거래처 미수금), ledgers(장부), monthlySales(월매출), accounts(통장 잔액), products(단가계산기 제품-원본), materials(원단 단가표), laborItems(공임 단가표), orders(예전 수기 판매 기록 — 이카운트 전표는 salesSlips), purchaseOrders(발주), fabricIntakes(매입현황), bids(입찰캘린더-수동), investments(투자), cashFlows(자금흐름), scheduledExpenses(예정지출), todos(일정), notes(메모), recurringSchedules(정기일정), " +
            "salesSlips(이카운트 판매 전표 한 장씩 — 날짜·전표번호·금액. client·month·from·to 로 거름), " +
            "slipMatch(입금↔전표 맞춰 보기 — client 필수. 아직 처리 안 된 입금마다 1원까지 맞는 전표(또는 같은 달 이어진 전표 묶음) 후보와, 달마다 아직 안 받은 전표를 보여 줌. 읽기만 함)",
        },
      },
      required: ["section"],
    },
  },
  {
    name: "get_pricing",
    description: "단가 계산기의 제품별 등급(A~D) 단가를 계산해 반환합니다. (원단비+공임+관리비+등급마진/오버라이드 반영) 기본은 제품마다 앱에서 「납품가」로 지정한 요척서 기준이며, 견적서를 만들 때는 이 값을 쓰세요. 예: 'D급 견적서' → grade:\"D\" 로 호출해 각 제품의 단가를 사용. 응답의 '기준'이 '화면 선택(납품가 미지정)'인 제품은 납품가가 지정되지 않은 것이므로 사용자에게 확인을 권하세요.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "제품명 부분검색 (선택, 없으면 전체)" },
        grade: { type: "string", description: "견적 등급 (선택, 예: A·B·C·D). 지정하면 각 제품에 '단가'(그 등급 단가)를 함께 반환" },
        allSpecs: { type: "boolean", description: "true면 납품가 외 다른 요척서(예: 25년 가격)의 등급 단가도 함께 반환 (비교용)" },
      },
    },
  },
  {
    name: "search_purchases",
    description: "매입 현황(입고 기록)을 조회합니다. 공급처명과 매입일 기간으로 필터링하고 금액 합계(수량×단가)를 계산해 반환합니다.",
    inputSchema: {
      type: "object",
      properties: {
        supplier: { type: "string", description: "공급처명 부분검색 (예: 구리공장, 짱아) — 선택" },
        from: { type: "string", description: "시작일 YYYY-MM-DD (선택)" },
        to: { type: "string", description: "종료일 YYYY-MM-DD, 해당일 포함 (선택)" },
        limit: { type: "number", description: "최대 반환 라인 수 (기본 200, 최대 1000). 합계는 필터 전체 기준." },
      },
    },
  },
  {
    name: "get_campus_snapshot",
    description:
      "NJ 캠퍼스(3D 업무 시뮬레이터)용 요약 스냅샷. 장부 월매출·사업자별 입금·최근 매입/임가공·발주·완제품 재고·다가오는 일정·세무 기한·입찰 공고 수를 작게 묶어 반환합니다. 읽기 전용.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true },
  },
  {
    name: "record_intake",
    description:
      "매입현황 입고를 기록합니다(NJ 캠퍼스용 쓰기 도구). mode=receive: 기존 '주문완료' 건(id)을 입고완료로 바꾸고, 받은 수량이 적으면 받은 만큼만 입고완료 행으로 나누고 나머지는 주문완료로 남깁니다. mode=new: 새 입고 행(입고완료)을 추가합니다. 회사앱 동기화 안전장치(_revs 증가·_sigs 갱신)를 지킵니다.",
    inputSchema: {
      type: "object",
      properties: {
        mode: { type: "string", enum: ["receive", "new", "batch"] },
        rows: { type: "array", description: "batch: [{materialName, qty, unit, unitPrice, status(입고완료|주문완료), note}]", items: { type: "object" } },
        inspector: { type: "string", description: "batch: 검수 담당자 (선택)" },
        id: { type: ["string", "number"], description: "receive: 매입현황 행 id" },
        qty: { type: "number", description: "받은 수량(receive) 또는 입고 수량(new)" },
        date: { type: "string", description: "입고일 YYYY-MM-DD (기본 오늘, KST)" },
        supplier: { type: "string", description: "new: 공급처" },
        materialName: { type: "string", description: "new: 품목명" },
        unit: { type: "string", description: "new: 단위 (선택)" },
        unitPrice: { type: "number", description: "new: 단가 (선택)" },
        note: { type: "string", description: "비고 (선택, 사이즈 등)" },
        token: { type: "string", description: "중복 방지용 1회 토큰 (같은 토큰 재요청은 한 번만 반영)" },
      },
      required: ["mode"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: "mark_tax_paid",
    description:
      "세무 탭의 특정 고지 건에 납부일을 기록합니다(또는 지웁니다). 대상은 id로 지정하며, get_business_section(section:\"taxes\")로 먼저 id를 확인하세요. paidDate 필드만 바꾸고 금액·기한·메모는 건드리지 않습니다.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: ["string", "number"], description: "세무 레코드의 id (taxes 조회 결과의 id 값)" },
        paidDate: {
          type: "string",
          description: "납부일 YYYY-MM-DD. 빈 문자열(\"\")을 주면 납부 기록을 지우고 미납으로 되돌립니다.",
        },
      },
      required: ["id", "paidDate"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
  {
    name: "add_todo",
    description:
      "회사앱 「일정」에 일정 1건을 추가합니다. id·createdAt 은 지금 시각(Date.now())으로 만들고 done=false 로 넣습니다. 앱에서 일정을 추가할 때처럼 노션 「To Do List」 페이지도 만들어 notionPageId 를 붙입니다(노션 미설정·실패여도 일정은 저장). 같은 token 으로 다시 요청하면 한 번만 반영됩니다. 회사앱 동기화 안전장치(_revs 증가·_sigs 갱신)를 지킵니다.",
    inputSchema: {
      type: "object",
      properties: {
        date: { type: "string", description: "일정 날짜(시작일) YYYY-MM-DD — 필수" },
        text: { type: "string", description: "일정 내용 — 필수" },
        memo: { type: "string", description: "메모 (선택)" },
        endDate: { type: "string", description: "끝나는 날 YYYY-MM-DD (선택, 여러 날 일정). 시작일보다 앞이면 서로 바꿉니다" },
        category: { type: "string", description: "분류 (선택)" },
        token: { type: "string", description: "중복 방지용 1회 토큰 (같은 토큰 재요청은 한 번만 반영)" },
      },
      required: ["date", "text"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: "update_todo",
    description:
      "회사앱 「일정」의 일정 1건을 고칩니다. id 로 대상을 정하고 done·text·memo·date 중 넘긴 필드만 바꾸며 나머지는 그대로 둡니다. 노션 페이지가 연결돼 있으면 앱처럼 노션도 같이 고칩니다(완료·내용·날짜). id 는 get_business_section(section:\"_todos\") 또는 \"_cal:YYYY-MM\" 으로 확인하세요. 회사앱 동기화 안전장치(_revs 증가·_sigs 갱신)를 지킵니다.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: ["string", "number"], description: "일정 id — 필수" },
        done: { type: "boolean", description: "완료 여부 (선택)" },
        text: { type: "string", description: "일정 내용 (선택)" },
        memo: { type: "string", description: "메모 (선택, 빈 문자열이면 메모를 지움)" },
        date: { type: "string", description: "날짜 YYYY-MM-DD (선택)" },
      },
      required: ["id"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
  {
    name: "get_planner",
    description:
      "회사앱 「일정 › 플래너」(전문가 성장 마스터플랜 등)를 읽습니다. view: day(그 날 시간표 블록·학습 단계·3줄 기록·시각 있는 일정) · week(주차 카드·산출물·외부 약속·실행표·월간 루틴·30일 실행) · quarter · year(연차·축별 목표·분기) · dashboard(이번 주 숫자·점수·누적·점검 기준) · plan(요일 주제·하루 틀·설정). 블록·주차의 id 는 다른 플래너 도구에 그대로 씁니다.",
    inputSchema: { type: "object", properties: {
      view: { type: "string", enum: ["day", "week", "quarter", "year", "dashboard", "plan"], description: "보기 (기본 week)" },
      date: { type: "string", description: "기준 날짜 YYYY-MM-DD (기본 오늘)" },
      planId: { type: "string", description: "계획 id 또는 이름 (기본 첫 계획)" },
    } },
    annotations: { readOnlyHint: true },
  },
  {
    name: "update_planner_item",
    description:
      "플래너 항목을 고칩니다. 넘긴 fields 만 바꿉니다. type: week(id 는 mp1-w3 또는 W3 · topic·track·weeklyGoal·appointment·apptDone·deliverable·outputs[{id|text,done}]·done) · quarter(task·deliverable·anchor·mode·weeklyHours·done) · action(text·date·endDate·done) · year(theme·items{축:내용}) · theme(요일 주제 id mp1-t1~t5 · track·description·hours) · rule · routine(id 루틴 · done+month YYYY-MM 로 그 달 체크, 또는 task·when·duration) · month(id YYYY-MM · learned·unknown·nextAnchor 월간 1페이지) · block(date 필수, id 는 get_planner day 의 블록 id · start·end HH:MM·label·done·note(메모)·doing(학습 단계 할 일)·aiRole(학습 단계 AI 역할)·hidden — 그 날만) · template(하루 틀 자체, fields.mode normal|peak, id 블록 · start·end·label, 새 블록은 start·end·label 모두, delete:true 로 빼기 — 앞으로의 모든 날) · plan(title·weeklyHours·studyTarget·noteTarget·proofs{p2:숫자,p3:숫자}). week·quarter·action·score 는 fields.delete:true 로 지웁니다. done 을 바꾸면 연결된 일정(노션 포함)도 같이 바뀝니다.",
    inputSchema: { type: "object", properties: {
      type: { type: "string", enum: ["week", "quarter", "action", "year", "theme", "rule", "routine", "month", "block", "template", "plan", "score"] },
      id: { type: "string", description: "대상 id" },
      date: { type: "string", description: "block 일 때 날짜 YYYY-MM-DD" },
      fields: { type: "object", description: "바꿀 칸만" },
      planId: { type: "string" },
    }, required: ["type", "fields"] },
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: "add_planner_item",
    description:
      "플래너에 새 항목을 넣습니다. type: week(fields.startDate 그 주 월요일·track·topic·deliverable(「 · 」로 여러 개)·appointment·weeklyGoal — W13 이후 주차 계획) · action(text·date·endDate — 30일 실행) · quarter(yearIndex·q·startDate·endDate·months·mode·weeklyHours·task·deliverable·anchor) · block(date·start·end·label — 그 날 시간표에 넣는 일정. 앱과 같이 일정 탭 타임테이블에만 보이고 달력·노션에는 안 올라감). 같은 token 재요청은 한 번만 반영.",
    inputSchema: { type: "object", properties: {
      type: { type: "string", enum: ["week", "action", "quarter", "block"] },
      fields: { type: "object" },
      planId: { type: "string" },
      token: { type: "string", description: "중복 방지용 1회 토큰" },
    }, required: ["type", "fields"] },
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: "log_day",
    description: "플래너 하루 기록 — 3줄 기록(note3: did 한 것·learned 배운 것·next 내일 첫 작업)과 블록 완료(blocksDone·blocksUndone: get_planner day 의 블록 id, 예 ex·study_s0·study_s1·study_s2·ops)를 저장합니다. 학습 3단계가 모두 완료면 학습 블록 1회로 셉니다.",
    inputSchema: { type: "object", properties: {
      date: { type: "string", description: "YYYY-MM-DD (기본 오늘)" },
      note3: { type: "object", properties: { did: { type: "string" }, learned: { type: "string" }, next: { type: "string" } } },
      blocksDone: { type: "array", items: { type: "string" } },
      blocksUndone: { type: "array", items: { type: "string" } },
      planId: { type: "string" },
    } },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
  {
    name: "add_score",
    description: "플래너 진단 테스트 점수(0~100%)를 기록합니다. 점검 대시보드의 점수 그래프(목표선 40→60→75→85%)에 찍힙니다. 같은 token 재요청은 한 번만.",
    inputSchema: { type: "object", properties: {
      date: { type: "string", description: "YYYY-MM-DD (기본 오늘)" }, score: { type: "number" }, note: { type: "string" }, token: { type: "string" }, planId: { type: "string" },
    }, required: ["score"] },
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: "push_to_todos",
    description: "플래너 항목(week·quarter·action)을 앱의 「일정으로 보내기」와 똑같이 일정 1건으로 보냅니다 — 분류=계획 분류, 메모에 출처([마스터플랜 W1] …), 노션 페이지 생성, 항목에 일정 id 를 적어 두 번 만들지 않습니다. 이미 보냈으면 그 일정을 알려 줍니다.",
    inputSchema: { type: "object", properties: {
      type: { type: "string", enum: ["week", "quarter", "action"] }, id: { type: "string", description: "항목 id (주차는 W1 처럼도 가능)" }, planId: { type: "string" },
    }, required: ["type", "id"] },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
  {
    name: "set_day_timetable",
    description:
      "플래너 하루 시간표를 한 번에 짭니다. items 의 각 줄: 플래너 블록을 옮기려면 { blockId(get_planner day 의 id: ex·meal·study_s0·study_s1·study_s2·rest·ops·wrap 등), start, end, label? }, 새 일정을 넣으려면 { start, end, label } (앱처럼 일정 탭 타임테이블에만 보이고 달력·노션엔 안 올라감). hideBlocks 로 그 날 뺄 플래너 블록 id 목록, clearPrevious:true 면 이 도구로 그 날 전에 넣었던 일정을 지우고 새로 넣습니다. 모두 그 날만 바뀝니다(매일 틀은 update_planner_item type:template).",
    inputSchema: { type: "object", properties: {
      date: { type: "string", description: "YYYY-MM-DD — 필수" },
      items: { type: "array", items: { type: "object", properties: { blockId: { type: "string" }, start: { type: "string" }, end: { type: "string" }, label: { type: "string" } } } },
      hideBlocks: { type: "array", items: { type: "string" } },
      clearPrevious: { type: "boolean" },
      token: { type: "string" }, planId: { type: "string" },
    }, required: ["date"] },
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: "delete_planner_item",
    description:
      "플래너 항목을 지웁니다. type: week(주차, id 는 mp1-w13 또는 W13) · quarter · action(30일 실행) · score(진단 점수) · block(date 필수 — 그 날 시간표에서 빼기: 플래너 블록은 그 날만 숨김, todo:… 인 일정은 일정 자체를 삭제·노션 보관) · template(하루 틀에서 블록을 아예 빼기, mode normal|peak — 앞으로의 모든 날). 연결된 일정은 그대로 둡니다(필요하면 delete_todo).",
    inputSchema: { type: "object", properties: {
      type: { type: "string", enum: ["week", "quarter", "action", "score", "block", "template"] },
      id: { type: "string", description: "지울 항목 id — 필수" },
      date: { type: "string", description: "block 일 때 YYYY-MM-DD" },
      mode: { type: "string", enum: ["normal", "peak"], description: "template 일 때 (기본 normal)" },
      planId: { type: "string" },
    }, required: ["type", "id"] },
    annotations: { readOnlyHint: false, destructiveHint: true },
  },
  {
    name: "delete_todo",
    description: "회사앱 「일정」의 일정 1건을 지웁니다 (앱의 일정 삭제와 같음 — 연결된 노션 페이지는 보관 처리). 잘못 넣은 일정 정리용. id 는 get_business_section(\"_todos\") 또는 get_planner day 의 todo:… 숫자.",
    inputSchema: { type: "object", properties: { id: { type: ["string", "number"], description: "일정 id — 필수" } }, required: ["id"] },
    annotations: { readOnlyHint: false, destructiveHint: true },
  },
  {
    name: "list_backups",
    description: "앱이 4시간 슬롯마다 남기는 백업 스냅샷(frw_backup_YYYY-MM-DD_HH) 목록을 최신순으로 반환합니다. 데이터 유실 진단·복구용.",
    inputSchema: { type: "object", properties: { limit: { type: "number", description: "최대 개수 (기본 40)" } } },
    annotations: { readOnlyHint: true },
  },
  {
    name: "get_backup_section",
    description: "특정 백업 슬롯의 한 섹션 원본을 반환합니다. products 는 이미지를 생략하고, summaryOnly 면 제품별 요척서 수만 요약합니다.",
    inputSchema: {
      type: "object",
      properties: {
        slot: { type: "string", description: "list_backups 의 슬롯명 (예: 2026-08-30_08)" },
        section: { type: "string", enum: ALLOWED_SECTIONS },
        summaryOnly: { type: "boolean", description: "products 전용: 제품별 {id,name,specs수,specNames} 만 반환" },
        month: { type: "string", description: "달 거르기 — \"2026-12\" 또는 \"2026-06~2026-12\" (get_business_section 과 같음)" },
        client: { type: "string", description: "거래처 이름 일부" },
        from: { type: "string", description: "시작 날짜 YYYY-MM-DD" },
        to: { type: "string", description: "끝 날짜 YYYY-MM-DD" },
        q: { type: "string", description: "아무 낱말" },
      },
      required: ["slot", "section"],
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "save_price_item",
    description:
      "원단 단가표(kind=material) 또는 공임 단가표(kind=labor)의 품목 1개를 고치거나 새로 넣습니다. 지우기는 하지 않습니다(앱 화면에서). " +
      "대상 찾기: id → 이름 정확히 일치(띄어쓰기 무시) → 이름 일부 일치가 딱 1개일 때. 여러 개가 걸리면 고치지 않고 후보 목록을 돌려줍니다. " +
      "넘긴 칸만 바꾸고 바뀐 칸의 이전·이후 값을 돌려줍니다. 새 품목은 add:true 와 name·price 가 필요하며, 같은 token 으로 다시 요청하면 한 번만 들어갑니다. " +
      "숫자는 \"17,000\"·\"17000원\" 도 받습니다. 안전재고·현재고는 \"\"(빈 문자열)로 비울 수 있고 단가는 비울 수 없습니다. 안전재고·현재고는 원단 단가표에만 있습니다.",
    inputSchema: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["material", "labor"], description: "material=원단 단가표, labor=공임 단가표" },
        id: { type: ["string", "number"], description: "품목 id (get_business_section 의 materials / laborItems 에서 확인)" },
        name: { type: "string", description: "품목 이름. id 가 없으면 이 이름으로 찾고, add:true 면 새 품목 이름" },
        add: { type: "boolean", description: "true 면 새 품목으로 넣습니다 (같은 이름이 이미 있으면 넣지 않음)" },
        newName: { type: "string", description: "이름을 바꿀 때 새 이름" },
        price: { type: ["string", "number"], description: "단가(원)" },
        unit: { type: "string", description: "단위 (원단 기본 yard, 공임 기본 벌)" },
        safeStock: { type: ["string", "number"], description: "안전재고 — 원단만. \"\" 이면 비움" },
        currentStock: { type: ["string", "number"], description: "현재고 — 원단만. \"\" 이면 비움" },
        memo: { type: "string", description: "메모" },
        token: { type: "string", description: "새로 넣을 때 같은 요청이 두 번 반영되지 않게 하는 임의의 문자열" },
      },
      required: ["kind"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
  {
    name: "save_product",
    description:
      "단가 계산기의 제품 1개를 고치거나 새로 만듭니다. 고칠 수 있는 것: 요척서의 원단 줄·공임 줄(넣기·수량 바꾸기·빼기), 일반관리비율, 등급 마진율, 등급 수동 단가, 시장 소비자가, 요척서 이름, 납품가 요척서 지정, 제품 이름·분류·메모. " +
      "새 제품(add:true + name), 새 요척서(newSpec — 고르는 요척서를 복사한 뒤 고침)도 만듭니다. 제품·요척서 지우기는 하지 않습니다(앱 화면에서). " +
      "제품 찾기: id → 이름 정확히 일치(띄어쓰기 무시) → 이름 일부가 딱 1개. 요척서 고르기: specId → spec(이름) → 납품가 요척서 → 요척서가 하나뿐일 때. 애매하면 고치지 않고 후보를 돌려줍니다. " +
      "원단·공임 줄은 단가표 품목 이름(material·labor)으로 가리키며 단가는 단가표 값을 씁니다(단가표 단가 변경은 save_price_item). 단가표에 없는 것은 customName+price 로 직접 입력합니다. " +
      "마진율(margins)은 앱 화면과 같은 「납품가 대비 %」입니다. 수동 단가(prices)를 넣으면 그 등급은 마진율 대신 그 값이 쓰이고, \"\" 이면 지워 마진율 계산으로 돌아갑니다. " +
      "응답에 바뀐 것 목록과 등급 단가 이전·이후가 옵니다. 넘긴 것 중 하나라도 틀리면 아무것도 바꾸지 않습니다.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: ["string", "number"], description: "제품 id (get_business_section products 또는 get_pricing 으로 확인)" },
        name: { type: "string", description: "제품 이름. id 가 없으면 이 이름으로 찾고, add:true 면 새 제품 이름" },
        add: { type: "boolean", description: "true 면 새 제품을 만듭니다 (같은 이름이 있으면 만들지 않음). 원단·공임 줄과 마진율 등을 같은 요청에 함께 줄 수 있습니다" },
        newName: { type: "string", description: "제품 이름을 바꿀 때 새 이름" },
        category: { type: "string", description: "제품 분류 (예: 동계·하계). \"\" 이면 미분류" },
        memo: { type: "string", description: "제품 메모" },
        spec: { type: "string", description: "고칠 요척서 이름 (없으면 납품가 요척서, 요척서가 하나뿐이면 그것)" },
        specId: { type: ["string", "number"], description: "고칠 요척서 id" },
        newSpec: { type: "string", description: "이 이름으로 새 요척서를 만듭니다 — spec 으로 고른(또는 기본) 요척서를 복사한 뒤 이 요청의 변경을 새 요척서에 적용" },
        specNewName: { type: "string", description: "고르는 요척서의 이름을 바꿀 때 새 이름" },
        setDelivery: { type: "boolean", description: "true 면 고르는 요척서를 납품가 요척서로 지정 (get_pricing·견적 기준이 됨)" },
        fabrics: {
          type: "array",
          description: "원단 줄 바꾸기 목록. 단가표 원단: {material:\"원단 이름 또는 id\", qty:1.8} (없으면 넣고 있으면 수량 변경), {material:\"…\", remove:true} 빼기. 직접 입력: {customName:\"이름\", price:17000, qty:1.5, unit:\"yard\"}",
          items: { type: "object", properties: { material: { type: ["string", "number"] }, customName: { type: "string" }, price: { type: ["string", "number"] }, qty: { type: ["string", "number"] }, unit: { type: "string" }, remove: { type: "boolean" } } },
        },
        extras: {
          type: "array",
          description: "공임·부자재 줄 바꾸기 목록. 단가표 공임: {labor:\"공임 이름 또는 id\", qty:1} (qty 없으면 1), {labor:\"…\", remove:true}. 직접 입력: {customName:\"자수\", price:2500, qty:1}",
          items: { type: "object", properties: { labor: { type: ["string", "number"] }, customName: { type: "string" }, price: { type: ["string", "number"] }, qty: { type: ["string", "number"] }, remove: { type: "boolean" } } },
        },
        adminRate: { type: ["string", "number"], description: "일반관리비율 % (0~100)" },
        margins: { type: "object", description: "등급별 마진율 — 화면과 같은 납품가 대비 %. 예: {\"A\": 35, \"D\": 15}" },
        prices: { type: "object", description: "등급별 수동 단가(원). 예: {\"A\": 52000}. \"\" 이면 수동 단가를 지우고 마진율 계산으로" },
        marketPrice: { type: ["string", "number"], description: "고르는 요척서의 시장 소비자가(원). \"\" 이면 비움" },
        token: { type: "string", description: "같은 요청이 두 번 반영되지 않게 하는 임의의 문자열 (새 제품·새 요척서를 만들 때 권장)" },
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
  {
    name: "save_tax",
    description:
      "세무 탭에 고지 건을 새로 넣거나(id 없이) 고칩니다(id 지정). 지우기는 하지 않습니다(앱 화면에서). 납부일은 바꾸지 않습니다 — 납부 기록은 mark_tax_paid 로 하세요. " +
      "새 건은 biz(사업체)·taxType(세목)·amount(금액)·dueDate(납부기한)가 필요합니다. 사업체·세목·귀속(period)·기한이 모두 같은 건이 이미 있으면 새로 넣지 않고 그 건을 알려 줍니다. " +
      "세목은 부가가치세·원천세·법인세·종합소득세·지방소득세·4대보험·기타 중 하나입니다. 넘긴 칸만 바꾸고 바뀐 칸의 이전·이후 값을 돌려줍니다. 같은 token 으로 다시 요청하면 한 번만 들어갑니다.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: ["string", "number"], description: "고칠 건의 id (get_business_section(section:\"taxes\") 에서 확인). 없으면 새로 넣습니다" },
        biz: { type: "string", description: "사업체 — 나정엔터프라이즈 · 주식회사 엔제이세이프티 · 엔제이" },
        taxType: { type: "string", enum: ["부가가치세", "원천세", "법인세", "종합소득세", "지방소득세", "4대보험", "기타"], description: "세목" },
        period: { type: "string", description: "귀속 (예: 2026년 2기 확정, 2026-11)" },
        amount: { type: ["string", "number"], description: "금액(원). \"1,234,000\" 도 받습니다" },
        dueDate: { type: "string", description: "납부기한 YYYY-MM-DD" },
        memo: { type: "string", description: "메모" },
        token: { type: "string", description: "새로 넣을 때 같은 요청이 두 번 반영되지 않게 하는 임의의 문자열" },
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
  {
    name: "save_meeting",
    description:
      "회의 탭에 회의록을 새로 저장하거나(id 없이) 고칩니다(id 지정). 지우기는 하지 않습니다(앱 화면에서). " +
      "새 회의록은 title 이 필요하고, date 를 안 주면 오늘(한국 시간), meetingType 을 안 주면 「프로젝트 회의」입니다. " +
      "items(논의 내용)·actions(할 일)·attendees·tags 는 넘기면 목록 전체를 그 값으로 바꿉니다. 할 일의 due 는 YYYY-MM-DD 여야 합니다. " +
      "노션에는 올리지 않습니다(앱의 「노션에 올리기」로 올릴 수 있음). 넘긴 칸만 바꾸고 바뀐 칸의 이전·이후 값을 돌려줍니다. 같은 token 으로 다시 요청하면 한 번만 들어갑니다.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: ["string", "number"], description: "고칠 회의록 id (get_business_section(section:\"meetings\") 에서 확인). 없으면 새로 저장" },
        title: { type: "string", description: "회의 제목" },
        date: { type: "string", description: "회의 날짜 YYYY-MM-DD" },
        meetingType: { type: "string", enum: ["긴급회의", "프로젝트 회의", "브레인스토밍", "전략회의"], description: "회의 종류" },
        attendees: { type: "array", items: { type: "string" }, description: "참석자" },
        tags: { type: "array", items: { type: "string" }, description: "태그" },
        summary: { type: "string", description: "한 줄 요약" },
        items: { type: "array", items: { type: "string" }, description: "논의 내용 (한 줄에 하나, 결정은 「[결정] …」)" },
        memo: { type: "string", description: "메모" },
        actions: {
          type: "array",
          description: "할 일 목록",
          items: {
            type: "object",
            properties: {
              text: { type: "string", description: "할 일" },
              owner: { type: "string", description: "담당" },
              due: { type: "string", description: "기한 YYYY-MM-DD (없으면 빈 문자열)" },
              done: { type: "boolean", description: "끝났는지" },
            },
            required: ["text"],
          },
        },
        token: { type: "string", description: "새로 저장할 때 같은 요청이 두 번 반영되지 않게 하는 임의의 문자열" },
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
  {
    name: "save_purchase_order",
    description:
      "발주 관리의 발주서를 새로 작성해 발주 이력에 저장하거나(id 없이), 저장된 발주서를 고칩니다(id 또는 발주번호 PO-…). 지우기·공급처에 보내기·매입 현황 전송은 하지 않습니다(앱 화면에서). " +
      "앱의 「발주서 작성 → 저장」과 같은 모양으로 저장하고, 발주서 문서도 앱과 같은 틀로 만듭니다(부가세 10% 별도 계산, 고칠 때 발주번호 유지). " +
      "공급처는 공급처 목록에서 이름이 똑같은 곳을 찾아 담당자·연락처·주소를 채웁니다. 비슷한 이름만 있으면 저장하지 않고 후보를 알려 주며, 목록에 없는 새 공급처는 newSupplier:true 로 요청합니다. " +
      "새 발주서는 supplier·items 가 필요하고, 발주일을 안 주면 오늘(한국 시간)입니다. items 를 넘기면 품목 목록 전체가 그 값으로 바뀝니다. 공급처·발주일·품목이 모두 같은 발주서가 이미 있으면 다시 넣지 않습니다. " +
      "넘긴 칸만 바꾸고 바뀐 칸의 이전·이후 값을 돌려줍니다. 같은 token 으로 다시 요청하면 한 번만 들어갑니다.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: ["string", "number"], description: "고칠 발주서의 id 또는 발주번호(PO-…) (get_business_section(section:\"purchaseOrders\") 에서 확인). 없으면 새로 작성" },
        title: { type: "string", description: "건명 (새 발주서에서 비우면 「공급처 - 품목1, 품목2 외」로 자동)" },
        supplier: { type: "string", description: "공급처 이름" },
        newSupplier: { type: "boolean", description: "공급처 목록에 없는 새 공급처일 때 true (비슷한 이름이 있어도 그대로 씀)" },
        supplierInfo: {
          type: "object",
          description: "공급처 연락처를 직접 줄 때 (목록 값보다 우선)",
          properties: { contact: { type: "string", description: "담당자" }, phone: { type: "string", description: "연락처" }, email: { type: "string", description: "이메일" }, address: { type: "string", description: "주소" } },
        },
        items: {
          type: "array",
          description: "발주 품목 목록",
          items: {
            type: "object",
            properties: {
              name: { type: "string", description: "품목명" },
              unit: { type: "string", description: "규격/단위 (예: yard, EA, 벌)" },
              qty: { type: ["string", "number"], description: "수량 — 0보다 커야 함. \"1,200\" 도 받음" },
              unitPrice: { type: ["string", "number"], description: "단가(원). 모르면 빼도 됨(0원으로 계산)" },
              memo: { type: "string", description: "품목별 요청사항 (발주서 표에 그대로 찍힘)" },
            },
            required: ["name", "qty"],
          },
        },
        orderDate: { type: "string", description: "발주일 YYYY-MM-DD" },
        deliveryDate: { type: "string", description: "납기일 YYYY-MM-DD (협의면 빈 문자열)" },
        paymentTerms: { type: "string", description: "결제 조건 (비우면 공급처 기본 조건 또는 「협의」)" },
        deliveryPlace: { type: "string", description: "납품 장소 (비우면 「당사 지정 장소」)" },
        memo: { type: "string", description: "비고 — 공급처에 나가는 발주서에 그대로 찍힘 (내부 정보 넣지 말 것)" },
        token: { type: "string", description: "새로 작성할 때 같은 요청이 두 번 반영되지 않게 하는 임의의 문자열" },
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
  {
    name: "save_money",
    description:
      "장부·입금내역·미수금 원장을 고쳐 저장합니다. 세 곳은 늘 함께 저장되고(한쪽만 바뀌지 않음), 저장 뒤 다시 읽어 확인합니다. " +
      "규칙: 장부를 「입금완료」로 만드는 건 입금을 골라 처리할 때뿐이며 입금액이 청구액과 1원까지 같아야 합니다(적거나 많으면 미수금 원장 입금 link.kind \"ar\"). " +
      "입금완료·입금 연결·부분 입금 마감 줄의 금액·이름은 바꾸지 않습니다(앱에서). 사용자 자료를 바꾸기 전에 무엇을 몇 건 바꾸는지 먼저 말하고, 필요하면 dry:true 로 미리 보세요. 같은 token 으로 다시 보내면 한 번만 반영됩니다.\n" +
      "op: deposit_process {depositId, client, link:{kind:\"ledger\",ym,clientId}|{kind:\"ar\"}|{kind:\"none\"}, memo} — 입금 한 건 처리(memo 는 미수금 원장 설명 끝과 입금 메모에 적힘, 예: \"10/2 전표 #7\") · " +
      "deposit_batch {depositIds, client, link, memos[] 또는 memo} — 여러 입금 · deposit_undo {depositId} — 처리 되돌리기 · " +
      "deposit_memo {depositId, memo} · ar_memo {client, entryId, memo} — 미수금 원장 기록 설명 끝 메모 · ar_month {client, entryId, month:\"YYYY-MM\" 또는 \"\"} — 원장 「입금」 한 줄을 특정 달 청구분으로 연결(앱 「달별 청구와 맞춰 보기」에서 그 달을 먼저 채움, 금액·잔액은 그대로, 청구는 닫지 않음. \"\" 이면 연결 풀기) · ledger_memo {month, name|clientId, memo} · " +
      "ledger_status {month, name, status:\"미입금\"} — 입금이 안 붙은 입금완료를 미입금으로 · ledger_add {month, name, supply, tax?, total?, memo?} — 장부 줄 추가(세액 없으면 공급가 10%, 마이너스면 「반품」) · " +
      "ledger_edit {month, name|clientId, fields:{supply,tax,total,name,memo}} · ledger_delete {month, name|clientId}. " +
      "입금 id 는 get_business_section(bankDeposits) 또는 slipMatch, 장부 줄 id 는 ledgers 에서 확인합니다.",
    inputSchema: {
      type: "object",
      properties: {
        op: { type: "string", enum: ["deposit_process", "deposit_batch", "deposit_undo", "deposit_memo", "ar_memo", "ar_month", "ledger_status", "ledger_memo", "ledger_add", "ledger_edit", "ledger_delete"], description: "할 일" },
        depositId: { type: ["string", "number"], description: "입금 id" },
        depositIds: { type: "array", items: { type: ["string", "number"] }, description: "여러 입금 id (deposit_batch)" },
        client: { type: "string", description: "거래처 이름 (입금 처리·미수금 원장)" },
        link: { type: "object", description: "입금 연결: {kind:\"ledger\", ym:\"2026-10\", clientId:\"장부 줄 id\"} · {kind:\"ar\"} · {kind:\"none\"}" },
        memo: { type: "string", description: "메모 (예: \"10/2 전표 #7\")" },
        memos: { type: "array", items: { type: "string" }, description: "deposit_batch 에서 depositIds 와 같은 순서의 메모" },
        entryId: { type: ["string", "number"], description: "미수금 원장 기록 id (ar_memo · ar_month)" },
        month: { type: "string", description: "장부 달 YYYY-MM" },
        name: { type: "string", description: "장부 거래처 이름" },
        clientId: { type: ["string", "number"], description: "장부 줄 id (이름이 겹칠 때)" },
        status: { type: "string", description: "ledger_status 의 상태 (\"미입금\")" },
        supply: { type: ["number", "string"], description: "공급가" }, tax: { type: ["number", "string"], description: "세액" }, total: { type: ["number", "string"], description: "합계" },
        fields: { type: "object", description: "ledger_edit 에서 바꿀 칸 {supply, tax, total, name, memo}" },
        allowDuplicate: { type: "boolean", description: "ledger_add 에서 같은 이름 줄이 있어도 한 줄 더 넣기" },
        dry: { type: "boolean", description: "true 면 저장하지 않고 바뀔 내용만 보여 줌" },
        token: { type: "string", description: "같은 요청이 두 번 반영되지 않게 하는 임의의 문자열" },
      },
      required: ["op"],
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
  },
  {
    name: "save_business_section",
    description:
      "앱의 나머지 탭을 고쳐 저장합니다(앱과 동시에 저장해도 덮어쓰지 않게 읽은 뒤 바뀌었으면 다시 계산). 바뀐 칸의 이전·이후를 돌려줍니다. dry:true 면 미리보기만. 같은 token 으로 다시 보내면 한 번만.\n" +
      "목록형 탭 — clients(거래처·등급) suppliers(공급처) accounts(통장 잔액) investments(투자) cashFlows(자금흐름) scheduledExpenses(예정지출) recurringSchedules(정기일정) notes(메모) bids(입찰-수동) leaves(휴가): " +
      "op update {section, id 또는 name, fields:{칸:값, 값 null 이면 칸 지움}} · add {section, fields} · delete {section, id 또는 name}. 칸 이름은 get_business_section 으로 먼저 보고 같은 이름을 쓰세요.\n" +
      "열쇠형 탭 — monthlySales(월매출, key \"2026-12\") yearlyRevenue purchaseDateMemos dailyNotes(하루 기록, key 날짜) weeklyGoals: op set_key {section, key, value} · delete_key {section, key}.\n" +
      "그 밖의 저장(op 만 주면 됨, 미리보기 없음): stock_adjust {code, qty, note} 재고 · orders_batch / order_update / order_delete 판매 기록 · payable_pay {supplier, amount, date, memo} / payable_pay_delete 공급처 지급 · " +
      "hr_employee {rows} · hr_payroll {ym, rows} · quote_save 견적 · note_add / daily_append 메모 · sales_row_update / sales_row_delete {d, i, match, fields} 이카운트 판매 줄 · tax_paid {id, paidDate}. " +
      "장부·입금내역·미수금은 save_money, 제품은 save_product, 원단·공임 단가는 save_price_item, 발주는 save_purchase_order, 세금은 save_tax, 회의록은 save_meeting, 매입은 record_intake, 일정은 add_todo/update_todo/delete_todo.",
    inputSchema: {
      type: "object",
      properties: {
        op: { type: "string", description: "update · add · delete · set_key · delete_key, 또는 그 밖의 저장 op" },
        section: { type: "string", description: "탭 이름 (위 목록)" },
        id: { type: ["string", "number"], description: "고칠 항목 id" },
        name: { type: "string", description: "id 대신 이름으로 고를 때 (하나만 맞아야 함)" },
        fields: { type: "object", description: "바꿀 칸: 값" },
        key: { type: "string", description: "열쇠형 탭의 열쇠 (예: \"2026-12\")" },
        value: { description: "열쇠형 탭에 넣을 값 (숫자·글·객체)" },
        dry: { type: "boolean", description: "true 면 저장하지 않고 바뀔 내용만" },
        token: { type: "string", description: "같은 요청이 두 번 반영되지 않게 하는 임의의 문자열" },
      },
      required: ["op"],
      additionalProperties: true,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
  },
];

/* ───────── 외부 정보 (AI 직원용) ───────── */
// Brave Search API — 무료 플랜 키를 SEARCH_API_KEY 시크릿으로 넣으면 켜진다. 없으면 이유를 돌려준다(추측 금지).
async function webSearch(q, env) {
  q = String(q || "").trim().slice(0, 200);
  if (!q) return { error: "검색어가 비었습니다." };
  if (!env.SEARCH_API_KEY) return { error: "웹 검색 키(SEARCH_API_KEY)가 아직 등록되지 않았습니다. 대표에게 Brave Search API 키 등록을 요청하세요.", query: q, results: [] };
  const u = `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(q)}&count=8&search_lang=ko&country=KR&text_decorations=false&safesearch=moderate`;
  try {
    const r = await fetch(u, { headers: { Accept: "application/json", "X-Subscription-Token": env.SEARCH_API_KEY } });
    if (!r.ok) return { error: `검색 서비스 응답 ${r.status}`, query: q, results: [] };
    const j = await r.json();
    const results = ((j.web && j.web.results) || []).slice(0, 8).map((x) => ({ title: String(x.title || "").slice(0, 120), url: x.url, snippet: String(x.description || "").slice(0, 300), age: x.age || x.page_age || "" }));
    const news = ((j.news && j.news.results) || []).slice(0, 4).map((x) => ({ title: String(x.title || "").slice(0, 120), url: x.url, snippet: String(x.description || "").slice(0, 200), age: x.age || "" }));
    return { query: q, results, news };
  } catch (e) { return { error: "검색 실패: " + (e && e.message), query: q, results: [] }; }
}
// Claude API 리서치 — 서버가 Anthropic Messages API를 웹 검색 도구와 함께 부른다. 호출마다 API 요금이 나가므로 캠퍼스 쪽에서 사용자 승인 뒤에만 부른다.
async function claudeResearch(raw, env) {
  let a = {}; try { a = JSON.parse(raw); } catch { a = { q: raw }; }
  const q = String(a.q || "").trim().slice(0, 600), ctx = String(a.context || "").slice(0, 1500);
  if (!q) return { error: "조사할 내용이 비었습니다." };
  if (!env.ANTHROPIC_API_KEY) return { error: "Claude API 키(ANTHROPIC_API_KEY)가 아직 등록되지 않았습니다. 대표에게 등록을 요청하세요.", query: q };
  const model = env.RESEARCH_MODEL || "claude-sonnet-5-5";
  const sys = "당신은 산업용 방염작업복을 만들어 안전용품 대리점·전기공사 업체에 파는 한국 중소기업의 리서치 담당입니다. 검색어에는 회사 이름·거래처 이름·내부 숫자를 넣지 않습니다. 웹 검색으로 최신 정보를 확인해 한국어로 보고합니다. 형식: 결론 2~3줄 → 핵심 사실(숫자·날짜 포함, 항목마다 출처 번호) → 우리 회사에 주는 시사점 2~3개. 확인 못 한 건 모른다고 적습니다. 1,200자 안쪽.";
  const user = (ctx ? `배경: ${ctx}\n\n` : "") + `조사 요청: ${q}\n오늘: ${kstToday()}`;
  const body = { model, max_tokens: 8000, output_config: { effort: "medium" }, system: sys, messages: [{ role: "user", content: user }], tools: [{ type: "web_search_20250305", name: "web_search", max_uses: 5, user_location: { type: "approximate", country: "KR", timezone: "Asia/Seoul" } }] };
  try {
    // 검색이 길어지면 pause_turn 으로 잠깐 멈춰 온다 — 받은 것을 그대로 돌려주고 두 번까지 이어 간다
    const until = Date.now() + 85000, blocks = []; let j = null, u = { input_tokens: 0, output_tokens: 0, server_tool_use: { web_search_requests: 0 } };
    for (let turn = 0; turn < 3; turn++) {
      if (turn && Date.now() > until - 5000) break;
      try { j = await aiCall(env, "research", body, { timeoutMs: until - Date.now(), count: turn === 0 }); }
      catch (e) { if (turn && blocks.some((b) => b.type === "text" && b.text.trim())) break; throw e; }   // 이어 부르기만 실패하면 앞에서 받은 조사 결과는 살린다
      blocks.push(...(j.content || []));
      const x = j.usage || {}; u.input_tokens += x.input_tokens || 0; u.output_tokens += x.output_tokens || 0; u.server_tool_use.web_search_requests += (x.server_tool_use && x.server_tool_use.web_search_requests) || 0;
      if (j.stop_reason !== "pause_turn") break;
      body.messages = [...body.messages, { role: "assistant", content: j.content }];
    }
    if (j.stop_reason === "refusal") return { error: "AI가 이 조사를 하지 않았습니다. 질문을 바꿔 주세요.", query: q };
    const cutOff = j.stop_reason === "max_tokens" || j.stop_reason === "pause_turn";
    const text = [], sources = new Map(); let searches = 0;
    for (const b of blocks) {
      if (b.type === "text") { text.push(b.text); for (const c of b.citations || []) if (c.url && !sources.has(c.url)) sources.set(c.url, String(c.title || "").slice(0, 100)); }
      else if (b.type === "server_tool_use") searches++;
      else if (b.type === "web_search_tool_result" && Array.isArray(b.content)) for (const x of b.content) if (x.url && !sources.has(x.url)) sources.set(x.url, String(x.title || "").slice(0, 100));
    }
    if (!text.join("").trim()) return { error: "조사가 끝나기 전에 멈췄습니다. 질문을 좁혀 다시 해 주세요.", query: q };
    return { query: q, model, ...(cutOff ? { 주의: "답이 중간에 끊겼습니다" } : {}), text: text.join("\n").slice(0, 6000), sources: [...sources].slice(0, 12).map(([url, title]) => ({ title, url })), searches, usage: { input: u.input_tokens, output: u.output_tokens, web_search_requests: u.server_tool_use && u.server_tool_use.web_search_requests } };
  } catch (e) { return { error: "리서치 실패: " + (e && e.message), query: q }; }
}
// 공개 웹 페이지 본문 읽기 — HTML에서 글만 남겨 8,000자까지
async function webRead(url) {
  url = String(url || "").trim();
  if (!/^https?:\/\//i.test(url)) return { error: "http(s) 주소만 읽을 수 있습니다.", url };
  try {
    const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(), 12000);
    const r = await fetch(url, { signal: ctrl.signal, redirect: "follow", headers: { "User-Agent": "Mozilla/5.0 (compatible; NJ-Campus-Reader/1.0)", Accept: "text/html,application/xhtml+xml,text/plain,application/json;q=0.9,*/*;q=0.5", "Accept-Language": "ko,en;q=0.8" } });
    clearTimeout(t);
    const ct = r.headers.get("content-type") || "";
    if (!r.ok) return { error: `페이지 응답 ${r.status}`, url };
    let text = await r.text();
    if (/json/.test(ct)) return { url, type: "json", text: text.slice(0, 8000) };
    if (/html/.test(ct) || /<html/i.test(text.slice(0, 2000))) text = htmlToText(text);
    return { url, title: (text.match(/^.{0,120}/) || [""])[0], text: text.slice(0, 8000), truncated: text.length > 8000 };
  } catch (e) { return { error: "읽기 실패: " + (e && e.name === "AbortError" ? "시간 초과" : e && e.message), url }; }
}
function htmlToText(h) {
  const title = (h.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || ["", ""])[1].replace(/\s+/g, " ").trim();
  let s = h.replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<style[\s\S]*?<\/style>/gi, " ").replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(nav|header|footer|aside|form)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<\/(p|div|li|tr|h[1-6]|br|section|article|td|th)>/gi, "\n").replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, " ");
  s = s.replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(n));
  s = s.split("\n").map((l) => l.replace(/\s+/g, " ").trim()).filter((l) => l.length > 1).join("\n");
  return (title ? title + "\n\n" : "") + s;
}

async function fbGet(node, secret) {
  const url = `https://${FB_HOST}${node}.json?auth=${encodeURIComponent(secret)}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Firebase ${res.status}`);
  return await res.json();
}

// 지정한 노드의 일부 필드만 갱신(RTDB PATCH). 노드 전체를 덮어쓰지 않는다.
async function fbPatch(node, patch, secret) {
  const url = `https://${FB_HOST}${node}.json?auth=${encodeURIComponent(secret)}`;
  const res = await fetch(url, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patch),
  });
  if (!res.ok) throw new Error(`Firebase ${res.status}`);
  return await res.json();
}

// YYYY-MM-DD 가 실제로 존재하는 날짜인지. Date.parse 는 2026-02-30 을
// 3월 2일로 굴려버리므로 구성요소를 되짚어 확인해야 한다.
function isRealDate(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return false;
  const y = +m[1], mo = +m[2], d = +m[3];
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

// /frw/<section> 에서 id가 일치하는 레코드의 RTDB 키를 찾는다.
// 배열로 저장돼 있으면 인덱스, 객체면 그 키. 못 찾으면 null.
function findRecordKey(data, id) {
  const want = String(id);
  if (Array.isArray(data)) {
    const i = data.findIndex((r) => r && String(r.id) === want);
    return i >= 0 ? { key: String(i), record: data[i] } : null;
  }
  if (data && typeof data === "object") {
    for (const [k, v] of Object.entries(data)) {
      if (v && String(v.id) === want) return { key: k, record: v };
    }
  }
  return null;
}

function textContent(obj) {
  // 큰 응답은 들여쓰기를 빼서 작게 — 아티팩트 페이지가 커넥터로 받을 때 잘리거나 거절되지 않게
  let text = typeof obj === "string" ? obj : JSON.stringify(obj, null, 2);
  if (typeof obj !== "string" && text.length > 20000) text = JSON.stringify(obj);
  return { content: [{ type: "text", text }] };
}
function errContent(msg) {
  return { content: [{ type: "text", text: msg }], isError: true };
}

async function toolSearchTenders(args, env) {
  const data = await fbGet("/tenders/notices", env.FIREBASE_DB_SECRET);
  const list = data ? Object.values(data) : [];
  const q = (args.query || "").trim().toLowerCase();
  const status = (args.status || "").trim();
  const limit = Math.min(Math.max(Number(args.limit) || 20, 1), 100);
  let filtered = list;
  if (status) filtered = filtered.filter((n) => n.status === status);
  if (q) filtered = filtered.filter((n) => `${n.bidNtceNm || ""} ${n.ntceInsttNm || ""} ${n.dminsttNm || ""}`.toLowerCase().includes(q));
  filtered.sort((a, b) => String(b.bidClseDt || "").localeCompare(String(a.bidClseDt || "")));
  const out = filtered.slice(0, limit).map((n) => ({
    공고명: n.bidNtceNm,
    공고번호: `${n.bidNtceNo}-${n.bidNtceOrd}`,
    발주기관: n.ntceInsttNm || n.dminsttNm || null,
    추정가격: n.presmptPrce ?? null,
    마감: n.bidClseDt || null,
    매칭점수: n.matchScore ?? null,
    상태: n.status || null,
    URL: n.bidNtceUrl || null,
  }));
  return textContent({ 총_매칭: filtered.length, 반환: out.length, 공고: out });
}

async function toolSearchQuotes(args, env) {
  const qh = await fbGet("/frw/quoteHistory", env.FIREBASE_DB_SECRET);
  const list = Array.isArray(qh) ? qh : qh ? Object.values(qh) : [];
  const q = (args.query || "").trim().toLowerCase();
  const limit = Math.min(Math.max(Number(args.limit) || 20, 1), 100);
  let filtered = list;
  if (q) filtered = filtered.filter((e) => `${e.title || ""} ${e.quoteClient || ""}`.toLowerCase().includes(q));
  const out = filtered.slice(0, limit).map((e) => ({
    제목: e.title,
    거래처: e.quoteClient || null,
    일자: e.dateStr || null,
    품목: Array.isArray(e.products) ? e.products.map((p) => ({ 이름: p.name, 단가: Number(p.price) || 0 })) : [],
    총액: Array.isArray(e.products) ? e.products.reduce((s, p) => s + (Number(p.price) || 0), 0) : null,
  }));
  return textContent({ 총: filtered.length, 반환: out.length, 견적: out });
}

function toNumber(v) {
  return parseFloat(String(v ?? "").replace(/[^0-9.\-]/g, "")) || 0;
}
// "2026-5-11", "2026/05/11", "5/11"(올해) → "2026-05-11"
function normalizeDate(s) {
  const str = String(s || "").trim();
  if (!str) return "";
  const parts = str.replace(/[./]/g, "-").split("-").map((p) => p.trim()).filter(Boolean);
  let y, m, d;
  if (parts.length >= 3) [y, m, d] = parts;
  else if (parts.length === 2) { y = String(new Date().getFullYear()); [m, d] = parts; }
  else return str;
  return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

async function toolSearchPurchases(args, env) {
  const fi = await fbGet("/frw/fabricIntakes", env.FIREBASE_DB_SECRET);
  const list = Array.isArray(fi) ? fi : fi ? Object.values(fi) : [];
  const sup = (args.supplier || "").trim();
  const from = normalizeDate(args.from);
  const to = normalizeDate(args.to);
  const limit = Math.min(Math.max(Number(args.limit) || 200, 1), 1000);

  let filtered = list.filter((r) => r && r.date);
  if (sup) filtered = filtered.filter((r) => { const s = (r.supplier || "").trim(); return s.includes(sup) || sup.includes(s); });
  if (from) filtered = filtered.filter((r) => r.date >= from);
  if (to) filtered = filtered.filter((r) => r.date <= to);
  filtered.sort((a, b) => String(a.date).localeCompare(String(b.date)));

  const total = filtered.reduce((s, r) => s + toNumber(r.qty) * toNumber(r.unitPrice), 0);
  const rows = filtered.slice(0, limit).map((r) => {
    const amount = toNumber(r.qty) * toNumber(r.unitPrice);
    return {
      매입일: r.date,
      공급처: r.supplier || null,
      품목: r.materialName || null,
      수량: r.qty ?? null,
      단가: toNumber(r.unitPrice),
      금액: amount,
      상태: r.status || null,
      비고: r.note || null,
    };
  });
  return textContent({
    공급처필터: sup || "(전체)",
    기간: `${from || "처음"} ~ ${to || "끝"}`,
    건수: filtered.length,
    금액합계: total,
    금액합계_표시: total.toLocaleString("ko-KR") + "원",
    매입: rows,
  });
}

// 백업 슬롯 목록 — 루트 키를 shallow 로 읽어 frw_backup_ 접두사만 추린다 (데이터 본문은 안 받는다)
async function toolListBackups(args, env) {
  const url = `https://${FB_HOST}/.json?shallow=true&auth=${encodeURIComponent(env.FIREBASE_DB_SECRET)}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Firebase ${res.status}`);
  const root = (await res.json()) || {};
  const limit = Math.max(1, Math.min(200, Number(args.limit) || 40));
  const slots = Object.keys(root).filter((k) => k.startsWith("frw_backup_")).map((k) => k.slice("frw_backup_".length)).sort().reverse();
  return textContent({ total: slots.length, slots: slots.slice(0, limit) });
}

async function toolGetBackupSection(args, env) {
  const slot = String(args.slot || "");
  if (!/^\d{4}-\d{2}-\d{2}(?:_\d{2})?$/.test(slot)) return errContent(`slot 형식이 잘못됐습니다: "${slot}" (예: 2026-08-30_08)`);
  const section = String(args.section || "");
  if (!ALLOWED_SECTIONS.includes(section)) return errContent(`허용되지 않은 섹션: "${section}"`);
  let data = await fbGet(`/frw_backup_${slot}/${section}`, env.FIREBASE_DB_SECRET);
  if (section === "products" && Array.isArray(data)) {
    if (args.summaryOnly) {
      data = data.map((p) => ({ id: p?.id, name: p?.name, specCount: Array.isArray(p?.specs) ? p.specs.length : 0,
        specs: Array.isArray(p?.specs) ? p.specs.map((s) => ({ id: s?.id, name: s?.name, createdAt: s?.createdAt })) : [] }));
    } else {
      data = data.map((p) => (p && p.image) ? { ...p, image: "(이미지 생략)" } : p);
    }
  }
  return sectionText(section, data, { month: args.month, client: args.client, from: args.from, to: args.to, q: args.q });
}

async function toolGetSection(args, env) {
  let section = String(args.section || "");
  // 배포 확인용 마커 — 어떤 커밋이 라이브인지 원격에서 검증 (Claude가 배포 상태 점검에 사용)
  if (section === "_version") {
    // 배포 확인용 — 앱(index.html)만 바뀐 커밋은 자동 배포가 안 걸리는 경우가 있어, 앱을 고칠 때 이 값을 같이 올려 배포를 확실히 한다
    return { content: [{ type: "text", text: JSON.stringify({ build: "2026-12-31-slip2", note: "AI 가계부(쓴 돈·한도·자동 멈춤) · 비서에서 급여·도장 차단 · 회의는 최종 정리만 클로드" }) }] };
  }
  // 뉴스 탭 진단 — "_news:피드" (캐시 사용) · "_news:피드:fresh" (출처를 새로 시도). 어느 출처로 받았는지·실패 이유·첫 기사 제목 몇 개
  if (section.startsWith("_news:")) {
    const [, feed, mode] = section.split(":");
    const r = await newsFeed(feed, { fresh: mode === "fresh", env });
    return textContent({ ok: r.ok, 출처: r.via || "", 예전것: !!r.stale, 기사수: (r.items || []).length, 받은시각: r.fetchedAt || "", 시도: r.tried || [], 오류: r.error || r.staleReason || "", 제목: (r.items || []).slice(0, 5).map((x) => `${x.title} — ${x.source || ""}`) });
  }
  // 회의 녹음 받아쓰기·요약이 서버에서 실제로 도는지 진단 (Workers AI 를 몇 번 부른다)
  if (section === "_meeting:selftest") return textContent(await meetingSelfTest(env));
  // 커넥터가 새 도구 목록을 늦게 받는 경우를 대비한 우회 경로 (get_campus_snapshot 과 동일)
  if (section === "_campus") return textContent(await buildCampusSnapshot(env));
  // AI 직원용 작은 조회 (큰 섹션은 60KB에서 잘리므로 서버에서 필요한 만큼만 줄여 준다)
  if (section.startsWith("_ledger:")) {
    const m = section.slice(8);
    if (!/^\d{4}-\d{2}$/.test(m)) return errContent("월 형식은 YYYY-MM 입니다.");
    const L = await fbGet(`/frw/ledgers/${m}`, env.FIREBASE_DB_SECRET);
    const rows = asList(L && L.clients).map((c) => ({ 거래처: c.name, 공급가: toNumber(c.supply), 합계: toNumber(c.total), 상태: c.status || "", 메모: c.memo || "" }));
    return textContent({ 월: m, 행수: rows.length, 공급가합계: rows.filter((r) => r.상태 !== "법인 거래").reduce((a, r) => a + r.공급가, 0), 행: rows });
  }
  if (section.startsWith("_deposits:")) {
    const m = section.slice(10);
    if (!/^\d{4}-\d{2}$/.test(m)) return errContent("월 형식은 YYYY-MM 입니다.");
    const d = await fbGet("/frw/bankDeposits", env.FIREBASE_DB_SECRET);
    const rows = asList(d && d.items).filter((x) => String(x.date || "").startsWith(m)).map((x) => ({ 일자: x.date, 시각: x.time || "", 입금자: x.name || x.client || "", 금액: toNumber(x.amount), 사업자: x.biz === "corp" ? "엔제이세이프티(법인)" : "나정", 메모: x.memo || "" }));
    return textContent({ 월: m, 건수: rows.length, 합계: rows.reduce((a, r) => a + r.금액, 0), 행: rows.slice(0, 300) });
  }
  // 캠퍼스 창고용: 단가계산기 제품 목록(가벼운 것)과 제품 사진 한 장(base64 data URL)
  if (section === "_prodlist") {
    const ps = asList(await fbGet("/frw/products", env.FIREBASE_DB_SECRET));
    return textContent({ 제품: ps.map((p) => ({ id: p.id, 이름: p.name || "", 시즌: p.category || "", 포함: p.include !== false, 사진: !!(p.image && String(p.image).length > 50), 사진크기: p.image ? String(p.image).length : 0 })) });
  }
  if (section.startsWith("_prodimg:")) {
    const id = section.slice(9).trim();
    const ps = asList(await fbGet("/frw/products", env.FIREBASE_DB_SECRET));
    const p = ps.find((x) => x && String(x.id) === id);
    if (!p) return errContent(`제품이 없습니다: ${id}`);
    if (!p.image || String(p.image).length < 50) return textContent({ id, 사진: null });
    return { content: [{ type: "text", text: JSON.stringify({ id, 이름: p.name || "", 사진: String(p.image) }) }] };
  }
  // 이카운트 — 연결 점검(원본 필드 확인) / 재고 지금 동기화
  if (section === "_ecount:probe") return textContent(await ecountProbe(env));
  if (section === "_ecount:status") return textContent(await ecountStatus(env));
  // 이카운트 웹 판매조회 로봇(사무실 맥) — "_websales" 상태 · "_websales:req:{mode,from,to}" 요청 · "_websales:cancel" · "_websales:shot:N" 화면 사진
  if (section === "_websales") return textContent(await websalesStatus(env));
  // 그날 이카운트에 입력한 전표 (전표 날짜와 상관없이) — "_entered:YYYY-MM-DD"
  if (section.startsWith("_entered:")) { const { salesEntered } = await import("./sales.js"); return textContent(await salesEntered(env, section.slice(9))); }
  if (section === "_websales:dump" || section.startsWith("_websales:dump:")) { const { websalesDump } = await import("./websales.js"); return textContent(await websalesDump(env, section.slice(15))); }
  if (section === "_websales:cancel") return textContent(await websalesCancel(env));
  if (section.startsWith("_websales:req:")) { let a = {}; try { a = JSON.parse(section.slice(14)); } catch { return errContent("_websales:req 인자 JSON 이 잘못됐습니다."); } return textContent(await websalesRequest(env, { ...a, by: "claude" })); }
  if (section.startsWith("_websales:shot:")) {
    const x = await websalesShot(env, section.slice(15));
    if (!x) return errContent("그 번호의 화면 사진이 없습니다.");
    return { content: [{ type: "text", text: x.name }, { type: "image", data: x.data, mimeType: "image/jpeg" }] };
  }
  // AI 가계부 — 이번 달·오늘 쓴 돈과 기능별 금액, 마지막 오류
  if (section === "_ai:usage") { try { return textContent(await aiUsage(env)); } catch (e) { return errContent(`AI 가계부를 읽지 못했습니다: ${e && e.message}`); } }
  if (section === "_ocr:status") return textContent({ 서버키: !!env.ANTHROPIC_API_KEY, 모델: env.OCR_MODEL || "claude-sonnet-5-5" });
  // 이카운트 판매현황(엑셀로 올린 것) — "_sales" (최근 30일) / "_sales:7" / "_sales:2026-10-01~2026-10-31"
  // 판매현황 「최신 내역 반영하기」 — 앱 버튼이 연 Claude 대화가 먼저 읽는 작업 안내 ("_sales:guide" 또는 "_sales:guide:YYYY-MM-DD~YYYY-MM-DD")
  if (section === "_sales:guide" || section.startsWith("_sales:guide:")) return textContent(await salesGuide(env, section.slice(13)));
  if (section === "_sales" || section.startsWith("_sales:")) {
    const arg = section.slice(7);
    const today = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
    let from, to = today;
    const m = arg.match(/^(\d{4}-\d{2}-\d{2})~(\d{4}-\d{2}-\d{2})$/);
    if (m) { from = m[1]; to = m[2]; }
    else { const k = Math.max(1, Math.min(800, Number(arg) || 30)); from = new Date(Date.now() + 9 * 3600e3 - (k - 1) * 86400e3).toISOString().slice(0, 10); }
    const r = await salesSummary(env, from, to, { top: 60 });
    return { content: [{ type: "text", text: JSON.stringify({ 안내: "이카운트 판매현황 엑셀로 올린 실제 판매. total=합계(없으면 공급가). covered=이 기간 중 엑셀이 들어온 범위 — 그 밖의 날은 아직 안 올린 것", ...r }) }] };
  }
  // 판매현황 요약(캠퍼스 판매현황 창) — "_salesum:" + JSON {from,to,top,slips} : 품목 전부(top, 기본 500)·전표 목록은 slips:true 일 때만
  // 품목별 매출 — _items:2026-01-01:2026-12-31[:품목 이름 일부]  (앱 「판매 현황 › 품목」과 같은 계산. 읽기만)
  if (section.startsWith("_items:")) {
    const [from, to, q = ""] = section.slice(7).split(":");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from || "") || !/^\d{4}-\d{2}-\d{2}$/.test(to || "")) return errContent("_items:시작일:끝일[:품목 이름] 으로 부르세요 (예: _items:2026-01-01:2026-12-31)");
    const { salesProductsMonthly } = await import("./salesitems.js"); const t0 = Date.now(), r = await salesProductsMonthly(env, from, to);
    const sum = (p) => Object.values(p.m).reduce((a, x) => [a[0] + x[0], a[1] + x[1]], [0, 0]), 이름 = q.replace(/\s/g, "");
    const L = r.products.filter((p) => !이름 || p.name.replace(/\s/g, "").includes(이름)).map((p) => ({ p, s: sum(p) })).sort((a, b) => b.s[1] - a.s[1]);
    return textContent({ 안내: "금액은 부가세 포함, 반품은 뺀 값. 달별: 전표합계(s) · 품목으로 풀린 금액(i) · 전표 수(n) · 품목이 있는 전표 수(k)", 기간: `${from}~${to}`, 걸린ms: Date.now() - t0, 품목수: L.length, 달별: r.months,
      품목: L.slice(0, 이름 ? 40 : 60).map(({ p, s }) => ({ 품목: p.name, 수량: Math.round(s[0] * 100) / 100, 금액: Math.round(s[1]), ...(이름 ? { 달별: p.m } : {}) })) });
  }
  if (section.startsWith("_salesum:")) {
    let o = {}; try { o = JSON.parse(section.slice(9)); } catch { return errContent("_salesum 인자 JSON 이 잘못됐습니다."); }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(o.from || "") || !/^\d{4}-\d{2}-\d{2}$/.test(o.to || "") || o.from > o.to) return errContent("from·to(YYYY-MM-DD)가 필요합니다.");
    const r = await salesSummary(env, o.from, o.to, { top: Math.min(2000, Math.max(1, parseInt(o.top) || 500)) });
    if (!o.slips) delete r.slips;
    return { content: [{ type: "text", text: JSON.stringify(r) }] };
  }
  // 거래처 주문 주기(캠퍼스 이탈 레이더·섬 날씨) — "_cadence" (최근 400일) / "_cadence:YYYY-MM-DD~YYYY-MM-DD"
  if (section === "_cadence" || section.startsWith("_cadence:")) {
    const today = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
    const m = section.slice(9).match(/^(\d{4}-\d{2}-\d{2})~(\d{4}-\d{2}-\d{2})$/);
    const from = m ? m[1] : new Date(Date.now() + 9 * 3600e3 - 399 * 86400e3).toISOString().slice(0, 10), to = m ? m[2] : today;
    return { content: [{ type: "text", text: JSON.stringify(await salesCadence(env, from, to)) }] };
  }
  // 판매현황 줄 목록(캠퍼스 판매현황 창·AI 직원) — "_salesrows:" + JSON {from,to,q,client,name,offset,limit} → 줄마다 d(날짜)·i(그날 안 순번)
  if (section.startsWith("_salesrows:")) {
    let o = {}; try { o = JSON.parse(section.slice(11)); } catch { return errContent("_salesrows 인자 JSON 이 잘못됐습니다."); }
    return { content: [{ type: "text", text: JSON.stringify(await salesRows(env, o || {})) }] };
  }
  // 출고(판매) 추정 — "_ecount:moves" (최근 30일) / "_ecount:moves:7" / "_ecount:moves:2026-10-01~2026-10-31"
  if (section === "_ecount:moves" || section.startsWith("_ecount:moves:")) {
    const arg = section.slice(14).replace(/^:/, "");
    const today = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
    let from, to = today;
    const m = arg.match(/^(\d{4}-\d{2}-\d{2})~(\d{4}-\d{2}-\d{2})$/);
    if (m) { from = m[1]; to = m[2]; }
    else { const n = Math.max(1, Math.min(366, Number(arg) || 30)); from = new Date(Date.now() + 9 * 3600e3 - (n - 1) * 86400e3).toISOString().slice(0, 10); }
    const r = await stockMoves(env, from, to);
    return { content: [{ type: "text", text: JSON.stringify({ 안내: "이카운트 새로고침 사이 재고 감소=출고(판매 추정), 증가=입고. 새로고침한 날짜 기준", ...r, products: r.products.slice(0, 60) }) }] };
  }
  if (section === "_ecount:sync" || section === "_ecount:refresh") return textContent(await ecountRequest(env, "claude"));
  if (section === "_stock") {
    const st = await fbGet("/frw/stock", env.FIREBASE_DB_SECRET);
    const items = asList(st && st.items).map((i) => ({ 코드: i.code, 품명: i.name, 수량: toNumber(i.qty), 안전재고: i.safeQty === "" || i.safeQty == null ? null : toNumber(i.safeQty), ...(i.adjustedAt ? { 조정: i.adjustedAt, 조정사유: i.adjustNote || "" } : {}) }));
    return textContent({ 반영시각: (st && st.updatedAt) || null, 품목수: items.length, 품목: items, 조정가능: true });
  }
  // 도구 목록이 예전 것일 때 저장 우회 — "_money:" / "_save:" + JSON (save_money · save_business_section 과 같은 인자)
  if (section.startsWith("_money:") || section.startsWith("_save:")) {
    const cut = section.indexOf(":") + 1; let a;
    try { a = JSON.parse(section.slice(cut)); } catch { return errContent("저장 인자 JSON 이 잘못됐습니다."); }
    return section.startsWith("_money:") ? await toolSaveMoney(a || {}, env) : await toolSaveSection(a || {}, env);
  }
  // 커넥터가 record_intake 를 아직 못 볼 때의 우회: section = "_intake:" + JSON 인자
  if (section.startsWith("_write:")) {
    let a; try { a = JSON.parse(section.slice(7)); } catch { return errContent("_write 인자 JSON 이 잘못됐습니다."); }
    return await toolCampusWrite(a || {}, env);
  }
  // 응답은 들여쓰기 없이(작게) — 큰 응답은 커넥터 중간에서 잘리거나 거절될 수 있다
  const compact = (o) => ({ content: [{ type: "text", text: JSON.stringify(o) }] });
  // 입금 직접 넣기 — 문자 누락 등으로 빠진 입금을 문자와 같은 수집함에 넣는다(앱이 입금내역에 합침)
  // section = "_deposit_add:" + JSON {date, time, amount, name, biz?, acct?, bal?, memo?} 또는 {items:[...]} (20건까지)
  // 입금을 「이미 있는」 미수금 원장 입금 기록에 연결해 처리완료로 — 새 원장 기록은 만들지 않는다(두 번 들어가지 않게)
  // section = "_deposit_link:" + JSON {id(입금 id), client(원장 거래처명), entryId(원장 입금 기록 id)} 또는 {items:[...]}
  if (section.startsWith("_deposit_link:")) {
    let a; try { a = JSON.parse(section.slice(14)); } catch { return errContent("_deposit_link 인자 JSON 이 잘못됐습니다."); }
    return compact(await depositLink(env, a || {}));
  }
  // 장부·입금내역 맞춤 점검 — 장부는 입금완료인데 입금내역은 미처리인 건(앱의 점검 창과 같은 규칙)
  if (section === "_deposit_audit") return compact(await depositAudit(env));
  // 장부 한 줄의 변화 이력 — 백업 슬롯들에서 그 달 장부만 읽어, 한 거래처 청구의 금액·상태가 언제 바뀌었는지 본다(읽기 전용)
  // section = "_ledger_history:" + JSON {ym, client, from?, to?}  (from·to 는 슬롯 이름 "2026-10-30_12" 꼴, 최대 40개 슬롯을 고르게 뽑음)
  if (section.startsWith("_ledger_history:")) {
    let a; try { a = JSON.parse(section.slice(16)); } catch { return errContent("_ledger_history 인자 JSON 이 잘못됐습니다."); }
    return compact(await ledgerHistory(env, a || {}));
  }
  // 이미 입금완료인 장부 청구에 미처리 입금을 연결 — 합계가 청구액과 1원까지 같을 때만. 장부·미수금은 건드리지 않는다
  // section = "_deposit_bill_link:" + JSON {items:[{ym, client, depositIds:[...]}], dry?}
  if (section.startsWith("_deposit_bill_link:")) {
    let a; try { a = JSON.parse(section.slice(19)); } catch { return errContent("_deposit_bill_link 인자 JSON 이 잘못됐습니다."); }
    return compact(await depositBillLink(env, a || {}));
  }
  if (section.startsWith("_deposit_add:")) {
    let a; try { a = JSON.parse(section.slice(13)); } catch { return errContent("_deposit_add 인자 JSON 이 잘못됐습니다."); }
    return compact(await depositAdd(env, a || {}));
  }
  // 은행 문자 점검 — 서버가 받은 문자 묶음(잔액 포함)과 최근 받은 기록. "_banksms:2026-10-22" 면 그 날 것만.
  if (section === "_banksms" || section.startsWith("_banksms:")) {
    const day = section.slice(9);
    const [chain, log, cfg] = await Promise.all([fbGet("/frw_bank_sms_chain", env.FIREBASE_DB_SECRET), fbGet("/frw_bank_sms_log", env.FIREBASE_DB_SECRET), fbGet("/frw_bank_sms", env.FIREBASE_DB_SECRET)]);
    const list = Object.values(chain || {}).filter((x) => x && x.date).sort((x, y) => `${x.date} ${x.time || ""}`.localeCompare(`${y.date} ${y.time || ""}`));
    const pick = (day ? list.filter((x) => x.date === day) : list.slice(-30)).map((x) => ({ 날짜: x.date, 시각: x.time, 종류: x.kind === "in" ? "입금" : "출금", 금액: x.amount, 잔액: x.bal, 이름: x.name, 받은때: x.at }));
    return compact({ 연결: !!(cfg && cfg.token), 계좌앞자리: (cfg && cfg.acctHint) || "", 마지막입금문자: (cfg && cfg.lastAt) || "",
      이카운트인증문자: cfg && cfg.authAt ? { 받은때: cfg.authAt, 건넴: cfg.authOk !== false, 메모: cfg.authNote || "" } : "아직 없음", 문자수: list.length, 출금문자수: list.filter((x) => x.kind !== "in").length,
      첫날: list.length ? list[0].date : "", 문자: pick,
      최근기록: asList(log).sort((a, b) => smsLogTs(b) - smsLogTs(a)).slice(0, 30).map((l) => ({ 때: l.at, 결과: l.ok ? (l.kind || "") : `실패: ${l.error || ""}`, 금액: l.amount, 이름: l.name, 묶음: l.multi })) });
  }
  if (section === "_deposit_inbox" || section.startsWith("_deposit_inbox:")) {
    let o = {}; if (section.length > 15) { try { o = JSON.parse(section.slice(15)); } catch {} }
    return compact(await depositInbox(env, o));
  }
  if (section.startsWith("_unpaid:")) return compact(await unpaidOf(env, section.slice(8)));
  // 공급처 미지급 정산(결제원장) — 매입 현황 자동 집계(VAT 포함) + 수동 매입 − 지급 = 미지급잔액
  if (section.startsWith("_payables:")) return compact(await payablesOf(env, section.slice(10)));
  // 하루 풍경 날씨 점검 — 앞으로 6시간
  if (section === "_weather") { const r = await weatherHours(37.57, 126.98); return compact(r.ok ? { ...r, hours: r.hours.slice(0, 6) } : r); }
  // 매입 입고 내역의 날짜 메모 읽기(「10월분 결제 …」) — _date_memos 또는 _date_memos:<공급처 일부>
  if (section === "_date_memos" || section.startsWith("_date_memos:")) {
    const q = payNorm(section.slice(12)), M = (await fbGet("/frw/purchaseDateMemos", env.FIREBASE_DB_SECRET)) || {};
    return compact(Object.entries(M).map(([k, v]) => { const [date, ...s] = fbUnesc(k).split("|"); return { date, supplier: s.join("|"), memo: String(v || "") }; }).filter((x) => !q || payNorm(x.supplier).includes(q)).sort((x, y) => x.date.localeCompare(y.date)));
  }
  // 발주 이력 조회(캠퍼스 견적·발주 담당): _polist 또는 _polist:<공급처/품목 검색어> — 최근 발주일 순 30건, 품목·단가 포함(본문 제외)
  if (section === "_polist" || section.startsWith("_polist:")) {
    const q = section.slice(8).trim().toLowerCase().replace(/\s+/g, "");
    const hit = (p) => !q || [p.supplier && p.supplier.name, p.title, ...asList(p.items).map((i) => i.name)].some((x) => String(x || "").toLowerCase().replace(/\s+/g, "").includes(q));
    const pos = asList(await fbGet("/frw/purchaseOrders", env.FIREBASE_DB_SECRET)).filter(hit)
      .sort((x, y) => String(y.orderDate || y.dateStr || "").localeCompare(String(x.orderDate || x.dateStr || ""))).slice(0, 30);
    return compact(pos.map((p) => ({ id: p.id, 제목: p.title || "", 발주일: p.orderDate || p.dateStr || "", 납기: p.deliveryDate || "", 공급처: (p.supplier && p.supplier.name) || "",
      품목: asList(p.items).map((i) => ({ 이름: i.name || "", 단위: i.unit || "", 수량: toNumber(i.qty), 단가: toNumber(i.unitPrice), 입고: i.receivedQty ?? "", 요청: i.memo || "" })),
      합계: toNumber(p.totalAmount), 결제조건: p.paymentTerms || "", 납품장소: p.deliveryPlace || "", 메모: p.memo || "", 캠퍼스: !!p.fromCampus })));
  }
  // 판매 현황(orders) — 캠퍼스 판매현황 창·AI 직원: 필터 + 제품별·거래처별·월별 합계 + 행 페이지 (+ names: 매칭용 제품·거래처 이름)
  if (section === "_orders" || section.startsWith("_orders:")) {
    let o = {}; if (section.length > 8) { try { o = JSON.parse(section.slice(8)); } catch { return errContent("_orders 인자 JSON 이 잘못됐습니다."); } }
    return compact(await ordersRead(env, o || {}));
  }
  // 인사 관리 — 직원 목록 + 급여대장 (선택: "_hr:2026-10" 이면 그 달 기록까지)
  if (section === "_hr" || section.startsWith("_hr:")) return compact(await hrRead(env, section.slice(4) || ""));
  // 일정 전체(최근 60일~앞으로 60일, 미완료 우선) — AI 직원 조회용
  // 캠퍼스 일정 달력: 그 달에 걸치는 일정(앞뒤 7일 여유) 전체 필드
  if (section.startsWith("_cal:")) {
    const ym = section.slice(5).trim(); if (!/^\d{4}-\d{2}$/.test(ym)) return errContent("_cal:YYYY-MM 형식입니다.");
    const t = asList(await fbGet("/frw/todos", env.FIREBASE_DB_SECRET));
    const lo = addDays(`${ym}-01`, -7), hi = addDays(`${ym}-28`, 14);
    const rows = t.filter((x) => x && x.date && x.date <= hi && (x.endDate || x.date) >= lo)
      .sort((a, b) => String(a.date).localeCompare(String(b.date)) || (a.createdAt || 0) - (b.createdAt || 0))
      .map((x) => ({ id: x.id, date: x.date, endDate: x.endDate || "", text: String(x.text || "").slice(0, 300), memo: String(x.memo || "").slice(0, 1500), done: !!x.done, category: x.category || "", auto: !!(x.isAuto || x.recurringId) }));
    const tx = asList(await fbGet("/frw/taxes", env.FIREBASE_DB_SECRET));
    const taxes = tx.filter((x) => x && x.dueDate && x.dueDate >= lo && x.dueDate <= hi)
      .map((x) => ({ id: x.id, date: x.dueDate, type: x.taxType || "세금", biz: x.biz || "", amount: toNumber(x.amount), period: x.period || "", paid: x.paidDate || "" }));
    return textContent({ 오늘: kstToday(), 월: ym, 건수: rows.length, rows, taxes });
  }
  if (section === "_todos") {
    const t = asList(await fbGet("/frw/todos", env.FIREBASE_DB_SECRET)); const now = kstToday();
    const lo = addDays(now, -60), hi = addDays(now, 60);
    const rows = t.filter((x) => x.date && x.date >= lo && x.date <= hi).sort((a, b) => String(a.date).localeCompare(String(b.date)))
      .map((x) => ({ id: x.id, 날짜: x.date, 내용: String(x.text || "").slice(0, 120), 완료: !!x.done }));
    return textContent({ 오늘: now, 건수: rows.length, 일정: rows });
  }
  // AI 직원 외부 정보: 웹 검색(Brave Search API, 시크릿 SEARCH_API_KEY 필요)과 공개 페이지 읽기
  if (section.startsWith("_web:")) return compact(await webSearch(section.slice(5), env));
  if (section.startsWith("_fetch:")) return compact(await webRead(section.slice(7)));
  // 깊은 리서치: Anthropic API(웹 검색 도구 포함)를 서버가 직접 부른다 — 유료, ANTHROPIC_API_KEY 필요
  if (section.startsWith("_research:")) return compact(await claudeResearch(section.slice(10), env));
  // 일정 쓰기 — add_todo·update_todo 를 아직 못 볼 때의 우회, _todo_delete 는 정리용(앱의 일정 삭제와 같음: 노션 페이지 보관)
  if (section.startsWith("_todo_add:") || section.startsWith("_todo_update:") || section.startsWith("_todo_delete:")) {
    const cut = section.indexOf(":") + 1;
    let a; try { a = JSON.parse(section.slice(cut)); } catch { return errContent("일정 인자 JSON 이 잘못됐습니다."); }
    if (section.startsWith("_todo_add:")) return await toolAddTodo(a || {}, env);
    if (section.startsWith("_todo_update:")) return await toolUpdateTodo(a || {}, env);
    return await toolDeleteTodo(a || {}, env);
  }
  // 재무제표(손익계산서) 넣기 — 서버에 AI 키가 없을 때 Claude 대화에서 읽은 숫자를 앱 자료(finance)에 저장한다.
  // section = "_finance_set:" + JSON {year, entity, bizType, revenue, cogs, sga, nonOpIncome, nonOpExpense, incomeTax, netIncome, sgaItems:[{name,amount,kind}], cogsItems:[{name,amount}], memo, plan?}
  if (section.startsWith("_finance_set:")) {
    let a; try { a = JSON.parse(section.slice(13)); } catch { return errContent("_finance_set 인자 JSON 이 잘못됐습니다."); }
    return compact(await financeSet(env, a || {}));
  }
  // 플래너 도구 — 커넥터가 새 도구 목록을 아직 못 받았을 때의 우회: _planner:{"tool":"get_planner","args":{…}}
  if (section.startsWith("_planner:")) {
    let a; try { a = JSON.parse(section.slice(9)); } catch { return errContent("_planner 인자 JSON 이 잘못됐습니다."); }
    const fn = { get_planner: toolGetPlanner, update_planner_item: toolUpdatePlannerItem, add_planner_item: toolAddPlannerItem, log_day: toolLogDay, add_score: toolAddScore, push_to_todos: toolPushToTodos, set_day_timetable: toolSetDayTimetable, delete_planner_item: toolDeletePlannerItem, delete_todo: (x, e) => toolDeleteTodo({ id: String((x && x.id) || "").replace(/^todo:/, "") }, e) }[a && a.tool];
    if (!fn) return errContent("tool 은 get_planner·update_planner_item·add_planner_item·log_day·add_score·push_to_todos·set_day_timetable·delete_planner_item·delete_todo 중 하나입니다.");
    return await fn((a && a.args) || {}, env);
  }
  if (section.startsWith("_intake:")) {
    let a; try { a = JSON.parse(section.slice(8)); } catch { return errContent("_intake 인자 JSON 이 잘못됐습니다."); }
    return await toolRecordIntake(a || {}, env);
  }
  // 거르기 인자 — 도구 목록이 예전 것이라 month 등을 못 넘길 때는 section 에 "ledgers:{\"month\":\"2026-12\"}" 로 붙여도 된다
  let filt = { month: args.month, client: args.client, from: args.from, to: args.to, q: args.q };
  const cm = section.match(/^([A-Za-z]+):(\{[\s\S]*\})$/);
  if (cm && (ALLOWED_SECTIONS.includes(cm[1]) || VIRTUAL_SECTIONS.includes(cm[1]))) {
    try { filt = { ...filt, ...JSON.parse(cm[2]) }; } catch { return errContent(`거르기 인자 JSON 이 잘못됐습니다: ${cm[2].slice(0, 80)}`); }
    section = cm[1];
  }
  if (section === "salesSlips" || section === "slipMatch") {
    try { return { content: [{ type: "text", text: JSON.stringify(section === "salesSlips" ? await salesSlipsRead(env, filt) : await slipMatchRead(env, filt)) }] }; }
    catch (e) { return errContent(e.message); }
  }
  if (!ALLOWED_SECTIONS.includes(section)) {
    return errContent(`허용되지 않은 섹션: "${section}". 가능: ${[...ALLOWED_SECTIONS, ...VIRTUAL_SECTIONS].join(", ")}`);
  }
  let data = await fbGet(`/frw/${section}`, env.FIREBASE_DB_SECRET);
  // products의 base64 이미지는 응답 폭증 방지를 위해 제거 (단가는 get_pricing 사용)
  if (section === "products" && Array.isArray(data)) {
    data = data.map((p) => (p && p.image) ? { ...p, image: "(이미지 생략)" } : p);
  }
  return sectionText(section, data, filt);
}

// ── 조회 거르기 (2026-12-16) — 장부가 커져 응답 한도(6만 자)를 넘으면 9월 이후가 잘려 프로젝트에서 맞춰 보기가 안 되던 일 ──
// month·client·from·to·q 로 필요한 부분만 돌려준다. 자료는 줄바꿈 없이(압축) 보내 같은 한도에 두 배 가까이 담는다.
const sNorm = (v) => String(v || "").replace(/\(주\)|（주）|㈜|주식회사/g, "").replace(/[\s()（）\[\],.·]/g, "").toLowerCase();
function monthRange(m) {
  const t = String(m || "").trim(); if (!t) return null;
  const [a, b] = t.split(/~|\.\.|–/).map((x) => x.trim());
  if (!/^\d{4}-\d{2}$/.test(a) || (b && !/^\d{4}-\d{2}$/.test(b))) return { bad: t };
  return { a, b: b || a };
}
function sectionFilter(section, data, f) {
  const mr = monthRange(f.month);
  if (mr && mr.bad) throw new Error(`month 형식이 잘못됐습니다: "${mr.bad}" (예: 2026-12 또는 2026-06~2026-12)`);
  const cn = f.client ? sNorm(f.client) : "";
  const q = f.q ? String(f.q).toLowerCase() : "";
  const from = f.from ? String(f.from) : "", to = f.to ? String(f.to) : "";
  const inMonth = (ym) => !mr || (ym >= mr.a && ym <= mr.b);
  const dateOk = (d) => { d = String(d || ""); if (mr && !inMonth(d.slice(0, 7))) return false; if (from && d.slice(0, 10) < from) return false; if (to && d.slice(0, 10) > to) return false; return true; };
  const anyDate = (x) => (x && (x.date || x.orderDate || x.dueDate || x.paidDate || x.createdAt || x.at)) || "";
  const textOk = (x) => !q || JSON.stringify(x).toLowerCase().includes(q);
  const clientOk = (x, ...names) => !cn || names.some((n) => sNorm(n).includes(cn)) || (!names.length && sNorm(JSON.stringify(x)).includes(cn));
  const list = (v) => (Array.isArray(v) ? v : Object.values(v || {})).filter(Boolean);
  if (section === "ledgers") {
    const out = {};
    for (const [ym, m] of Object.entries(data || {})) {
      if (!/^\d{4}-\d{2}$/.test(ym)) { if (!mr && !cn) out[ym] = m; continue; }
      if (!inMonth(ym)) continue;
      const cs = list(m && m.clients).filter((c) => clientOk(c, c.name) && textOk(c));
      if (cn && !cs.length) continue;
      out[ym] = { ...(m || {}), clients: cs };
    }
    return out;
  }
  if (section === "bankDeposits") {
    const items = list(data && data.items).filter((x) => dateOk(x.date) && clientOk(x, x.name, x.client, x.memo) && textOk(x));
    return { items, 건수: items.length, 합계: items.reduce((a, x) => a + (Number(x.amount) || 0), 0) };
  }
  if (section === "clientAR") {
    const out = {};
    for (const [name, v] of Object.entries(data || {})) {
      if (cn && !sNorm(name).includes(cn)) continue;
      const es = list(v && v.entries).filter((e) => dateOk(e.date) && textOk(e));
      if ((mr || from || to || q) && !es.length) continue;
      out[name] = { ...(v || {}), entries: es };
    }
    return out;
  }
  // 그 밖의 목록 — 날짜 칸이 있으면 날짜로, 거래처·낱말은 내용 전체에서
  const keep = (x) => (!(mr || from || to) || dateOk(anyDate(x))) && clientOk(x) && textOk(x);
  if (Array.isArray(data)) return data.filter((x) => x && keep(x));
  if (data && typeof data === "object") {
    const vals = Object.entries(data);
    if (vals.length && vals.every(([, v]) => v && typeof v === "object")) return Object.fromEntries(vals.filter(([, v]) => keep(v)));
  }
  return data;
}
function sectionText(section, data, f = {}) {
  const filtered = !!(f.month || f.client || f.from || f.to || f.q);
  if (filtered) { try { data = sectionFilter(section, data, f); } catch (e) { return errContent(e.message); } }
  let text = JSON.stringify(data);
  if (text.length > 60000) {
    const months = section === "ledgers" ? Object.keys(data || {}).filter((k) => /^\d{4}-\d{2}$/.test(k)).sort() : [];
    text = text.slice(0, 60000) + `\n... (잘림 — 자료가 ${Math.round(text.length / 1000)}천 자로 한도 6만 자를 넘음. ` +
      `month·client·from·to·q 로 나눠 조회하세요. 예: {section:"${section}", month:"2026-12"}` +
      (months.length ? ` · 있는 달: ${months.join(", ")}` : "") +
      ` · 도구 목록이 예전 것이면 section 에 "${section}:{\"month\":\"2026-12\"}" 처럼 붙여도 됩니다)`;
  }
  return { content: [{ type: "text", text }] };
}

// ── NJ 캠퍼스 스냅샷 ──
// 큰 섹션(장부·재고·매입·일정)을 서버에서 줄여서 한 번에 넘긴다. get_business_section 은
// 60KB에서 잘리기 때문에 페이지가 원본을 직접 읽으면 최근 달이 빠진다.
const asList = (v) => (Array.isArray(v) ? v : v ? Object.values(v) : []).filter(Boolean);
// 은행 문자 기록의 때(ms) — 새 기록은 ts, 예전 기록은 at(한국 시각 ISO)
const smsLogTs = (l) => Number(l && l.ts) || Date.parse(String((l && l.at) || "").replace(/Z?$/, "Z")) - 9 * 3600e3 || 0;
function kstNow() {
  const d = new Date(Date.now() + 9 * 3600e3);
  return { ymd: d.toISOString().slice(0, 10), ym: d.toISOString().slice(0, 7), iso: d.toISOString().slice(0, 19) + "+09:00" };
}
function addDays(ymd, n) {
  const d = new Date(ymd + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10);
}

async function buildCampusSnapshot(env) {
  const S = env.FIREBASE_DB_SECRET;
  const get = (n) => fbGet(n, S).catch(() => null);
  const [ledgers, deposits, intakes, pos, stock, todos, taxes, notices, clients, materials, laborItems] = await Promise.all([
    get("/frw/ledgers"), get("/frw/bankDeposits"), get("/frw/fabricIntakes"), get("/frw/purchaseOrders"),
    get("/frw/stock"), get("/frw/todos"), get("/frw/taxes"), get("/tenders/notices"), get("/frw/clients"),
    get("/frw/materials"), get("/frw/laborItems"),
  ]);
  const now = kstNow();

  // 장부: 월별 공급가 합계(법인 거래 제외 = 나정), 법인 거래 건수, 미입금
  const months = Object.keys(ledgers || {}).filter((k) => /^\d{4}-\d{2}$/.test(k)).sort().slice(-8);
  const sales = months.map((m) => {
    const cs = asList(ledgers[m] && ledgers[m].clients);
    const nj = cs.filter((c) => c.status !== "법인 거래");
    const unpaid = nj.filter((c) => c.status === "미입금");
    const top = [...nj].sort((a, b) => toNumber(b.supply) - toNumber(a.supply)).slice(0, 5).map((c) => ({ name: c.name, supply: toNumber(c.supply) }));
    return {
      month: m, supply: nj.reduce((s, c) => s + toNumber(c.supply), 0), clients: nj.length,
      unpaidCount: unpaid.length, unpaidTotal: unpaid.reduce((s, c) => s + toNumber(c.total), 0),
      corpRows: cs.length - nj.length, top,
    };
  });

  // 입금: 사업자(nj/corp)별 월 합계 + 최근 12건 + 오늘
  const dep = asList(deposits && deposits.items).filter((d) => d.date);
  const depMonth = { nj: {}, corp: {} };
  for (const d of dep) {
    const b = d.biz === "corp" ? "corp" : "nj", m = String(d.date).slice(0, 7);
    depMonth[b][m] = (depMonth[b][m] || 0) + toNumber(d.amount);
  }
  dep.sort((a, b) => `${b.date} ${b.time || ""}`.localeCompare(`${a.date} ${a.time || ""}`));
  const today = dep.filter((d) => d.date === now.ymd);
  const deposit = {
    pendingCount: asList(deposits && deposits.items).filter((d) => d.status === "pending").length,
    byMonth: depMonth,
    today: { count: today.length, nj: today.filter((d) => d.biz !== "corp").reduce((s, d) => s + toNumber(d.amount), 0), corp: today.filter((d) => d.biz === "corp").reduce((s, d) => s + toNumber(d.amount), 0) },
    recent: dep.slice(0, 12).map((d) => ({ date: d.date, time: d.time || "", name: d.name || d.client || "", amount: toNumber(d.amount), biz: d.biz === "corp" ? "corp" : "nj" })),
    // 최근 처리된 입금(캠퍼스 입금 배 연출) — 처리 시각 최신 20건, 거래처는 처리할 때 연결한 이름
    doneRecent: dep.filter((d) => d.status === "done" && d.doneAt).sort((a, b) => (b.doneAt || 0) - (a.doneAt || 0)).slice(0, 20)
      .map((d) => ({ id: d.id || "", client: d.client || "", name: d.name || "", amount: toNumber(d.amount), doneAt: d.doneAt, date: d.date })),
  };

  // 매입: 최근 내역, 공급처별 이번 달 합계, 아직 입고 안 된(주문완료) 건 = 진행 중
  const fi = asList(intakes).filter((r) => r.date).map((r) => ({ ...r, date: normalizeDate(r.date) }));
  fi.sort((a, b) => String(b.date).localeCompare(String(a.date)));
  const line = (r) => ({ id: r.id, date: r.date, supplier: r.supplier || "", item: r.materialName || "", qty: toNumber(r.qty), amount: toNumber(r.qty) * toNumber(r.unitPrice), status: r.status || "", note: r.note || "" });
  const bySupplier = {};
  for (const r of fi) {
    if (!String(r.date).startsWith(now.ym)) continue;
    const k = r.supplier || "기타"; bySupplier[k] = (bySupplier[k] || 0) + toNumber(r.qty) * toNumber(r.unitPrice);
  }
  const open = fi.filter((r) => r.status && r.status !== "입고완료").slice(0, 30).map(line);
  // 공급처별 가장 최근 기록과 가장 최근 입고완료 기록 (원단·부자재처럼 드문 공급처도 보이게)
  const last = {}, lastIn = {};
  for (const r of fi) {
    const k = r.supplier || "기타";
    if (!last[k]) last[k] = line(r);
    if (r.status === "입고완료" && !lastIn[k]) lastIn[k] = line(r);
  }
  const openTotal = fi.filter((r) => r.status && r.status !== "입고완료");
  const purchases = { recent: fi.slice(0, 15).map(line), open, openCount: openTotal.length, openQty: openTotal.reduce((s, r) => s + toNumber(r.qty), 0), monthBySupplier: bySupplier, last, lastIn };

  // 발주서: 최근 6건 요약 (본문 마크다운·첨부 제외)
  const poList = asList(pos).sort((a, b) => String(b.orderDate || "").localeCompare(String(a.orderDate || ""))).slice(0, 6).map((p) => ({
    date: p.orderDate || "", supplier: (p.supplier && p.supplier.name) || "", deliveryDate: p.deliveryDate || "",
    items: asList(p.items).slice(0, 4).map((i) => ({ name: i.name || "", qty: toNumber(i.qty), unit: i.unit || "" })),
    amount: asList(p.items).reduce((s, i) => s + toNumber(i.qty) * toNumber(i.unitPrice), 0),
  }));

  // 완제품 재고: 사이즈를 뗀 품명별 합계
  const items = asList(stock && stock.items);
  const groups = {};
  let low = 0;
  for (const it of items) {
    const q = toNumber(it.qty), base = String(it.name || it.code || "").replace(/\s*\[[^\]]*\]\s*$/, "").trim() || "기타";
    groups[base] = (groups[base] || 0) + Math.max(0, q);
    if (it.safeQty !== "" && it.safeQty != null && q <= toNumber(it.safeQty)) low++;
  }
  const neg = items.filter((i) => toNumber(i.qty) < 0);
  const stockOut = {
    negCount: neg.length, negTop: neg.slice(0, 8).map((i) => ({ name: i.name || i.code, qty: toNumber(i.qty) })),
    skus: items.length, totalQty: items.reduce((s, i) => s + Math.max(0, toNumber(i.qty)), 0), low,
    groups: Object.entries(groups).sort((a, b) => b[1] - a[1]).slice(0, 12).map(([name, qty]) => ({ name, qty })),
    updatedAt: (stock && stock.updatedAt) || null,
  };

  // 일정: 오늘~7일 뒤, 미완료
  const until = addDays(now.ymd, 7);
  const upcoming = asList(todos).filter((t) => !t.done && t.date && t.date >= now.ymd && t.date <= until)
    .sort((a, b) => String(a.date).localeCompare(String(b.date))).slice(0, 10).map((t) => ({ date: t.date, text: String(t.text || "").slice(0, 80) }));
  const overdue = asList(todos).filter((t) => !t.done && t.date && t.date < now.ymd && t.date >= addDays(now.ymd, -14)).length;

  // 세무: 30일 안에 기한 도래, 미납
  const tax = asList(taxes).filter((t) => !t.paidDate && t.dueDate && t.dueDate >= addDays(now.ymd, -7) && t.dueDate <= addDays(now.ymd, 30))
    .sort((a, b) => String(a.dueDate).localeCompare(String(b.dueDate))).map((t) => ({ biz: t.biz, type: t.taxType, amount: toNumber(t.amount), due: t.dueDate }));

  // 입찰: 새 공고 수 + 마감 임박 3건
  const nts = asList(notices);
  // bidClseDt 는 "2026-10-10 10:00" 또는 "202610101000" 형태가 섞여 있어 숫자만 비교한다
  const dk = (s) => String(s || "").replace(/\D/g, "").slice(0, 12);
  const live = nts.filter((n) => dk(n.bidClseDt).slice(0, 8) >= now.ymd.replace(/-/g, "") && n.status !== "skipped");
  live.sort((a, b) => dk(a.bidClseDt).localeCompare(dk(b.bidClseDt)));
  const tenders = {
    newCount: nts.filter((n) => n.status === "new").length, openCount: live.length,
    soon: live.slice(0, 3).map((n) => ({ title: n.bidNtceNm, org: n.ntceInsttNm || n.dminsttNm || "", close: n.bidClseDt, status: n.status || "" })),
  };

  // 단가표 이름 — 붙여넣기 입고에서 회사앱과 같은 규칙으로 품목명을 맞추는 데 쓴다
  const catalog = {
    materials: asList(materials).filter((m) => m.name).map((m) => ({ name: m.name, unit: m.unit || "", price: toNumber(m.price) })),
    labor: asList(laborItems).filter((l) => l.name).map((l) => ({ name: l.name, unit: l.unit || "", price: toNumber(l.price) })),
  };
  return { catalog, asOf: now.iso, today: now.ymd, sales, deposit, purchases, purchaseOrders: poList, stock: stockOut, todos: { upcoming, overdue }, taxes: tax, tenders, clientCount: asList(clients).length };
}

async function toolGetPricing(args, env) {
  // 임시 우회: 커넥터가 새 도구(list_backups/get_backup_section)를 아직 못 보므로
  // query 가 "__backup" 으로 시작하면 백업 조회로 넘긴다. 읽기 전용. 복구가 끝나면 제거.
  //   __backup:list            → 슬롯 목록
  //   __backup:<slot>:<section>[:summary] → 그 슬롯의 섹션 (summary 면 요척서 수만)
  const q0 = String(args.query || "");
  if (q0.startsWith("__backup")) {
    const parts = q0.split(":");
    if (parts[1] === "list") return await toolListBackups({ limit: Number(parts[2]) || 60 }, env);
    // __backup:sync → 동기화 안전장치 상태 점검 (섹션별 rev 와 내용 지문). 읽기 전용.
    if (parts[1] === "sync") {
      const [revs, sigs] = await Promise.all([
        fbGet("/frw/_revs", env.FIREBASE_DB_SECRET),
        fbGet("/frw/_sigs", env.FIREBASE_DB_SECRET),
      ]);
      const keys = Object.keys(sigs || {});
      return textContent({ revs: revs || {}, sigs: sigs || {}, sigSections: keys.length });
    }
    // __backup:<slot>:products:diff → 백업 vs 현재(live) 제품별 요척서 차이 (읽기 전용)
    if (parts[1] && parts[2] === "products" && parts[3] === "diff") {
      const [bak, live] = await Promise.all([
        fbGet(`/frw_backup_${parts[1]}/products`, env.FIREBASE_DB_SECRET),
        fbGet("/frw/products", env.FIREBASE_DB_SECRET),
      ]);
      const strip = (p) => { const { image, ...r } = p || {}; return r; };
      const byId = (arr) => { const m = new Map(); (Array.isArray(arr) ? arr : []).forEach((p) => p && m.set(String(p.id), p)); return m; };
      const B = byId(bak), L = byId(live);
      const out = [];
      const ids = new Set([...B.keys(), ...L.keys()]);
      for (const id of ids) {
        const b = B.get(id), l = L.get(id);
        if (!b || !l) { out.push({ id, name: (b || l).name, onlyIn: b ? "backup" : "live" }); continue; }
        const bs = new Map((b.specs || []).map((s) => [String(s.id), s]));
        const ls = new Map((l.specs || []).map((s) => [String(s.id), s]));
        const onlyBackup = [...bs.keys()].filter((k) => !ls.has(k)).map((k) => ({ id: k, name: bs.get(k).name }));
        const onlyLive = [...ls.keys()].filter((k) => !bs.has(k)).map((k) => ({ id: k, name: ls.get(k).name }));
        const changedShared = [...bs.keys()].filter((k) => ls.has(k) && JSON.stringify(bs.get(k)) !== JSON.stringify(ls.get(k))).map((k) => ({ id: k, backupName: bs.get(k).name, liveName: ls.get(k).name }));
        const fieldDiff = ["name", "marketPrice", "memo", "category", "include", "activeSpecId", "deliverySpecId"].filter((f) => JSON.stringify(b[f]) !== JSON.stringify(l[f])).map((f) => ({ field: f, backup: b[f], live: l[f] }));
        if (onlyBackup.length || onlyLive.length || changedShared.length || fieldDiff.length) out.push({ id, name: l.name, onlyBackup, onlyLive, changedShared, fieldDiff });
      }
      return textContent({ slot: parts[1], backupCount: B.size, liveCount: L.size, differences: out });
    }
    if (parts[1] && parts[2]) return await toolGetBackupSection({ slot: parts[1], section: parts[2], summaryOnly: parts[3] === "summary" }, env);
    return errContent("__backup:list 또는 __backup:<slot>:<section>[:summary]");
  }
  const [products, materials, laborItems] = await Promise.all([
    fbGet("/frw/products", env.FIREBASE_DB_SECRET),
    fbGet("/frw/materials", env.FIREBASE_DB_SECRET),
    fbGet("/frw/laborItems", env.FIREBASE_DB_SECRET),
  ]);
  const prods = Array.isArray(products) ? products : products ? Object.values(products) : [];
  const mats = Array.isArray(materials) ? materials : materials ? Object.values(materials) : [];
  const labor = Array.isArray(laborItems) ? laborItems : laborItems ? Object.values(laborItems) : [];
  const q = (args.query || "").trim().toLowerCase();
  let filtered = prods.filter((p) => p && p.include !== false);
  if (q) filtered = filtered.filter((p) => (p.name || "").toLowerCase().includes(q));
  const round = (n) => Math.round(n || 0);
  const grade = String(args.grade || "").trim().toUpperCase().replace(/급$/, "");
  const gradeMap = (c) => { const o = {}; for (const g of c.gradeList) o[g] = round(c.grades[g]); return o; };
  const out = filtered.map((p) => {
    const { spec, basis } = getPricingSpec(p);
    const c = computeProduct(p, mats, labor, spec);
    const row = {
      제품명: p.name,
      요척서: spec && spec.name ? spec.name : "",
      기준: basis,
      원가: round(c.base),
      관리비포함원가: round(c.beforeMargin),
      등급단가: gradeMap(c),
      선택등급: c.selectedGrade,
    };
    // 시장 소비자가(단가표 하단 판매가) — 앱 getMarketPrice 와 같게 활성 요척서 값, 없으면 제품 값. 비어 있으면 넣지 않는다
    { const as = getActiveSpec(p), mv = as && as !== p && as.marketPrice !== undefined ? as.marketPrice : p.marketPrice;
      const mp = parseFloat(String(mv ?? "").replace(/[^\d.]/g, "")); if (mp > 0) row.시장소비자가 = round(mp); }
    if (grade) row.단가 = c.grades[grade] != null ? round(c.grades[grade]) : null;
    if (args.allSpecs && Array.isArray(p.specs) && p.specs.length > 1) {
      row.다른요척서 = p.specs.filter((s) => s !== spec).map((s) => ({ 요척서: s.name, 등급단가: gradeMap(computeProduct(p, mats, labor, s)) }));
    }
    return row;
  });
  const result = { 제품수: out.length, 제품: out };
  const unset = out.filter((r) => r.기준 !== "납품가").map((r) => r.제품명);
  if (unset.length) result.안내 = `납품가 요척서가 지정되지 않은 제품 ${unset.length}개는 화면에서 마지막으로 본 요척서 기준입니다: ${unset.join(", ")}`;
  if (grade && out.some((r) => r.단가 == null)) result.등급안내 = `'${grade}' 등급이 없는 제품은 단가가 null 입니다`;
  return textContent(result);
}

// ── 회사앱 동기화 규약을 지키는 서버 쓰기 ──
// 앱은 섹션별 _revs 로 "누가 바꿨는지"를 알아챈다. 서버가 데이터만 고치고 rev 를 안 올리면
// 옛 복사본을 쥔 기기가 그대로 덮어쓸 수 있다(요척서 유실과 같은 기제). 그래서:
//   ① 데이터를 읽은 ETag 로 조건부 PUT(+_sigs) → ② rev 를 조건부(if-match)로 +1 → ③ 다시 읽어 반영됐는지 확인,
//   빠졌으면(그 사이 다른 기기가 덮음) 처음부터 다시. 변경은 id·토큰 기준이라 여러 번 적용해도 한 번과 같다.
function sectionSignature(v) {   // index.html 의 같은 함수와 동일해야 한다
  const recs = Array.isArray(v) ? v : (v && typeof v === "object" ? Object.keys(v).filter((k) => k !== "gone").map((k) => v[k]) : []);
  let n = 0, m = 0, a = 0;
  for (const r of recs) {
    n++;
    if (r && typeof r === "object" && !Array.isArray(r)) for (const k of Object.keys(r)) if (Array.isArray(r[k])) m += r[k].length;
    if (Array.isArray(r)) a += r.length;
  }
  return { n, m, a };
}
async function fbGetTagged(node, secret) {
  const res = await fetch(`https://${FB_HOST}${node}.json?auth=${encodeURIComponent(secret)}`, { headers: { "X-Firebase-ETag": "true" } });
  if (!res.ok) throw new Error(`Firebase ${res.status}`);
  return { etag: res.headers.get("ETag"), value: await res.json() };
}
async function fbPutIfMatch(node, value, etag, secret) {
  const res = await fetch(`https://${FB_HOST}${node}.json?auth=${encodeURIComponent(secret)}`, {
    method: "PUT", headers: { "Content-Type": "application/json", "if-match": etag }, body: JSON.stringify(value),
  });
  if (res.status === 412) return false;
  if (!res.ok) throw new Error(`Firebase ${res.status}`);
  return true;
}
// Firebase PATCH 가 하는 일을 흉내 낸다 — "a/b/3" 같은 경로에 값을 넣은(null 이면 지운) 새 값. 원본은 그대로 둔다.
// 서버 쓰기는 이 결과를 섹션 통째로 조건부 PUT 하므로, 실제로 들어가는 값과 지문(_sigs)이 늘 같다.
function fbApplyPatch(root, patch) {
  let out = root == null ? null : JSON.parse(JSON.stringify(root));
  for (const [path, val0] of Object.entries(patch || {})) {
    const ks = String(path).split("/").filter(Boolean);
    const val = val0 === undefined ? null : JSON.parse(JSON.stringify(val0));
    if (!ks.length) { out = val; continue; }
    if (out == null || typeof out !== "object") out = {};
    if (Array.isArray(out) && !/^\d+$/.test(ks[0])) out = Object.assign({}, out);   // 배열에 글자 열쇠 → Firebase 처럼 객체로
    let o = out;
    for (let i = 0; i < ks.length - 1; i++) {
      let c = o[ks[i]];
      if (c == null || typeof c !== "object") c = {};
      if (Array.isArray(c) && !/^\d+$/.test(ks[i + 1])) c = Object.assign({}, c);
      o[ks[i]] = c; o = c;
    }
    const last = ks[ks.length - 1];
    if (val == null) { if (Array.isArray(o)) o[last] = null; else delete o[last]; } else o[last] = val;
  }
  return out;
}
// mutate(data) → { patch: {상대키: 값}, check(data2): boolean, result } | { done:true, result }
// 데이터는 읽을 때 받은 ETag 로 섹션 통째로 조건부 PUT 한다(if-match). 읽은 뒤 앱이 같은 섹션을 저장했으면 412 → 처음부터 다시 계산.
// 예전엔 todos/2 같은 배열 번호 경로로 조건 없이 PATCH 해서, 그 사이 앱이 같은 번호에 넣은 항목을 덮을 수 있었다.
async function safeSectionWrite(section, mutate, env) {
  const S = env.FIREBASE_DB_SECRET;
  for (let attempt = 0; attempt < 6; attempt++) {
    const { etag, value: data } = await fbGetTagged(`/frw/${section}`, S);
    const plan = mutate(data);
    if (plan.isError || plan.done) return plan;
    if (env.__dry) return { done: true, result: { 미리보기: "저장하지 않았습니다 — dry 없이 같은 요청을 다시 보내면 저장합니다", ...(plan.result || {}) } };
    const next = plan.replace ? plan.apply(data) : fbApplyPatch(data, plan.patch);   // 삭제처럼 배열을 다시 써야 할 때만 apply
    if (!(await fbPutIfMatch(`/frw/${section}`, next, etag, S))) continue;   // 읽은 뒤 누가 바꿨다 — 다시 읽고 다시 계산
    await fbPatch(`/frw`, { [`_sigs/${section}`]: sectionSignature(next) }, S);
    let bumped = false;
    for (let i = 0; i < 5 && !bumped; i++) {
      const { etag: re, value } = await fbGetTagged(`/frw/_revs/${section}`, S);
      bumped = await fbPutIfMatch(`/frw/_revs/${section}`, (Number(value) || 0) + 1, re, S);
    }
    if (!bumped) throw new Error("rev 갱신 충돌이 계속됩니다");
    const after = await fbGet(`/frw/${section}`, S);
    if (plan.check(after)) return plan;
  }
  throw new Error("다른 기기의 저장과 계속 겹쳐 반영하지 못했습니다. 잠시 뒤 다시 시도해 주세요.");
}

// ── 장부·입금내역·미수금 원장(세 묶음)을 함께 쓰기 ──
// 셋은 한 몸이라 한쪽만 저장되면 안 된다(2026-10-31 사고). 그래서:
//   ① /frw/_revs 를 ETag 와 함께 읽고 세 묶음을 읽는다 → ② mutate 로 바꿀 곳을 정한다
//   ③ 바꾸는 묶음의 rev 를 조건부(if-match)로 먼저 +1 — 읽은 뒤 누가(앱이든 다른 요청이든) 저장했으면 412 → 아무것도 쓰지 않고 처음부터
//   ④ 데이터·지문(_sigs)을 다중 경로 PATCH 한 번으로(전부 되거나 전부 안 된다) → ⑤ 다시 읽어 반영됐는지 확인, 빠졌으면 처음부터
// mutate({ledgers, bankDeposits, clientAR}) → { patch: {"ledgers/…": 값, "bankDeposits/…": 값, "clientAR/…": 값}, check(after), result } | { done } | 오류
// 같은 요청(token)을 다시 보내도 한 번 한 것과 같아야 한다 — mutate 가 token 으로 이미 한 것을 알아본다.
const MONEY_SECTIONS = ["ledgers", "bankDeposits", "clientAR"];
async function moneyWrite(mutate, env) {
  const S = env.FIREBASE_DB_SECRET;
  for (let attempt = 0; attempt < 8; attempt++) {
    if (attempt) await new Promise((r) => setTimeout(r, 60 * attempt));
    const { etag, value: revs } = await fbGetTagged("/frw/_revs", S);
    const vals = await Promise.all(MONEY_SECTIONS.map((s) => fbGet(`/frw/${s}`, S)));
    const D = {}; MONEY_SECTIONS.forEach((s, i) => { D[s] = vals[i]; });
    const plan = mutate(D);
    if (plan.isError || plan.done) return plan;
    const keys = Object.keys(plan.patch || {});
    if (!keys.length) return plan;
    if (keys.some((k) => !MONEY_SECTIONS.some((s) => k.startsWith(s + "/")))) throw new Error("moneyWrite: 세 묶음 밖 경로");
    // 미리보기 — 무엇이 바뀌는지만 알려 주고 쓰지 않는다
    if (env.__dry) return { done: true, result: { 미리보기: "저장하지 않았습니다 — dry 없이 같은 요청을 다시 보내면 저장합니다", ...(plan.result || {}), 바뀌는곳: keys.map((k) => k.split("/").slice(0, 3).join("/")) } };
    const body = { ...plan.patch }, nextRevs = { ...((revs && typeof revs === "object") ? revs : {}) };
    for (const s of MONEY_SECTIONS) {
      const sub = {}; for (const k of keys) if (k.startsWith(s + "/")) sub[k.slice(s.length + 1)] = plan.patch[k];
      if (!Object.keys(sub).length) continue;
      body[`_sigs/${s}`] = sectionSignature(fbApplyPatch(D[s], sub));
      nextRevs[s] = (Number(nextRevs[s]) || 0) + 1;
    }
    if (!(await fbPutIfMatch("/frw/_revs", nextRevs, etag, S))) continue;   // 아직 아무것도 안 씀
    await fbPatch("/frw", body, S);
    const after = {}; (await Promise.all(MONEY_SECTIONS.map((s) => fbGet(`/frw/${s}`, S)))).forEach((v, i) => { after[MONEY_SECTIONS[i]] = v; });
    if (plan.check(after)) return plan;
  }
  throw new Error("장부·입금내역이 다른 기기의 저장과 계속 겹쳐 반영하지 못했습니다. 같은 요청(token)으로 다시 보내면 이어서 맞춥니다.");
}
// 입금 한 건이 붙은 장부 청구들 (여러 달 묶음 more 포함) — 앱의 depLinkMonths 와 같다
const depLinkMonths = (l) => l && l.kind === "ledger" ? [{ ym: String(l.ym), clientId: String(l.clientId) }, ...asList(l.more).map((m) => ({ ym: String(m.ym), clientId: String(m.clientId) }))] : [];
const entriesOf = (v) => (Array.isArray(v) ? v.map((r, i) => [String(i), r]) : Object.entries(v || {})).filter(([, r]) => r);
// token 에서 원장 입금 기록 id 를 만든다 — 같은 요청을 다시 보내도 같은 id (Date.now() 와 비슷한 13자리 숫자)
function tokenEntryId(token, taken) {
  let h = 2166136261; for (const c of String(token)) { h ^= c.codePointAt(0); h = Math.imul(h, 16777619) >>> 0; }
  let id = 1e12 + (h % 1e9) * 1000 + (String(token).length % 1000);
  while (taken && taken.has(String(id))) id++;
  return id;
}

function kstToday() { return new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10); }
async function toolRecordIntake(args, env) {
  const mode = String(args.mode || "");
  const qty = Number(args.qty);
  if (mode !== "batch" && mode !== "redate" && (!(qty > 0) || !Number.isFinite(qty))) return errContent("qty 는 0보다 큰 숫자여야 합니다.");
  const date = args.date ? String(args.date) : kstToday();
  if (!isRealDate(date)) return errContent(`date 가 잘못됐습니다: "${date}"`);
  const token = String(args.token || `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`).slice(0, 64);
  const note = args.note != null ? String(args.note).slice(0, 120) : null;
  const list = (d) => (Array.isArray(d) ? d.map((r, i) => [String(i), r]) : Object.entries(d || {})).filter(([, r]) => r);
  const nextKey = (d) => (Array.isArray(d) || d == null ? String(Array.isArray(d) ? d.length : 0) : `c${Date.now()}`);
  const hasToken = (d) => list(d).some(([, r]) => r.campusToken === token);
  const newId = (d) => { const ids = new Set(list(d).map(([, r]) => String(r.id))); let id = Date.now(); while (ids.has(String(id))) id++; return id; };
  const withRow = (d, key, row) => { if (Array.isArray(d) || d == null) { const a = [...(d || [])]; a[Number(key)] = row; return a; } return { ...d, [key]: row }; };

  if (mode === "new") {
    const supplier = String(args.supplier || "").trim(), materialName = String(args.materialName || "").trim();
    if (!supplier || !materialName) return errContent("새 입고에는 supplier(공급처)와 materialName(품목)이 필요합니다.");
    const plan = await safeSectionWrite("fabricIntakes", (d) => {
      if (hasToken(d)) return { done: true, result: { 결과: "이미 반영됨 (같은 요청)" } };
      const key = nextKey(d);
      const row = { id: newId(d), date, supplier, inspector: "", materialName, qty: String(qty), unit: String(args.unit || ""),
        unitPrice: args.unitPrice != null && args.unitPrice !== "" ? String(args.unitPrice) : "", status: "입고완료",
        note: note || "", receivedAt: date, campusToken: token, fromCampus: true };
      return { patch: { [key]: row }, apply: (dd) => withRow(dd, key, row), check: hasToken, result: { 결과: "새 입고 등록", 행: row } };
    }, env);
    return plan.isError ? plan : textContent(plan.result);
  }

  if (mode === "batch") {
    const supplier = String(args.supplier || "").trim();
    const rows = Array.isArray(args.rows) ? args.rows.slice(0, 80) : [];
    if (!supplier) return errContent("일괄 입고에는 supplier(공급처)가 필요합니다.");
    const clean = rows.map((r) => ({ name: String(r.materialName || "").trim(), qty: Number(r.qty), unit: String(r.unit || ""),
      price: r.unitPrice != null && r.unitPrice !== "" ? String(r.unitPrice) : "", status: r.status === "주문완료" ? "주문완료" : "입고완료",
      note: r.note != null ? String(r.note).slice(0, 120) : "" })).filter((r) => r.name && r.qty > 0);
    if (!clean.length) return errContent("기록할 행이 없습니다 (품목명과 0보다 큰 수량 필요).");
    const plan = await safeSectionWrite("fabricIntakes", (d) => {
      if (hasToken(d)) return { done: true, result: { 결과: "이미 반영됨 (같은 요청)" } };
      let id = newId(d), base = Array.isArray(d) || d == null ? (d ? d.length : 0) : null;
      const patch = {}, made = [];
      clean.forEach((r, i) => {
        const key = base != null ? String(base + i) : `c${Date.now()}_${i}`;
        const row = { id: id++, date, supplier, inspector: String(args.inspector || ""), materialName: r.name, qty: String(r.qty), unit: r.unit,
          unitPrice: r.price, status: r.status, note: r.note, campusToken: i === 0 ? token : `${token}#${i}`, fromCampus: true,
          ...(r.status === "입고완료" ? { receivedAt: date } : {}) };
        patch[key] = row; made.push(row);
      });
      const apply = (dd) => { let out = dd; for (const [k, v] of Object.entries(patch)) out = withRow(out, k, v); return out; };
      return { patch, apply, check: hasToken, result: { 결과: `${made.length}건 일괄 등록`, 행수: made.length } };
    }, env);
    return plan.isError ? plan : textContent(plan.result);
  }

  if (mode === "receive") {
    if (args.id === undefined || args.id === null || String(args.id) === "") return errContent("receive 에는 id 가 필요합니다.");
    const want = String(args.id);
    const plan = await safeSectionWrite("fabricIntakes", (d) => {
      if (hasToken(d)) return { done: true, result: { 결과: "이미 반영됨 (같은 요청)" } };
      const hit = list(d).find(([, r]) => String(r.id) === want);
      if (!hit) return errContent(`매입현황에 id=${want} 인 행이 없습니다.`);
      const [key, cur] = hit;
      if (cur.status === "입고완료") return errContent("이미 입고완료된 행입니다.");
      const ordered = toNumber(cur.qty);
      const extra = note ? ` · ${note}` : "";
      if (qty >= ordered) {
        const row = { ...cur, qty: String(qty), status: "입고완료", receivedAt: date, campusToken: token,
          note: `${cur.note || ""}${extra}`.trim() };
        return { patch: { [key]: row }, apply: (dd) => withRow(dd, key, row), check: hasToken,
          result: { 결과: "입고완료 처리", 행: row, 주문수량: ordered } };
      }
      // 일부 입고: 받은 만큼 새 입고완료 행, 원래 행은 남은 수량으로 줄여 주문완료 유지
      const rest = { ...cur, qty: String(ordered - qty) };
      const nkey = nextKey(d);
      const got = { ...cur, id: newId(d), qty: String(qty), status: "입고완료", receivedAt: date, campusToken: token, splitFrom: cur.id,
        note: `${cur.note || ""} · 부분입고 ${qty}/${ordered}${extra}`.trim() };
      return { patch: { [key]: rest, [nkey]: got }, apply: (dd) => withRow(withRow(dd, key, rest), nkey, got), check: hasToken,
        result: { 결과: "부분 입고", 입고행: got, 남은행: rest } };
    }, env);
    return plan.isError ? plan : textContent(plan.result);
  }
  if (mode === "redate") {
    // 캠퍼스가 같은 요청(token)으로 넣은 줄들의 입고일만 바꾼다 (예: 명세서 연도를 잘못 읽은 경우)
    const of = String(args.ofToken || "").trim();
    if (of.length < 6) return errContent("redate 에는 ofToken(처음 기록한 요청 token)이 필요합니다.");
    const mine = (r) => r && (r.campusToken === of || String(r.campusToken || "").startsWith(of + "#"));
    const plan = await safeSectionWrite("fabricIntakes", (d) => {
      const hits = list(d).filter(([, r]) => mine(r));
      if (!hits.length) return errContent(`token=${of} 로 기록된 줄이 없습니다.`);
      if (hits.every(([, r]) => r.date === date)) return { done: true, result: { 결과: "변경 없음", 줄수: hits.length, 입고일: date } };
      const patch = {}, before = [];
      for (const [k, r] of hits) { before.push(r.date); patch[k] = { ...r, date, ...(r.status === "입고완료" ? { receivedAt: date } : {}), redateFrom: r.date }; }
      const apply = (dd) => { let out = dd; for (const [k, v] of Object.entries(patch)) out = withRow(out, k, v); return out; };
      const check = (dd) => list(dd).filter(([, r]) => mine(r)).every(([, r]) => r.date === date);
      return { patch, apply, check, result: { 결과: "입고일 변경", 줄수: hits.length, 이전: [...new Set(before)], 변경: date } };
    }, env);
    return plan.isError ? plan : textContent(plan.result);
  }
  return errContent('mode 는 "receive" 또는 "new" 여야 합니다.');
}

// ── AI 직원 쓰기 (캠퍼스 페이지가 사용자 승인 뒤에만 부른다) ──
// 장부 입금 상태: ledgers/<월>/clients/<i> 의 status·memo 만 바꾼다
async function toolLedgerStatus(a, env) {
  const month = String(a.month || ""), name = String(a.name || "").trim(), status = String(a.status || "");
  if (!/^\d{4}-\d{2}$/.test(month)) return errContent("month 는 YYYY-MM 입니다.");
  if (!name) return errContent("거래처 이름(name)이 필요합니다.");
  if (!["입금완료", "미입금"].includes(status)) return errContent('status 는 "입금완료" 또는 "미입금" 입니다.');
  // 장부만 「입금완료」로 바꾸면 입금내역의 입금은 미처리로 남아 서로 어긋난다 — 입금을 고르는 deposit_process 로만 완료한다
  if (status === "입금완료") return errContent("장부만 「입금완료」로 바꾸지 않습니다. 받은 입금을 골라 deposit_process(link.kind \"ledger\", 입금액이 청구액과 1원까지 같을 때) 또는 deposit_batch 로 처리해 주세요.");
  const token = String(a.token || `${Date.now()}`).slice(0, 64), memo = a.memo ? String(a.memo).slice(0, 120) : "";
  // 장부를 읽을 때 입금내역·미수금도 같이 읽고(세 묶음 rev 를 함께 확인), 바꾸는 것은 장부 한 줄뿐
  const plan = await moneyWrite((D) => {
    const d = D.ledgers;
    const L = d && d[month]; const arr = L && L.clients;
    const list = Array.isArray(arr) ? arr.map((r, i) => [String(i), r]) : Object.entries(arr || {});
    let hit = list.find(([, r]) => r && String(r.name || "").trim() === name);
    if (!hit) { const c = list.filter(([, r]) => r && String(r.name || "").includes(name)); if (c.length === 1) hit = c[0]; else if (c.length > 1) return errContent(`'${name}' 이(가) 여러 거래처와 겹칩니다: ${c.map(([, r]) => r.name).join(", ")}`); }
    if (!hit) return errContent(`${month} 장부에 '${name}' 거래처가 없습니다.`);
    const [k, cur] = hit;
    if (cur.status === "법인 거래") return errContent("법인 거래 행은 바꾸지 않습니다.");
    if (cur.status === "반품") return errContent("「반품」(판매 현황 합계가 마이너스인 거래처) 행은 받을 돈이 아니라 입금 상태를 바꾸지 않습니다.");
    if (cur.status === status && !memo) return { done: true, result: { 결과: "변경 없음", 거래처: cur.name, 상태: status } };
    if (cur.status === "입금완료" && status !== "입금완료") {
      // 입금이 연결돼 있거나 여러 입금으로 닫은(마감 기록) 청구는 장부만 되돌리면 입금이 「처리완료」로 남아 어긋난다
      const linked = entriesOf(D.bankDeposits && D.bankDeposits.items).filter(([, x]) => x.status === "done" && depLinkMonths(x.link).some((m) => m.ym === month && m.clientId === String(cur.id)));
      if (linked.length) return errContent(`이 청구에는 처리완료된 입금 ${linked.length}건이 연결돼 있어 장부만 되돌리지 않습니다. deposit_undo 로 그 입금(${linked.slice(0, 3).map(([, x]) => x.id).join(", ")})을 되돌려 주세요.`);
      if (cur.settle || /부분 입금/.test(cur.memo || "")) return errContent("여러 입금으로 닫은(부분 입금 마감 기록이 있는) 청구라 서버에서 되돌리지 않습니다. 앱 장부에서 「미입금」으로 되돌려 주세요(쓴 입금이 미수금 원장으로 돌아갑니다).");
    }
    const row = { ...cur, status, memo: memo ? `${cur.memo ? cur.memo + " / " : ""}${memo}` : (cur.memo || ""), campusToken: token };
    const check = (dd) => { const cl = dd.ledgers && dd.ledgers[month] && dd.ledgers[month].clients; return entriesOf(cl).some(([, r]) => String(r.id) === String(cur.id) && r.campusToken === token); };
    return { patch: { [`ledgers/${month}/clients/${k}`]: row }, check, result: { 결과: "장부 상태 변경", 월: month, 거래처: cur.name, 이전: cur.status, 변경: status, 공급가: toNumber(cur.supply) } };
  }, env);
  return plan.isError ? plan : textContent(plan.result);
}
// 일정: 추가 / 완료 체크
async function toolTodo(a, env) {
  const token = String(a.token || `${Date.now()}`).slice(0, 64);
  const list = (d) => (Array.isArray(d) ? d.map((r, i) => [String(i), r]) : Object.entries(d || {})).filter(([, r]) => r);
  if (a.op === "todo_add") {
    const date = String(a.date || kstToday()), text = String(a.text || "").trim();
    if (!isRealDate(date)) return errContent("date 는 YYYY-MM-DD 입니다.");
    if (!text) return errContent("할 일 내용(text)이 필요합니다.");
    const plan = await safeSectionWrite("todos", (d) => {
      if (list(d).some(([, r]) => r.campusToken === token)) return { done: true, result: { 결과: "이미 반영됨" } };
      const key = Array.isArray(d) || d == null ? String(d ? d.length : 0) : `c${Date.now()}`;
      const ids = new Set(list(d).map(([, r]) => String(r.id))); let id = Date.now(); while (ids.has(String(id))) id++;
      let end = a.endDate && isRealDate(String(a.endDate)) ? String(a.endDate) : ""; let start = date; if (end && end < start) { const x = start; start = end; end = x; } if (end === start) end = "";
      const row = { id, date: start, endDate: end, text: text.slice(0, 200), memo: a.memo ? String(a.memo).slice(0, 1500) : "", done: false, createdAt: Date.now(), atts: [], campusToken: token, fromCampus: true };
      const apply = (dd) => { if (Array.isArray(dd) || dd == null) { const x = [...(dd || [])]; x[Number(key)] = row; return x; } return { ...dd, [key]: row }; };
      return { patch: { [key]: row }, apply, check: (dd) => list(dd).some(([, r]) => r.campusToken === token), result: { 결과: "일정 추가", 일정: { 날짜: date, 내용: row.text } } };
    }, env);
    return plan.isError ? plan : textContent(plan.result);
  }
  if (a.op === "todo_done") {
    const want = String(a.id || ""); const done = a.done !== false;
    if (!want) return errContent("완료할 일정의 id 가 필요합니다.");
    const plan = await safeSectionWrite("todos", (d) => {
      const hit = list(d).find(([, r]) => String(r.id) === want); if (!hit) return errContent(`일정 id=${want} 이(가) 없습니다.`);
      const [k, cur] = hit; if (!!cur.done === done) return { done: true, result: { 결과: "변경 없음", 내용: cur.text } };
      const row = { ...cur, done, campusToken: token };
      const apply = (dd) => { if (Array.isArray(dd)) { const x = [...dd]; x[Number(k)] = row; return x; } return { ...dd, [k]: row }; };
      return { patch: { [k]: row }, apply, check: (dd) => { const r = list(dd).find(([, x]) => String(x.id) === want); return !!r && r[1].campusToken === token; }, result: { 결과: done ? "완료 체크" : "완료 해제", 내용: cur.text } };
    }, env);
    return plan.isError ? plan : textContent(plan.result);
  }
  if (a.op === "todo_update") {
    const want = String(a.id || ""); if (!want) return errContent("고칠 일정의 id 가 필요합니다.");
    const plan = await safeSectionWrite("todos", (d) => {
      const hit = list(d).find(([, r]) => String(r.id) === want); if (!hit) return errContent(`일정 id=${want} 이(가) 없습니다.`);
      const [k, cur] = hit; const row = { ...cur, campusToken: token };
      if (a.text != null) { const tx = String(a.text).trim(); if (!tx) return errContent("내용이 비었습니다."); row.text = tx.slice(0, 200); }
      if (a.memo != null) row.memo = String(a.memo).slice(0, 1500);
      if (a.date != null) { if (!isRealDate(String(a.date))) return errContent("date 는 YYYY-MM-DD 입니다."); row.date = String(a.date); }
      if (a.endDate != null) row.endDate = a.endDate && isRealDate(String(a.endDate)) ? String(a.endDate) : "";
      if (row.endDate && row.endDate < row.date) { const x = row.date; row.date = row.endDate; row.endDate = x; } if (row.endDate === row.date) row.endDate = "";
      if (a.done != null) row.done = !!a.done;
      const apply = (dd) => { if (Array.isArray(dd)) { const x = [...dd]; x[Number(k)] = row; return x; } return { ...dd, [k]: row }; };
      return { patch: { [k]: row }, apply, check: (dd) => { const r = list(dd).find(([, x]) => String(x.id) === want); return !!r && r[1].campusToken === token; }, result: { 결과: "일정 수정", 일정: { 날짜: row.date, 종료: row.endDate, 내용: row.text } } };
    }, env);
    return plan.isError ? plan : textContent(plan.result);
  }
  if (a.op === "todo_delete") {
    const want = String(a.id || ""); if (!want) return errContent("지울 일정의 id 가 필요합니다.");
    const plan = await safeSectionWrite("todos", (d) => {
      const hit = list(d).find(([, r]) => String(r.id) === want); if (!hit) return { done: true, result: { 결과: "이미 없음" } };
      const keep = list(d).map(([, r]) => r).filter((r) => String(r.id) !== want);
      const apply = () => keep;
      return { replace: true, patch: {}, apply, check: (dd) => !list(dd).some(([, r]) => String(r.id) === want), result: { 결과: "일정 삭제", 내용: hit[1].text } };
    }, env);
    return plan.isError ? plan : textContent(plan.result);
  }
  return errContent("알 수 없는 일정 작업");
}
// ── 입금내역 처리 (회사앱 입금내역 탭과 같은 규칙) ──
// index.html 의 payablesNameNorm / payablesNameMatch / fbEscKey 와 같아야 한다.
const payNorm = (s) => String(s || "").replace(/\(주\)|（주）|㈜|주식회사/g, "").replace(/[\s()（）\[\],.·]/g, "").toLowerCase();
const payMatch = (a, b) => { const x = payNorm(a), y = payNorm(b); if (!x || !y) return false; return x === y || (x.length >= 3 && y.length >= 3 && (x.includes(y) || y.includes(x))); };
const FB_ESC = { "~": "~7E", ".": "~2E", "#": "~23", "$": "~24", "/": "~2F", "[": "~5B", "]": "~5D" };
const FB_UNESC = { "7E": "~", "2E": ".", "23": "#", "24": "$", "2F": "/", "5B": "[", "5D": "]" };
const fbEsc = (k) => String(k).replace(/[~.#$\/[\]]/g, (c) => FB_ESC[c]);
const fbUnesc = (k) => String(k).replace(/~([0-9A-F]{2})/g, (m, h) => FB_UNESC[h] || m);

const searchNorm = (t) => String(t || "").toLowerCase().replace(/[\s()（）\[\]{}<>.,·・‧\-_/\\'"]+/g, "");
const _CORP_WORDS = /주식회사|유한책임회사|유한회사|합자회사|합명회사|재단법인|사단법인|농업회사법인|영농조합법인|협동조합/g;
const _CORP_MARKS = /㈜|㈔|\((?:주|유|합|재|사)\)|（(?:주|유|합|재|사)）/g;
const _CORP_DOT = /(^|[\s·,])(?:주|유|합|재|사)[.)]\s*/g;
const searchBare = (t) => searchNorm(String(t || "").replace(_CORP_WORDS, " ").replace(_CORP_MARKS, " ").replace(_CORP_DOT, "$1"));
const _CHO = ["ㄱ","ㄲ","ㄴ","ㄷ","ㄸ","ㄹ","ㅁ","ㅂ","ㅃ","ㅅ","ㅆ","ㅇ","ㅈ","ㅉ","ㅊ","ㅋ","ㅌ","ㅍ","ㅎ"];
const toChosung = (t) => { let o = ""; for (const ch of String(t || "")) { const c = ch.charCodeAt(0); o += (c >= 0xAC00 && c <= 0xD7A3) ? _CHO[Math.floor((c - 0xAC00) / 588)] : ch.toLowerCase(); } return o.replace(/\s+/g, ""); };
function depQueryMatcher(q) {
  const bare = String(q || "").trim(); if (!bare) return null;
  if (/^[ㄱ-ㅎ\s]{2,}$/.test(bare)) { const cho = bare.replace(/\s+/g, ""); return (txt) => toChosung(txt).includes(cho); }
  const toks = bare.split(/\s+/).filter(Boolean), tn = toks.map(searchNorm), tb = toks.map(searchBare);
  return (txt) => { const n = searchNorm(txt), b = searchBare(txt); return tn.every((t, i) => (t && n.includes(t)) || (tb[i] && b.includes(tb[i]))); };
}

async function depositLink(env, a) {
  const S = env.FIREBASE_DB_SECRET;
  const list = (Array.isArray(a.items) ? a.items : [a]).slice(0, 20).map((x) => ({ id: String(x.id || ""), client: String(x.client || "").trim(), entryId: Number(x.entryId) }));
  if (list.some((x) => !x.id || !x.client || !(x.entryId > 0))) return { 오류: "id·client·entryId 가 모두 필요합니다" };
  // 원장 기록이 정말 있는지, 그 금액이 입금과 같은지 먼저 확인
  const ar = (await fbGet("/frw/clientAR", S)) || {};
  const entryOf = (c, eid) => asList(ar[c] && ar[c].entries).find((e) => Number(e && e.id) === eid);
  for (const x of list) if (!entryOf(x.client, x.entryId)) return { 오류: `원장에 ${x.client} #${x.entryId} 기록이 없습니다` };
  const now = Date.now();
  const res = [];
  const plan = await safeSectionWrite("bankDeposits", (d) => {
    const items = Array.isArray(d && d.items) ? d.items : asList(d && d.items);
    const patch = {}; const touched = [];
    for (const x of list) {
      const idx = items.findIndex((it) => it && String(it.id) === x.id);
      if (idx < 0) { res.push({ id: x.id, ok: false, 이유: "입금내역에 없음" }); continue; }
      const it = items[idx];
      const e = entryOf(x.client, x.entryId);
      if (Math.round(Number(it.amount)) !== Math.round(Number(e.amount))) { res.push({ id: x.id, ok: false, 이유: `금액이 다름(입금 ${it.amount} / 원장 ${e.amount})` }); continue; }
      if (it.status === "done") {
        const cur = it.link && it.link.kind === "ar" ? Number(it.link.entryId) : null;
        if (cur === x.entryId) { res.push({ id: x.id, ok: true, 이유: "이미 이 원장 기록에 연결됨" }); continue; }
        // 처리완료인데 연결된 원장 기록이 원장에 없으면(저장 충돌로 원장 쪽만 버려진 경우) 있는 기록으로 다시 잇는다
        const linkedExists = cur != null && asList(ar).length !== 0 && Object.values(ar).some((c) => asList(c && c.entries).some((e) => Number(e && e.id) === cur));
        if (it.link && it.link.kind !== "ar") { res.push({ id: x.id, ok: false, 이유: `이미 다른 곳(${it.link.kind})에 처리됨 — 손대지 않음` }); continue; }
        if (linkedExists) { res.push({ id: x.id, ok: false, 이유: `이미 원장 기록 #${cur}에 연결돼 있음 — 손대지 않음` }); continue; }
        Object.assign(patch, { [`items/${idx}/client`]: x.client, [`items/${idx}/link`]: { kind: "ar", entryId: x.entryId } });
        touched.push(idx);
        res.push({ id: x.id, ok: true, 날짜: it.date, 금액: it.amount, 거래처: x.client, 원장기록: x.entryId, 바뀐것: `없어진 원장 기록 #${cur} → #${x.entryId} 로 다시 연결` });
        continue;
      }
      Object.assign(patch, { [`items/${idx}/status`]: "done", [`items/${idx}/client`]: x.client, [`items/${idx}/link`]: { kind: "ar", entryId: x.entryId }, [`items/${idx}/doneAt`]: now });
      touched.push(idx);
      res.push({ id: x.id, ok: true, 날짜: it.date, 금액: it.amount, 거래처: x.client, 원장기록: x.entryId });
    }
    if (!touched.length) return { done: true };
    return { patch, apply: (dd) => { const c = JSON.parse(JSON.stringify(dd)); touched.forEach((i) => { const l = list.find((x) => String(c.items[i].id) === x.id); Object.assign(c.items[i], { status: "done", client: l.client, link: { kind: "ar", entryId: l.entryId }, doneAt: c.items[i].doneAt || now }); }); return c; },
      check: (after) => touched.every((i) => { const it = after && after.items && after.items[i]; const l = it && list.find((x) => String(it.id) === x.id); return it && it.status === "done" && l && it.link && Number(it.link.entryId) === l.entryId; }) };
  }, env);
  return { 결과: res, 안내: plan && plan.done ? "바꿀 것이 없었습니다" : "앱 입금내역에서 처리완료(초록)로 보입니다(몇 초 안에 다른 기기에도 반영)" };
}

// ── 장부·입금내역 맞춤 점검 (앱 index.html 의 ledgerDepositAudit 과 같은 규칙 — 고칠 땐 두 곳을 같이) ──
const depMonthsOf = (link) => (link && link.kind === "ledger" ? [{ ym: link.ym, clientId: String(link.clientId) }, ...asList(link.more).map((x) => ({ ym: x.ym, clientId: String(x.clientId) }))] : []);
const billTotalOf = (c) => Math.round(toNumber(c && c.total) || (toNumber(c && c.supply) + toNumber(c && c.tax)));
function depositAuditCalc(ledgers, dep) {
  const items = asList(dep && dep.items);
  const nameMap = {}; for (const [k, v] of Object.entries((dep && dep.nameMap) || {})) nameMap[fbUnesc(k)] = v;
  const linked = new Set(), direct = new Map(), multi = new Set();
  items.forEach((x) => { if (x.status !== "done") return; const ms = depMonthsOf(x.link); ms.forEach((mm) => linked.add(`${mm.ym}|${mm.clientId}`));
    if (!ms.length) return;
    if (ms.length > 1 || x.link.entryId != null) { ms.forEach((mm) => multi.add(`${mm.ym}|${mm.clientId}`)); return; }
    const k = `${ms[0].ym}|${ms[0].clientId}`; if (!direct.has(k)) direct.set(k, []); direct.get(k).push(x); });
  const bills = [], names = new Set(), wrong = [];
  Object.keys(ledgers || {}).sort().forEach((ym) => asList(ledgers[ym] && ledgers[ym].clients).forEach((c) => {
    const name = String(c.name || "").trim(); if (!name) return; names.add(name);
    const total = billTotalOf(c), dk = `${ym}|${c.id}`;
    const plain = c.status === "입금완료" && total > 0 && !c.settle && !/부분 입금/.test(c.memo || "");
    if (plain && direct.has(dk) && !multi.has(dk)) {
      const ds = direct.get(dk), sum = ds.reduce((t, x) => t + Math.round(toNumber(x.amount)), 0);
      if (sum !== total && Number(c.linkAck) !== sum) wrong.push({ bill: { ym, id: c.id, name, total }, sum, diff: sum - total, deps: ds.map((x) => ({ id: x.id, date: x.date || "", name: x.name || "", amount: Math.round(toNumber(x.amount)) })) });
    }
    if (!plain || linked.has(dk)) return;
    const [y, mo] = ym.split("-").map(Number); if (!y || !mo) return;
    bills.push({ key: dk, ym, id: c.id, name, total, from: `${ym}-01`, to: new Date(Date.UTC(y, mo, 0) + 120 * 864e5).toISOString().slice(0, 10) });
  }));
  const nameList = [...names];
  const pend = items.filter((x) => x.status === "pending" && Math.round(toNumber(x.amount)) > 0 && x.date).map((x) => {
    const saved = nameMap[payNorm(x.name)];
    return { id: x.id, date: x.date, time: x.time || "", name: x.name || "", amount: Math.round(toNumber(x.amount)), known: saved ? [saved] : nameList.filter((n) => payMatch(n, x.name)) };
  }).sort((a, b) => String(a.date).localeCompare(String(b.date)) || String(a.time).localeCompare(String(b.time)) || String(a.id).localeCompare(String(b.id)));
  const inWin = (d, b) => d.date >= b.from && d.date <= b.to, mine = (d, b) => d.known.includes(b.name);
  const prop = [];
  bills.forEach((b) => {
    const cs = pend.filter((d) => mine(d, b) && inWin(d, b) && d.amount <= b.total);
    if (!cs.length || cs.length > 16) return;
    let found = null, count = 0;
    const walk = (i, left, acc) => { if (count > 1) return; if (left === 0) { count++; found = acc.slice(); return; } if (i >= cs.length || left < 0) return; acc.push(cs[i]); walk(i + 1, left - cs[i].amount, acc); acc.pop(); walk(i + 1, left, acc); };
    walk(0, b.total, []);
    if (count === 1 && found.length) prop.push({ bill: b, deps: found });
  });
  const useCnt = new Map(); prop.forEach((p) => p.deps.forEach((d) => useCnt.set(d.id, (useCnt.get(d.id) || 0) + 1)));
  const sure = prop.filter((p) => p.deps.every((d) => useCnt.get(d.id) === 1));
  const usedDep = new Set(), usedBill = new Set();
  sure.forEach((p) => { usedBill.add(p.bill.key); p.deps.forEach((d) => usedDep.add(d.id)); });
  const restBills = bills.filter((b) => !usedBill.has(b.key)), strangers = pend.filter((d) => !usedDep.has(d.id) && d.known.length === 0), amount = [];
  strangers.forEach((d) => {
    const bs = restBills.filter((b) => b.total === d.amount && inWin(d, b)); if (bs.length !== 1) return;
    const b = bs[0];
    if (strangers.filter((o) => o.amount === b.total && inWin(o, b)).length !== 1) return;
    if (pend.some((o) => !usedDep.has(o.id) && mine(o, b) && inWin(o, b))) return;
    amount.push({ bill: b, deps: [d] });
  });
  amount.forEach((p) => { usedBill.add(p.bill.key); p.deps.forEach((d) => usedDep.add(d.id)); });
  const manual = bills.filter((b) => !usedBill.has(b.key)).map((b) => ({ bill: b, deps: pend.filter((d) => !usedDep.has(d.id) && mine(d, b) && inWin(d, b)) })).filter((p) => p.deps.length);
  // 반대 방향 — 입금은 처리완료(청구에 연결)인데 그 청구가 미입금이거나 장부에 없다
  const rowOf = new Map();
  Object.keys(ledgers || {}).forEach((ym) => asList(ledgers[ym] && ledgers[ym].clients).forEach((c) => rowOf.set(`${ym}|${c.id}`, c)));
  const stray = [];
  items.forEach((x) => { if (x.status !== "done" || !x.link || x.link.kind !== "ledger") return;
    const bad = depMonthsOf(x.link).map((mm) => ({ ...mm, row: rowOf.get(`${mm.ym}|${mm.clientId}`) })).filter((mm) => !mm.row || mm.row.status !== "입금완료");
    if (bad.length) stray.push({ id: x.id, 일자: x.date || "", 입금자: x.name || "", 금액: Math.round(toNumber(x.amount)), 청구: bad.map((mm) => ({ 월: mm.ym, 거래처: mm.row ? String(mm.row.name || "").trim() : (x.client || ""), 상태: mm.row ? (mm.row.status || "미입금") : "장부에 없음" })) }); });
  return { sure, amount, manual, wrong, stray };
}
async function ledgerHistory(env, a) {
  const S = env.FIREBASE_DB_SECRET;
  const ym = String(a.ym || ""), client = String(a.client || "").trim();
  if (!/^\d{4}-\d{2}$/.test(ym) || !client) return { 오류: "ym(YYYY-MM)·client 가 필요합니다" };
  const rr = await fetch(`https://${FB_HOST}/.json?shallow=true&auth=${encodeURIComponent(S)}`);
  if (!rr.ok) throw new Error(`Firebase ${rr.status}`);
  const root = (await rr.json()) || {};
  let slots = Object.keys(root).filter((k) => k.startsWith("frw_backup_")).map((k) => k.slice("frw_backup_".length)).sort();
  const from = String(a.from || `${ym}-01_00`), to = String(a.to || "9999");
  slots = slots.filter((s) => s >= from && s <= to);
  const total = slots.length, MAX = 40;
  if (slots.length > MAX) { const pick = new Set(); for (let i = 0; i < MAX; i++) pick.add(slots[Math.round(i * (slots.length - 1) / (MAX - 1))]); slots = slots.filter((s) => pick.has(s)); }
  const rows = await Promise.all(slots.map(async (s) => {
    try {
      const mon = await fbGet(`/frw_backup_${s}/ledgers/${ym}`, S);
      const cs = asList(mon && mon.clients).filter((c) => String(c.name || "").trim() === client);
      return { 슬롯: s, 줄수: asList(mon && mon.clients).length, 청구: cs.map((c) => ({ id: c.id, 합계: billTotalOf(c), 상태: c.status || "", 메모: c.memo || "" })) };
    } catch (e) { return { 슬롯: s, 오류: String(e && e.message).slice(0, 80) }; }
  }));
  // 같은 상태가 이어지는 구간은 접는다
  const out = []; let prev = null;
  rows.forEach((r) => { const sig = JSON.stringify([r.줄수 > 0, r.청구, r.오류 || ""]); if (sig !== prev) out.push(r); else out[out.length - 1].까지 = r.슬롯; prev = sig; });
  return { 월: ym, 거래처: client, 본_슬롯: slots.length, 전체_슬롯: total, 변화: out };
}
async function depositAudit(env) {
  const S = env.FIREBASE_DB_SECRET;
  const [dep, ledgers] = await Promise.all([fbGet("/frw/bankDeposits", S), fbGet("/frw/ledgers", S)]);
  const a = depositAuditCalc(ledgers || {}, dep || {});
  const row = (p) => ({ 월: p.bill.ym, 거래처: p.bill.name, 청구: p.bill.total, 입금: p.deps.map((d) => ({ id: d.id, 일자: d.date, 입금자: d.name, 금액: d.amount })) });
  const byNew = (x, y) => y.bill.ym.localeCompare(x.bill.ym) || y.bill.total - x.bill.total;
  return { 이름금액_모두맞음: a.sure.sort(byNew).map(row), 금액만_맞음: a.amount.sort(byNew).map(row),
    연결합계_다름: a.wrong.sort(byNew).map((p) => ({ ...row(p), 연결된합계: p.sum, 차이: p.diff })), 직접_맞춰야: a.manual.sort(byNew).slice(0, 40).map(row),
    입금만_완료: a.stray.slice(0, 60),
    건수: { 이름금액_모두맞음: a.sure.length, 금액만_맞음: a.amount.length, 연결합계_다름: a.wrong.length, 직접_맞춰야: a.manual.length, 입금만_완료: a.stray.length } };
}
async function depositBillLink(env, a) {
  const S = env.FIREBASE_DB_SECRET;
  const list = (Array.isArray(a.items) ? a.items : [a]).slice(0, 40).map((x) => ({ ym: String((x && x.ym) || ""), client: String((x && x.client) || "").trim(), ids: (Array.isArray(x && x.depositIds) ? x.depositIds : []).map(String) }));
  if (!list.length || list.some((x) => !/^\d{4}-\d{2}$/.test(x.ym) || !x.client || !x.ids.length)) return { 오류: "ym(YYYY-MM)·client·depositIds 가 모두 필요합니다" };
  const allIds = list.flatMap((x) => x.ids); if (new Set(allIds).size !== allIds.length) return { 오류: "같은 입금이 두 번 들어 있습니다" };
  const ledgers = (await fbGet("/frw/ledgers", S)) || {};
  const now = Date.now(), token = `bill-link-${now}`;
  let res = [];
  const plan = await safeSectionWrite("bankDeposits", (d) => {
    res = [];
    const its = (d && d.items) || [];
    const ents = (Array.isArray(its) ? its.map((x, i) => [String(i), x]) : Object.entries(its)).filter(([, x]) => x);
    const linkedKeys = new Set(); ents.forEach(([, x]) => { if (x.status === "done") depMonthsOf(x.link).forEach((mm) => linkedKeys.add(`${mm.ym}|${mm.clientId}`)); });
    const patch = {}, rows = {}, mapAdd = {};
    for (const x of list) {
      const head = { 월: x.ym, 거래처: x.client };
      const same = asList(ledgers[x.ym] && ledgers[x.ym].clients).filter((c) => String(c.name || "").trim() === x.client);
      const paid = same.filter((c) => c.status === "입금완료");
      if (paid.length !== 1) { res.push({ ...head, ok: false, 이유: same.length ? `그 달에 입금완료인 청구가 ${paid.length}건이라 정하지 못했습니다` : "그 달 장부에 없는 거래처입니다" }); continue; }
      const c = paid[0], total = billTotalOf(c);
      if (c.settle || /부분 입금/.test(c.memo || "")) { res.push({ ...head, ok: false, 이유: "부분 입금으로 닫은 청구라 손대지 않습니다" }); continue; }
      if (linkedKeys.has(`${x.ym}|${c.id}`)) { res.push({ ...head, ok: false, 이유: "이미 다른 입금이 연결돼 있는 청구입니다" }); continue; }
      const ds = x.ids.map((id) => ents.find(([, it]) => String(it.id) === id));
      if (ds.some((e) => !e)) { res.push({ ...head, ok: false, 이유: "입금내역에 없는 입금이 있습니다" }); continue; }
      if (ds.some(([, it]) => it.status !== "pending")) { res.push({ ...head, ok: false, 이유: "이미 처리된 입금이 섞여 있습니다" }); continue; }
      const sum = ds.reduce((t, [, it]) => t + Math.round(toNumber(it.amount)), 0);
      if (!(total > 0) || sum !== total) { res.push({ ...head, ok: false, 이유: `입금 합계 ${sum}원이 청구 ${total}원과 다릅니다` }); continue; }
      ds.forEach(([k, it]) => { const row = { ...it, status: "done", client: x.client, link: { kind: "ledger", ym: x.ym, clientId: String(c.id) }, doneAt: now, campusToken: token }; patch[`items/${k}`] = row; rows[k] = row;
        const nk = fbEsc(payNorm(it.name)); if (nk) { patch[`nameMap/${nk}`] = x.client; mapAdd[nk] = x.client; } });
      res.push({ ...head, ok: true, 청구: total, 입금: ds.map(([, it]) => `${it.date} ${it.name} ${Math.round(toNumber(it.amount))}원`) });
    }
    if (a.dry || !Object.keys(rows).length) return { done: true };
    const apply = (dd) => { const o = { ...(dd || {}) }; const it = Array.isArray(o.items) ? [...o.items] : { ...(o.items || {}) }; for (const [k, v] of Object.entries(rows)) it[k] = v; o.items = it; o.nameMap = { ...(o.nameMap || {}), ...mapAdd }; return o; };
    return { patch, apply, check: (dd) => Object.keys(rows).every((k) => dd && dd.items && dd.items[k] && dd.items[k].campusToken === token && dd.items[k].status === "done") };
  }, env);
  return { 결과: res, 안내: a.dry ? "미리 보기 — 아무것도 바꾸지 않았습니다" : plan && plan.done ? "바꾼 것이 없습니다" : "입금내역에서 처리완료로 바뀌었습니다 (장부·미수금은 그대로, 몇 초 안에 앱에 반영)" };
}

async function depositAdd(env, a) {
  const S = env.FIREBASE_DB_SECRET;
  const list = (Array.isArray(a.items) ? a.items : [a]).slice(0, 20);
  const dep = await fbGet("/frw/bankDeposits", S).catch(() => null);
  const have = asList(dep && dep.items);
  const inbox = (await fbGet("/frw_bank_inbox", S).catch(() => null)) || {};
  const norm = (x) => String(x || "").replace(/\(주\)|㈜|주식회사|\s/g, "").toLowerCase();
  const hm = (t) => String(t || "").slice(0, 5);
  const out = [];
  for (const it of list) {
    const date = String(it.date || ""), time = hm(it.time), amount = Math.round(Number(it.amount));
    const name = String(it.name || "").trim().slice(0, 40);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !(amount > 0) || !name || (time && !/^\d{2}:\d{2}$/.test(time))) { out.push({ ok: false, 입력: it, 이유: "날짜(YYYY-MM-DD)·금액·입금자명이 필요합니다(시각은 HH:MM)" }); continue; }
    // 이미 입금내역에 있으면(같은 날·금액·입금자, 시각이 둘 다 있으면 같은 분) 넣지 않는다
    const dup = have.find((x) => x && x.date === date && Math.round(Number(x.amount)) === amount && norm(x.name) === norm(name) && (!time || !x.time || hm(x.time) === time));
    if (dup) { out.push({ ok: false, date, time, amount, name, 이유: "이미 입금내역에 있습니다", 상태: dup.status || "" }); continue; }
    const acct = String(it.acct || "").replace(/\D/g, "").slice(-4);
    const bal = it.bal != null && it.bal !== "" ? Math.round(Number(it.bal)) : null;
    const ext = `${acct || "add"}|${date.replace(/-/g, "")}${time.replace(":", "")}|${amount}|${bal ?? ""}`;
    const key = ext.replace(/[.#$/\[\]|]/g, "_");
    if (inbox[key]) { out.push({ ok: false, date, time, amount, name, 이유: "이미 수집함에 있습니다(앱을 열면 입금내역에 합쳐집니다)" }); continue; }
    const item = { ext, acct, biz: it.biz === "corp" ? "corp" : "nj", date, time, amount, ...(bal != null ? { bal } : {}), name, memo: String(it.memo || "").slice(0, 80), remarks: "직접 추가", src: "manual", collectedAt: Date.now() };
    await fbPatch("/frw_bank_inbox", { [key]: item }, S);
    if (bal != null) { try { await fbPatch("/frw_bank_sms_chain", { [key]: { ext, last4: acct, date, time, kind: "in", amount, bal, name, at: new Date(Date.now() + 9 * 3600e3).toISOString() } }, S); } catch {} }
    inbox[key] = item;
    out.push({ ok: true, date, time, amount, name, biz: item.biz });
  }
  return { 넣음: out.filter((x) => x.ok).length, 결과: out, 안내: "앱 입금내역을 열면(또는 새로고침) 「직접」 표시로 들어옵니다" };
}

async function depositInbox(env, opt = {}) {
  const S = env.FIREBASE_DB_SECRET;
  const [dep, ledgers, clients, ar] = await Promise.all([fbGet("/frw/bankDeposits", S), fbGet("/frw/ledgers", S), fbGet("/frw/clients", S), fbGet("/frw/clientAR", S)]);
  const items = asList(dep && dep.items);
  const nameMap = {}; for (const [k, v] of Object.entries((dep && dep.nameMap) || {})) nameMap[fbUnesc(k)] = v;
  const names = new Set();
  asList(clients).forEach((c) => c.name && names.add(String(c.name).trim()));
  Object.values(ledgers || {}).forEach((m) => asList(m && m.clients).forEach((c) => c.name && names.add(String(c.name).trim())));
  Object.keys(ar || {}).forEach((k) => names.add(fbUnesc(k).trim()));
  const clientNames = [...names].filter(Boolean).sort((a, b) => a.localeCompare(b, "ko"));
  const suggest = (n) => nameMap[payNorm(n)] || clientNames.find((c) => payMatch(c, n)) || "";
  // 앱 「거래처만 저장」으로 사람이 정해 둔 거래처(pickClient)가 있으면 이름 추천보다 먼저
  const sugOf = (x) => String((x && x.pickClient) || "").trim() || suggest(x && x.name);
  const unpaid = {};
  Object.keys(ledgers || {}).sort().reverse().forEach((ym) => asList(ledgers[ym] && ledgers[ym].clients).forEach((c) => {
    if (c.status !== "미입금") return; const n = String(c.name || "").trim(); if (!n) return;
    (unpaid[n] = unpaid[n] || []).push({ ym, id: c.id, total: toNumber(c.total), supply: toNumber(c.supply) });
  }));
  // 날짜 표기가 섞여 있어도(2026-7-5 · 2026.07.05 · 20260705) 최신순이 맞게 숫자로 맞춘 키로 비교
  const dkey = (x) => { const m = String(x.date || "").match(/(\d{4})\D*(\d{1,2})\D*(\d{1,2})/); const t = String(x.time || "").match(/(\d{1,2})\D*(\d{2})?\D*(\d{2})?/);
    return (m ? m[1] + m[2].padStart(2, "0") + m[3].padStart(2, "0") : "00000000") + (t ? t[1].padStart(2, "0") + (t[2] || "00") + (t[3] || "00") : "000000"); };
  const byDate = (a, b) => dkey(b).localeCompare(dkey(a));
  const off = Math.max(0, Number(opt.offset) || 0), lim = Math.min(200, Math.max(1, Number(opt.limit) || 40));
  const bizF = opt.biz === "nj" || opt.biz === "corp" ? opt.biz : null;
  const qm = depQueryMatcher(opt.q);
  const pendAll = items.filter((x) => x.status === "pending" && (!bizF || (x.biz === "corp" ? "corp" : "nj") === bizF)
    && (!qm || qm([x.name, x.memo, sugOf(x)].filter(Boolean).join("\u0001")))).sort(byDate);
  const pending = pendAll.slice(off, off + lim)
    .map((x) => ({ id: x.id, date: x.date, time: x.time || "", name: x.name || "", amount: toNumber(x.amount), biz: x.biz === "corp" ? "corp" : "nj", memo: x.memo || "", suggest: sugOf(x), ...(x.pickClient ? { pickClient: x.pickClient } : {}) }));
  // 전체 보기(opt.all): 미처리·처리 구분 없이 최신순
  let all = null, allFiltered = 0;
  if (opt.all) {
    const allAll = items.filter((x) => (!bizF || (x.biz === "corp" ? "corp" : "nj") === bizF)
      && (!qm || qm([x.name, x.memo, x.client, sugOf(x)].filter(Boolean).join("\u0001")))).sort(byDate);
    allFiltered = allAll.length;
    all = allAll.slice(off, off + lim).map((x) => ({ id: x.id, date: x.date, time: x.time || "", name: x.name || "", amount: toNumber(x.amount), biz: x.biz === "corp" ? "corp" : "nj", memo: x.memo || "",
      status: x.status === "done" ? "done" : "pending", client: x.client || "", link: x.link || null, doneAt: x.doneAt || null, suggest: x.status === "done" ? "" : sugOf(x) }));
  }
  const done = items.filter((x) => x.status === "done").sort((a, b) => (b.doneAt || 0) - (a.doneAt || 0)).slice(0, 15)
    .map((x) => ({ id: x.id, date: x.date, name: x.name || "", amount: toNumber(x.amount), client: x.client || "", link: x.link || null, doneAt: x.doneAt || null }));
  // 화면에 나온 입금의 추천 거래처 미입금 청구만 넘겨 응답을 작게 유지한다
  const need = new Set([...pending, ...(all || [])].map((x) => x.suggest).filter(Boolean));
  const unpaidSmall = {}; for (const n of need) if (unpaid[n]) unpaidSmall[n] = unpaid[n].filter((u) => u.total > 0).slice(0, 6);
  return { pendingCount: items.filter((x) => x.status === "pending").length, filtered: pendAll.length, filteredTotal: pendAll.reduce((t, x) => t + toNumber(x.amount), 0), offset: off, limit: lim, pending, done, ...(all ? { all, allFiltered, totalCount: items.length } : {}), unpaid: unpaidSmall, clientNames };
}
// 거래처 하나의 미입금 청구 (팝업에서 거래처를 바꿨을 때)
async function unpaidOf(env, name) {
  const L = await fbGet("/frw/ledgers", env.FIREBASE_DB_SECRET); const n = String(name || "").trim(); const out = [];
  Object.keys(L || {}).sort().reverse().forEach((ym) => asList(L[ym] && L[ym].clients).forEach((c) => { if (c.status === "미입금" && String(c.name || "").trim() === n && toNumber(c.total) > 0) out.push({ ym, id: c.id, total: toNumber(c.total), supply: toNumber(c.supply) }); }));
  return { name: n, unpaid: out.slice(0, 12) };
}

// ── 입금 처리 (입금 → 장부 청구 / 미수금 원장 / 연결 없음) ──
// 세 묶음을 moneyWrite 한 번으로 함께 쓴다. 장부 청구에 붙일 때는 입금 합계가 청구액과 1원까지 같을 때만 「입금완료」로 바꾼다.
//   적으면 → 청구는 미입금 그대로(오류로 돌려보냄) · 많으면 → 남는 돈이 있으니 미수금 원장 선입금(link.kind "ar")으로 처리하라고 알린다.
function ledgerBillFor(D, ym, cid) {
  const arr = D.ledgers && D.ledgers[ym] && D.ledgers[ym].clients;
  const hit = entriesOf(arr).find(([, x]) => String(x.id) === cid);
  return hit ? { k: hit[0], row: hit[1] } : null;
}
// 청구 하나를 이 입금들로 닫아도 되는지 — 안 되면 errContent, 되면 { k, row, bill }
function billCloseCheck(D, ym, cid, client, deps, token) {
  const hit = ledgerBillFor(D, ym, cid);
  if (!hit) return errContent(`${ym} 장부에 해당 청구(id=${cid})가 없습니다.`);
  const { k, row } = hit;
  if (String(row.name || "").trim() !== client) return errContent(`이 청구는 '${String(row.name || "").trim()}' 거래처입니다. client 를 청구의 거래처와 같게 넣어 주세요.`);
  if (row.status === "입금완료") return errContent("이미 입금완료된 청구입니다. 이 입금은 다른 청구에 붙이거나 미수금 원장 선입금(link.kind \"ar\")으로 처리해 주세요.");
  if (row.status !== "미입금") return errContent(`이 청구는 '${row.status}' 상태라 바꾸지 않습니다.`);
  const others = entriesOf(D.bankDeposits && D.bankDeposits.items).filter(([, x]) => x.status === "done" && x.campusToken !== token && depLinkMonths(x.link).some((m) => m.ym === ym && m.clientId === cid));
  if (others.length) return errContent(`이 청구에는 이미 처리완료된 입금 ${others.length}건이 붙어 있습니다(장부는 미입금). 앱 입금내역에서 맞춰 주세요.`);
  const bill = billTotalOf(row), sum = deps.reduce((t, x) => t + Math.round(toNumber(x.amount)), 0);
  const W = (n) => Math.round(n).toLocaleString("ko-KR");
  if (!(bill > 0)) return errContent("청구 금액이 0원이라 입금으로 닫지 않습니다.");
  if (sum < bill) return errContent(`입금 ${W(sum)}원이 청구액 ${W(bill)}원보다 ${W(bill - sum)}원 적어 「입금완료」로 바꾸지 않았습니다(청구는 미입금 그대로). 나머지 입금과 함께 deposit_batch 로 묶거나, 이 입금은 미수금 원장 입금(link.kind "ar")으로 기록해 주세요.`);
  if (sum > bill) return errContent(`입금 ${W(sum)}원이 청구액 ${W(bill)}원보다 ${W(sum - bill)}원 많아 「입금완료」로 바로 닫지 않았습니다. 남는 돈은 선입금이 되도록 미수금 원장 입금(link.kind "ar")으로 기록한 뒤, 앱 미수금 원장에서 청구를 닫아 주세요.`);
  return { k, row, bill };
}
function depFind(D, id) { const e = entriesOf(D.bankDeposits && D.bankDeposits.items).find(([, x]) => String(x.id) === id); return e ? { k: e[0], dep: e[1] } : null; }
function arEntriesOf(D, key) { const c = D.clientAR && D.clientAR[key]; return { cur: c || { entries: [] }, list: c ? asList(c.entries) : [] }; }

// 메모 — 미수금 원장 입금 기록 설명 끝(「은행입금 (입금자) — 10/2 전표 #7」)과 입금내역 메모에 함께 적는다
const memoText = (v) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, 120);
const depMemoJoin = (old, m) => { const o = String(old || "").trim(); return !m ? o : !o ? m : o.includes(m) ? o : `${o} · ${m}`; };
async function toolDepositProcess(a, env) {
  const want = String(a.depositId || ""), client = String(a.client || "").trim(), memo = memoText(a.memo);
  const token = String(a.token || `${Date.now()}`).slice(0, 64);
  const link = a.link && typeof a.link === "object" ? a.link : { kind: "none" };
  if (!want) return errContent("depositId 가 필요합니다.");
  if (!client) return errContent("거래처(client)를 정해 주세요.");
  if (!["ledger", "ar", "none"].includes(link.kind || "none")) return errContent('link.kind 는 "ledger" · "ar" · "none" 중 하나입니다.');
  const plan = await moneyWrite((D) => {
    const f = depFind(D, want);
    if (!f) return errContent(`입금 id=${want} 이(가) 없습니다.`);
    const { k: dk, dep } = f;
    if (dep.status === "done") return dep.campusToken === token ? { done: true, result: { 결과: "이미 반영됨" } } : errContent(`이미 처리된 입금입니다 (거래처: ${dep.client || "-"}).`);
    const patch = {}, checks = [];
    let finalLink = { kind: "none" };
    if (link.kind === "ledger") {
      const ym = String(link.ym || ""), cid = String(link.clientId || "");
      const c = billCloseCheck(D, ym, cid, client, [dep], token);
      if (c.isError) return c;
      patch[`ledgers/${ym}/clients/${c.k}`] = { ...c.row, status: "입금완료", campusToken: token };
      checks.push((dd) => { const h = ledgerBillFor(dd, ym, cid); return !!h && h.row.status === "입금완료"; });
      finalLink = { kind: "ledger", ym, clientId: cid };
    } else if (link.kind === "ar") {
      const key = fbEsc(client), { cur, list } = arEntriesOf(D, key);
      const had = list.find((e) => e.campusToken === token);
      const entryId = had ? had.id : tokenEntryId(token, new Set(list.map((e) => String(e.id))));
      if (!had) patch[`clientAR/${key}`] = { ...cur, entries: [...list, { id: entryId, type: "입금", desc: `은행입금 (${dep.name || ""})${memo ? ` — ${memo}` : ""}`, amount: Math.round(toNumber(dep.amount)), date: dep.date, campusToken: token }] };
      checks.push((dd) => arEntriesOf(dd, key).list.some((e) => String(e.id) === String(entryId)));
      finalLink = { kind: "ar", entryId };
    }
    const nmKey = fbEsc(payNorm(dep.name));
    patch[`bankDeposits/items/${dk}`] = { ...dep, status: "done", client, link: finalLink, doneAt: Date.now(), campusToken: token, ...(memo ? { memo: depMemoJoin(dep.memo, memo) } : {}) };
    if (nmKey) patch[`bankDeposits/nameMap/${nmKey}`] = client;
    checks.push((dd) => { const g = depFind(dd, want); return !!g && g.dep.status === "done" && g.dep.campusToken === token; });
    return { patch, check: (dd) => checks.every((fn) => fn(dd)), result: { 결과: "입금완료 처리", 입금: { 날짜: dep.date, 입금자: dep.name, 금액: toNumber(dep.amount) }, 거래처: client, 연결: finalLink, ...(memo ? { 메모: memo } : {}) } };
  }, env);
  return plan.isError ? plan : textContent(plan.result);
}

// 여러 입금 → 한 거래처. 장부 청구 하나에 묶거나(ledger — 합계가 청구액과 1원까지 같을 때만) 입금마다 미수금 원장(ar) 또는 연결 없음(none).
async function toolDepositBatch(a, env) {
  const ids = [...new Set((Array.isArray(a.depositIds) ? a.depositIds : []).map(String))].slice(0, 200);
  const client = String(a.client || "").trim(), token = String(a.token || `${Date.now()}`).slice(0, 64);
  const link = a.link && typeof a.link === "object" ? a.link : { kind: "none" };
  // 메모 — memos 는 depositIds 와 같은 순서, memo 는 모두에 같은 글
  const memoOf = (id) => { const i = (Array.isArray(a.depositIds) ? a.depositIds.map(String) : []).indexOf(String(id)); return memoText(Array.isArray(a.memos) && i >= 0 ? a.memos[i] : a.memo); };
  if (!ids.length) return errContent("선택한 입금이 없습니다.");
  if (!client) return errContent("거래처(client)를 정해 주세요.");
  if (!["ledger", "ar", "none"].includes(link.kind || "none")) return errContent('link.kind 는 "ledger" · "ar" · "none" 중 하나입니다.');
  let total = 0;
  const plan = await moneyWrite((D) => {
    const found = ids.map((id) => depFind(D, id));
    if (found.some((x) => !x)) return errContent("선택한 입금 중 없는 건이 있습니다. 새로고침 후 다시 시도해 주세요.");
    const deps = found.map((x) => x.dep);
    if (deps.every((x) => x.status === "done" && x.campusToken === token)) return { done: true, result: { 결과: "이미 반영됨" } };
    const already = deps.filter((x) => x.status === "done");
    if (already.length) return errContent(`이미 처리된 입금 ${already.length}건이 섞여 있습니다 (${already.map((x) => x.name).slice(0, 3).join(", ")}).`);
    total = deps.reduce((t, x) => t + toNumber(x.amount), 0);
    const patch = {}, checks = [], linkOf = {};
    if (link.kind === "ledger") {
      const ym = String(link.ym || ""), cid = String(link.clientId || "");
      const c = billCloseCheck(D, ym, cid, client, deps, token);
      if (c.isError) return c;
      patch[`ledgers/${ym}/clients/${c.k}`] = { ...c.row, status: "입금완료", campusToken: token };
      checks.push((dd) => { const h = ledgerBillFor(dd, ym, cid); return !!h && h.row.status === "입금완료"; });
      deps.forEach((x) => { linkOf[x.id] = { kind: "ledger", ym, clientId: cid }; });
    } else if (link.kind === "ar") {
      const key = fbEsc(client), { cur, list } = arEntriesOf(D, key);
      const taken = new Set(list.map((e) => String(e.id))), adds = [];
      deps.forEach((x, i) => {
        const tk = `${token}#${i}`, had = list.find((e) => e.campusToken === tk);
        const id = had ? had.id : tokenEntryId(tk, taken); taken.add(String(id));
        if (!had) adds.push({ id, type: "입금", desc: `은행입금 (${x.name || ""})${memoOf(x.id) ? ` — ${memoOf(x.id)}` : ""}`, amount: Math.round(toNumber(x.amount)), date: x.date, campusToken: tk });
        linkOf[x.id] = { kind: "ar", entryId: id };
      });
      if (adds.length) patch[`clientAR/${key}`] = { ...cur, entries: [...list, ...adds] };
      const want = Object.values(linkOf).map((l) => String(l.entryId));
      checks.push((dd) => { const have = new Set(arEntriesOf(dd, key).list.map((e) => String(e.id))); return want.every((id) => have.has(id)); });
    } else deps.forEach((x) => { linkOf[x.id] = { kind: "none" }; });
    const now = Date.now();
    found.forEach(({ k, dep }) => { const m = memoOf(dep.id); patch[`bankDeposits/items/${k}`] = { ...dep, status: "done", client, link: linkOf[dep.id], doneAt: now, campusToken: token, ...(m ? { memo: depMemoJoin(dep.memo, m) } : {}) }; });
    deps.forEach((x) => { const nk = fbEsc(payNorm(x.name)); if (nk) patch[`bankDeposits/nameMap/${nk}`] = client; });
    checks.push((dd) => ids.every((id) => { const g = depFind(dd, id); return !!g && g.dep.status === "done" && g.dep.campusToken === token; }));
    return { patch, check: (dd) => checks.every((fn) => fn(dd)), result: { 결과: "일괄 입금완료", 건수: deps.length, 합계: total, 거래처: client, 연결: link.kind === "ledger" ? { 월: link.ym } : (link.kind || "none") } };
  }, env);
  return plan.isError ? plan : textContent(plan.result);
}

// 입금 처리 되돌리기 — 입금을 미처리로, 붙였던 장부 청구(여러 달 묶음 more 포함)는 다른 입금이 안 붙어 있으면 미입금으로, 미수금 원장 기록은 지운다.
// 부분 입금 마감 기록(settle)에 쓰인 입금은 되돌릴 것이 여러 곳이라 서버에서 하지 않고 앱으로 안내한다.
async function toolDepositUndo(a, env) {
  const want = String(a.depositId || "");
  if (!want) return errContent("depositId 가 필요합니다.");
  const plan = await moneyWrite((D) => {
    const f = depFind(D, want);
    if (!f) return errContent(`입금 id=${want} 이(가) 없습니다.`);
    const { k: dk, dep } = f;
    if (dep.status !== "done") return { done: true, result: { 결과: "이미 미처리 상태" } };
    const link = dep.link || {}, patch = {}, checks = [];
    const toApp = (why) => errContent(`${why} — 서버에서는 되돌리지 않았습니다(아무것도 바꾸지 않음). 앱 입금내역에서 이 입금의 「되돌리기」를 눌러 주세요.`);
    if (link.kind === "ledger") {
      if (link.entryId != null) return toApp("여러 입금으로 청구를 닫을 때(부분 입금 마감 기록) 쓰인 입금입니다");
      const all = entriesOf(D.bankDeposits && D.bankDeposits.items);
      const back = [];
      for (const m of depLinkMonths(link)) {
        const h = ledgerBillFor(D, m.ym, m.clientId);
        if (!h) continue;                                    // 청구가 지워졌으면 장부는 그대로
        if (h.row.settle) return toApp(`${m.ym} 청구에 부분 입금 마감 기록이 있습니다`);
        const shared = all.some(([, x]) => String(x.id) !== want && x.status === "done" && depLinkMonths(x.link).some((o) => o.ym === m.ym && o.clientId === m.clientId));
        if (shared || h.row.status !== "입금완료") continue;  // 같은 청구에 다른 입금도 붙어 있으면 입금완료 유지
        const { campusToken, ...rest } = h.row;
        patch[`ledgers/${m.ym}/clients/${h.k}`] = { ...rest, status: "미입금" };
        back.push(m);
      }
      checks.push((dd) => back.every((m) => { const h = ledgerBillFor(dd, m.ym, m.clientId); return !h || h.row.status === "미입금"; }));
    } else if (link.kind === "ar") {
      const key = fbEsc(String(dep.client || "").trim()), { cur, list } = arEntriesOf(D, key);
      const eid = String(link.entryId);
      const used = Object.values(D.ledgers || {}).some((mm) => asList(mm && mm.clients).some((c) => c.settle && asList(c.settle.parts).some((p) => String(p.entryId) === eid)));
      if (used) return toApp("이 입금의 미수금 원장 기록이 장부 청구를 닫는 데 쓰였습니다");
      const e = list.find((x) => String(x.id) === eid);
      if (e && Math.round(Math.abs(toNumber(e.amount))) !== Math.round(toNumber(dep.amount))) return toApp(`미수금 원장 기록 금액(${toNumber(e.amount)})이 입금액(${toNumber(dep.amount)})과 다릅니다`);
      if (e) patch[`clientAR/${key}`] = { ...cur, entries: list.filter((x) => String(x.id) !== eid) };
      checks.push((dd) => !arEntriesOf(dd, key).list.some((x) => String(x.id) === eid));
    }
    patch[`bankDeposits/items/${dk}`] = { ...dep, status: "pending", client: "", link: null };   // 앱의 되돌리기와 같은 모양
    checks.push((dd) => { const g = depFind(dd, want); return !!g && g.dep.status === "pending"; });
    return { patch, check: (dd) => checks.every((fn) => fn(dd)), result: { 결과: "되돌림", 입금자: dep.name, 금액: toNumber(dep.amount), 거래처: dep.client } };
  }, env);
  return plan.isError ? plan : textContent(plan.result);
}

// ── 프로젝트 대화에서 고치고 저장하기 (2026-12-16) ──
// 「저장하는 도구가 없다」던 일: 저장 기능은 _write 등 숨은 주소에만 있었다. 두 도구로 모은다.
//   save_money — 장부·입금내역·미수금 원장(세 묶음은 늘 함께, moneyWrite)
//   save_business_section — 나머지 탭(통장·거래처·공급처·투자·자금흐름·예정지출·정기일정·메모·입찰·월매출 …)과 기존 쓰기들
// 둘 다 dry:true 면 무엇이 바뀌는지만 알려 주고 쓰지 않는다.
const ledgerLinkedDeps = (D, ym, cid) => entriesOf(D.bankDeposits && D.bankDeposits.items).filter(([, x]) => x.status === "done" && depLinkMonths(x.link).some((m) => m.ym === ym && m.clientId === cid)).map(([, x]) => x);
function ledgerRowFind(D, ym, a) {
  const rows = entriesOf(D.ledgers && D.ledgers[ym] && D.ledgers[ym].clients);
  if (a.clientId != null && a.clientId !== "") { const h = rows.find(([, r]) => String(r.id) === String(a.clientId)); return h ? { k: h[0], row: h[1] } : errContent(`${ym} 장부에 id=${a.clientId} 줄이 없습니다.`); }
  const nm = String(a.name || "").trim(); if (!nm) return errContent("장부 줄을 고르려면 clientId 또는 name(거래처 이름)이 필요합니다.");
  const exact = rows.filter(([, r]) => String(r.name || "").trim() === nm), near = exact.length ? exact : rows.filter(([, r]) => sNorm(r.name).includes(sNorm(nm)));
  if (near.length === 1) return { k: near[0][0], row: near[0][1] };
  if (!near.length) return errContent(`${ym} 장부에 「${nm}」 줄이 없습니다.`);
  return errContent(`${ym} 장부에 「${nm}」에 맞는 줄이 ${near.length}개입니다 — clientId 로 골라 주세요: ${near.map(([, r]) => `${r.name}(id ${r.id}, ${toNumber(r.total)}원)`).join(", ")}`);
}
const retStatus = (total) => (Math.round(total) < 0 ? "반품" : "미입금");
async function toolSaveMoney(a, env) {
  const op = String(a.op || ""), token = String(a.token || `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`).slice(0, 64);
  const run = (fn) => (a.dry ? fn({ ...env, __dry: true }) : fn(env));
  if (op === "deposit_process") return await run((e) => toolDepositProcess(a, e));
  if (op === "deposit_batch") return await run((e) => toolDepositBatch(a, e));
  if (op === "deposit_undo") return await run((e) => toolDepositUndo(a, e));
  if (op === "ledger_status") return await run((e) => toolLedgerStatus(a, e));
  const W = (n) => Math.round(toNumber(n)).toLocaleString("ko-KR");
  const go = async (mutate) => { const plan = await moneyWrite(mutate, a.dry ? { ...env, __dry: true } : env); return plan.isError ? plan : textContent(plan.result); };
  if (op === "deposit_memo") {
    const want = String(a.depositId || ""), memo = memoText(a.memo);
    if (!want) return errContent("depositId 가 필요합니다.");
    return await go((D) => {
      const f = depFind(D, want); if (!f) return errContent(`입금 id=${want} 이(가) 없습니다.`);
      if (String(f.dep.memo || "") === memo) return { done: true, result: { 결과: "이미 같은 메모" } };
      return { patch: { [`bankDeposits/items/${f.k}`]: { ...f.dep, memo } }, check: (dd) => { const g = depFind(dd, want); return !!g && String(g.dep.memo || "") === memo; }, result: { 결과: "입금 메모 저장", 입금: `${f.dep.date} ${f.dep.name} ${W(f.dep.amount)}원`, 이전: f.dep.memo || "", 이후: memo } };
    });
  }
  if (op === "ar_memo") {
    const client = String(a.client || "").trim(), eid = String(a.entryId || ""), memo = memoText(a.memo);
    if (!client || !eid) return errContent("client(미수금 원장 거래처 이름)와 entryId 가 필요합니다.");
    return await go((D) => {
      const key = fbEsc(client), { cur, list } = arEntriesOf(D, key);
      const e = list.find((x) => String(x.id) === eid); if (!e) return errContent(`미수금 원장 「${client}」에 기록 id=${eid} 이(가) 없습니다.`);
      const base = String(e.desc || "").replace(/\s+—\s+[^—]*$/, "");
      const desc = memo ? `${base} — ${memo}` : base;
      if (desc === e.desc) return { done: true, result: { 결과: "이미 같은 메모" } };
      return { patch: { [`clientAR/${key}`]: { ...cur, entries: list.map((x) => (String(x.id) === eid ? { ...x, desc } : x)) } },
        check: (dd) => arEntriesOf(dd, key).list.some((x) => String(x.id) === eid && x.desc === desc), result: { 결과: "미수금 원장 기록 메모 저장", 이전: e.desc || "", 이후: desc } };
    });
  }
  if (op === "ar_month") {
    // 원장 입금 한 줄이 어느 달 청구 값인지 표시만 한다(forYm). 금액·종류·장부·입금내역은 그대로 — 청구를 닫는 건 앱의 「수금 완료」
    const client = String(a.client || "").trim(), eid = String(a.entryId || ""), to = String(a.month || a.ym || "").trim();
    if (!client || !eid) return errContent("client(미수금 원장 거래처 이름)와 entryId 가 필요합니다.");
    if (to && !/^\d{4}-\d{2}$/.test(to)) return errContent("month 는 YYYY-MM 이거나 빈 문자열(연결 풀기)입니다.");
    return await go((D) => {
      const key = fbEsc(client), { cur, list } = arEntriesOf(D, key);
      const e = list.find((x) => String(x.id) === eid); if (!e) return errContent(`미수금 원장 「${client}」에 기록 id=${eid} 이(가) 없습니다.`);
      if (e.type !== "입금") return errContent("「입금」 기록만 달에 연결할 수 있습니다(아무것도 바꾸지 않음).");
      if (String(e.forYm || "") === to) return { done: true, result: { 결과: to ? `이미 ${to} 청구분` : "이미 연결 없음" } };
      const next = (x) => { const { forYm, ...rest } = x; return to ? { ...rest, forYm: to } : rest; };
      return { patch: { [`clientAR/${key}`]: { ...cur, entries: list.map((x) => (String(x.id) === eid ? next(x) : x)) } },
        check: (dd) => arEntriesOf(dd, key).list.some((x) => String(x.id) === eid && String(x.forYm || "") === to),
        result: { 결과: to ? `${to} 청구분으로 연결` : "달 연결 풀기", 기록: `${e.date || ""} ${e.desc || ""} ${W(Math.abs(Number(e.amount) || 0))}원`, 이전: e.forYm || "(자동)", 이후: to || "(자동)" } };
    });
  }
  const ym = String(a.month || a.ym || "");
  if (["ledger_add", "ledger_edit", "ledger_delete", "ledger_memo"].includes(op) && !/^\d{4}-\d{2}$/.test(ym)) return errContent("month 는 YYYY-MM 입니다.");
  if (op === "ledger_memo") {
    const memo = memoText(a.memo);
    return await go((D) => {
      const h = ledgerRowFind(D, ym, a); if (h.isError) return h;
      if (h.row.settle) return errContent("부분 입금으로 닫은 청구라 메모 끝에 마감 글이 붙어 있습니다 — 앱 장부에서 고쳐 주세요(아무것도 바꾸지 않음).");
      if (String(h.row.memo || "") === memo) return { done: true, result: { 결과: "이미 같은 메모" } };
      return { patch: { [`ledgers/${ym}/clients/${h.k}`]: { ...h.row, memo } }, check: (dd) => { const g = ledgerBillFor(dd, ym, String(h.row.id)); return !!g && String(g.row.memo || "") === memo; }, result: { 결과: "장부 메모 저장", 월: ym, 거래처: h.row.name, 이전: h.row.memo || "", 이후: memo } };
    });
  }
  // 장부 줄 추가·고치기·지우기 — 입금이 붙지 않은 미입금(또는 반품) 줄만. 입금완료·입금 연결·부분 입금 마감 줄은 금액을 바꾸면 입금내역·미수금과 어긋나므로 거절
  const editable = (D, h) => {
    if (h.row.settle) return "부분 입금으로 닫은 청구입니다";
    if (h.row.status === "입금완료") return "「입금완료」 청구입니다";
    if (h.row.status === "법인 거래") return "「법인 거래」 줄입니다";
    const linked = ledgerLinkedDeps(D, ym, String(h.row.id));
    if (linked.length) return `입금 ${linked.length}건이 연결돼 있습니다`;
    return "";
  };
  const num = (v) => { const x = Number(String(v ?? "").replace(/[,\s원]/g, "")); return Number.isFinite(x) ? Math.round(x) : NaN; };
  if (op === "ledger_add") {
    const name = String(a.name || "").trim(), supply = num(a.supply);
    if (!name) return errContent("name(거래처 이름)이 필요합니다.");
    if (!Number.isFinite(supply)) return errContent("supply(공급가)는 숫자여야 합니다.");
    const tax = a.tax == null || a.tax === "" ? Math.round(supply * 0.1) : num(a.tax);
    if (!Number.isFinite(tax)) return errContent("tax(세액)는 숫자여야 합니다.");
    const total = a.total == null || a.total === "" ? supply + tax : num(a.total);
    if (!Number.isFinite(total) || total === 0) return errContent("합계가 0 이거나 숫자가 아닙니다.");
    return await go((D) => {
      const rows = entriesOf(D.ledgers && D.ledgers[ym] && D.ledgers[ym].clients);
      const mine = rows.find(([, r]) => r.campusToken === token); if (mine) return { done: true, result: { 결과: "이미 반영됨", id: mine[1].id } };
      const same = rows.find(([, r]) => sNorm(r.name) === sNorm(name));
      if (same && !a.allowDuplicate) return errContent(`${ym} 장부에 「${same[1].name}」 줄이 이미 있습니다(id ${same[1].id}, ${W(same[1].total)}원) — 금액을 바꾸려면 ledger_edit, 그래도 한 줄 더 넣으려면 allowDuplicate:true`);
      const ids = new Set(rows.map(([, r]) => String(r.id))); let id = Date.now(); while (ids.has(String(id))) id++;
      const row = { id, name, supply, tax, total, status: retStatus(total), memo: memoText(a.memo), ar: [], campusToken: token };
      const L = D.ledgers && D.ledgers[ym], arr = L && L.clients;
      const key = Array.isArray(arr) || arr == null ? String(Array.isArray(arr) ? arr.length : 0) : `c${id}`;
      return { patch: { [`ledgers/${ym}/clients/${key}`]: row }, check: (dd) => !!ledgerBillFor(dd, ym, String(id)), result: { 결과: "장부 줄 추가", 월: ym, 거래처: name, 공급가: supply, 세액: tax, 합계: total, 상태: row.status, id } };
    });
  }
  if (op === "ledger_edit") {
    const F = a.fields && typeof a.fields === "object" ? a.fields : {};
    return await go((D) => {
      const h = ledgerRowFind(D, ym, a); if (h.isError) return h;
      const why = editable(D, h); if (why) return errContent(`${why} — 서버에서는 금액·이름을 바꾸지 않습니다(아무것도 바꾸지 않음). 앱 장부에서 「미입금」으로 되돌린 뒤 고쳐 주세요.`);
      const row = { ...h.row };
      if (F.name != null && String(F.name).trim()) row.name = String(F.name).trim().slice(0, 80);
      if (F.memo != null) row.memo = memoText(F.memo);
      const changedMoney = ["supply", "tax", "total"].some((k) => F[k] != null && F[k] !== "");
      if (changedMoney) {
        if (F.supply != null && F.supply !== "") row.supply = num(F.supply);
        if (F.tax != null && F.tax !== "") row.tax = num(F.tax); else if (F.supply != null && F.supply !== "") row.tax = Math.round(row.supply * 0.1);
        row.total = F.total != null && F.total !== "" ? num(F.total) : row.supply + row.tax;
        if (![row.supply, row.tax, row.total].every(Number.isFinite)) return errContent("금액은 숫자여야 합니다.");
        row.status = retStatus(row.total);
      }
      if (row.name !== h.row.name && D.clientAR && D.clientAR[fbEsc(h.row.name)]) return errContent(`「${h.row.name}」은 미수금 원장이 있는 이름이라 바꾸면 원장과 갈라집니다 — 앱에서 바꿔 주세요.`);
      const diff = {}; for (const k of ["name", "supply", "tax", "total", "status", "memo"]) if (String(row[k] ?? "") !== String(h.row[k] ?? "")) diff[k] = { 이전: h.row[k] ?? "", 이후: row[k] };
      if (!Object.keys(diff).length) return { done: true, result: { 결과: "바뀐 것 없음" } };
      return { patch: { [`ledgers/${ym}/clients/${h.k}`]: row }, check: (dd) => { const g = ledgerBillFor(dd, ym, String(h.row.id)); return !!g && Object.keys(diff).every((k) => String(g.row[k] ?? "") === String(row[k] ?? "")); }, result: { 결과: "장부 줄 고침", 월: ym, 거래처: row.name, 바뀜: diff } };
    });
  }
  if (op === "ledger_delete") {
    return await go((D) => {
      const h = ledgerRowFind(D, ym, a); if (h.isError) return h;
      const why = editable(D, h); if (why) return errContent(`${why} — 서버에서는 지우지 않습니다(아무것도 바꾸지 않음).`);
      const L = D.ledgers[ym], arr = L.clients;
      const next = Array.isArray(arr) ? arr.filter((r, i) => r && String(i) !== h.k) : Object.fromEntries(Object.entries(arr).filter(([k]) => k !== h.k));
      return { patch: { [`ledgers/${ym}/clients`]: next }, check: (dd) => !ledgerBillFor(dd, ym, String(h.row.id)), result: { 결과: "장부 줄 지움", 월: ym, 거래처: h.row.name, 합계: toNumber(h.row.total) } };
    });
  }
  return errContent('op 는 deposit_process · deposit_batch · deposit_undo · deposit_memo · ar_memo · ar_month · ledger_status · ledger_memo · ledger_add · ledger_edit · ledger_delete 중 하나입니다.');
}

// 일반 탭 — 목록형(id 가 있는 항목)과 열쇠형(달·날짜 → 값)
const GEN_LIST = ["clients", "suppliers", "accounts", "investments", "cashFlows", "scheduledExpenses", "recurringSchedules", "notes", "bids", "leaves"];
const GEN_KEYED = ["monthlySales", "yearlyRevenue", "purchaseDateMemos", "dailyNotes", "weeklyGoals"];
// 전용 저장이 있는 탭 — 그쪽으로 안내 (계산·연결 규칙을 지키려고)
const SAVE_ROUTE = {
  ledgers: "save_money", bankDeposits: "save_money", clientAR: "save_money",
  products: "save_product", materials: "save_price_item", laborItems: "save_price_item",
  purchaseOrders: "save_purchase_order", taxes: "save_tax (내기 표시는 mark_tax_paid)", meetings: "save_meeting", fabricIntakes: "record_intake",
  todos: "add_todo · update_todo · delete_todo", planner: "get_planner · update_planner_item 등",
  stock: "이 도구 op:\"stock_adjust\" {code, qty, note}", orders: "이 도구 op:\"orders_batch\"·\"order_update\"·\"order_delete\"",
  payables: "이 도구 op:\"payable_pay\" {supplier, amount, date, memo}", employees: "이 도구 op:\"hr_employee\" {rows}", payrolls: "이 도구 op:\"hr_payroll\" {ym, rows}",
  quoteHistory: "이 도구 op:\"quote_save\"", finance: "get_business_section 의 _finance_set",
};
const CAMPUS_OPS = ["stock_adjust", "orders_batch", "order_update", "order_delete", "payable_pay", "payable_pay_delete", "hr_employee", "hr_payroll", "quote_save", "note_add", "daily_append", "sales_row_update", "sales_row_delete", "tax_paid", "intake", "todo_add", "todo_done", "todo_update", "todo_delete", "po_save"];
async function toolSaveSection(a, env) {
  const op = String(a.op || "");
  if (CAMPUS_OPS.includes(op)) {
    if (a.dry) return errContent(`op "${op}" 는 미리보기(dry)를 지원하지 않습니다 — 아무것도 바꾸지 않았습니다. 사용자에게 바뀔 내용을 말로 확인받은 뒤 dry 없이 보내 주세요.`);
    return await toolCampusWrite(a, env);
  }
  const section = String(a.section || "");
  if (SAVE_ROUTE[section] && !GEN_LIST.includes(section) && !GEN_KEYED.includes(section)) return errContent(`「${section}」은 ${SAVE_ROUTE[section]} 로 저장합니다(계산·연결 규칙 때문에 이 도구의 일반 고치기는 쓰지 않음).`);
  const isList = GEN_LIST.includes(section), isKeyed = GEN_KEYED.includes(section);
  if (!isList && !isKeyed) return errContent(`이 도구로 고칠 수 있는 탭: ${[...GEN_LIST, ...GEN_KEYED].join(", ")}. 그 밖: ${Object.entries(SAVE_ROUTE).map(([k, v]) => `${k}→${v}`).join(" / ")}`);
  const F = a.fields && typeof a.fields === "object" && !Array.isArray(a.fields) ? a.fields : null;
  if (JSON.stringify(a).length > 20000) return errContent("한 번에 보내는 내용이 너무 큽니다 (2만 자까지).");
  const token = String(a.token || `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`).slice(0, 64);
  const label = (x) => x && (x.name || x.title || x.bank || x.text || x.memo || "");
  const fit = (old, v) => (typeof old === "number" && typeof v === "string" && /^-?[\d,]+(\.\d+)?$/.test(v.replace(/원|\s/g, "")) ? Number(v.replace(/[,원\s]/g, "")) : v);
  const stamp = (old) => (typeof old === "number" ? Date.now() : new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 19) + "+09:00");
  let mutate;
  if (isList) {
    if (!["update", "add", "delete"].includes(op)) return errContent(`목록형 탭(${section})의 op 는 update · add · delete 입니다.`);
    if (op !== "delete" && !F) return errContent("fields(바꿀 칸: 값)가 필요합니다.");
    if (F && "id" in F) return errContent("id 는 바꿀 수 없습니다.");
    const pick = (list) => {
      if (a.id != null && a.id !== "") { const h = list.find(([, x]) => String(x.id) === String(a.id)); return h || errContent(`${section} 에 id=${a.id} 항목이 없습니다.`); }
      const nm = String(a.name || "").trim(); if (!nm) return errContent("고칠 항목을 id 또는 name 으로 골라 주세요.");
      const ex = list.filter(([, x]) => sNorm(label(x)) === sNorm(nm)), near = ex.length ? ex : list.filter(([, x]) => sNorm(label(x)).includes(sNorm(nm)));
      if (near.length === 1) return near[0];
      return errContent(near.length ? `「${nm}」에 맞는 항목이 ${near.length}개입니다 — id 로 골라 주세요: ${near.slice(0, 10).map(([, x]) => `${label(x)}(id ${x.id})`).join(", ")}` : `${section} 에 「${nm}」 항목이 없습니다.`);
    };
    mutate = (data) => {
      const list = entriesOf(data);
      const asArr = Array.isArray(data) || data == null;
      const write = (fn) => ({ replace: true, apply: (d) => fn(d) });
      if (op === "add") {
        const mine = list.find(([, x]) => x.campusToken === token); if (mine) return { done: true, result: { 결과: "이미 반영됨", id: mine[1].id } };
        const ids = new Set(list.map(([, x]) => String(x.id))); let id = Date.now(); while (ids.has(String(id))) id++;
        const sample = list.length ? list[list.length - 1][1] : {};
        const item = { id, ...Object.fromEntries(Object.entries(F).map(([k, v]) => [k, fit(sample[k], v)])), ...("createdAt" in sample || !list.length ? { createdAt: stamp(sample.createdAt ?? 0) } : {}), campusToken: token };
        return { ...write((d) => (asArr ? [...asList(d), item] : { ...(d || {}), [`c${id}`]: item })), check: (dd) => entriesOf(dd).some(([, x]) => String(x.id) === String(id)), result: { 결과: "추가", 탭: section, 항목: item } };
      }
      const h = pick(list); if (h.isError) return h;
      const [k, cur] = h;
      if (op === "delete") return { ...write((d) => (Array.isArray(d) ? d.filter((x, i) => x && String(i) !== k) : Object.fromEntries(Object.entries(d || {}).filter(([kk]) => kk !== k)))), check: (dd) => !entriesOf(dd).some(([, x]) => String(x.id) === String(cur.id)), result: { 결과: "지움", 탭: section, 항목: cur } };
      const next = { ...cur }, diff = {};
      for (const [f, v0] of Object.entries(F)) { const v = fit(cur[f], v0); if (JSON.stringify(cur[f] ?? null) === JSON.stringify(v ?? null)) continue; diff[f] = { 이전: cur[f] ?? "", 이후: v ?? "(지움)" }; if (v == null) delete next[f]; else next[f] = v; }
      if (!Object.keys(diff).length) return { done: true, result: { 결과: "바뀐 것 없음", 항목: cur } };
      if ("updatedAt" in cur) next.updatedAt = stamp(cur.updatedAt);
      return { ...write((d) => (Array.isArray(d) ? d.map((x, i) => (String(i) === k ? next : x)) : { ...d, [k]: next })), check: (dd) => entriesOf(dd).some(([, x]) => String(x.id) === String(cur.id) && Object.keys(diff).every((f) => JSON.stringify(x[f] ?? null) === JSON.stringify(next[f] ?? null))), result: { 결과: "고침", 탭: section, 항목: label(cur) || cur.id, 바뀜: diff } };
    };
  } else {
    if (!["set_key", "delete_key"].includes(op)) return errContent(`열쇠형 탭(${section})의 op 는 set_key {key, value} · delete_key {key} 입니다. (예: monthlySales key "2026-12")`);
    const key = String(a.key || "").trim();
    if (!key || /[.#$\/\[\]]/.test(key)) return errContent("key 가 필요합니다 (예: \"2026-12\"). . # $ / [ ] 는 쓸 수 없습니다.");
    mutate = (data) => {
      const cur = data && typeof data === "object" ? data[key] : undefined;
      if (op === "delete_key") { if (cur === undefined) return { done: true, result: { 결과: "이미 없음" } }; return { replace: true, apply: (d) => { const o = { ...(d || {}) }; delete o[key]; return o; }, check: (dd) => !(dd && key in dd), result: { 결과: "지움", 탭: section, key, 이전: cur } }; }
      let v = a.value; if (v === undefined) return errContent("value 가 필요합니다.");
      v = fit(cur !== undefined ? cur : Object.values(data && typeof data === "object" ? data : {}).find((x) => x != null), v);   // 새 열쇠면 다른 값의 모양(숫자 등)을 따름
      if (cur && typeof cur === "object" && v && typeof v === "object" && !Array.isArray(v)) v = { ...cur, ...v, ...("updatedAt" in cur ? { updatedAt: stamp(cur.updatedAt) } : {}) };
      if (JSON.stringify(cur ?? null) === JSON.stringify(v)) return { done: true, result: { 결과: "바뀐 것 없음" } };
      return { replace: true, apply: (d) => ({ ...(d && typeof d === "object" && !Array.isArray(d) ? d : {}), [key]: v }), check: (dd) => !!dd && JSON.stringify(dd[key]) === JSON.stringify(v), result: { 결과: "저장", 탭: section, key, 이전: cur ?? "(없음)", 이후: v } };
    };
  }
  const plan = await safeSectionWrite(section, mutate, a.dry ? { ...env, __dry: true } : env);
  return plan.isError ? plan : textContent(plan.result);
}

async function toolCampusWrite(a, env) {
  const op = String(a.op || "");
  if (op === "intake") return await toolRecordIntake(a, env);
  if (op === "ledger_status") return await toolLedgerStatus(a, env);
  if (op === "todo_add" || op === "todo_done" || op === "todo_update" || op === "todo_delete") return await toolTodo(a, env);
  if (op === "deposit_process") return await toolDepositProcess(a, env);
  if (op === "deposit_undo") return await toolDepositUndo(a, env);
  if (op === "deposit_batch") return await toolDepositBatch(a, env);
  if (op === "tax_paid") return await toolMarkTaxPaid({ id: a.id, paidDate: a.paidDate ?? "" }, env);
  if (op === "quote_save") return await toolQuoteSave(a, env);
  if (op === "po_save") return await toolPoSave(a, env);
  if (op === "stock_adjust") return await toolStockAdjust(a, env);
  if (op === "hr_payroll") return await toolHrPayroll(a, env);
  if (op === "hr_employee") return await toolHrEmployee(a, env);
  if (op === "bank_sms_hint") {
    // 은행 문자 자동 등록 — 이 숫자가 들어 있는 문자만 받는다 (앱 입금내역 카드의 「회사 통장 번호 앞자리」와 같은 값)
    const hint = String(a.hint ?? "").replace(/\D/g, "").slice(0, 8);
    if (hint && hint.length < 3) return errContent("3자리 이상 넣어 주세요.");
    await fbPatch("/frw_bank_sms", { acctHint: hint }, env.FIREBASE_DB_SECRET);
    const cur = await fbGet("/frw_bank_sms", env.FIREBASE_DB_SECRET);
    return textContent({ 결과: hint ? "계좌 앞자리 저장" : "계좌 앞자리 해제", 앞자리: (cur && cur.acctHint) || "", 문자주소: cur && cur.token ? "발급됨" : "아직 없음 (앱에서 켜기)" });
  }
  if (op === "note_add" || op === "daily_append") return await toolNoteSave(a, env);
  if (op === "payable_pay" || op === "payable_pay_delete") return await toolPayablePay(a, env);
  if (op === "sales_import") return textContent(await salesImport(env, { fileName: a.fileName, from: a.from, to: a.to, rows: a.rows }));
  if (op === "sales_row_update" || op === "sales_row_delete") return await toolSalesRow(a, env);
  if (op === "orders_batch" || op === "order_update" || op === "order_delete") return await toolOrders(a, env);
  return errContent(`알 수 없는 쓰기: ${op}`);
}

// ── 일정 탭 메모: 중요 메모 추가 / 하루 기록 덧붙이기 (캠퍼스 보관소에서 넘김) ──
// notes = [{ id, title, body, category, color, pinned, clientId, tags, atts, createdAt, updatedAt }] — 앱 목록은 updatedAt 순이라 끝에 붙여도 맨 위에 보인다.
// dailyNotes = { "YYYY-MM-DD": { text, star, atts, updatedAt } } — 그 날 글이 있으면 빈 줄 하나 띄우고 끝에 덧붙인다.
const NOTE_CAT_COLOR = { "거래처": "#DB6B2E", "회의": "#3B82F6", "아이디어": "#8B5CF6", "이슈": "#EF4444", "기타": "#64748B" };
async function toolNoteSave(a, env) {
  const token = String(a.token || `${Date.now()}`).slice(0, 64);
  const body = String(a.body ?? a.text ?? "").trim().slice(0, 20000);
  if (!body) return errContent("내용(body)이 필요합니다.");
  if (a.op === "note_add") {
    const title = String(a.title || "").trim().slice(0, 120) || "(제목 없음)";
    const category = NOTE_CAT_COLOR[a.category] ? a.category : "기타";
    const list = (d) => (Array.isArray(d) ? d.map((r, i) => [String(i), r]) : Object.entries(d || {})).filter(([, r]) => r);
    const plan = await safeSectionWrite("notes", (d) => {
      if (list(d).some(([, r]) => r.campusToken === token)) return { done: true, result: { 결과: "이미 반영됨" } };
      const key = Array.isArray(d) || d == null ? String(d ? d.length : 0) : `c${Date.now()}`;
      const ids = new Set(list(d).map(([, r]) => String(r.id))); let id = Date.now(); while (ids.has(String(id))) id++;
      const now = Date.now();
      const row = { id, title, body, category, color: NOTE_CAT_COLOR[category], pinned: !!a.pinned, clientId: null, tags: ["캠퍼스"], atts: [], createdAt: now, updatedAt: now, campusToken: token, fromCampus: true };
      const apply = (dd) => { if (Array.isArray(dd) || dd == null) { const x = [...(dd || [])]; x[Number(key)] = row; return x; } return { ...dd, [key]: row }; };
      return { patch: { [key]: row }, apply, check: (dd) => list(dd).some(([, r]) => r.campusToken === token), result: { 결과: "중요 메모 추가", 제목: title, 분류: category, 고정: !!a.pinned } };
    }, env);
    return plan.isError ? plan : textContent(plan.result);
  }
  const date = String(a.date || kstToday());
  if (!isRealDate(date)) return errContent("date 는 YYYY-MM-DD 입니다.");
  const plan = await safeSectionWrite("dailyNotes", (d) => {
    const cur = (d && d[date]) || {};
    if (cur.campusTokens && String(cur.campusTokens).split(",").includes(token)) return { done: true, result: { 결과: "이미 반영됨" } };
    const old = String(cur.text || "").trimEnd();
    const row = { ...cur, text: old ? `${old}\n\n${body}` : body, star: !!cur.star || !!a.star, atts: Array.isArray(cur.atts) ? cur.atts : [], updatedAt: Date.now(),
      campusTokens: [...String(cur.campusTokens || "").split(",").filter(Boolean).slice(-9), token].join(",") };
    const apply = (dd) => ({ ...(dd || {}), [date]: row });
    return { patch: { [date]: row }, apply, check: (dd) => !!(dd && dd[date] && String(dd[date].campusTokens || "").split(",").includes(token)), result: { 결과: "하루 기록에 덧붙임", 날짜: date, 글자수: body.length } };
  }, env);
  return plan.isError ? plan : textContent(plan.result);
}

// ── 이카운트 판매현황 줄 (/frw_sales/<YYYY-MM-DD> = [행]) — 캠퍼스에서 보기·고치기·지우기 ──
// 같은 기간 엑셀을 다시 올리면 그 기간이 통째로 바뀌므로, 여기서 고친 줄도 다음 업로드 때 덮인다.
const SALES_DAY = /^\d{4}-\d{2}-\d{2}$/;
const salesUrl = (path, env, q = "") => `https://${FB_HOST}/frw_sales${path}.json?${q ? q + "&" : ""}auth=${encodeURIComponent(env.FIREBASE_DB_SECRET)}`;
async function salesDays(env, from, to) {
  const q = `orderBy=${encodeURIComponent('"$key"')}&startAt=${encodeURIComponent(JSON.stringify(from))}&endAt=${encodeURIComponent(JSON.stringify(to))}`;
  const r = await fetch(salesUrl("", env, q)); if (!r.ok) throw new Error(`Firebase ${r.status}`);
  return (await r.json()) || {};
}
const salesList = (v) => (Array.isArray(v) ? v : Object.values(v || {}));
async function salesRows(env, o) {
  const today = kstToday();
  const to = SALES_DAY.test(o.to || "") ? o.to : today;
  const from = SALES_DAY.test(o.from || "") ? o.from : new Date(Date.parse(to) - 29 * 86400e3).toISOString().slice(0, 10);
  const byDay = await salesDays(env, from, to);
  const m = depQueryMatcher(o.q);
  const rows = [];
  for (const d of Object.keys(byDay).sort().reverse()) salesList(byDay[d]).forEach((r, i) => {
    if (!r) return;
    if (o.client && (r.c || "") !== o.client) return;
    if (o.name && !String(r.name || "").startsWith(o.name)) return;
    if (m && !m(`${r.c || ""} ${r.name || ""} ${r.code || ""} ${r.spec || ""}`)) return;
    rows.push({ d, i, c: r.c || "", code: r.code || "", name: r.name || "", spec: r.spec || "", qty: r.qty || 0, price: r.price || 0, supply: r.supply || 0, vat: r.vat || 0, total: r.total || r.supply || 0, wh: r.wh || "", ...(r.slip ? { slip: true, no: r.no || "" } : {}), ...(r.edited ? { edited: r.edited } : {}) });
  });
  const off = Math.max(0, parseInt(o.offset) || 0), lim = Math.min(5000, Math.max(1, parseInt(o.limit) || 200));
  return { from, to, count: rows.length, qty: rows.reduce((t, r) => t + r.qty, 0), total: rows.reduce((t, r) => t + r.total, 0), offset: off, limit: lim, rows: rows.slice(off, off + lim) };
}
// ── 판매 전표 조회 · 입금↔전표 맞춰 보기 (2026-12-16) ──
// 프로젝트 대화가 「판매 전표는 커넥터에 없다」고 막히던 일: 전표는 /frw_sales 에 있는데 목록에 안 나왔고, 거래처 이름도 정확히 써야만 찾아졌다.
// 맞춰 보기는 읽기만 한다 — 자동 연결은 하지 않고, 1원까지 맞는 후보가 하나뿐인지 여럿인지만 알려 준다.
const slipNameOk = (name, cn) => { if (!cn) return true; const n = sNorm(name); return n.includes(cn) || (n.length >= 3 && cn.includes(n)); };
const lastDay = (ym) => { const [y, m] = ym.split("-").map(Number); return `${ym}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, "0")}`; };
function slipRange(f, backDays) {
  const mr = monthRange(f.month);
  if (mr && mr.bad) throw new Error(`month 형식이 잘못됐습니다: "${mr.bad}" (예: 2026-12 또는 2026-06~2026-12)`);
  const today = kstToday();
  let from = f.from ? String(f.from) : "", to = f.to ? String(f.to) : "";
  if (mr) { from = from && from > `${mr.a}-01` ? from : `${mr.a}-01`; to = to && to < lastDay(mr.b) ? to : lastDay(mr.b); }
  if (!to) to = today;
  if (!from) from = new Date(Date.parse(to) - backDays * 86400e3).toISOString().slice(0, 10);
  if (!SALES_DAY.test(from) || !SALES_DAY.test(to) || from > to) throw new Error("from·to 는 YYYY-MM-DD 이고 from 이 to 보다 앞이어야 합니다.");
  if ((Date.parse(to) - Date.parse(from)) / 86400e3 > 800) throw new Error("기간이 너무 깁니다 (800일까지). month 나 from·to 로 줄여 주세요.");
  return { from, to };
}
async function clientSlips(env, from, to, cn, q) {
  const byDay = await salesDays(env, from, to), m = depQueryMatcher(q), out = [];
  for (const d of Object.keys(byDay).sort()) salesList(byDay[d]).forEach((r, i) => {
    if (!r || !slipNameOk(r.c, cn)) return;
    if (m && !m(`${r.c || ""} ${r.name || ""} ${r.code || ""} ${r.no || ""}`)) return;
    out.push({ d, i, no: String(r.no || ""), c: r.c || "", name: r.name || "", total: Math.round(Number(r.total || r.supply || 0)), slip: !!r.slip, ...(r.slip ? {} : { qty: r.qty || 0, price: r.price || 0 }) });
  });
  return out;
}
async function salesSlipsRead(env, f) {
  const { from, to } = slipRange(f, 89);
  const cn = f.client ? sNorm(f.client) : "";
  const rows = await clientSlips(env, from, to, cn, f.q);
  const byMonth = {}, byClient = {};
  rows.forEach((r) => { const ym = r.d.slice(0, 7); (byMonth[ym] ||= { 건수: 0, 합계: 0 }); byMonth[ym].건수++; byMonth[ym].합계 += r.total; (byClient[r.c] ||= { 건수: 0, 합계: 0 }); byClient[r.c].건수++; byClient[r.c].합계 += r.total; });
  const LIM = 1500;
  return { 안내: "이카운트 판매현황(판매조회)에서 올라온 전표. 금액은 부가세 포함 합계. 이 기간 중 판매 자료를 아직 안 올린 날은 비어 있을 수 있음", 기간: `${from}~${to}`,
    건수: rows.length, 합계: rows.reduce((a, r) => a + r.total, 0), 거래처: byClient, 달별: byMonth,
    전표: rows.slice(0, LIM).map((r) => ({ 날짜: r.d, 번호: r.no, ...(cn ? {} : { 거래처: r.c }), 품목: r.name, 금액: r.total, ...(r.slip ? {} : { 수량: r.qty, 단가: r.price }) })),
    ...(rows.length > LIM ? { 잘림: `전표가 ${rows.length}건이라 앞 ${LIM}건만 보냄 — month 나 client 로 나눠 보세요` } : {}) };
}
// 미수금 원장 입금 기록의 메모에 적힌 전표 날짜 ("… — 6/2~6/22·6/25 전표") → 이미 받은 전표로 본다
function arSlipDays(desc, entryDate) {
  const t = String(desc || ""); if (!/전표/.test(t)) return [];
  const part = t.includes("—") ? t.slice(t.lastIndexOf("—")) : t;
  const ey = Number(String(entryDate || "").slice(0, 4)) || new Date().getUTCFullYear(), em = Number(String(entryDate || "").slice(5, 7)) || 12;
  const ymd = (mo, da) => `${mo > em ? ey - 1 : ey}-${String(mo).padStart(2, "0")}-${String(da).padStart(2, "0")}`;
  const out = [];
  for (const m of part.matchAll(/(\d{1,2})\/(\d{1,2})(?:\s*~\s*(?:(\d{1,2})\/)?(\d{1,2}))?/g)) {
    const a = ymd(+m[1], +m[2]); const b = m[4] ? ymd(m[3] ? +m[3] : +m[1], +m[4]) : a;
    out.push([a, b]);
  }
  return out;
}
async function slipMatchRead(env, f) {
  if (!f.client || !sNorm(f.client)) throw new Error("slipMatch 는 client(거래처 이름 일부)가 필요합니다. 예: {section:\"slipMatch\", client:\"다인\"}");
  const cn = sNorm(f.client);
  const { from, to } = slipRange(f, 364);
  const S = env.FIREBASE_DB_SECRET;
  const [slipsAll, L, D, AR] = await Promise.all([clientSlips(env, from, to, cn), fbGet("/frw/ledgers", S), fbGet("/frw/bankDeposits", S), fbGet("/frw/clientAR", S)]);
  const slips = slipsAll.filter((r) => r.total !== 0);
  const names = [...new Set(slips.map((r) => r.c))];
  // 장부 — 달마다 이 거래처 줄
  const led = {};
  for (const [ym, m] of Object.entries(L || {})) {
    if (!/^\d{4}-\d{2}$/.test(ym) || ym < from.slice(0, 7) || ym > to.slice(0, 7)) continue;
    const rows = asList(m && m.clients).filter((c) => slipNameOk(c.name, cn));
    if (rows.length) led[ym] = { 합계: rows.reduce((a, c) => a + Math.round(toNumber(c.total)), 0), 상태: [...new Set(rows.map((c) => c.status || "미입금"))].join("·"), 다받음: rows.every((c) => c.status === "입금완료") };
  }
  // 미수금 원장 — 입금 기록과 메모에 적힌 전표 날짜
  const arEntries = [];
  for (const [name, v] of Object.entries(AR || {})) if (slipNameOk(name, cn)) asList(v && v.entries).forEach((e) => arEntries.push({ 거래처: name, 날짜: e.date || "", 종류: e.type || "", 금액: Math.round(toNumber(e.amount)), 메모: e.desc || "", ...(asList(e.slips).length ? { 전표: asList(e.slips).map((p) => ({ d: p.d, no: String(p.no || "").replace(/^0+(?=\d)/, ""), t: Math.round(toNumber(p.t)) })) } : {}) }));
  const covered = []; arEntries.filter((e) => e.종류 === "입금" && !e.전표).forEach((e) => covered.push(...arSlipDays(e.메모, e.날짜)));
  // 앱의 「전표로 맞추기」가 적어 둔 전표 — 날짜가 아니라 전표 번호로 정확히 뺀다(덜 받은 전표는 남은 금액만)
  const slipGot = new Map(); arEntries.forEach((e) => (e.전표 || []).forEach((p) => { const k = `${p.d}|${p.no}`; slipGot.set(k, (slipGot.get(k) || 0) + p.t); }));
  slips.forEach((r) => { const k = `${r.d}|${String(r.no || "").replace(/^0+(?=\d)/, "")}`; if (slipGot.has(k)) { r.받음 = slipGot.get(k); slipGot.delete(k); } });
  const isCovered = (d) => covered.some(([a, b]) => d >= a && d <= b);
  // 달마다 남은 전표 (장부가 입금완료인 달, 원장 메모로 받은 전표는 뺀다)
  const months = [...new Set([...slips.map((r) => r.d.slice(0, 7)), ...Object.keys(led)])].sort();
  const open = [], monthInfo = {};
  for (const ym of months) {
    const ms = slips.filter((r) => r.d.startsWith(ym)), lg = led[ym];
    const paid = !!(lg && lg.다받음), got = (r) => r.받음 != null ? r.받음 === r.total : isCovered(r.d), cov = ms.filter((r) => !paid && got(r)), left = paid ? [] : ms.filter((r) => !got(r)).map((r) => r.받음 != null ? { ...r, total: r.total - r.받음 } : r);
    left.forEach((r) => open.push(r));
    const slipSum = ms.reduce((a, r) => a + r.total, 0);
    monthInfo[ym] = { 장부: lg ? `${lg.합계} (${lg.상태})` : "장부 줄 없음", 전표: `${ms.length}건 ${slipSum}`,
      ...(lg && lg.합계 !== slipSum ? { 차이: `장부 ${lg.합계} − 전표 ${slipSum} = ${lg.합계 - slipSum}` } : {}),
      ...(cov.length ? { 원장메모로받은전표: `${cov.length}건 ${cov.reduce((a, r) => a + r.total, 0)}` } : {}),
      ...(paid ? { 남은전표: "없음 (장부 입금완료)" } : { 남은전표: left.map((r) => `${r.d} #${r.no} ${r.total}`), 남은합계: left.reduce((a, r) => a + r.total, 0) }) };
  }
  // 처리 안 된 입금
  // 아직 안 받은 가장 이른 전표보다 먼저 들어온 입금은 그 전표 값일 수 없으므로 건수만 알린다
  const firstOpen = open.length ? open.map((r) => r.d).sort()[0] : to;
  const depsAll = asList(D && D.items).filter((x) => x.status !== "done" && (slipNameOk(x.name, cn) || slipNameOk(x.client, cn)) && Math.round(toNumber(x.amount)) > 0)
    .sort((a, b) => `${a.date} ${a.time || ""}`.localeCompare(`${b.date} ${b.time || ""}`));
  const deps = depsAll.filter((x) => String(x.date || "") >= firstOpen), older = depsAll.filter((x) => String(x.date || "") < firstOpen);
  // 금액 → 후보 (한 장 / 같은 달 이어진 여러 장)
  const candOf = (amt) => {
    const c = [];
    for (const ym of months) {
      const ms = open.filter((r) => r.d.startsWith(ym));
      for (let i = 0; i < ms.length; i++) { let sum = 0; for (let j = i; j < ms.length && j < i + 80; j++) { sum += ms[j].total; if (sum === amt) c.push({ key: `${ms[i].d}#${ms[i].no}~${ms[j].d}#${ms[j].no}`, 설명: i === j ? `${ms[i].d} 전표 #${ms[i].no} (${ms[i].name}) ${amt}` : `${ms[i].d}~${ms[j].d} 이어진 전표 ${j - i + 1}장 합계 ${amt}${i === 0 && j === ms.length - 1 ? " (그 달 남은 전표 전부)" : ""}` }); } }
      const lg = led[ym]; if (lg && !lg.다받음 && lg.합계 === amt && !c.some((x) => x.설명.includes("그 달 남은 전표 전부") && x.key.startsWith(ym))) c.push({ key: `장부${ym}`, 설명: `${ym} 장부 합계 ${amt}` });
    }
    return c;
  };
  const paidRef = (amt) => slips.filter((r) => r.total === amt && !open.includes(r)).map((r) => `${r.d} #${r.no} (이미 받은 달·전표)`);
  const res = deps.map((x) => { const amt = Math.round(toNumber(x.amount)); return { id: x.id, 날짜: x.date, 시각: x.time || "", 입금자: x.name || x.client || "", 금액: amt, 후보: candOf(amt), 참고: paidRef(amt) }; });
  const keyCount = {}; res.forEach((r) => { if (r.후보.length === 1) keyCount[r.후보[0].key] = (keyCount[r.후보[0].key] || 0) + 1; });
  const verdict = (r) => !r.후보.length ? "맞는 전표 없음 — 여러 달에 걸친 돈이거나 일부만 낸 돈일 수 있음. 사람이 확인"
    : r.후보.length > 1 ? `후보 ${r.후보.length}개 — 사람이 골라야 함`
    : keyCount[r.후보[0].key] > 1 ? "같은 전표에 맞는 입금이 여럿 — 사람이 골라야 함" : "1원까지 맞는 전표가 하나뿐";
  // 같은 날 들어온 여러 입금의 합계도 맞춰 본다 (전표마다 나눠 보낸 경우 등)
  const byDay = {}; res.forEach((r) => (byDay[r.날짜] ||= []).push(r));
  const dayGroups = Object.entries(byDay).filter(([, g]) => g.length > 1).map(([d, g]) => { const sum = g.reduce((a, r) => a + r.금액, 0); return { 날짜: d, 건수: g.length, 합계: sum, 후보: candOf(sum).map((c) => c.설명) }; });
  return { 안내: "읽기만 함 — 자료를 바꾸지 않음. 후보는 금액이 1원까지 같은 것만. 연결·처리는 앱 입금내역에서 하세요. 장부가 입금완료인 달과 미수금 원장 메모에 적힌 전표는 「이미 받은 것」으로 보고 뺌",
    거래처: f.client, 전표거래처이름: names, 기간: `${from}~${to}`,
    처리안된입금: res.filter((r) => r.후보.length).map((r) => ({ ...r, 판단: verdict(r), 후보: r.후보.map((c) => c.설명) })),
    맞는전표없는입금: res.filter((r) => !r.후보.length).map((r) => `${r.날짜} ${r.입금자} ${r.금액} (id ${r.id})${r.참고.length ? ` · 참고: ${r.참고.join(", ")}` : ""}`),
    ...(older.length ? { 더이른미처리입금: `${older.length}건 ${older.reduce((a, x) => a + Math.round(toNumber(x.amount)), 0)}원 — 아직 안 받은 가장 이른 전표(${firstOpen})보다 먼저 들어와 이 전표들의 값일 수 없어 뺌 (${older[0].date}~${older[older.length - 1].date})` } : {}),
    ...(dayGroups.filter((g) => g.후보.length).length ? { 같은날입금합계: dayGroups.filter((g) => g.후보.length) } : {}),
    달별: monthInfo, 미수금원장입금: arEntries };
}
// 줄 하나 고치기 {d, i, match:{name,c,total}, fields:{d?, c, name, code, spec, qty, price, supply, vat, total}} / 지우기 {rows:[{d,i,match}]}
async function toolSalesRow(a, env) {
  const same = (r, mt) => !mt || ((mt.name == null || String(r.name || "") === String(mt.name)) && (mt.c == null || String(r.c || "") === String(mt.c)) && (mt.total == null || Math.round(Number(r.total || r.supply || 0)) === Math.round(Number(mt.total))));
  const getDay = async (d) => { const r = await fetch(salesUrl(`/${d}`, env)); if (!r.ok) throw new Error(`Firebase ${r.status}`); return salesList(await r.json()).filter(Boolean); };
  const putDay = async (d, list) => { const r = await fetch(salesUrl(`/${d}`, env), { method: "PUT", body: JSON.stringify(list.length ? list : null) }); if (!r.ok) throw new Error(`Firebase ${r.status}`); };
  const num = (v) => { const x = Number(String(v ?? "").replace(/[,\s원]/g, "")); return Number.isFinite(x) ? x : 0; };
  if (a.op === "sales_row_update") {
    const d = String(a.d || ""), i = parseInt(a.i);
    if (!SALES_DAY.test(d) || !(i >= 0)) return errContent("d(날짜)와 i(순번)가 필요합니다.");
    const list = await getDay(d), cur = list[i];
    if (!cur) return errContent(`${d} 의 ${i}번 줄이 없습니다. 목록을 새로 불러와 주세요.`);
    if (!same(cur, a.match)) return errContent("그 사이 판매 기록이 바뀌었습니다(다시 올린 엑셀 등). 목록을 새로 불러와 주세요.");
    const F = a.fields || {}, row = { ...cur };
    for (const k of ["c", "name", "code", "spec", "wh"]) if (F[k] != null) row[k] = String(F[k]).trim().slice(0, k === "name" ? 120 : 80);
    for (const k of ["qty", "price", "supply", "vat", "total"]) if (F[k] != null && F[k] !== "") row[k] = num(F[k]);
    if (!row.name && !row.code) return errContent("품목명은 비울 수 없습니다.");
    row.edited = kstToday();
    const nd = F.d && F.d !== d ? normalizeDate(F.d) : d;
    if (!SALES_DAY.test(nd) || !isRealDate(nd)) return errContent("날짜가 잘못됐습니다.");
    if (nd === d) { list[i] = row; await putDay(d, list); }
    else { row.d = nd; const nl = await getDay(nd); nl.push(row); await putDay(nd, nl); list.splice(i, 1); await putDay(d, list); }
    return textContent({ 결과: "판매 줄 수정", 날짜: nd, 이전: cur, 이후: row, 안내: "같은 기간 엑셀을 다시 올리면 이 수정은 덮입니다." });
  }
  const want = Array.isArray(a.rows) ? a.rows : [{ d: a.d, i: a.i, match: a.match }];
  const byD = {};
  for (const w of want) { const d = String(w && w.d || ""), i = parseInt(w && w.i); if (!SALES_DAY.test(d) || !(i >= 0)) return errContent("rows 는 [{d, i}] 입니다."); (byD[d] = byD[d] || []).push({ i, match: w.match }); }
  const gone = [];
  for (const [d, ws] of Object.entries(byD)) {
    const list = await getDay(d);
    for (const w of ws) { if (!list[w.i]) return errContent(`${d} 의 ${w.i}번 줄이 없습니다. 목록을 새로 불러와 주세요.`); if (!same(list[w.i], w.match)) return errContent(`${d} 판매 기록이 그 사이 바뀌었습니다. 목록을 새로 불러와 주세요.`); }
    const del = new Set(ws.map((w) => w.i));
    list.forEach((r, k) => del.has(k) && gone.push({ d, ...r }));
    await putDay(d, list.filter((_, k) => !del.has(k)));
  }
  return textContent({ 결과: `판매 줄 ${gone.length}건 삭제`, 삭제: gone, 안내: "같은 기간 엑셀을 다시 올리면 다시 들어옵니다." });
}

// ── 판매 현황 (orders) ── 회사앱 대시보드 「제품별 판매 현황」과 같은 배열.
// 행 = { id, date, productName, qty, unitPrice, client, clientId, note, paymentDue, paidDate } (+ 캠퍼스: spec, supply, vat, src, campusToken, fromCampus)
// 합계 = unitPrice × qty (앱과 같은 산식). 날짜가 12-31·수량 1·거래처 없음·100만원 이상이면 '연간 합계'로 본다(앱에 손으로 넣은 2025 연간 합계 행).
const ordList = (d) => (Array.isArray(d) ? d.map((r, i) => [String(i), r]) : Object.entries(d || {})).filter(([, r]) => r && typeof r === "object");
const ordAmt = (r) => Math.round(toNumber(r.unitPrice) * (parseInt(r.qty) || 0));
const ordAnnual = (r) => /-12-31$/.test(String(r.date || "")) && (parseInt(r.qty) || 0) === 1 && !String(r.client || "").trim() && toNumber(r.unitPrice) >= 1e6;
const ordDupKey = (r) => [String(r.date || ""), searchNorm(r.client), searchNorm(r.productName), searchNorm(r.spec), parseInt(r.qty) || 0, ordAmt(r)].join("|");
function ordView(r) {
  return { id: r.id, date: r.date || "", productName: r.productName || "", spec: r.spec || "", qty: parseInt(r.qty) || 0, unitPrice: toNumber(r.unitPrice), amount: ordAmt(r),
    client: r.client || "", note: r.note || "", paymentDue: r.paymentDue || "", paidDate: r.paidDate || "", ...(r.src ? { src: r.src } : {}), ...(ordAnnual(r) ? { annual: true } : {}) };
}
async function ordersRead(env, o) {
  const S = env.FIREBASE_DB_SECRET;
  const all = ordList(await fbGet("/frw/orders", S)).map(([, r]) => ordView(r));
  const m = depQueryMatcher(o.q);
  const from = o.from ? normalizeDate(o.from) : "", to = o.to ? normalizeDate(o.to) : "";
  const f = all.filter((r) => {
    if (o.annual === false && r.annual) return false;
    if (o.annual === "only" && !r.annual) return false;
    if (from && r.date < from) return false;
    if (to && r.date > to) return false;
    if (o.client && r.client !== o.client) return false;
    if (o.product && r.productName !== o.product) return false;
    if (o.paid === "paid" && !r.paidDate) return false;
    if (o.paid === "unpaid" && r.paidDate) return false;
    if (m && !m(`${r.productName} ${r.spec} ${r.client} ${r.note}`)) return false;
    return true;
  }).sort((a, b) => b.date.localeCompare(a.date) || String(b.id).localeCompare(String(a.id)));
  const group = (key, rows) => { const g = {}; rows.forEach((r) => { const k = key(r) || "(없음)"; const x = g[k] || (g[k] = { name: k, qty: 0, amount: 0, count: 0 }); x.qty += r.qty; x.amount += r.amount; x.count++; }); return Object.values(g); };
  const live = f.filter((r) => !r.annual);
  const byProduct = group((r) => r.productName, f).sort((a, b) => b.amount - a.amount);
  const byClient = group((r) => r.client, live).sort((a, b) => b.amount - a.amount);
  const byMonth = group((r) => r.date.slice(0, 7), live).sort((a, b) => a.name.localeCompare(b.name));
  const off = Math.max(0, parseInt(o.offset) || 0), lim = Math.min(1000, Math.max(1, parseInt(o.limit) || 200));
  const out = { totalCount: all.length, filtered: f.length, amount: f.reduce((t, r) => t + r.amount, 0), qty: f.reduce((t, r) => t + r.qty, 0),
    unpaid: f.filter((r) => !r.paidDate && !r.annual).reduce((t, r) => t + r.amount, 0), annualCount: f.filter((r) => r.annual).length,
    byProduct: byProduct.slice(0, o.top || 300), byClient: byClient.slice(0, o.top || 300), byMonth, offset: off, limit: lim, rows: f.slice(off, off + lim) };
  if (o.keys) out.dupKeys = all.map((r) => ordDupKey(r));
  if (o.names) {
    const [ps, clients, ledgers] = await Promise.all([fbGet("/frw/products", S), fbGet("/frw/clients", S), fbGet("/frw/ledgers", S)]);
    const names = new Set();
    asList(clients).forEach((c) => c.name && names.add(String(c.name).trim()));
    Object.values(ledgers || {}).forEach((mm) => asList(mm && mm.clients).forEach((c) => c.name && names.add(String(c.name).trim())));
    all.forEach((r) => r.client && names.add(r.client.trim()));
    const pn = new Set(asList(ps).map((p) => String(p.name || "").trim()).filter(Boolean));
    all.forEach((r) => r.productName && !r.annual && pn.add(r.productName.trim()));
    out.productNames = [...pn].sort((a, b) => a.localeCompare(b, "ko"));
    out.clientNames = [...names].filter(Boolean).sort((a, b) => a.localeCompare(b, "ko"));
  }
  return out;
}
async function toolOrders(a, env) {
  const token = String(a.token || `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`).slice(0, 64);
  const withRow = (d, key, row) => { if (Array.isArray(d) || d == null) { const x = [...(d || [])]; x[Number(key)] = row; return x; } return { ...d, [key]: row }; };
  const hasToken = (d) => ordList(d).some(([, r]) => r.campusToken === token);
  if (a.op === "orders_batch") {
    const rows = (Array.isArray(a.rows) ? a.rows : []).slice(0, 500).map((r) => {
      const qty = parseInt(toNumber(r.qty)) || 0, supply = toNumber(r.supply);
      let unitPrice = toNumber(r.unitPrice); if (!unitPrice && supply && qty) unitPrice = Math.round(supply / qty * 100) / 100;
      return { date: normalizeDate(r.date), productName: String(r.productName || "").trim().slice(0, 120), spec: String(r.spec || "").trim().slice(0, 60), qty, unitPrice,
        client: String(r.client || "").trim().slice(0, 80), note: String(r.note || "").trim().slice(0, 200), paymentDue: r.paymentDue ? normalizeDate(r.paymentDue) : "", paidDate: r.paidDate ? normalizeDate(r.paidDate) : "",
        ...(supply ? { supply } : {}), ...(r.vat != null && r.vat !== "" ? { vat: toNumber(r.vat) } : {}) };
    });
    const bad = rows.findIndex((r) => !isRealDate(r.date) || !r.productName || !r.qty);
    if (!rows.length) return errContent("기록할 행이 없습니다.");
    if (bad >= 0) return errContent(`${bad + 1}번째 행이 잘못됐습니다 (날짜 YYYY-MM-DD·제품명·수량 필요): ${JSON.stringify(rows[bad])}`);
    const skipDup = a.skipDup !== false;
    const plan = await safeSectionWrite("orders", (d) => {
      if (hasToken(d)) return { done: true, result: { 결과: "이미 반영됨 (같은 요청)" } };
      const list = ordList(d), seen = new Set(skipDup ? list.map(([, r]) => ordDupKey(r)) : []);
      const ids = new Set(list.map(([, r]) => String(r.id))); let id = Date.now(); while (ids.has(String(id))) id++;
      const base = Array.isArray(d) || d == null ? (d ? d.length : 0) : null;
      const patch = {}; let n = 0, dup = 0;
      rows.forEach((r) => {
        const k = ordDupKey(r); if (skipDup && seen.has(k)) { dup++; return; } seen.add(k);
        const key = base != null ? String(base + n) : `c${Date.now()}_${n}`;
        while (ids.has(String(id))) id++; ids.add(String(id));
        patch[key] = { id: id++, ...r, clientId: "", src: String(a.src || "campus").slice(0, 20), campusToken: n === 0 ? token : `${token}#${n}`, fromCampus: true };
        n++;
      });
      if (!n) return { done: true, result: { 결과: "새로 넣을 행 없음 (모두 이미 있음)", 겹침: dup } };
      const apply = (dd) => { let out = dd; for (const [k, v] of Object.entries(patch)) out = withRow(out, k, v); return out; };
      return { patch, apply, check: hasToken, result: { 결과: `판매 ${n}건 기록`, 기록: n, 겹쳐서뺌: dup, 합계: Object.values(patch).reduce((t, r) => t + ordAmt(r), 0) } };
    }, env);
    return plan.isError ? plan : textContent(plan.result);
  }
  if (a.op === "order_update") {
    const want = String(a.id ?? ""); if (!want) return errContent("id 가 필요합니다.");
    const F = a.fields || {}, ch = {};
    if (F.date != null) { const dt = normalizeDate(F.date); if (!isRealDate(dt)) return errContent("date 가 잘못됐습니다."); ch.date = dt; }
    if (F.productName != null) { ch.productName = String(F.productName).trim().slice(0, 120); if (!ch.productName) return errContent("제품명은 비울 수 없습니다."); }
    if (F.qty != null) { ch.qty = parseInt(toNumber(F.qty)) || 0; if (!ch.qty) return errContent("수량은 0이 아니어야 합니다."); }
    if (F.unitPrice != null) ch.unitPrice = toNumber(F.unitPrice);
    for (const k of ["client", "note", "spec"]) if (F[k] != null) ch[k] = String(F[k]).trim().slice(0, 200);
    for (const k of ["paymentDue", "paidDate"]) if (F[k] != null) { const v = F[k] ? normalizeDate(F[k]) : ""; if (v && !isRealDate(v)) return errContent(`${k} 가 잘못됐습니다.`); ch[k] = v; }
    if (!Object.keys(ch).length) return errContent("바꿀 항목(fields)이 없습니다.");
    const plan = await safeSectionWrite("orders", (d) => {
      const hit = ordList(d).find(([, r]) => String(r.id) === want);
      if (!hit) return errContent(`판매 기록 id=${want} 가 없습니다.`);
      const [key, cur] = hit;
      if (cur.campusEdit === token) return { done: true, result: { 결과: "이미 반영됨" } };
      const row = { ...cur, ...ch, campusEdit: token, editedAt: Date.now() };
      return { patch: { [key]: row }, apply: (dd) => withRow(dd, key, row), check: (dd) => ordList(dd).some(([, r]) => r.campusEdit === token),
        result: { 결과: "판매 기록 수정", 이전: ordView(cur), 이후: ordView(row) } };
    }, env);
    return plan.isError ? plan : textContent(plan.result);
  }
  // order_delete: ids 배열 — 배열 전체를 다시 써야 해서 replace
  const ids = new Set((Array.isArray(a.ids) ? a.ids : [a.id]).filter((x) => x != null && x !== "").map(String));
  if (!ids.size) return errContent("지울 ids 가 필요합니다.");
  const plan = await safeSectionWrite("orders", (d) => {
    const list = ordList(d), gone = list.filter(([, r]) => ids.has(String(r.id)));
    if (!gone.length) return { done: true, result: { 결과: "지울 행 없음 (이미 지워짐)" } };
    const keep = list.filter(([, r]) => !ids.has(String(r.id))).map(([, r]) => r);
    return { replace: true, patch: {}, apply: () => keep, check: (dd) => !ordList(dd).some(([, r]) => ids.has(String(r.id))),
      result: { 결과: `판매 ${gone.length}건 삭제`, 삭제: gone.map(([, r]) => ordView(r)) } };
  }, env);
  return plan.isError ? plan : textContent(plan.result);
}

// ── 공급처 미지급 정산 (회사앱 매입 → 거래처 탭 → 미지급 정산과 같은 규칙) ──
// payables = { [공급처명(fbEsc)]: { openingBalance, openingDate, payments:[{id,date,amount,memo}], manualBuys:[…] } }
function payKeyOf(P, supplier) {
  const keys = Object.keys(P || {}).filter((k) => k !== "__labor");   // __labor = 공임 정산 기록(공급처 이름이 아님)
  const exact = keys.find((k) => fbUnesc(k) === supplier);
  if (exact) return exact;
  const hits = keys.filter((k) => payMatch(fbUnesc(k), supplier));
  return hits.length === 1 ? hits[0] : (hits.length ? { many: hits.map(fbUnesc) } : null);
}
async function payablesOf(env, supplierRaw) {
  const supplier = String(supplierRaw || "").trim();
  const [P, I] = await Promise.all([fbGet("/frw/payables", env.FIREBASE_DB_SECRET), fbGet("/frw/fabricIntakes", env.FIREBASE_DB_SECRET)]);
  if (!supplier) return { 공급처목록: Object.keys(P || {}).filter((k) => k !== "__labor").map(fbUnesc) };
  const key = payKeyOf(P, supplier);
  if (key && key.many) return { 오류: "여러 공급처가 맞습니다. 정확한 이름을 넣어 주세요.", 후보: key.many };
  if (!key) { const cand = Object.keys(P || {}).map(fbUnesc).filter((n) => payNorm(n).includes(payNorm(supplier))); if (cand.length) return { 오류: "미지급 원장 공급처 이름을 정확히 넣어 주세요.", 후보: cand }; }
  const name = key ? fbUnesc(key) : supplier;
  const c = (key && P[key]) || {};
  const openDate = c.openingDate || "", opening = Number(c.openingBalance) || 0;
  const buys = asList(I).filter((r) => r && payMatch(r.supplier, name) && (!openDate || String(r.date || "") >= openDate)).map((r) => {
    const q = (r.status === "반품" ? -1 : 1) * (Number(r.qty) || 0);
    return { date: r.date || "", 품목: r.materialName || "", 수량: q, 단가: Number(r.unitPrice) || 0, 매입액: Math.round(q * (Number(r.unitPrice) || 0) * 1.1) };
  }).filter((r) => r.매입액 !== 0);
  const pays = asList(c.payments).map((x) => ({ id: x.id, date: x.date || "", 금액: Number(x.amount) || 0, 메모: x.memo || "", ...(x.fromCampus ? { 캠퍼스: true } : {}) }));
  const manual = asList(c.manualBuys).map((x) => ({ id: x.id, date: x.date || "", 금액: Number(x.amount) || 0, 메모: x.memo || "" }));
  const buyT = buys.reduce((a, r) => a + r.매입액, 0) + manual.reduce((a, r) => a + r.금액, 0), payT = pays.reduce((a, r) => a + r.금액, 0);
  return { 공급처: name, 원장있음: !!key, 기초잔액: opening, 기초일: openDate, 매입합계: buyT, 지급합계: payT, 미지급잔액: Math.round(opening + buyT - payT),
    지급: pays.sort((a, b) => a.date.localeCompare(b.date)), 수동매입: manual, 매입건수: buys.length, 최근매입: buys.sort((a, b) => b.date.localeCompare(a.date)).slice(0, 40) };
}
async function toolPayablePay(a, env) {
  const supplier = String(a.supplier || "").trim();
  if (!supplier) return errContent("supplier(공급처)가 필요합니다.");
  const P0 = await fbGet("/frw/payables", env.FIREBASE_DB_SECRET);
  let key = payKeyOf(P0, supplier);
  if (key && key.many) return errContent(`여러 공급처가 맞습니다: ${key.many.join(", ")}`);
  if (a.op === "payable_pay_delete") {
    if (!key) return errContent(`미지급 원장이 없는 공급처: ${supplier}`);
    const id = String(a.id || "");
    const plan = await safeSectionWrite("payables", (d) => {
      const c = (d && d[key]) || {};
      const list = asList(c.payments);
      const hit = list.find((x) => String(x.id) === id);
      if (!hit) return { done: true, result: { 결과: "이미 없음", id } };
      const row = { ...c, payments: list.filter((x) => String(x.id) !== id) };
      return { patch: { [key]: row }, apply: (dd) => ({ ...(dd || {}), [key]: row }), check: (dd) => !asList(dd && dd[key] && dd[key].payments).some((x) => String(x.id) === id),
        result: { 결과: "지급 삭제", 공급처: fbUnesc(key), 일자: hit.date, 금액: Number(hit.amount) || 0, 메모: hit.memo || "" } };
    }, env);
    return plan.isError ? plan : textContent(plan.result);
  }
  const amount = Math.round(Number(String(a.amount ?? "").replace(/[,\s원]/g, "")));
  if (!(amount > 0)) return errContent("amount(지급액)는 0보다 큰 숫자여야 합니다.");
  const date = String(a.date || kstToday());
  if (!isRealDate(date)) return errContent("date 는 YYYY-MM-DD 입니다.");
  if (!key && !a.create) return errContent(`미지급 원장이 없는 공급처입니다: ${supplier}. 새로 만들려면 create:true (공급처 이름 정확히).`);
  if (!key) key = fbEsc(supplier);
  const token = String(a.token || `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`).slice(0, 64);
  const memo = String(a.memo || "").slice(0, 120);
  const plan = await safeSectionWrite("payables", (d) => {
    const c = (d && d[key]) || { openingBalance: "", openingDate: "", payments: [], manualBuys: [] };
    const list = asList(c.payments);
    if (list.some((x) => x.campusToken === token)) return { done: true, result: { 결과: "이미 반영됨 (같은 요청)" } };
    const ids = new Set(list.map((x) => String(x.id)));
    let id = `cp${Date.now().toString(36)}`; while (ids.has(id)) id += "x";
    const pay = { id, date, amount, memo, fromCampus: true, campusToken: token };
    const row = { openingBalance: c.openingBalance ?? "", openingDate: c.openingDate ?? "", manualBuys: asList(c.manualBuys), ...c, payments: [...list, pay] };
    return { patch: { [key]: row }, apply: (dd) => ({ ...(dd || {}), [key]: row }), check: (dd) => asList(dd && dd[key] && dd[key].payments).some((x) => x.campusToken === token),
      result: { 결과: "지급(입금) 등록", 공급처: fbUnesc(key), id, 일자: date, 금액: amount, 메모: memo, 되돌리기: `_write {op:'payable_pay_delete', supplier, id:'${id}'}` } };
  }, env);
  return plan.isError ? plan : textContent(plan.result);
}

// ── 인사 관리: 직원 목록·달별 급여대장 ──
// payrolls = { "2026-10": { status: "draft"|"closed", rows: { [empId]: {base, allow, meal, np, hi, lt, ei, it, lo, adv} }, snap, closedAt } }
// 앱은 rows 의 값을 "그 달에 고친 값"으로 보고 비어 있는 칸만 자동 계산한다. 세무사 급여대장을 그대로 옮길 때 모든 칸을 채운다.
const HR_FIELDS = ["base", "allow", "meal", "np", "hi", "lt", "ei", "it", "lo", "adv"];
const hrNameKey = (s) => String(s || "").replace(/\s+/g, "");
async function hrRead(env, ym) {
  const [emps, pays] = await Promise.all([fbGet("/frw/employees", env.FIREBASE_DB_SECRET), fbGet("/frw/payrolls", env.FIREBASE_DB_SECRET)]);
  const employees = asList(emps).map((e) => ({ id: e.id, 이름: e.name, 직급: e.role || "", 소속: e.biz || "", 입사일: e.joined || "", 퇴사일: e.leftAt || "",
    기본급: toNumber(e.base), ...(Array.isArray(e.baseHist) && e.baseHist.length > 1 ? { 기본급이력: e.baseHist.filter(Boolean).map((h) => ({ 부터: h.from === "0000-00" ? "처음" : h.from, 기본급: toNumber(h.base) })) } : {}),
    수당: toNumber(e.allow), 식대: e.meal, 소득세: toNumber(e.incomeTax), 급여일: e.payDay || "" }));
  const p = pays && typeof pays === "object" ? pays : {};
  return { 직원수: employees.length, 직원: employees, 급여대장달: Object.keys(p).sort(), ...(ym ? { [ym]: p[ym] || null } : {}) };
}
// 직원 기본값(기본급·수당·식대·간이세액표 소득세)을 이름으로 찾아 고친다. create:true 면 없는 사람을 새로 등록(입사일 필수).
// 앱의 직원 저장(saveEmp)과 같은 모양 — 숫자는 정수로, updatedAt 갱신.
// 이미 있는 직원의 base 를 바꾸면 변경 이력(baseHist)에 남긴다: baseFrom("YYYY-MM", 없으면 이번 달)부터 새 금액, 그 앞 달은 예전 금액.
async function toolHrEmployee(a, env) {
  const rows = Array.isArray(a.rows) ? a.rows.slice(0, 60) : [];
  if (!rows.length) return errContent("rows 가 비었습니다 ([{name, base, baseFrom, allow, meal, incomeTax, role, biz, joined}]).");
  const NUM = ["base", "allow", "meal", "incomeTax", "payDay"], TXT = ["role", "biz", "joined", "phone", "memo", "payBank", "payAccount", "payHolder"];
  const now = new Date().toISOString();
  const list = (d) => (Array.isArray(d) ? d.map((r, i) => [String(i), r]) : Object.entries(d || {})).filter(([, r]) => r);
  const pick = (r) => { const o = {}; for (const f of NUM) if (r[f] !== undefined && r[f] !== null && r[f] !== "") o[f] = Math.round(toNumber(r[f]));
    for (const f of TXT) if (r[f] !== undefined && r[f] !== null && r[f] !== "") o[f] = String(r[f]).trim(); return o; };
  const out = { 고침: [], 추가: [], 못함: [] };
  const plan = await safeSectionWrite("employees", (d) => {
    const ents = list(d), patch = {}; let arr = Array.isArray(d) ? [...d] : null, obj = Array.isArray(d) ? null : { ...(d || {}) };
    out.고침 = []; out.추가 = []; out.못함 = [];
    let nextIdx = Array.isArray(d) ? d.length : 0;
    for (const r of rows) {
      const hit = ents.filter(([, e]) => hrNameKey(e.name) === hrNameKey(r.name) && (!r.biz || !e.biz || String(e.biz) === String(r.biz)));
      const vals = pick(r);
      if (hit.length === 1) {
        const [k, e] = hit[0]; let row = { ...e, ...vals, updatedAt: now };
        if (vals.base !== undefined && vals.base !== Math.round(toNumber(e.base))) {
          const from = /^\d{4}-\d{2}$/.test(String(r.baseFrom || "")) ? String(r.baseFrom) : kstToday().slice(0, 7);
          const hb = hrApplyBase(e, from, vals.base); row = { ...row, base: hb.base, baseHist: hb.baseHist };
        }
        patch[k] = row; if (arr) arr[Number(k)] = row; else obj[k] = row; out.고침.push({ 이름: e.name, ...vals });
      } else if (!hit.length && a.create && vals.joined && /^\d{4}-\d{2}-\d{2}$/.test(vals.joined)) {
        const row = { id: Date.now() * 1000 + Math.floor(Math.random() * 1000), name: String(r.name).trim(), role: "", biz: "", probationEnd: "", birthday: "", phone: "",
          base: 0, allow: 0, meal: 200000, incomeTax: 0, memo: "", leftAt: "", ...vals, createdAt: now, updatedAt: now };
        const k = arr ? String(nextIdx++) : `c${row.id}`;
        patch[k] = row; if (arr) arr[Number(k)] = row; else obj[k] = row; out.추가.push({ 이름: row.name, ...vals });
      } else out.못함.push({ 이름: r.name, 사유: hit.length ? "같은 이름이 여러 명" : "직원 목록에 없음 (create:true 와 joined 로 새로 등록 가능)" });
    }
    if (!Object.keys(patch).length) return errContent(`고칠 직원이 없습니다: ${JSON.stringify(out.못함)}`);
    const want = Object.values(patch);
    return { patch, apply: () => arr || obj,
      check: (dd) => want.every((w) => list(dd).some(([, e]) => String(e.id) === String(w.id) && e.updatedAt === w.updatedAt)) };
  }, env);
  if (plan.isError) return plan;
  return textContent({ 결과: "직원 정보 저장", ...out });
}
async function toolHrPayroll(a, env) {
  const ym = String(a.ym || "");
  if (!/^\d{4}-\d{2}$/.test(ym)) return errContent('ym 은 "YYYY-MM" 형식이어야 합니다.');
  const rows = Array.isArray(a.rows) ? a.rows.slice(0, 60) : [];
  if (!rows.length) return errContent("rows 가 비었습니다 ([{name, base, allow, meal, np, hi, lt, ei, it, lo, adv}]).");
  const emps = asList(await fbGet("/frw/employees", env.FIREBASE_DB_SECRET));
  const matched = [], missing = [];
  for (const r of rows) {
    const cand = emps.filter((e) => hrNameKey(e.name) === hrNameKey(r.name) && (!a.biz || String(e.biz || "") === String(a.biz)));
    if (cand.length !== 1) { missing.push({ 이름: r.name, 사유: cand.length ? "같은 이름이 여러 명" : "직원 목록에 없음" }); continue; }
    const vals = {};
    for (const f of HR_FIELDS) if (r[f] !== undefined && r[f] !== null && r[f] !== "") vals[f] = Math.round(toNumber(r[f]));
    matched.push({ emp: cand[0], vals });
  }
  // 한 명이라도 못 찾으면 아무것도 쓰지 않는다 — 반쯤 들어간 급여대장이 더 헷갈린다
  if (missing.length && !a.partial) return textContent({ 결과: "쓰지 않음", 못찾음: missing, 안내: "앱 인사 관리 › 직원에 먼저 등록하거나 이름을 맞춘 뒤 다시 요청하세요." });
  if (!matched.length) return errContent("맞는 직원이 없습니다.");
  const same = (x, y) => HR_FIELDS.every((f) => (x || {})[f] === (y || {})[f]);
  const plan = await safeSectionWrite("payrolls", (d) => {
    const all = d && typeof d === "object" && !Array.isArray(d) ? d : {};
    const rec = all[ym] || {};
    if (rec.status === "closed") return errContent(`${ym} 급여는 이미 마감됐습니다. 앱에서 마감을 푼 뒤 다시 요청하세요.`);
    const rowsMap = { ...(rec.rows || {}) };
    for (const m of matched) rowsMap[String(m.emp.id)] = { ...m.vals };
    const next = { ...rec, status: "draft", rows: rowsMap, importedAt: new Date().toISOString() };
    return { patch: { [ym]: next }, apply: (dd) => ({ ...(dd && typeof dd === "object" && !Array.isArray(dd) ? dd : {}), [ym]: next }),
      check: (dd) => !!dd && !!dd[ym] && matched.every((m) => same(dd[ym].rows && dd[ym].rows[String(m.emp.id)], m.vals)) };
  }, env);
  if (plan.isError) return plan;
  return textContent({ 결과: `${ym} 급여 입력`, 입력: matched.map((m) => ({ 이름: m.emp.name, ...m.vals })), ...(missing.length ? { 못찾음: missing } : {}) });
}

// 캠퍼스 창고 실사 조정 — 품목코드 하나의 재고 수량을 실제 센 수량으로 바꾼다.
// 다음 엑셀 업로드가 오면 통째로 덮이므로(ERP 가 정답) 그때까지만 유효. 조정 이력은 캠퍼스 db 에 따로 남는다.
async function toolStockAdjust(a, env) {
  const code = String(a.code || "").trim(), qty = Number(a.qty);
  if (!code) return errContent("품목코드(code)가 필요합니다.");
  if (!Number.isFinite(qty)) return errContent("qty 는 숫자여야 합니다.");
  const token = String(a.token || `${Date.now()}`).slice(0, 64);
  const reason = String(a.reason || "").slice(0, 120);
  let from = null, name = "";
  const r = await safeSectionWrite("stock", (d) => {
    const items = d && d.items;
    const list = Array.isArray(items) ? items.map((x, i) => [String(i), x]) : Object.entries(items || {});
    const hit = list.find(([, x]) => x && String(x.code || "").trim() === code);
    if (!hit) return errContent(`재고에 없는 품목코드: ${code}`);
    const [k, it] = hit;
    if (it.adjustToken === token) return { done: true };
    from = toNumber(it.qty); name = it.name || code;
    const at = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 16).replace("T", " ");
    const patch = { [`items/${k}/qty`]: qty, [`items/${k}/adjustToken`]: token, [`items/${k}/adjustedAt`]: at, [`items/${k}/adjustNote`]: reason };
    return { patch, apply: (dd) => { const n = JSON.parse(JSON.stringify(dd)); const t = n.items[k]; Object.assign(t, { qty, adjustToken: token, adjustedAt: at, adjustNote: reason }); return n; },
      check: (dd) => { const x = dd && dd.items && dd.items[k]; return !!x && x.adjustToken === token && toNumber(x.qty) === qty; } };
  }, env);
  if (r && r.isError) return r;
  return textContent({ 결과: "재고 조정", 품목코드: code, 품명: name, 이전: from, 조정후: qty, 차이: from == null ? null : qty - from, 사유: reason });
}

// 캠퍼스에서 만든 견적서를 회사앱 견적 이력(quoteHistory)에 넣는다 — 앱의 저장 항목과 같은 모양(status draft, quoteStyle apple)
async function toolQuoteSave(a, env) {
  const token = String(a.token || `${Date.now()}`).slice(0, 64);
  const quote = String(a.quote || "").trim(), title = String(a.title || "").trim().slice(0, 120), client = String(a.client || "").trim().slice(0, 80);
  if (!quote) return errContent("견적서 본문(quote)이 필요합니다.");
  const products = (Array.isArray(a.products) ? a.products : []).slice(0, 60).map((p) => ({ name: String(p.name || "").slice(0, 80), grade: String(p.grade || "").slice(0, 2), price: toNumber(p.price), qty: toNumber(p.qty) || 1 }));
  const now = new Date(Date.now() + 9 * 3600 * 1000);
  const dateStr = `${now.getUTCFullYear()}.${String(now.getUTCMonth() + 1).padStart(2, "0")}.${String(now.getUTCDate()).padStart(2, "0")}`;
  const timeStr = `${String(now.getUTCHours()).padStart(2, "0")}:${String(now.getUTCMinutes()).padStart(2, "0")}`;
  const list = (d) => (Array.isArray(d) ? d.map((r, i) => [String(i), r]) : Object.entries(d || {})).filter(([, r]) => r);
  const plan = await safeSectionWrite("quoteHistory", (d) => {
    if (list(d).some(([, r]) => r.campusToken === token)) return { done: true, result: { 결과: "이미 저장됨" } };
    const key = Array.isArray(d) || d == null ? String(d ? d.length : 0) : `c${Date.now()}`;
    const ids = new Set(list(d).map(([, r]) => String(r.id))); let id = `q${Date.now().toString(36)}`; while (ids.has(id)) id += "x";
    const row = { id, title: title || products.map((p) => p.name).join(", ") || "견적서", dateStr, timeStr, savedAt: Date.now(), status: "draft", quote, quoteClient: client, quoteStyle: String(a.style || "apple"), products, fromCampus: true, campusToken: token };
    const apply = (dd) => { if (Array.isArray(dd) || dd == null) { const x = [...(dd || [])]; x[Number(key)] = row; return x; } return { ...dd, [key]: row }; };
    return { patch: { [key]: row }, apply, check: (dd) => list(dd).some(([, r]) => r.campusToken === token), result: { 결과: "견적 이력에 저장", id, 제목: row.title, 거래처: client, 품목수: products.length } };
  }, env);
  return plan.isError ? plan : textContent(plan.result);
}

// 캠퍼스 견적·발주 담당 → 발주 관리 이력(purchaseOrders)에 앱 savePOToHistory 와 같은 모양으로 추가.
// 공급처 정보는 공급처 목록(suppliers)에서 이름으로 찾아 채운다. 앱 목록은 발주일 순 정렬이라 끝에 붙여도 된다.
async function toolPoSave(a, env) {
  const token = String(a.token || `${Date.now()}`).slice(0, 64);
  const body = String(a.body || "").trim();
  if (!body) return errContent("발주서 본문(body)이 필요합니다.");
  const items = (Array.isArray(a.items) ? a.items : []).slice(0, 60).map((it) => ({ name: String(it.name || "").trim().slice(0, 80), unit: String(it.unit || "").slice(0, 30), qty: toNumber(it.qty), unitPrice: toNumber(it.unitPrice), memo: String(it.memo || "").slice(0, 120) })).filter((it) => it.name && it.qty > 0);
  if (!items.length) return errContent("품목(이름·수량)이 하나 이상 필요합니다.");
  const supName = String(a.supplier || "").trim().slice(0, 80);
  if (!supName) return errContent("공급처(supplier)가 필요합니다.");
  const sups = asList(await fbGet("/frw/suppliers", env.FIREBASE_DB_SECRET));
  const norm = (n) => String(n || "").trim().toLowerCase().replace(/\s+/g, "");
  const found = sups.find((s) => norm(s.name) === norm(supName));
  const supplier = found ? { name: found.name || "", contact: found.contact || "", phone: found.phone || "", email: found.email || "", address: found.address || "", paymentTerms: found.paymentTerms || "" } : { name: supName, contact: "", phone: "", email: "", address: "", paymentTerms: "" };
  const subtotal = items.reduce((s, it) => s + it.qty * it.unitPrice, 0);
  const now = new Date(Date.now() + 9 * 3600 * 1000);
  const ymd = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}-${String(now.getUTCDate()).padStart(2, "0")}`;
  const dateStr = ymd.replaceAll("-", ".");
  const timeStr = `${String(now.getUTCHours()).padStart(2, "0")}:${String(now.getUTCMinutes()).padStart(2, "0")}`;
  const orderDate = isRealDate(String(a.orderDate || "")) ? String(a.orderDate) : ymd;
  const deliveryDate = isRealDate(String(a.deliveryDate || "")) ? String(a.deliveryDate) : "";
  const title = String(a.title || "").trim().slice(0, 120) || `${supplier.name} - ${items.map((it) => it.name).slice(0, 2).join(", ")}${items.length > 2 ? " 외" : ""}`;
  const list = (d) => (Array.isArray(d) ? d.map((r, i) => [String(i), r]) : Object.entries(d || {})).filter(([, r]) => r);
  const plan = await safeSectionWrite("purchaseOrders", (d) => {
    const dup = list(d).find(([, r]) => r.campusToken === token);
    if (dup) return { done: true, result: { 결과: "이미 저장됨", id: dup[1].id } };
    const key = Array.isArray(d) || d == null ? String(d ? d.length : 0) : `c${Date.now()}`;
    const ids = new Set(list(d).map(([, r]) => String(r.id))); let id = `po${Date.now().toString(36)}`; while (ids.has(id)) id += "x";
    const row = { id, title, dateStr, timeStr, savedAt: Date.now(), supplier, items, photos: [], orderDate, deliveryDate,
      paymentTerms: String(a.paymentTerms || "").slice(0, 80), deliveryPlace: String(a.deliveryPlace || "").slice(0, 120), memo: String(a.memo || "").slice(0, 1000),
      body, poStyle: String(a.style || "apple"), officialTerms: {}, totalAmount: subtotal + Math.round(subtotal * 0.1), fromCampus: true, campusToken: token };
    const apply = (dd) => { if (Array.isArray(dd) || dd == null) { const x = [...(dd || [])]; x[Number(key)] = row; return x; } return { ...dd, [key]: row }; };
    return { patch: { [key]: row }, apply, check: (dd) => list(dd).some(([, r]) => r.campusToken === token), result: { 결과: "발주 이력에 저장", id, 제목: title, 공급처: supplier.name, 공급처목록에있음: !!found, 품목수: items.length, 합계: row.totalAmount, 되돌리기: "회사앱 발주 관리 → 발주 이력에서 이 건 삭제" } };
  }, env);
  return plan.isError ? plan : textContent(plan.result);
}

// 세무 탭의 납부일만 기록/해제한다. 유일한 쓰기 도구이므로 대상과 형식을 엄격히 검증한다.
// ── 일정(todos) 쓰기 ──
// 앱의 일정 한 건 모양: { id, date, endDate, text, memo?, category?, done, createdAt, notionPageId? }
const todoList = (d) => (Array.isArray(d) ? d.map((r, i) => [String(i), r]) : Object.entries(d || {})).filter(([, r]) => r);
const todoWithRow = (d, key, row) => { if (Array.isArray(d) || d == null) { const a = [...(d || [])]; a[Number(key)] = row; return a; } return { ...d, [key]: row }; };
const todoBrief = (r) => ({ id: r.id, 날짜: r.date, 끝: r.endDate || "", 내용: r.text, 메모: r.memo || "", 분류: r.category || "", 완료: !!r.done, 노션: r.notionPageId ? "연결됨" : "없음" });

// 노션 페이지 id 를 일정에 붙인다 (앱: notionCreate 후 setTodos(... notionPageId))
async function attachTodoNotion(env, id, pageId) {
  await safeSectionWrite("todos", (d) => {
    const f = findRecordKey(d, id);
    if (!f || f.record.notionPageId === pageId) return { done: true };
    const row = { ...f.record, notionPageId: pageId };
    return { patch: { [f.key]: row }, apply: (dd) => todoWithRow(dd, f.key, row), check: (dd) => { const g = findRecordKey(dd, id); return !!g && g.record.notionPageId === pageId; } };
  }, env);
}

// 재무제표 한 해치를 finance.statements[year] 에 넣고 기준 연도로 삼는다. 숫자는 원 단위 정수.
const FIN_PLAN_KEYS = ["dependents", "pension", "yellow", "otherDeduct", "pensionAcct", "sincerityFee", "otherCredit", "prepaid", "otherIncome", "adjust", "industry", "coN", "coChangeMonth", "coN2", "reliefPct"];
async function financeSet(env, a) {
  const n = (v) => { const x = Math.round(Number(v)); return Number.isFinite(x) ? x : 0; };
  const year = n(a.year);
  if (!(year >= 2000 && year <= 2100)) return { 오류: "year(회계연도)가 필요합니다." };
  if (!(n(a.revenue) > 0)) return { 오류: "revenue(매출액)가 필요합니다." };
  const items = (arr, withKind) => (Array.isArray(arr) ? arr : []).map((x) => ({ name: String((x && x.name) || "").trim().slice(0, 40), amount: n(x && x.amount), ...(withKind ? { kind: ["고정", "변동", "혼합"].includes(x && x.kind) ? x.kind : "혼합" } : {}) })).filter((x) => x.name && x.amount);
  const stmt = { year, entity: String(a.entity || "").trim().slice(0, 60), bizType: a.bizType === "법인" ? "법인" : "개인",
    revenue: n(a.revenue), cogs: n(a.cogs), sga: n(a.sga), nonOpIncome: n(a.nonOpIncome), nonOpExpense: n(a.nonOpExpense), incomeTax: n(a.incomeTax), netIncome: n(a.netIncome),
    sgaItems: items(a.sgaItems, true).slice(0, 25), cogsItems: items(a.cogsItems, false).slice(0, 12),
    source: "claude", confidence: String(a.confidence || "").slice(0, 10), memo: String(a.memo || "").slice(0, 600), savedAt: Date.now() };
  const planPatch = {};
  if (a.plan && typeof a.plan === "object") FIN_PLAN_KEYS.forEach((k) => { if (a.plan[k] !== undefined && a.plan[k] !== null) planPatch[k] = k === "industry" ? String(a.plan[k]).slice(0, 10) : n(a.plan[k]); });
  await safeSectionWrite("finance", (d) => {
    const patch = { [`statements/${year}`]: stmt, "plan/baseYear": year };
    Object.entries(planPatch).forEach(([k, v]) => { patch[`plan/${k}`] = v; });
    return { patch, apply: (dd) => ({ ...(dd || {}), statements: { ...(((dd || {}).statements) || {}), [year]: stmt }, plan: { ...(((dd || {}).plan) || {}), baseYear: year, ...planPatch } }),
      check: (after) => !!(after && after.statements && after.statements[year] && after.statements[year].revenue === stmt.revenue), result: null };
  }, env);
  const diff = stmt.revenue - stmt.cogs - stmt.sga + stmt.nonOpIncome - stmt.nonOpExpense - stmt.incomeTax - stmt.netIncome;
  return { 결과: `${year}년 재무제표 저장`, 매출액: stmt.revenue, 매출원가: stmt.cogs, 판관비: stmt.sga, 당기순이익: stmt.netIncome, 판관비_세부: stmt.sgaItems.length, 검산_차이: diff, 같이_넣은_가정: planPatch };
}

async function toolAddTodo(args, env) {
  let date = String(args.date || "").trim(), endDate = String(args.endDate || "").trim();
  const text = String(args.text || "").trim();
  if (!isRealDate(date)) return errContent(`date 가 잘못됐습니다: "${date}" (YYYY-MM-DD, 필수)`);
  if (!text) return errContent("text(일정 내용)가 필요합니다.");
  if (endDate && !isRealDate(endDate)) return errContent(`endDate 가 잘못됐습니다: "${endDate}"`);
  if (endDate && endDate < date) { const t = date; date = endDate; endDate = t; }   // 앱과 같이: 끝이 앞이면 바꾼다
  if (endDate === date) endDate = "";
  const token = args.token != null && String(args.token).trim() ? String(args.token).trim().slice(0, 64) : null;
  const memo = args.memo != null ? String(args.memo).slice(0, 4000) : "";
  const category = args.category != null ? String(args.category).slice(0, 40) : "";
  const hasToken = (d) => token && todoList(d).find(([, r]) => r.campusToken === token);
  let row = null;
  const plan = await safeSectionWrite("todos", (d) => {
    const dup = hasToken(d);
    if (dup) return { done: true, result: { 결과: "이미 반영됨 (같은 token)", 일정: todoBrief(dup[1]) } };
    const ids = new Set(todoList(d).map(([, r]) => String(r.id)));
    let id = Date.now(); while (ids.has(String(id))) id++;
    const key = Array.isArray(d) || d == null ? String(Array.isArray(d) ? d.length : 0) : `c${id}`;
    row = { id, date, endDate, text, ...(memo ? { memo } : {}), ...(category ? { category } : {}), done: false, createdAt: id, ...(token ? { campusToken: token } : {}) };
    return { patch: { [key]: row }, apply: (dd) => todoWithRow(dd, key, row), check: (dd) => !!findRecordKey(dd, id), result: null };
  }, env);
  if (plan.isError) return plan;
  if (plan.done) return textContent(plan.result);
  // 앱과 같은 경로로 노션 페이지 생성 → notionPageId 붙이기 (실패해도 일정은 이미 저장됨)
  let notion = "미설정(NOTION_TOKEN·NOTION_TODO_DSID 없음)";
  if (notionTodoConfigured(env)) {
    try {
      const r = await notionTodoCreate(env, { text: row.text, date: row.date, endDate: row.endDate || null, done: false });
      if (r.ok && r.notionPageId) { await attachTodoNotion(env, row.id, r.notionPageId); row.notionPageId = r.notionPageId; notion = "페이지 생성·연결"; }
      else notion = `실패: ${r.error || "알 수 없음"}`;
    } catch (e) { notion = `실패: ${e && e.message}`; }
  }
  return textContent({ 결과: "일정 추가", 일정: todoBrief(row), 노션: notion });
}

async function toolUpdateTodo(args, env) {
  const id = args.id;
  if (id === undefined || id === null || String(id).trim() === "") return errContent("id 가 필요합니다. get_business_section(section:\"_todos\")로 먼저 확인하세요.");
  const ch = {};
  if (args.done !== undefined) ch.done = !!args.done;
  if (args.text !== undefined) { const t = String(args.text).trim(); if (!t) return errContent("text 를 빈 값으로 바꿀 수 없습니다."); ch.text = t; }
  if (args.memo !== undefined) ch.memo = String(args.memo).slice(0, 4000);
  if (args.date !== undefined) { const dt = String(args.date).trim(); if (!isRealDate(dt)) return errContent(`date 가 잘못됐습니다: "${dt}"`); ch.date = dt; }
  if (!Object.keys(ch).length) return errContent("바꿀 필드(done·text·memo·date) 중 하나 이상을 넘겨 주세요.");
  let before = null, after = null;
  const plan = await safeSectionWrite("todos", (d) => {
    const f = findRecordKey(d, id);
    if (!f) return errContent(`일정에 id=${id} 인 건이 없습니다.`);
    before = f.record;
    const row = { ...f.record, ...ch };
    // 날짜만 옮겼는데 끝나는 날이 새 날짜보다 앞이 되면 한 날 일정으로
    if (ch.date && row.endDate && row.endDate < row.date) row.endDate = "";
    if (Object.keys(ch).every((k) => JSON.stringify(f.record[k] ?? (k === "memo" ? "" : undefined)) === JSON.stringify(row[k]))) { after = f.record; return { done: true }; }
    after = row;
    return { patch: { [f.key]: row }, apply: (dd) => todoWithRow(dd, f.key, row), check: (dd) => { const g = findRecordKey(dd, id); return !!g && Object.keys(ch).every((k) => JSON.stringify(g.record[k]) === JSON.stringify(row[k])); } };
  }, env);
  if (plan.isError) return plan;
  if (plan.done) return textContent({ 결과: "변경 없음 (이미 같은 값)", 일정: todoBrief(after || before) });
  // 앱과 같이 노션도 고친다 (완료·내용·날짜 — 메모는 노션 속성이 없어 앱처럼 보내지 않음)
  let notion = after.notionPageId ? "변경할 노션 속성 없음" : "연결된 페이지 없음";
  if (after.notionPageId) {
    const nb = {};
    if (ch.done !== undefined) nb.done = after.done;
    if (ch.text !== undefined) nb.text = after.text;
    if (ch.date !== undefined) { nb.date = after.date; nb.endDate = after.endDate || null; }
    if (Object.keys(nb).length) {
      try { const r = await notionTodoPatch(env, after.notionPageId, nb); notion = r.ok ? "노션도 수정" : `노션 수정 실패: ${r.error}`; }
      catch (e) { notion = `노션 수정 실패: ${e && e.message}`; }
    }
  }
  return textContent({ 결과: "일정 수정", 바꾼_필드: Object.keys(ch), 이전: todoBrief(before), 이후: todoBrief(after), 노션: notion });
}

// 정리용 삭제 (앱의 일정 삭제와 같음: 일정 지우고 연결된 노션 페이지는 보관)
async function toolDeleteTodo(args, env) {
  const id = args.id;
  if (id === undefined || id === null || String(id).trim() === "") return errContent("id 가 필요합니다.");
  let gone = null;
  const plan = await safeSectionWrite("todos", (d) => {
    const f = findRecordKey(d, id);
    if (!f) return { done: true };
    gone = f.record;
    const next = Array.isArray(d) ? d.filter((r) => !(r && String(r.id) === String(id))) : Object.fromEntries(Object.entries(d || {}).filter(([, r]) => !(r && String(r.id) === String(id))));
    return { replace: true, patch: {}, apply: () => next, check: (dd) => !findRecordKey(dd, id) };
  }, env);
  if (plan.isError) return plan;
  if (!gone) return textContent({ 결과: "이미 없음", id });
  let notion = "연결된 페이지 없음";
  if (gone.notionPageId) {
    try { const r = await notionTodoArchive(env, gone.notionPageId); notion = r.ok ? "노션 페이지 보관" : `노션 보관 실패: ${r.error}`; }
    catch (e) { notion = `노션 보관 실패: ${e && e.message}`; }
  }
  return textContent({ 결과: "일정 삭제", 일정: todoBrief(gone), 노션: notion });
}

async function toolMarkTaxPaid(args, env) {
  const id = args.id;
  if (id === undefined || id === null || String(id).trim() === "") {
    return errContent("id가 필요합니다. get_business_section(section:\"taxes\")로 대상 건의 id를 먼저 확인하세요.");
  }
  const paidDate = String(args.paidDate ?? "");
  if (paidDate !== "" && !isRealDate(paidDate)) {
    return errContent(
      `paidDate 가 잘못됐습니다: "${paidDate}". 실제로 존재하는 YYYY-MM-DD 날짜 또는 빈 문자열이어야 합니다.`);
  }

  const data = await fbGet("/frw/taxes", env.FIREBASE_DB_SECRET);
  const found = findRecordKey(data, id);
  if (!found) return errContent(`세무 탭에 id=${id} 인 건이 없습니다.`);

  const before = found.record.paidDate || "";
  if (before === paidDate) {
    return textContent({
      결과: "변경 없음",
      사유: paidDate === "" ? "이미 미납 상태입니다." : `이미 ${paidDate} 로 기록돼 있습니다.`,
      건: { id: found.record.id, 세목: found.record.taxType, 기간: found.record.period, 사업체: found.record.biz },
    });
  }

  // 다른 기기의 옛 복사본에 덮이지 않도록 rev 를 올리는 경로로 쓴다
  await safeSectionWrite("taxes", (d) => {
    const f = findRecordKey(d, id);
    if (!f) return errContent(`세무 탭에 id=${id} 인 건이 없습니다.`);
    if ((f.record.paidDate || "") === paidDate) return { done: true };
    const row = { ...f.record, paidDate };
    const setRow = (dd) => { if (Array.isArray(dd)) { const a = [...dd]; a[Number(f.key)] = row; return a; } return { ...dd, [f.key]: row }; };
    return { patch: { [f.key]: row }, apply: setRow, check: (dd) => { const g = findRecordKey(dd, id); return !!g && (g.record.paidDate || "") === paidDate; } };
  }, env);

  return textContent({
    결과: paidDate === "" ? "납부 기록 해제" : "납부일 기록 완료",
    건: {
      id: found.record.id,
      세목: found.record.taxType,
      기간: found.record.period,
      사업체: found.record.biz,
      금액: found.record.amount,
      기한: found.record.dueDate,
    },
    이전_납부일: before || "(없음)",
    변경_납부일: paidDate || "(없음)",
  });
}

// ── 단가표·세무·회의록 쓰기 (save_price_item · save_tax · save_meeting) ──
// 넣기·고치기만 한다(지우기는 앱 화면에서 사람이). 넘긴 칸만 바꾸고, 바뀐 칸의 이전·이후 값을 돌려준다.
// 모두 safeSectionWrite(데이터 PATCH + _sigs → _revs +1 → 다시 읽어 확인)로 쓴다.
// 장부·입금·미수금(MONEY_SECTIONS)은 여기서 건드리지 않는다.
const PRICE_KINDS = {
  material: { section: "materials", label: "원단 단가표", unit: "yard" },
  labor: { section: "laborItems", label: "공임 단가표", unit: "벌" },
};
const MCP_TAX_BIZ = ["나정엔터프라이즈", "주식회사 엔제이세이프티", "엔제이"];   // index.html TAX_BIZ 와 같아야 한다
const MCP_TAX_TYPES = ["부가가치세", "원천세", "법인세", "종합소득세", "지방소득세", "4대보험", "기타"];   // index.html TAX_TYPES
const MCP_MEETING_TYPES = ["긴급회의", "프로젝트 회의", "브레인스토밍", "전략회의"];   // index.html MEETING_TYPES

// 섹션(배열 또는 객체)을 [키, 레코드] 목록으로
function secList(d) {
  return (Array.isArray(d) ? d.map((r, i) => [String(i), r]) : Object.entries(d || {}))
    .filter(([k, r]) => r && typeof r === "object" && k !== "gone");
}
// 앱의 uid() 처럼 지금 시각 기반 숫자 id — 겹치면 1씩 올린다
function secNewId(d) {
  const ids = new Set(secList(d).map(([, r]) => String(r.id)));
  let id = Date.now();
  while (ids.has(String(id))) id++;
  return id;
}
// 새 레코드를 넣을 자리: 배열이면 끝 번호, 객체면 새 키
function secNewKey(d) {
  return Array.isArray(d) || d == null ? String(Array.isArray(d) ? d.length : 0) : `c${Date.now()}`;
}
function secPut(d, key, row) {
  if (Array.isArray(d) || d == null) { const x = [...(d || [])]; x[Number(key)] = row; return x; }
  return { ...d, [key]: row };
}
// 비교용: 빈 값(undefined·null·""·[])은 모두 같게 본다 (Firebase 가 빈 배열을 지우므로)
function secCanon(v) {
  if (v == null || v === "" || (Array.isArray(v) && v.length === 0)) return "";
  return typeof v === "object" ? JSON.stringify(v) : String(v);
}
function secShow(v) {
  if (v == null || v === "" || (Array.isArray(v) && v.length === 0)) return "(없음)";
  if (typeof v === "string") return v.length > 400 ? v.slice(0, 400) + "…" : v;
  if (typeof v === "object") { const s = JSON.stringify(v); return s.length > 400 ? s.slice(0, 400) + "…" : v; }
  return v;
}
function secChanges(rec, set, labels) {
  const out = [];
  for (const [k, v] of Object.entries(set)) {
    if (secCanon(rec[k]) !== secCanon(v)) out.push({ 칸: labels[k] || k, 이전: secShow(rec[k]), 이후: secShow(v) });
  }
  return out;
}
const secName = (s) => String(s ?? "").replace(/\s+/g, "").toLowerCase();
// id → 이름 정확히(띄어쓰기 무시) → 이름 일부가 딱 하나일 때. 애매하면 고르지 않고 후보를 돌려준다.
function findOne(d, { id, name }, label, brief) {
  const rows = secList(d);
  if (id !== undefined && id !== null && String(id).trim() !== "") {
    const want = String(id).trim();
    const hit = rows.find(([, r]) => String(r.id) === want);
    return hit ? { key: hit[0], record: hit[1] } : { error: `${label}에 id=${want} 인 품목이 없습니다.` };
  }
  const want = secName(name);
  if (!want) return { error: "고칠 품목의 id 나 name 이 필요합니다." };
  const pick = (list, how) => {
    if (list.length === 1) return { key: list[0][0], record: list[0][1] };
    return { error: `${label}에서 「${name}」(${how})에 걸리는 품목이 ${list.length}개라 고르지 않았습니다. 아래 후보의 id 나 정확한 이름으로 다시 요청하세요.`, 후보: list.slice(0, 30).map(([, r]) => brief(r)) };
  };
  const exact = rows.filter(([, r]) => secName(r.name) === want);
  if (exact.length) return pick(exact, "이름 일치");
  const part = rows.filter(([, r]) => secName(r.name).includes(want));
  if (part.length) return pick(part, "이름 일부");
  return { error: `${label}에 「${name}」 품목이 없습니다. 새로 넣으려면 add:true 로 요청하세요.` };
}
// "17,000" · "17000원" · 17000 → 17000. 숫자가 아니면 NaN
function parseNum(v) {
  if (typeof v === "number") return Number.isFinite(v) ? v : NaN;
  const s = String(v ?? "").replace(/[,\s]/g, "").replace(/원$/, "");
  return /^-?\d+(\.\d+)?$/.test(s) ? Number(s) : NaN;
}
function secToken(a) { return a.token != null && String(a.token).trim() !== "" ? String(a.token).trim().slice(0, 64) : ""; }
function secErr(e) { return e.후보 ? errContent(`${e.error}\n후보: ${JSON.stringify(e.후보)}`) : errContent(e.error); }

const PRICE_LABELS = { name: "이름", price: "단가", unit: "단위", safeStock: "안전재고", currentStock: "현재고", memo: "메모" };
function priceBrief(r, isMat) {
  const o = { id: r.id, 이름: r.name, 단가: r.price, 단위: r.unit };
  if (isMat) { o.안전재고 = r.safeStock ?? ""; o.현재고 = r.currentStock ?? ""; }
  if (r.memo) o.메모 = r.memo;
  return o;
}

async function toolSavePriceItem(a, env) {
  const cfg = PRICE_KINDS[a.kind];
  if (!cfg) return errContent('kind 는 "material"(원단 단가표) 또는 "labor"(공임 단가표)여야 합니다.');
  const isMat = a.kind === "material";
  if (!isMat && (a.safeStock !== undefined || a.currentStock !== undefined)) {
    return errContent("안전재고·현재고는 원단 단가표에만 있는 칸입니다. 공임 단가표에는 넣을 수 없습니다.");
  }
  // 넘긴 칸을 먼저 모두 검사한다 — 하나라도 틀리면 아무것도 쓰지 않는다
  const set = {};
  if (a.newName !== undefined) {
    const n = String(a.newName ?? "").trim();
    if (!n) return errContent("newName(새 이름)이 비었습니다.");
    set.name = n.slice(0, 100);
  }
  if (a.price !== undefined) {
    if (a.price === null || String(a.price).trim() === "") return errContent("단가는 비울 수 없습니다.");
    const n = parseNum(a.price);
    if (!(n > 0)) return errContent(`단가가 잘못됐습니다: "${a.price}". 0보다 큰 숫자여야 합니다.`);
    set.price = n;
  }
  if (a.unit !== undefined) {
    const u = String(a.unit ?? "").trim();
    if (!u) return errContent("단위(unit)가 비었습니다.");
    set.unit = u.slice(0, 20);
  }
  for (const f of ["safeStock", "currentStock"]) {
    if (a[f] === undefined) continue;
    if (a[f] === null || String(a[f]).trim() === "") { set[f] = ""; continue; }
    const n = parseNum(a[f]);
    if (!(n >= 0)) return errContent(`${PRICE_LABELS[f]}가 잘못됐습니다: "${a[f]}". 0 이상의 숫자 또는 빈 문자열이어야 합니다.`);
    set[f] = n;
  }
  if (a.memo !== undefined) set.memo = String(a.memo ?? "").slice(0, 1000);
  const token = secToken(a);
  const brief = (r) => priceBrief(r, isMat);

  if (a.add === true) {
    const name = String(a.name ?? "").trim().slice(0, 100);
    if (!name) return errContent("새 품목에는 name(이름)이 필요합니다.");
    if (set.name) return errContent("새 품목의 이름은 name 으로만 주세요 (newName 은 고칠 때 씁니다).");
    if (set.price === undefined) return errContent("새 품목에는 단가(price)가 필요합니다.");
    const tok = token || `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const plan = await safeSectionWrite(cfg.section, (d) => {
      const mine = secList(d).find(([, r]) => r.campusToken === tok);
      if (mine) return { done: true, result: { 결과: "이미 반영됨 (같은 token 의 요청)", 단가표: cfg.label, 품목: brief(mine[1]) } };
      const same = secList(d).find(([, r]) => secName(r.name) === secName(name));
      if (same) return errContent(`${cfg.label}에 「${same[1].name}」(id=${same[1].id})이(가) 이미 있어 새로 넣지 않았습니다. 고치려면 add 없이 id 로 요청하세요.`);
      const key = secNewKey(d);
      // 앱의 addMaterial / addLabor 와 같은 모양
      const row = isMat
        ? { id: secNewId(d), name, price: set.price, unit: set.unit || cfg.unit, safeStock: set.safeStock ?? "", currentStock: set.currentStock ?? "", memo: set.memo || "", sheet: "", campusToken: tok }
        : { id: secNewId(d), name, price: set.price, unit: set.unit || cfg.unit, memo: set.memo || "", sheet: "", campusToken: tok };
      return {
        patch: { [key]: row }, apply: (dd) => secPut(dd, key, row),
        check: (dd) => secList(dd).some(([, r]) => r.campusToken === tok),
        result: { 결과: "새 품목 추가", 단가표: cfg.label, 품목: brief(row) },
      };
    }, env);
    return plan.isError ? plan : textContent(plan.result);
  }

  if (!Object.keys(set).length) return errContent("바꿀 칸이 없습니다. price·unit·memo·newName" + (isMat ? "·safeStock·currentStock" : "") + " 중 하나 이상을 주세요.");
  const plan = await safeSectionWrite(cfg.section, (d) => {
    const f = findOne(d, a, cfg.label, brief);
    if (f.error) return secErr(f);
    if (set.name) {
      const clash = secList(d).find(([k, r]) => k !== f.key && secName(r.name) === secName(set.name));
      if (clash) return errContent(`${cfg.label}에 「${clash[1].name}」(id=${clash[1].id})이(가) 이미 있어 그 이름으로 바꾸지 않았습니다.`);
    }
    const changes = secChanges(f.record, set, PRICE_LABELS);
    if (!changes.length) return { done: true, result: { 결과: "변경 없음", 사유: "넘긴 값이 지금 값과 같습니다.", 단가표: cfg.label, 품목: brief(f.record) } };
    const row = { ...f.record, ...set };
    const want = String(f.record.id);
    return {
      patch: { [f.key]: row }, apply: (dd) => secPut(dd, f.key, row),
      check: (dd) => { const g = secList(dd).find(([, r]) => String(r.id) === want); return !!g && Object.keys(set).every((k) => secCanon(g[1][k]) === secCanon(set[k])); },
      result: { 결과: "수정", 단가표: cfg.label, 품목: brief(row), 바뀐_칸: changes },
    };
  }, env);
  return plan.isError ? plan : textContent(plan.result);
}

// ── 단가 계산기 제품 쓰기 (save_product) ──
// 제품 1개의 요척서 1개를 고친다: 원단·공임 줄(넣기·수량 바꾸기·빼기), 관리비율, 마진율, 등급 수동 단가, 시장 소비자가,
// 제품 이름·분류·메모, 납품가 요척서 지정. 새 제품(add)·새 요척서(newSpec, 지금 요척서를 복사)도 만든다.
// 제품·요척서 지우기는 하지 않는다(앱 화면에서 사람이). 장부·입금·미수금은 건드리지 않는다.
// 마진율은 앱 화면과 같은 「납품가 대비 %」로 받고, 저장은 앱처럼 「원가 대비(마크업)」로 바꿔 넣는다(index.html markupFromSellRate).
// 어느 요척서를 고칠지 애매하면(요척서 여러 개 + 납품가 미지정 + spec 안 줌) 고치지 않고 후보를 돌려준다.
const PROD_GRADES = ["A", "B", "C", "D"];
const PROD_MARGINS = { A: 50, B: 40, C: 30, D: 20 };
const prodSellRate = (m) => { const v = Number(m) || 0; return v <= -100 ? 0 : (100 * v) / (100 + v); };   // index.html sellRateFromMarkup
const prodMarkup = (s) => { const v = Math.min(99, Math.max(0, Number(s) || 0)); return (100 * v) / (100 - v); };   // index.html markupFromSellRate
const round1 = (n) => Math.round((Number(n) || 0) * 10) / 10;
// 비교용 — Firebase 가 지우는 빈 값(null·빈 배열·빈 객체)을 빼고 열쇠 순서를 맞춘다
function prodCanon(v) {
  const walk = (x) => {
    if (Array.isArray(x)) { const a = x.map(walk); while (a.length && a[a.length - 1] == null) a.pop(); return a.length ? a : null; }
    if (x && typeof x === "object") { const o = {}; for (const k of Object.keys(x).sort()) { const n = walk(x[k]); if (n != null) o[k] = n; } return Object.keys(o).length ? o : null; }
    return x === undefined ? null : x;
  };
  return JSON.stringify(walk(v));
}
function prodBrief(p) {
  return { id: p.id, 이름: p.name, 분류: p.category || "", 요척서: (Array.isArray(p.specs) ? p.specs : []).map((s) => s.name), 납품가요척서: ((p.specs || []).find((s) => String(s.id) === String(p.deliverySpecId)) || {}).name || "(미지정)" };
}
function prodPickSpec(p, a) {
  const specs = Array.isArray(p.specs) ? p.specs.filter(Boolean) : [];
  if (!specs.length) return { error: `「${p.name}」은(는) 요척서가 없는 옛 모양이라 고칠 수 없습니다. 앱 단가 계산기에서 이 제품을 한 번 연 뒤 다시 요청하세요.` };
  const names = specs.map((s) => ({ id: s.id, 이름: s.name }));
  if (a.specId != null && String(a.specId).trim() !== "") {
    const s = specs.find((x) => String(x.id) === String(a.specId).trim());
    return s ? { spec: s, how: "specId 지정" } : { error: `「${p.name}」에 id=${a.specId} 요척서가 없습니다.`, 후보: names };
  }
  if (a.spec != null && String(a.spec).trim() !== "") {
    const want = secName(a.spec);
    const exact = specs.filter((s) => secName(s.name) === want);
    const list = exact.length ? exact : specs.filter((s) => secName(s.name).includes(want));
    if (list.length === 1) return { spec: list[0], how: "spec 이름 지정" };
    return { error: list.length ? `「${p.name}」에서 요척서 「${a.spec}」에 걸리는 것이 ${list.length}개입니다. 정확한 이름이나 specId 로 다시 요청하세요.` : `「${p.name}」에 요척서 「${a.spec}」이(가) 없습니다.`, 후보: names };
  }
  if (p.deliverySpecId != null) { const d = specs.find((s) => String(s.id) === String(p.deliverySpecId)); if (d) return { spec: d, how: "납품가 요척서" }; }
  if (specs.length === 1) return { spec: specs[0], how: "하나뿐인 요척서" };
  return { error: `「${p.name}」은(는) 요척서가 ${specs.length}개이고 납품가 요척서가 지정되지 않아 어느 것을 고칠지 정할 수 없습니다. spec(요척서 이름)으로 골라 주세요.`, 후보: names };
}
// 단가표(원단·공임)에서 이름 또는 id 로 하나 찾기 — 애매하면 후보
function prodFindItem(list, ref, label) {
  const rows = (list || []).filter((r) => r && typeof r === "object");
  const s = String(ref ?? "").trim();
  if (!s) return { error: `${label} 이름이 비었습니다.` };
  const byId = rows.find((r) => String(r.id) === s);
  if (byId) return { item: byId };
  const want = secName(s);
  const exact = rows.filter((r) => secName(r.name) === want);
  const list2 = exact.length ? exact : rows.filter((r) => secName(r.name).includes(want));
  if (list2.length === 1) return { item: list2[0] };
  const cand = (list2.length ? list2 : rows).slice(0, 30).map((r) => ({ id: r.id, 이름: r.name, 단가: r.price, 단위: r.unit }));
  return { error: list2.length ? `${label}에서 「${s}」에 걸리는 품목이 ${list2.length}개라 고르지 않았습니다. 정확한 이름이나 id 로 다시 요청하세요.` : `${label}에 「${s}」이(가) 없습니다. 단가표에 먼저 넣거나(save_price_item) 직접 입력(customName+price)으로 넣으세요.`, 후보: cand };
}
function prodQty(v, label) {
  const n = parseNum(v);
  return n > 0 ? { n } : { error: `${label} 수량이 잘못됐습니다: "${v}". 0보다 큰 숫자여야 합니다.` };
}
function prodRowId(p, used) {
  let id = Date.now();
  const taken = used || new Set();
  for (const s of p.specs || []) { taken.add(String(s.id)); for (const r of [...(s.fabrics || []), ...(s.extras || [])]) if (r) taken.add(String(r.id)); }
  while (taken.has(String(id))) id++;
  taken.add(String(id));
  return id;
}
const fabEmpty = (f) => f && (f.matId === "" || f.matId == null) && !String(f.customName || "").trim() && !(parseFloat(f.price) > 0) && !(parseFloat(f.qty) > 0);
const extEmpty = (e) => e && (e.laborId === "" || e.laborId == null) && !String(e.customName || "").trim() && !(parseFloat(e.price) > 0);

// 요척서 한 개에 원단·공임 줄 바꾸기를 적용한다. 틀린 것이 하나라도 있으면 { error }
function prodApplyRows(p, spec, a, mats, labor, log) {
  const used = new Set();
  const doList = (items, kind) => {
    const isFab = kind === "fabric";
    const L = isFab ? "원단" : "공임";
    const key = isFab ? "fabrics" : "extras", idKey = isFab ? "matId" : "laborId", refKey = isFab ? "material" : "labor";
    let rows = Array.isArray(spec[key]) ? spec[key].filter(Boolean).map((r) => ({ ...r })) : [];
    for (const it0 of items) {
      const it = it0 && typeof it0 === "object" ? it0 : {};
      const ref = it[refKey];
      const custom = String(it.customName ?? "").trim();
      if (ref != null && String(ref).trim() !== "") {
        const f = prodFindItem(isFab ? mats : labor, ref, isFab ? "원단 단가표" : "공임 단가표");
        if (f.error) return f;
        const m = f.item;
        const hits = rows.filter((r) => String(r[idKey]) === String(m.id));
        if (hits.length > 1) return { error: `요척서 「${spec.name}」에 ${L} 「${m.name}」 줄이 ${hits.length}개라 어느 줄인지 정할 수 없습니다. 앱 화면에서 고쳐 주세요.` };
        const row = hits[0];
        if (it.remove === true) {
          if (!row) return { error: `요척서 「${spec.name}」에 ${L} 「${m.name}」 줄이 없어 뺄 수 없습니다.` };
          rows = rows.filter((r) => r !== row);
          log.push(`${L} 빼기: ${m.name} (수량 ${row.qty || "-"})`);
          continue;
        }
        if (it.price !== undefined) return { error: `${L} 「${m.name}」은(는) 단가표 품목이라 단가는 단가표에서 고칩니다(save_price_item). 여기서는 수량(qty)만 바꿉니다.` };
        if (it.qty === undefined) { if (row) continue; if (!isFab) { /* 공임은 수량 1 기본 */ } else return { error: `원단 「${m.name}」을(를) 새로 넣으려면 qty(요척 수량)가 필요합니다.` }; }
        const q = it.qty === undefined ? { n: 1 } : prodQty(it.qty, `${L} 「${m.name}」`);
        if (q.error) return q;
        if (row) {
          if (parseFloat(row.qty) !== q.n) { log.push(`${L} 수량: ${m.name} ${row.qty || "(없음)"} → ${q.n}`); row.qty = String(q.n); }
        } else {
          const blank = rows.find((r) => (isFab ? fabEmpty(r) : extEmpty(r)));
          const nr = isFab ? { id: blank ? blank.id : prodRowId(p, used), matId: m.id, qty: String(q.n) } : { id: blank ? blank.id : prodRowId(p, used), laborId: m.id, customName: "", price: "", qty: String(q.n) };
          if (blank) rows[rows.indexOf(blank)] = nr; else rows.push(nr);
          log.push(`${L} 넣기: ${m.name} 수량 ${q.n} (단가표 단가 ${m.price}원)`);
        }
        continue;
      }
      if (custom) {
        const hits = rows.filter((r) => (r[idKey] === "" || r[idKey] == null) && secName(r.customName) === secName(custom));
        if (hits.length > 1) return { error: `요척서 「${spec.name}」에 직접 입력 ${L} 「${custom}」 줄이 ${hits.length}개라 어느 줄인지 정할 수 없습니다.` };
        const row = hits[0];
        if (it.remove === true) {
          if (!row) return { error: `요척서 「${spec.name}」에 직접 입력 ${L} 「${custom}」 줄이 없어 뺄 수 없습니다.` };
          rows = rows.filter((r) => r !== row);
          log.push(`${L} 빼기: ${custom} (직접 입력)`);
          continue;
        }
        let price;
        if (it.price !== undefined) { price = parseNum(it.price); if (!(price > 0)) return { error: `${L} 「${custom}」 단가가 잘못됐습니다: "${it.price}". 0보다 큰 숫자여야 합니다.` }; }
        let q;
        if (it.qty !== undefined) { q = prodQty(it.qty, `${L} 「${custom}」`); if (q.error) return q; }
        if (row) {
          if (price !== undefined && parseFloat(row.price) !== price) { log.push(`${L} 단가: ${custom} ${row.price || "(없음)"} → ${price}`); row.price = String(price); }
          if (q && parseFloat(row.qty) !== q.n) { log.push(`${L} 수량: ${custom} ${row.qty || "(없음)"} → ${q.n}`); row.qty = String(q.n); }
          if (isFab && it.unit !== undefined && String(it.unit).trim() && row.unit !== String(it.unit).trim()) { log.push(`${L} 단위: ${custom} ${row.unit || "yard"} → ${String(it.unit).trim()}`); row.unit = String(it.unit).trim().slice(0, 20); }
        } else {
          if (price === undefined) return { error: `직접 입력 ${L} 「${custom}」을(를) 새로 넣으려면 price(단가)가 필요합니다.` };
          if (isFab && !q) return { error: `직접 입력 원단 「${custom}」을(를) 새로 넣으려면 qty(요척 수량)가 필요합니다.` };
          const n = q ? q.n : 1;
          const blank = rows.find((r) => (isFab ? fabEmpty(r) : extEmpty(r)));
          const id = blank ? blank.id : prodRowId(p, used);
          const nr = isFab ? { id, matId: "", customName: custom.slice(0, 100), price: String(price), qty: String(n), unit: String(it.unit || "yard").trim().slice(0, 20) } : { id, laborId: "", customName: custom.slice(0, 100), price: String(price), qty: String(n) };
          if (blank) rows[rows.indexOf(blank)] = nr; else rows.push(nr);
          log.push(`${L} 넣기: ${custom} (직접 입력) 단가 ${price} · 수량 ${n}`);
        }
        continue;
      }
      return { error: `${L} 줄에는 ${refKey}(단가표 품목 이름 또는 id) 또는 customName(직접 입력 이름)이 필요합니다.` };
    }
    spec[key] = rows;
    return null;
  };
  if (a.fabrics !== undefined) { if (!Array.isArray(a.fabrics)) return { error: "fabrics 는 목록이어야 합니다." }; const e = doList(a.fabrics, "fabric"); if (e) return e; }
  if (a.extras !== undefined) { if (!Array.isArray(a.extras)) return { error: "extras 는 목록이어야 합니다." }; const e = doList(a.extras, "extra"); if (e) return e; }
  return null;
}
// 요척서 칸(관리비율·마진율·수동 단가·시장 소비자가·이름) 바꾸기
function prodApplySpecFields(p, spec, a, log) {
  const grades = Array.isArray(spec.grades) && spec.grades.length ? spec.grades : PROD_GRADES;
  const gradeOf = (g0) => { const g = String(g0).trim().toUpperCase().replace(/급$/, ""); return grades.includes(g) ? g : null; };
  if (a.specNewName !== undefined) {
    const n = String(a.specNewName ?? "").trim().slice(0, 60);
    if (!n) return { error: "specNewName(요척서 새 이름)이 비었습니다." };
    if ((p.specs || []).some((s) => s !== spec && secName(s.name) === secName(n))) return { error: `「${p.name}」에 요척서 「${n}」이(가) 이미 있습니다.` };
    if (spec.name !== n) { log.push(`요척서 이름: ${spec.name} → ${n}`); spec.name = n; }
  }
  if (a.adminRate !== undefined) {
    const n = parseNum(String(a.adminRate).replace(/%$/, ""));
    if (!(n >= 0 && n <= 100)) return { error: `관리비율이 잘못됐습니다: "${a.adminRate}". 0~100 사이 숫자(%)여야 합니다.` };
    if (Number(spec.adminRate ?? 10) !== n) { log.push(`일반관리비율: ${spec.adminRate ?? 10}% → ${n}%`); spec.adminRate = n; }
  }
  if (a.margins !== undefined) {
    if (!a.margins || typeof a.margins !== "object" || Array.isArray(a.margins)) return { error: 'margins 는 {"A": 35, "B": 30} 모양이어야 합니다 (화면과 같은 납품가 대비 %).' };
    const next = { ...(spec.margins || {}) };
    for (const [g0, v] of Object.entries(a.margins)) {
      const g = gradeOf(g0);
      if (!g) return { error: `요척서 「${spec.name}」에 「${g0}」 등급이 없습니다. 있는 등급: ${grades.join(", ")}` };
      const s = parseNum(String(v).replace(/%$/, ""));
      if (!(s >= 0 && s < 100)) return { error: `${g}등급 마진율이 잘못됐습니다: "${v}". 0 이상 100 미만(납품가 대비 %)이어야 합니다.` };
      const cur = next[g] ?? PROD_MARGINS[g] ?? 30;
      if (Math.abs(prodSellRate(cur) - s) > 0.05) { next[g] = prodMarkup(s); log.push(`${g}등급 마진율(납품가 대비): ${round1(prodSellRate(cur))}% → ${s}%`); }
    }
    spec.margins = next;
  }
  if (a.prices !== undefined) {
    if (!a.prices || typeof a.prices !== "object" || Array.isArray(a.prices)) return { error: 'prices 는 {"A": 52000, "B": ""} 모양이어야 합니다 ("" 이면 수동 단가를 지우고 마진율 계산으로).' };
    const next = { ...(spec.priceOverrides || {}) };
    for (const [g0, v] of Object.entries(a.prices)) {
      const g = gradeOf(g0);
      if (!g) return { error: `요척서 「${spec.name}」에 「${g0}」 등급이 없습니다. 있는 등급: ${grades.join(", ")}` };
      let val = "";
      if (!(v === null || String(v).trim() === "")) { const n = parseNum(v); if (!(n > 0)) return { error: `${g}등급 단가가 잘못됐습니다: "${v}". 0보다 큰 숫자 또는 ""(지우기)여야 합니다.` }; val = n; }
      if (secCanon(next[g]) !== secCanon(val)) { log.push(`${g}등급 수동 단가: ${secShow(next[g])} → ${val === "" ? "(지움 — 마진율 계산)" : val}`); next[g] = val; }
    }
    spec.priceOverrides = next;
  }
  if (a.marketPrice !== undefined) {
    let val = "";
    if (!(a.marketPrice === null || String(a.marketPrice).trim() === "")) { const n = parseNum(a.marketPrice); if (!(n > 0)) return { error: `시장 소비자가가 잘못됐습니다: "${a.marketPrice}".` }; val = n; }
    const cur = spec.marketPrice !== undefined ? spec.marketPrice : p.marketPrice;
    if (secCanon(cur) !== secCanon(val)) { log.push(`시장 소비자가: ${secShow(cur)} → ${val === "" ? "(지움)" : val}`); spec.marketPrice = val; }
  }
  return null;
}
function prodPriceView(p, spec, mats, labor) {
  const c = computeProduct(p, mats, labor, spec);
  const g = {}; for (const k of c.gradeList) g[k] = Math.round(c.grades[k] || 0);
  return { 원가: Math.round(c.base), 관리비포함원가: Math.round(c.beforeMargin), 등급단가: g };
}

async function toolSaveProduct(a, env) {
  const S = env.FIREBASE_DB_SECRET;
  const [m0, l0] = await Promise.all([fbGet("/frw/materials", S), fbGet("/frw/laborItems", S)]);
  const mats = secList(m0).map(([, r]) => r), labor = secList(l0).map(([, r]) => r);
  const token = secToken(a) || `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  if (a.add === true && a.id != null && String(a.id).trim() !== "") return errContent("새 제품(add:true)에는 id 를 주지 않습니다. name 으로 이름을 주세요.");
  const plan = await safeSectionWrite("products", (d) => {
    const log = [];
    let key, p, how, isNew = false;
    if (a.add === true) {
      const name = String(a.name ?? "").trim().slice(0, 100);
      if (!name) return errContent("새 제품에는 name(제품 이름)이 필요합니다.");
      const mine = secList(d).find(([, r]) => r.campusToken === token);
      if (mine) return { done: true, result: { 결과: "이미 반영됨 (같은 token 의 요청)", 제품: prodBrief(mine[1]) } };
      const same = secList(d).find(([, r]) => secName(r.name) === secName(name));
      if (same) return errContent(`단가 계산기에 「${same[1].name}」(id=${same[1].id})이(가) 이미 있어 새로 만들지 않았습니다. 고치려면 add 없이 이 이름이나 id 로 요청하세요.`);
      const id = secNewId(d), sid = id + 1;
      const specName = String(a.newSpec ?? "").trim().slice(0, 60) || "요척서 1";
      // 앱의 newProduct / newSpec 과 같은 모양
      p = { id, name, specs: [{ id: sid, name: specName, fabrics: [{ id: sid + 1, matId: "", qty: "" }], extras: [{ id: sid + 2, laborId: "", customName: "", price: "", qty: "1" }], grades: [...PROD_GRADES], margins: { ...PROD_MARGINS }, priceOverrides: { A: "", B: "", C: "", D: "" }, selectedGrade: "A", adminRate: 10, marketPrice: "", createdAt: Date.now() }], activeSpecId: sid, include: true, marketPrice: "", campusToken: token };
      if (a.category !== undefined) p.category = String(a.category ?? "").trim().slice(0, 40);
      if (a.memo !== undefined) p.memo = String(a.memo ?? "").slice(0, 2000);
      key = secNewKey(d); isNew = true; how = "새 제품";
      log.push(`새 제품: ${name} (요척서 「${specName}」)`);
    } else {
      const f = findOne(d, a, "단가 계산기", prodBrief);
      if (f.error) return secErr(f.error.includes("add:true") ? { ...f, error: f.error.replace("품목이 없습니다", "제품이 없습니다") } : f);
      key = f.key; p = JSON.parse(JSON.stringify(f.record));
    }
    const before = JSON.parse(JSON.stringify(p));
    // 제품 칸
    if (!isNew) {
      if (a.newName !== undefined) {
        const n = String(a.newName ?? "").trim().slice(0, 100);
        if (!n) return errContent("newName(제품 새 이름)이 비었습니다.");
        const clash = secList(d).find(([k, r]) => k !== key && secName(r.name) === secName(n));
        if (clash) return errContent(`단가 계산기에 「${clash[1].name}」(id=${clash[1].id})이(가) 이미 있어 그 이름으로 바꾸지 않았습니다.`);
        if (p.name !== n) { log.push(`제품 이름: ${p.name} → ${n}`); p.name = n; }
      }
      if (a.category !== undefined) { const c = String(a.category ?? "").trim().slice(0, 40); if ((p.category || "") !== c) { log.push(`분류: ${p.category || "(미분류)"} → ${c || "(미분류)"}`); p.category = c; } }
      if (a.memo !== undefined) { const m = String(a.memo ?? "").slice(0, 2000); if ((p.memo || "") !== m) { log.push(`제품 메모: ${secShow(p.memo)} → ${secShow(m)}`); p.memo = m; } }
    }
    // 고칠 요척서
    let spec;
    if (isNew) { spec = p.specs[0]; }
    else {
      const ps = prodPickSpec(p, a);
      if (ps.error) return secErr(ps);
      spec = ps.spec; how = ps.how;
      if (a.newSpec !== undefined) {
        const n = String(a.newSpec ?? "").trim().slice(0, 60);
        if (!n) return errContent("newSpec(새 요척서 이름)이 비었습니다.");
        const mine = p.specs.find((s) => s && s.campusToken === token);
        if (mine) spec = mine;
        else {
          if (p.specs.some((s) => s && secName(s.name) === secName(n))) return errContent(`「${p.name}」에 요척서 「${n}」이(가) 이미 있습니다. 그 요척서를 고치려면 spec 으로 이름을 주세요.`);
          const copy = JSON.parse(JSON.stringify(spec));
          const used = new Set();
          copy.id = prodRowId(p, used); copy.name = n; copy.createdAt = Date.now(); copy.campusToken = token;
          copy.fabrics = (copy.fabrics || []).filter(Boolean).map((r) => ({ ...r, id: prodRowId(p, used) }));
          copy.extras = (copy.extras || []).filter(Boolean).map((r) => ({ ...r, id: prodRowId(p, used) }));
          p.specs = [...p.specs, copy];
          log.push(`새 요척서: 「${n}」 (「${spec.name}」 복사)`);
          spec = copy; how = `새 요척서 (「${before.specs.find((s) => String(s.id) === String(ps.spec.id)).name}」 복사)`;
        }
      }
    }
    const beforeSpec = before.specs ? before.specs.find((s) => String(s.id) === String(spec.id)) : null;
    let e = prodApplyRows(p, spec, a, mats, labor, log); if (e) return secErr(e);
    e = prodApplySpecFields(p, spec, a, log); if (e) return secErr(e);
    if (a.setDelivery === true && String(p.deliverySpecId) !== String(spec.id)) {
      const old = (p.specs.find((s) => String(s.id) === String(p.deliverySpecId)) || {}).name;
      log.push(`납품가 요척서: ${old || "(미지정)"} → ${spec.name}`); p.deliverySpecId = spec.id;
    }
    const view = { 제품: prodBrief(p), 고친_요척서: spec.name, 고른_기준: how };
    if (!log.length) return { done: true, result: { 결과: "변경 없음", 사유: "넘긴 값이 지금 값과 같거나 바꿀 칸이 없습니다.", ...view, 단가: prodPriceView(p, spec, mats, labor) } };
    const want = String(p.id), canon = prodCanon(p), row = p;
    return {
      // replace: 제품 묶음이 비어 있을 때도 목록(배열) 모양을 지키도록 secPut 으로 통째 만든다 (fbApplyPatch 는 빈 값에서 객체를 만든다)
      replace: true, patch: { [key]: row }, apply: (dd) => secPut(dd, key, row),
      check: (dd) => { const g = secList(dd).find(([, r]) => String(r.id) === want); return !!g && prodCanon(g[1]) === canon; },
      result: { 결과: isNew ? "새 제품 추가" : "수정", ...view, 바뀐_것: log, 단가_이전: beforeSpec ? prodPriceView(before, beforeSpec, mats, labor) : null, 단가_이후: prodPriceView(p, spec, mats, labor), 안내: "앱 단가 계산기에 곧 반영됩니다(다른 기기는 새로 고침 없이 따라옵니다). 마진율은 화면과 같은 납품가 대비 % 입니다." },
    };
  }, env);
  return plan.isError ? plan : textContent(plan.result);
}

const TAX_LABELS = { biz: "사업체", taxType: "세목", period: "귀속", amount: "금액", dueDate: "납부기한", memo: "메모" };
function taxBrief(r) {
  return { id: r.id, 사업체: r.biz, 세목: r.taxType, 귀속: r.period || "", 금액: r.amount, 납부기한: r.dueDate, 납부일: r.paidDate || "(미납)", ...(r.memo ? { 메모: r.memo } : {}) };
}
const taxDupKey = (r) => [r.biz, r.taxType, r.period, r.dueDate].map((x) => String(x ?? "").trim()).join("|");

async function toolSaveTax(a, env) {
  if (a.paidDate !== undefined) return errContent("납부일은 이 도구로 바꾸지 않습니다. 납부 기록은 mark_tax_paid 를 쓰세요.");
  const set = {};
  if (a.biz !== undefined) {
    const b = String(a.biz ?? "").trim();
    if (!b) return errContent("사업체(biz)가 비었습니다.");
    set.biz = b.slice(0, 60);
  }
  if (a.taxType !== undefined) {
    const t = String(a.taxType ?? "").trim();
    if (!MCP_TAX_TYPES.includes(t)) return errContent(`세목이 잘못됐습니다: "${t}". ${MCP_TAX_TYPES.join("·")} 중 하나여야 합니다.`);
    set.taxType = t;
  }
  if (a.period !== undefined) set.period = String(a.period ?? "").trim().slice(0, 60);
  if (a.amount !== undefined) {
    const n = parseNum(a.amount);
    if (!Number.isFinite(n) || n === 0) return errContent(`금액이 잘못됐습니다: "${a.amount}". 0이 아닌 숫자여야 합니다.`);
    set.amount = n;
  }
  if (a.dueDate !== undefined) {
    const v = String(a.dueDate ?? "").trim();
    if (!isRealDate(v)) return errContent(`납부기한(dueDate)이 잘못됐습니다: "${v}". 실제로 있는 YYYY-MM-DD 날짜여야 합니다.`);
    set.dueDate = v;
  }
  if (a.memo !== undefined) set.memo = String(a.memo ?? "").slice(0, 2000);
  const notes = [];
  if (set.biz && !MCP_TAX_BIZ.includes(set.biz)) {
    notes.push(`참고: 「${set.biz}」은(는) 앱의 사업체 목록(${MCP_TAX_BIZ.join(" · ")})에 없는 이름입니다. 그대로 저장했지만 앱의 사업체별 보기에서는 따로 묶이지 않을 수 있습니다.`);
  }
  const token = secToken(a);
  const isNew = a.id === undefined || a.id === null || String(a.id).trim() === "";

  if (isNew) {
    for (const [f, lab] of [["biz", "사업체(biz)"], ["taxType", "세목(taxType)"], ["amount", "금액(amount)"], ["dueDate", "납부기한(dueDate)"]]) {
      if (set[f] === undefined) return errContent(`새 세무 건에는 ${lab}이(가) 필요합니다.`);
    }
    const tok = token || `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const plan = await safeSectionWrite("taxes", (d) => {
      const mine = secList(d).find(([, r]) => r.campusToken === tok);
      if (mine) return { done: true, result: { 결과: "이미 반영됨 (같은 token 의 요청)", 건: taxBrief(mine[1]) } };
      // 앱의 세무 건과 같은 모양 (납부일은 비워 둔다)
      const row = { id: secNewId(d), biz: set.biz, taxType: set.taxType, period: set.period || "", amount: set.amount, dueDate: set.dueDate,
        paidDate: "", memo: set.memo || "", atts: [], createdAt: Date.now(), campusToken: tok };
      const dup = secList(d).find(([, r]) => taxDupKey(r) === taxDupKey(row));
      if (dup) return { done: true, result: { 결과: "이미 있는 건이라 넣지 않음", 사유: "사업체·세목·귀속·납부기한이 모두 같은 건이 이미 있습니다.", 건: taxBrief(dup[1]) } };
      const key = secNewKey(d);
      return {
        patch: { [key]: row }, apply: (dd) => secPut(dd, key, row),
        check: (dd) => secList(dd).some(([, r]) => r.campusToken === tok),
        result: { 결과: "새 세무 건 추가", 건: taxBrief(row), ...(notes.length ? { 참고: notes } : {}) },
      };
    }, env);
    return plan.isError ? plan : textContent(plan.result);
  }

  if (!Object.keys(set).length) return errContent("바꿀 칸이 없습니다. biz·taxType·period·amount·dueDate·memo 중 하나 이상을 주세요.");
  const want = String(a.id).trim();
  const plan = await safeSectionWrite("taxes", (d) => {
    const hit = secList(d).find(([, r]) => String(r.id) === want);
    if (!hit) return errContent(`세무 탭에 id=${want} 인 건이 없습니다. get_business_section(section:"taxes")로 id 를 확인하세요.`);
    const [key, rec] = hit;
    const changes = secChanges(rec, set, TAX_LABELS);
    if (!changes.length) return { done: true, result: { 결과: "변경 없음", 사유: "넘긴 값이 지금 값과 같습니다.", 건: taxBrief(rec) } };
    const row = { ...rec, ...set };
    const twin = secList(d).find(([k, r]) => k !== key && taxDupKey(r) === taxDupKey(row));
    const n2 = twin ? [...notes, `참고: 고친 뒤 사업체·세목·귀속·납부기한이 id=${twin[1].id} 건과 같아졌습니다. 중복이면 앱에서 한 건을 지워 주세요.`] : notes;
    return {
      patch: { [key]: row }, apply: (dd) => secPut(dd, key, row),
      check: (dd) => { const g = secList(dd).find(([, r]) => String(r.id) === want); return !!g && Object.keys(set).every((k) => secCanon(g[1][k]) === secCanon(set[k])); },
      result: { 결과: "수정", 건: taxBrief(row), 바뀐_칸: changes, ...(n2.length ? { 참고: n2 } : {}) },
    };
  }, env);
  return plan.isError ? plan : textContent(plan.result);
}

const MEETING_LABELS = { title: "제목", date: "날짜", meetingType: "회의 종류", attendees: "참석자", tags: "태그", summary: "요약", items: "논의 내용", memo: "메모", actions: "할 일" };
function meetingBrief(r) {
  return { id: r.id, 제목: r.title, 날짜: r.date, 종류: r.meetingType, 논의: (r.items || []).length, 할일: (r.actions || []).length, 노션: r.notionPageId ? "연결됨" : "안 올림" };
}

async function toolSaveMeeting(a, env) {
  const set = {};
  if (a.title !== undefined) {
    const t = String(a.title ?? "").trim();
    if (!t) return errContent("회의 제목(title)이 비었습니다.");
    set.title = t.slice(0, 200);
  }
  if (a.date !== undefined) {
    const v = String(a.date ?? "").trim();
    if (!isRealDate(v)) return errContent(`회의 날짜(date)가 잘못됐습니다: "${v}". 실제로 있는 YYYY-MM-DD 날짜여야 합니다.`);
    set.date = v;
  }
  if (a.meetingType !== undefined) {
    const t = String(a.meetingType ?? "").trim();
    if (!MCP_MEETING_TYPES.includes(t)) return errContent(`회의 종류가 잘못됐습니다: "${t}". ${MCP_MEETING_TYPES.join("·")} 중 하나여야 합니다.`);
    set.meetingType = t;
  }
  for (const [f, max, len] of [["attendees", 50, 60], ["tags", 30, 40], ["items", 300, 2000]]) {
    if (a[f] === undefined) continue;
    if (!Array.isArray(a[f])) return errContent(`${MEETING_LABELS[f]}(${f})는 글자 목록이어야 합니다.`);
    set[f] = a[f].map((x) => String(x ?? "").trim().slice(0, len)).filter(Boolean).slice(0, max);
  }
  if (a.summary !== undefined) set.summary = String(a.summary ?? "").slice(0, 2000);
  if (a.memo !== undefined) set.memo = String(a.memo ?? "").slice(0, 20000);
  if (a.actions !== undefined) {
    if (!Array.isArray(a.actions)) return errContent("할 일(actions)은 목록이어야 합니다.");
    const acts = [];
    for (const x of a.actions.slice(0, 100)) {
      const text = String((x && x.text) ?? "").trim();
      if (!text) continue;   // 앱도 내용 없는 할 일은 버린다
      const due = String((x && x.due) ?? "").trim();
      if (due && !isRealDate(due)) return errContent(`할 일 「${text.slice(0, 40)}」의 기한(due)이 날짜가 아닙니다: "${due}". YYYY-MM-DD 또는 빈 문자열이어야 합니다.`);
      acts.push({ text: text.slice(0, 500), owner: String((x && x.owner) ?? "").trim().slice(0, 40), due, done: !!(x && x.done) });
    }
    set.actions = acts;
  }
  const token = secToken(a);
  const isNew = a.id === undefined || a.id === null || String(a.id).trim() === "";

  if (isNew) {
    if (!set.title) return errContent("새 회의록에는 제목(title)이 필요합니다.");
    const tok = token || `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const plan = await safeSectionWrite("meetings", (d) => {
      const mine = secList(d).find(([, r]) => r.campusToken === tok);
      if (mine) return { done: true, result: { 결과: "이미 반영됨 (같은 token 의 요청)", 회의록: meetingBrief(mine[1]) } };
      const now = Date.now();
      // 앱의 blank() + saveRec 와 같은 모양. 노션에는 아직 안 올린 상태로 저장한다
      const row = {
        id: secNewId(d), title: set.title, date: set.date || kstToday(), meetingType: set.meetingType || "프로젝트 회의",
        tags: set.tags || [], attendees: set.attendees || [], summary: set.summary || "", items: set.items || [],
        memo: set.memo || "", actions: set.actions || [], atts: [], notionPageId: "", notionUrl: "",
        createdAt: now, updatedAt: now, campusToken: tok,
      };
      const key = secNewKey(d);
      return {
        patch: { [key]: row }, apply: (dd) => secPut(dd, key, row),
        check: (dd) => secList(dd).some(([, r]) => r.campusToken === tok),
        result: { 결과: "새 회의록 저장", 회의록: meetingBrief(row), 안내: "노션에는 올리지 않았습니다. 필요하면 앱 회의 탭의 「노션에 올리기」로 올리세요." },
      };
    }, env);
    return plan.isError ? plan : textContent(plan.result);
  }

  if (!Object.keys(set).length) return errContent("바꿀 칸이 없습니다. title·date·meetingType·attendees·tags·summary·items·memo·actions 중 하나 이상을 주세요.");
  const want = String(a.id).trim();
  const plan = await safeSectionWrite("meetings", (d) => {
    const hit = secList(d).find(([, r]) => String(r.id) === want);
    if (!hit) return errContent(`회의 탭에 id=${want} 인 회의록이 없습니다. get_business_section(section:"meetings")로 id 를 확인하세요.`);
    const [key, rec] = hit;
    const changes = secChanges(rec, set, MEETING_LABELS);
    if (!changes.length) return { done: true, result: { 결과: "변경 없음", 사유: "넘긴 값이 지금 값과 같습니다.", 회의록: meetingBrief(rec) } };
    const row = { ...rec, ...set, updatedAt: Date.now() };
    return {
      patch: { [key]: row }, apply: (dd) => secPut(dd, key, row),
      check: (dd) => { const g = secList(dd).find(([, r]) => String(r.id) === want); return !!g && Object.keys(set).every((k) => secCanon(g[1][k]) === secCanon(set[k])); },
      result: {
        결과: "수정", 회의록: meetingBrief(row), 바뀐_칸: changes,
        ...(rec.notionPageId ? { 안내: "노션 페이지에는 아직 반영되지 않았습니다. 앱에서 이 회의록을 ✎ 수정 → 저장하면 노션도 맞춰집니다." } : {}),
      },
    };
  }, env);
  return plan.isError ? plan : textContent(plan.result);
}

// ── 발주서 쓰기 (save_purchase_order) ──
// 앱 「발주 관리 → 발주서 작성 → 저장」과 같은 모양으로 발주 이력(purchaseOrders)에 넣거나 고친다. 지우기는 없다.
// 발주서 문서(body)는 앱의 buildPOMarkdown 과 같은 틀로 서버가 만든다. 고칠 때는 발주번호(PO-…)를 그대로 둔다.
const PO_LABELS = { title: "건명", supplier: "공급처", items: "품목", orderDate: "발주일", deliveryDate: "납기일", paymentTerms: "결제 조건", deliveryPlace: "납품 장소", memo: "비고" };
const poNum = (n) => Math.round(Number(n) || 0);
const poItemsOf = (items) => (items || []).filter((it) => it && String(it.name || "").trim() && Number(it.qty) > 0);
const poSubtotal = (items) => poItemsOf(items).reduce((s, it) => s + (Number(it.qty) || 0) * (Number(it.unitPrice) || 0), 0);
const poNoOf = (r) => ((r && r.body) || "").match(/PO-[A-Z0-9]{4,8}/)?.[0] || "";
const poKDate = (ymd) => { const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd || ""); return m ? `${+m[1]}년 ${+m[2]}월 ${+m[3]}일` : ""; };
// index.html buildPOMarkdown 과 같은 문서 (발주번호만 바깥에서 받는다)
function poMarkdown(draft, no) {
  const items = poItemsOf(draft.items);
  const subtotal = poSubtotal(items);
  const tax = Math.round(subtotal * 0.1);
  const total = subtotal + tax;
  const sup = draft.supplier || {};
  const won = (n) => Math.round(n).toLocaleString("en-US");
  const hasItemMemo = items.some((it) => String(it.memo || "").trim());
  const row = (it) => `| ${it.name} | ${it.unit || "-"} | ${Number(it.qty).toLocaleString("en-US")} | ${Number(it.unitPrice || 0).toLocaleString("en-US")}원 | ${won((Number(it.qty) || 0) * (Number(it.unitPrice) || 0))}원 |`;
  const itemsTable = items.length === 0 ? "_품목이 없습니다_"
    : hasItemMemo
      ? `| 품목 | 규격/단위 | 수량 | 단가 | 금액 | 요청사항 |\n|------|----------|-----:|-----:|-----:|----------|\n${items.map((it) => `${row(it)} ${String(it.memo || "").trim() || "—"} |`).join("\n")}`
      : `| 품목 | 규격/단위 | 수량 | 단가 | 금액 |\n|------|----------|-----:|-----:|-----:|\n${items.map(row).join("\n")}`;
  return `# 발주서 (Purchase Order)

**발주 번호** ${no}  ·  **발주일자** ${poKDate(draft.orderDate) || poKDate(kstToday())}  ·  **납기일** ${draft.deliveryDate || "협의"}

---

## 공급처 정보 (Supplier)
- **회사명** ${sup.name || "—"}
- **담당자** ${sup.contact || "—"}
- **연락처** ${sup.phone || "—"}${sup.email ? ` / ${sup.email}` : ""}
- **주소** ${sup.address || "—"}

## 발주 품목 (Items)
${itemsTable}

**공급가액** ${won(subtotal)}원
**부가세 (10%)** ${won(tax)}원
**합계 금액** **${won(total)}원**

## 거래 조건 (Terms)
- **결제 조건** ${draft.paymentTerms || sup.paymentTerms || "협의"}
- **납품 장소** ${draft.deliveryPlace || "당사 지정 장소"}
- **품질 기준** 견본 동일 / 시험성적서 확인 원단 한정

${draft.memo ? `## 비고\n${draft.memo}\n` : ""}
---
*본 발주서는 정식 계약 효력을 가지며, 변경 시 양사 협의 후 서면 확인합니다.*`;
}
function poBrief(r) {
  const items = poItemsOf(r.items);
  return {
    id: r.id, 발주번호: poNoOf(r) || "(없음)", 건명: r.title, 공급처: (r.supplier && r.supplier.name) || "",
    발주일: r.orderDate || "", 납기일: r.deliveryDate || "협의",
    품목: items.map((it) => `${it.name} ${Number(it.qty).toLocaleString("en-US")}${it.unit || ""} × ${Number(it.unitPrice || 0).toLocaleString("en-US")}원`),
    공급가액: poSubtotal(items), 합계_부가세포함: r.totalAmount, 매입현황_보냄: !!r.transferredToInventory,
  };
}
// 품목 목록 검사: 이름·수량(>0) 필수, 단가는 없으면 "" (앱의 품절 예보 초안처럼 나중에 채움)
function poParseItems(arr) {
  if (!Array.isArray(arr)) return { error: "품목(items)은 목록이어야 합니다." };
  const out = [];
  for (const x of arr.slice(0, 60)) {
    const name = String((x && x.name) ?? "").trim().slice(0, 80);
    if (!name) continue;
    const qty = parseNum(x.qty);
    if (!(qty > 0)) return { error: `품목 「${name}」의 수량이 잘못됐습니다: "${x.qty ?? ""}". 0보다 큰 숫자여야 합니다.` };
    let unitPrice = "";
    if (x.unitPrice !== undefined && x.unitPrice !== null && String(x.unitPrice).trim() !== "") {
      unitPrice = parseNum(x.unitPrice);
      if (!(unitPrice >= 0)) return { error: `품목 「${name}」의 단가가 잘못됐습니다: "${x.unitPrice}". 0 이상의 숫자여야 합니다.` };
    }
    out.push({ name, unit: String(x.unit ?? "").trim().slice(0, 30), qty, unitPrice, memo: String(x.memo ?? "").trim().slice(0, 120) });
  }
  if (!out.length) return { error: "품목이 하나 이상 필요합니다 (품목명 + 수량)." };
  return { items: out };
}

async function toolSavePurchaseOrder(a, env) {
  const set = {};
  const isNewPo = a.id === undefined || a.id === null || String(a.id).trim() === "";
  if (a.title !== undefined) {
    const t = String(a.title ?? "").trim().slice(0, 120);
    if (t) set.title = t;
    else if (!isNewPo) return errContent("건명(title)이 비었습니다. 바꾸지 않으려면 title 을 빼고 요청하세요.");
  }
  for (const f of ["orderDate", "deliveryDate"]) {
    if (a[f] === undefined) continue;
    const v = String(a[f] ?? "").trim();
    if (f === "orderDate" && !v) return errContent("발주일(orderDate)은 비울 수 없습니다.");
    if (v && !isRealDate(v)) return errContent(`${PO_LABELS[f]}(${f})이 잘못됐습니다: "${v}". 실제로 있는 YYYY-MM-DD 날짜여야 합니다${f === "deliveryDate" ? " (협의면 빈 문자열)" : ""}.`);
    set[f] = v;
  }
  if (a.paymentTerms !== undefined) set.paymentTerms = String(a.paymentTerms ?? "").trim().slice(0, 80);
  if (a.deliveryPlace !== undefined) set.deliveryPlace = String(a.deliveryPlace ?? "").trim().slice(0, 120);
  if (a.memo !== undefined) set.memo = String(a.memo ?? "").slice(0, 1000);
  if (a.items !== undefined) {
    const p = poParseItems(a.items);
    if (p.error) return errContent(p.error);
    set.items = p.items;
  }
  const notes = [];
  // 공급처: 공급처 목록에서 이름(띄어쓰기 무시)이 똑같은 곳만 골라 연락처를 채운다. 비슷한 이름만 있으면 고르지 않는다.
  if (a.supplier !== undefined) {
    const supName = String(a.supplier ?? "").trim().slice(0, 80);
    if (!supName) return errContent("공급처(supplier)가 비었습니다.");
    const sups = asList(await fbGet("/frw/suppliers", env.FIREBASE_DB_SECRET));
    const exact = sups.filter((s) => secName(s.name) === secName(supName));
    const info = a.supplierInfo && typeof a.supplierInfo === "object" ? a.supplierInfo : {};
    const pickInfo = (k, base) => (info[k] !== undefined ? String(info[k] ?? "").trim().slice(0, 120) : base);
    if (exact.length === 1) {
      const s = exact[0];
      set.supplier = { ...(s.id != null ? { id: s.id } : {}), name: s.name || supName, contact: pickInfo("contact", s.contact || ""), phone: pickInfo("phone", s.phone || ""), email: pickInfo("email", s.email || ""), address: pickInfo("address", s.address || ""), paymentTerms: s.paymentTerms || "" };
    } else {
      const near = sups.filter((s) => { const n = secName(s.name); return n && (n.includes(secName(supName)) || secName(supName).includes(n)); });
      if (exact.length > 1 || (near.length && a.newSupplier !== true)) {
        const cands = (exact.length > 1 ? exact : near).slice(0, 20).map((s) => s.name);
        return errContent(`공급처 「${supName}」을(를) 하나로 정하지 못했습니다. 비슷한 공급처: ${cands.join(", ")}.\n이 중 하나면 정확한 이름으로, 목록에 없는 새 공급처면 newSupplier:true 로 다시 요청하세요.`);
      }
      set.supplier = { name: supName, contact: pickInfo("contact", ""), phone: pickInfo("phone", ""), email: pickInfo("email", ""), address: pickInfo("address", ""), paymentTerms: "" };
      notes.push(`참고: 「${supName}」은(는) 공급처 목록에 없어 연락처를 채우지 못했습니다${Object.keys(info).length ? " (넘겨준 연락처만 넣음)" : ""}. 앱 「공급처」에 등록하면 다음부터 자동으로 채워집니다.`);
    }
  } else if (a.supplierInfo !== undefined) {
    return errContent("supplierInfo 는 supplier(공급처 이름)와 함께 주세요.");
  }
  const token = secToken(a);
  const isNew = a.id === undefined || a.id === null || String(a.id).trim() === "";

  if (isNew) {
    if (!set.supplier) return errContent("새 발주서에는 공급처(supplier)가 필요합니다.");
    if (!set.items) return errContent("새 발주서에는 품목(items)이 필요합니다.");
    const tok = token || `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const plan = await safeSectionWrite("purchaseOrders", (d) => {
      const mine = secList(d).find(([, r]) => r.campusToken === tok);
      if (mine) return { done: true, result: { 결과: "이미 반영됨 (같은 token 의 요청)", 발주서: poBrief(mine[1]) } };
      const orderDate = set.orderDate || kstToday();
      const sameItems = (r) => JSON.stringify(poItemsOf(r.items).map((it) => [secName(it.name), Number(it.qty), Number(it.unitPrice) || 0])) === JSON.stringify(set.items.map((it) => [secName(it.name), it.qty, Number(it.unitPrice) || 0]));
      const twin = secList(d).find(([, r]) => secName(r.supplier && r.supplier.name) === secName(set.supplier.name) && (r.orderDate || "") === orderDate && sameItems(r));
      if (twin) return { done: true, result: { 결과: "이미 같은 발주서가 있어 넣지 않음", 사유: "공급처·발주일·품목(이름·수량·단가)이 모두 같은 발주서가 있습니다. 정말 하나 더 만들려면 앱에서 「복제」를 쓰세요.", 발주서: poBrief(twin[1]) } };
      const nowK = new Date(Date.now() + 9 * 3600e3);
      const dateStr = nowK.toISOString().slice(0, 10).replaceAll("-", ".");
      const timeStr = nowK.toISOString().slice(11, 16);
      const ids = new Set(secList(d).map(([, r]) => String(r.id)));
      let n = Date.now(); while (ids.has(String(n))) n++;
      const items = set.items.map((it, i) => ({ id: n + 1 + i, kind: "custom", ...it }));
      const draft = { supplier: set.supplier, items, orderDate, deliveryDate: set.deliveryDate || "", paymentTerms: set.paymentTerms || "", deliveryPlace: set.deliveryPlace || "", memo: set.memo || "" };
      const no = `PO-${Date.now().toString(36).toUpperCase().slice(-6)}`;
      const title = set.title || `${set.supplier.name} - ${items.map((it) => it.name).slice(0, 2).join(", ")}${items.length > 2 ? " 외" : ""}`;
      const subtotal = poSubtotal(items);
      // 앱 savePOToHistory 와 같은 모양 (양식은 앱 기본값인 정식 발주서)
      const row = { id: n, title, dateStr, timeStr, savedAt: Date.now(), ...draft, photos: [], body: poMarkdown(draft, no), poStyle: "official", officialTerms: {},
        totalAmount: subtotal + Math.round(subtotal * 0.1), campusToken: tok };
      const key = secNewKey(d);
      const unpriced = items.filter((it) => it.unitPrice === "").map((it) => it.name);
      const n2 = unpriced.length ? [...notes, `참고: 단가가 비어 있는 품목이 있습니다 (${unpriced.join(", ")}). 합계에는 0원으로 들어갔습니다.`] : notes;
      return {
        patch: { [key]: row }, apply: (dd) => secPut(dd, key, row),
        check: (dd) => secList(dd).some(([, r]) => r.campusToken === tok),
        result: { 결과: "발주서 저장 (발주 이력에 추가)", 발주서: poBrief(row), 안내: "공급처에 보내기·매입 현황 전송은 앱 「발주 관리 → 발주 이력」에서 하세요.", ...(n2.length ? { 참고: n2 } : {}) },
      };
    }, env);
    return plan.isError ? plan : textContent(plan.result);
  }

  if (!Object.keys(set).length) return errContent("바꿀 칸이 없습니다. title·supplier·items·orderDate·deliveryDate·paymentTerms·deliveryPlace·memo 중 하나 이상을 주세요.");
  const want = String(a.id).trim();
  const plan = await safeSectionWrite("purchaseOrders", (d) => {
    const rows = secList(d);
    const hits = rows.filter(([, r]) => String(r.id) === want);
    const byNo = hits.length ? hits : (/^PO-[A-Z0-9]{4,8}$/i.test(want) ? rows.filter(([, r]) => poNoOf(r).toUpperCase() === want.toUpperCase()) : []);
    if (byNo.length !== 1) return errContent(byNo.length ? `발주번호 ${want} 인 발주서가 ${byNo.length}건이라 고르지 않았습니다. id 로 요청하세요.` : `발주 이력에 id(또는 발주번호)=${want} 인 발주서가 없습니다. get_business_section(section:"purchaseOrders")로 확인하세요.`);
    const [key, rec] = byNo[0];
    // 공급처는 이름이 같으면 바뀐 것으로 치지 않는다 (목록에서 채운 연락처 차이만으로 고치지 않게) — 단 연락처를 넘겼으면 비교
    const cmp = { ...set };
    if (cmp.supplier && secName(cmp.supplier.name) === secName(rec.supplier && rec.supplier.name) && a.supplierInfo === undefined) delete cmp.supplier;
    if (cmp.items) {   // 앱이 붙인 품목 id·kind 는 비교에서 뺀다
      const strip = (list) => poItemsOf(list).map((it) => ({ name: it.name, unit: it.unit || "", qty: Number(it.qty), unitPrice: it.unitPrice === "" || it.unitPrice == null ? "" : Number(it.unitPrice), memo: it.memo || "" }));
      if (JSON.stringify(strip(rec.items)) === JSON.stringify(strip(cmp.items))) delete cmp.items;
    }
    const show = (k, v) => (k === "supplier" ? (v && v.name) || "" : k === "items" ? poItemsOf(v).map((it) => `${it.name} ${Number(it.qty)}${it.unit || ""} × ${it.unitPrice === "" || it.unitPrice == null ? "단가 없음" : Number(it.unitPrice) + "원"}${it.memo ? ` (${it.memo})` : ""}`) : v);
    const changes = secChanges(Object.fromEntries(Object.keys(cmp).map((k) => [k, show(k, rec[k])])), Object.fromEntries(Object.entries(cmp).map(([k, v]) => [k, show(k, v)])), PO_LABELS);
    if (!changes.length) return { done: true, result: { 결과: "변경 없음", 사유: "넘긴 값이 지금 값과 같습니다.", 발주서: poBrief(rec) } };
    const next = { ...rec };
    for (const k of Object.keys(cmp)) next[k] = cmp[k];
    if (cmp.items) {   // 이름이 같은 품목은 원래 품목 id 를 이어받는다
      const old = poItemsOf(rec.items); let n = Date.now();
      next.items = cmp.items.map((it) => { const o = old.find((x) => secName(x.name) === secName(it.name)); return { id: o && o.id != null ? o.id : n++, kind: (o && o.kind) || "custom", ...it }; });
    }
    const docChanged = Object.keys(cmp).some((k) => k !== "title");
    const no = poNoOf(rec) || `PO-${Date.now().toString(36).toUpperCase().slice(-6)}`;
    if (docChanged) next.body = poMarkdown(next, no);
    const subtotal = poSubtotal(next.items);
    next.totalAmount = subtotal + Math.round(subtotal * 0.1);
    next.updatedAt = Date.now();
    const n2 = [...notes];
    if (docChanged) n2.push(`발주서 문서도 새 내용으로 다시 만들었습니다 (발주번호 ${no} 그대로). 앱에서 문서 글을 손으로 고쳐 둔 적이 있다면 그 부분은 새 문서로 바뀌었습니다.`);
    if (rec.transferredToInventory && (cmp.items || cmp.supplier)) n2.push("주의: 이 발주서는 이미 매입 현황으로 보낸 건입니다. 매입 현황 쪽 품목·수량은 바뀌지 않았으니 앱에서 함께 맞춰 주세요.");
    return {
      patch: { [key]: next }, apply: (dd) => secPut(dd, key, next),
      check: (dd) => { const g = secList(dd).find(([, r]) => String(r.id) === String(rec.id)); return !!g && g[1].updatedAt === next.updatedAt; },
      result: { 결과: "수정", 발주서: poBrief(next), 바뀐_칸: changes, ...(n2.length ? { 참고: n2 } : {}) },
    };
  }, env);
  return plan.isError ? plan : textContent(plan.result);
}

export async function callTool(params, env) {
  const name = params?.name;
  const args = params?.arguments || {};
  if (!env.FIREBASE_DB_SECRET) return errContent("FIREBASE_DB_SECRET 미설정 — worker secret 확인 필요");
  try {
    if (name === "search_tenders") return await toolSearchTenders(args, env);
    if (name === "search_quotes") return await toolSearchQuotes(args, env);
    if (name === "get_business_section") return await toolGetSection(args, env);
    if (name === "search_purchases") return await toolSearchPurchases(args, env);
    if (name === "get_pricing") return await toolGetPricing(args, env);
    if (name === "get_campus_snapshot") return textContent(await buildCampusSnapshot(env));
    if (name === "record_intake") return await toolRecordIntake(args, env);
    if (name === "mark_tax_paid") return await toolMarkTaxPaid(args, env);
    if (name === "add_todo") return await toolAddTodo(args, env);
    if (name === "update_todo") return await toolUpdateTodo(args, env);
    if (name === "get_planner") return await toolGetPlanner(args, env);
    if (name === "update_planner_item") return await toolUpdatePlannerItem(args, env);
    if (name === "add_planner_item") return await toolAddPlannerItem(args, env);
    if (name === "log_day") return await toolLogDay(args, env);
    if (name === "add_score") return await toolAddScore(args, env);
    if (name === "push_to_todos") return await toolPushToTodos(args, env);
    if (name === "set_day_timetable") return await toolSetDayTimetable(args, env);
    if (name === "delete_planner_item") return await toolDeletePlannerItem(args, env);
    if (name === "delete_todo") return await toolDeleteTodo({ id: String(args.id || "").replace(/^todo:/, "") }, env);
    if (name === "list_backups") return await toolListBackups(args, env);
    if (name === "get_backup_section") return await toolGetBackupSection(args, env);
    if (name === "save_price_item") return await toolSavePriceItem(args, env);
    if (name === "save_product") return await toolSaveProduct(args, env);
    if (name === "save_tax") return await toolSaveTax(args, env);
    if (name === "save_meeting") return await toolSaveMeeting(args, env);
    if (name === "save_purchase_order") return await toolSavePurchaseOrder(args, env);
    if (name === "save_money") return await toolSaveMoney(args, env);
    if (name === "save_business_section") return await toolSaveSection(args, env);
    return errContent(`알 수 없는 도구: ${name}`);
  } catch (e) {
    return errContent(`도구 실행 오류: ${e?.message || String(e)}`);
  }
}

function rpcRespond(request, id, result, error) {
  const payload = error ? { jsonrpc: "2.0", id: id ?? null, error } : { jsonrpc: "2.0", id, result };
  const accept = request.headers.get("accept") || "";
  const cors = { "Access-Control-Allow-Origin": "*" };
  if (accept.includes("text/event-stream")) {
    const body = `event: message\ndata: ${JSON.stringify(payload)}\n\n`;
    return new Response(body, { status: 200, headers: { ...cors, "Content-Type": "text/event-stream" } });
  }
  return new Response(JSON.stringify(payload), { status: 200, headers: { ...cors, "Content-Type": "application/json" } });
}

export async function handleMcp(request, env, url) {
  if (!url) url = new URL(request.url);
  // 선택적 토큰 잠금: env.MCP_TOKEN이 설정돼 있으면 ?k=<토큰> 또는 Authorization: Bearer <토큰> 일치 필요.
  // 미설정 시 authless(공개). 민감 데이터를 노출하므로 운영 시 토큰 설정 권장.
  //   등록: npx wrangler secret put MCP_TOKEN
  //   커넥터 URL: https://<worker>/mcp?k=<토큰>
  if (env.MCP_TOKEN) {
    const provided = url.searchParams.get("k") || (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
    if (provided !== env.MCP_TOKEN) {
      return new Response(JSON.stringify({ error: "unauthorized" }), {
        status: 401,
        headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" },
      });
    }
  }

  // 서버 주도 SSE 스트림(GET) 미지원 — stateless.
  if (request.method !== "POST") {
    return new Response("Method Not Allowed", { status: 405, headers: { Allow: "POST" } });
  }

  let msg;
  try {
    msg = await request.json();
  } catch {
    return rpcRespond(request, null, undefined, { code: -32700, message: "Parse error" });
  }
  if (Array.isArray(msg)) {
    return rpcRespond(request, null, undefined, { code: -32600, message: "배치 요청 미지원" });
  }

  const { id, method, params } = msg || {};

  // 알림(notification: id 없음) → 본문 없이 202.
  if (id === undefined || id === null) {
    return new Response(null, { status: 202, headers: { "Access-Control-Allow-Origin": "*" } });
  }

  if (method === "initialize") {
    return rpcRespond(request, id, {
      protocolVersion: (params && params.protocolVersion) || DEFAULT_PROTOCOL_VERSION,
      capabilities: { tools: {} },
      serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
    });
  }
  if (method === "ping") {
    return rpcRespond(request, id, {});
  }
  if (method === "tools/list") {
    return rpcRespond(request, id, { tools: TOOLS });
  }
  if (method === "tools/call") {
    const result = await callTool(params, env);
    return rpcRespond(request, id, result);
  }

  return rpcRespond(request, id, undefined, { code: -32601, message: `Method not found: ${method}` });
}


// ── 이카운트 → 앱 재고(stock) 동기화 ──
// 앱 재고 탭의 「엑셀 전체 반영」과 같은 규칙: 품목 전체 교체, 안전재고는 품목코드(없으면 이름+규격)로 이어받고,
// 바뀌기 직전 수량을 history 에 남긴다(최근 8회). 이카운트가 정답이라 캠퍼스 실사 조정도 덮인다.
// 안전장치: 0건이거나 품목 수가 절반 넘게 줄면 쓰지 않는다 (응답 형식이 바뀌었을 때 재고를 날리지 않게).
// ── 판매현황 최신 반영 안내 (Claude 가 브라우저로 이카운트 판매조회를 읽어 넣을 때) ──
// 이카운트 OpenAPI 에 판매 「조회」가 없어서, 사용자가 로그인해 둔 브라우저(Claude in Chrome 등)로 판매조회 화면을 읽는다.
// 비밀번호는 묻지도 저장하지도 않는다. 이카운트에서는 읽기만 한다. 넣기는 _write op sales_import (그 기간을 통째로 바꿈 → 중복 없음).
async function salesGuide(env, arg = "") {
  const kst = (ms) => new Date(ms + 9 * 3600e3).toISOString().slice(0, 10);
  const today = kst(Date.now());
  const monthEnd = (ym) => { const [y, m] = ym.split("-").map(Number); return `${ym}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, "0")}`; };
  let from, to;
  const m = String(arg || "").match(/^(\d{4}-\d{2}-\d{2})~(\d{4}-\d{2}-\d{2})$/);
  if (m) { from = m[1]; to = m[2]; }
  else {
    // 기본: 이번 달 1일 ~ 이번 달 말일 (월초 7일까지는 지난달 1일부터 — 지난달 마감 전표 수정분도 다시 받는다). 앞당겨 끊은 전표 때문에 끝은 말일.
    const d = Number(today.slice(8));
    const [y, mo] = today.split("-").map(Number);
    const prevYm = new Date(Date.UTC(y, mo - 2, 1)).toISOString().slice(0, 7);
    from = d <= 7 ? `${prevYm}-01` : `${today.slice(0, 8)}01`;
    to = monthEnd(today.slice(0, 7));
  }
  let before = null;
  try { const r = await salesSummary(env, from, to, { top: 0 }); before = { 전표: r.totals.count, 합계: r.totals.total, 마지막업로드: r.lastImport ? `${r.lastImport.at} (${r.lastImport.from}~${r.lastImport.to})` : null }; } catch {}
  const at = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 16).replace("T", " ");
  return {
    할일: "이카운트 판매조회 화면을 브라우저로 읽어 회사 앱 「판매 현황」에 최신 내역을 반영",
    기간: { from, to },
    지금_앱에_있는_것: before,
    순서: [
      "1. 브라우저 도구(Claude in Chrome 등)로 사용자의 Chrome 에서 작업한다. 브라우저 도구가 없으면 여기서 멈추고 '컴퓨터의 Chrome 에서 Claude(Claude in Chrome 옆 창)로 다시 요청해 주세요'라고 알린다.",
      "2. 새 탭에서 https://login.ecount.com 을 연다. 이미 로그인돼 있으면 ERP 로 들어간다. 로그인 화면이면 사용자에게 직접 로그인해 달라고 하고 기다린다 — 아이디·비밀번호를 묻거나 입력하지 않는다.",
      "3. 메뉴 「영업관리 → 판매 → 판매조회」(또는 화면 위 메뉴 검색에 '판매조회')를 연다. 기간을 위의 from~to 로 맞추고 조회한다. 거래처·창고 조건은 비워 둔다(전체).",
      `4. 가능하면 품목이 한 줄씩 나오는 보기(상세·품목별)로 바꿔 일자-No.·거래처명·품목명·규격·수량·단가·공급가액·부가세·합계를 읽는다. 그런 보기가 없으면 전표 목록(일자-No.·거래처명·품목명(요약)·금액합계)을 읽는다. 한 페이지에 다 안 나오면 페이지 표시 수를 최대로 하거나 모든 페이지를 넘겨 빠짐없이 읽는다. 맨 아래 합계/소계 줄은 넣지 않는다.`,
      "5. 줄마다 값을 만든다: d=일자(YYYY-MM-DD, 「20261030-2」 → 2026-10-30), no=일자-No. 의 뒤 번호(「-2」 → \"2\"), c=거래처명, name=품목명, spec=규격, qty=수량, price=단가, supply=공급가액, vat=부가세, total=합계(또는 금액합계). 숫자는 쉼표 없이, 마이너스(반품)는 그대로 음수. 전표 목록만 읽었으면 각 줄에 slip:true 를 넣고 qty 는 0.",
      "6. 화면의 총 건수·총 합계와 내가 읽은 줄 수·합계가 맞는지 확인한다. 안 맞으면 다시 읽는다.",
      `7. 반영: get_business_section 의 section 에 \`_write:\` 뒤에 JSON 을 붙여 호출 — {\"op\":\"sales_import\",\"fileName\":\"Claude 판매조회 ${at}\",\"from\":\"<기간 시작>\",\"to\":\"<기간 끝>\",\"rows\":[...]}. 그 기간 안의 기존 기록은 통째로 바뀐다(중복 없음). 줄이 300개가 넘으면 날짜를 겹치지 않게 나눠 여러 번 보낸다(각 호출의 from~to 가 그 줄들의 날짜 범위를 빈틈없이 덮게).`,
      "8. 끝나면 get_business_section 「_sales:<from>~<to>」 로 다시 읽어 사용자에게 알린다: 반영한 기간, 전표(줄) 수, 합계, 반영 전과 비교해 늘어난 건수·금액, 마이너스(반품) 전표가 있으면 그 목록.",
    ],
    지킬것: [
      "이카운트에서는 읽기만 한다 — 전표를 고치거나 지우거나 새로 만들지 않는다.",
      "비밀번호·인증번호를 묻거나 저장하지 않는다. 로그인은 사용자가 직접.",
      "확신이 없는 값(일자·금액이 안 읽힘)은 넣지 말고 사용자에게 그 줄을 알려 준다.",
    ],
  };
}
const ECOUNT_STATUS_PATH = "/frw_ecount_status";
// robot = 로봇이 이카운트 웹 「재고현황」을 읽어 온 것 — 재고 0 품목이 빠져 올 수 있어 목록에 없는 기존 품목은 0 으로 두고,
//         반영 전에 기존 품목과 겹치는 정도·총 수량을 한 번 더 본다 (엉뚱한 목록·덜 받은 목록 막기)
export async function ecountSyncStock(env, by = "cron", { force = false, got: given = null, robot = false } = {}) {
  const S = env.FIREBASE_DB_SECRET;
  const at = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 16).replace("T", " ");
  const record = async (st) => {
    try { await fetch(`https://${FB_HOST}${ECOUNT_STATUS_PATH}.json?auth=${encodeURIComponent(S)}`, { method: "PUT", body: JSON.stringify({ ...st, at, by }) }); } catch {}
    return st;
  };
  if (!given && !ecountConfigured(env)) return { ok: false, configured: false, message: "이카운트 연동 정보가 아직 등록되지 않았습니다" };
  let got = given;
  if (!got) { try { got = await ecountStockItems(env); } catch (e) { return record({ ok: false, error: e.message }); } }
  let fresh = got.items;
  if (!fresh.length) return record({ ok: false, error: `이카운트 재고가 0건으로 왔습니다 (재고 행 ${got.invRows}) — 반영하지 않았습니다` });
  let summary = null, plan, before = null;
  try { plan = await safeSectionWrite("stock", (d) => {
    const cur = d && typeof d === "object" ? d : {};
    const old = asList(cur.items);
    before = { source: cur.source, at: cur.updatedAt || "", items: old };
    fresh = got.items;
    if (robot) {
      const code = (it) => String((it && it.code) || "").trim();
      const oldCodes = new Set(old.map(code).filter(Boolean));
      if (oldCodes.size >= 20) {
        const hit = fresh.filter((it) => oldCodes.has(code(it))).length;
        if (hit < fresh.length * 0.6) return errContent(`로봇이 읽은 품목 ${fresh.length}개 중 기존 재고와 같은 품목코드가 ${hit}개뿐이라 반영하지 않았습니다 (다른 목록을 읽은 것 같아요)`);
        const sum = (list) => list.reduce((t, it) => t + Math.max(0, toNumber(it.qty)), 0);
        const a = sum(old), b = sum(fresh);
        if (a > 0 && (b < a * 0.3 || b > a * 3)) return errContent(`총 재고 수량이 ${a.toLocaleString()} → ${b.toLocaleString()} 로 크게 달라 반영하지 않았습니다 (로봇이 읽은 목록 확인 필요)`);
      }
      const have = new Set(fresh.map(code));
      const zero = old.filter((it) => code(it) && !have.has(code(it))).map((it) => ({ code: code(it), qty: 0, name: it.name || "", spec: it.spec || "", unit: it.unit || "", cat: it.cat || "" }));
      fresh = fresh.concat(zero);
    }
    if (!force && old.length >= 20 && fresh.length < old.length * 0.5) {
      return errContent(`품목 수가 ${old.length} → ${fresh.length} 로 크게 줄어 반영하지 않았습니다 (확인 후 강제 반영)`);
    }
    const key = (it) => String(it.code || "").trim() || `${it.name}|${it.spec || ""}`;
    const prev = new Map(old.map((it) => [key(it), it]));
    // 엑셀에 품목코드가 없던 옛 재고는 코드로 못 찾는다 → 이름이 같은 것으로 한 번 더 찾는다
    const byName = new Map(old.filter((it) => !String(it.code || "").trim()).map((it) => [String(it.name || "").trim(), it]));
    let base = Date.now();
    const items = fresh.map((it) => {
      const o = prev.get(key(it)) || byName.get(String(it.name || "").trim());
      // 이미 있던 품목은 이름·규격·단위·분류를 그대로 둔다 (엑셀 때 쓰던 표기 유지 — 화면·매칭이 흔들리지 않게)
      return { ...it, id: o && o.id != null ? o.id : ++base,
        name: (o && o.name) || it.name || it.code, spec: o ? (o.spec || "") : (it.spec || ""), unit: (o && o.unit) || it.unit || "", cat: (o && o.cat) || it.cat || "",
        safeQty: o && o.safeQty != null ? o.safeQty : "" };
    });
    let history = Array.isArray(cur.history) ? cur.history.slice() : asList(cur.history);
    if (old.length) {
      // 품목코드가 키가 된다 — "NFWF25/090" 처럼 Firebase 금지문자(/ . 등)는 앱과 같은 ~HEX 로 바꿔 저장 (안 하면 저장이 400 으로 실패)
      const qty = {}; old.forEach((it) => { qty[fbEsc(key(it))] = toNumber(it.qty); });
      history.push({ updatedAt: cur.updatedAt || "", fileName: cur.fileName || "", qty });
      if (history.length > 8) history = history.slice(-8);
    }
    const changed = items.filter((it) => { const o = prev.get(key(it)); return !o || toNumber(o.qty) !== toNumber(it.qty); }).length;
    summary = { 품목수: items.length, 바뀐품목: changed, 이전품목수: old.length };
    const next = { ...cur, items, history, updatedAt: at, fileName: "이카운트 자동 연동", source: "ecount" };
    const patch = { items, history, updatedAt: at, fileName: "이카운트 자동 연동", source: "ecount" };
    return { patch, apply: () => next, check: (dd) => !!dd && dd.updatedAt === at && asList(dd.items).length === items.length };
  }, env); } catch (e) { return record({ ok: false, error: `재고 저장 실패: ${e.message}` }); }
  if (plan.isError) return record({ ok: false, error: (plan.content && plan.content[0] && plan.content[0].text) || "반영 실패" });
  try { await recordStockMoves(env, fresh, before, at, by); } catch (e) { console.error("[ecount] 출고 기록 실패:", e?.message ?? e); }
  return record({ ok: true, ...summary, test: !!got.test, ...(got.base ? { base: String(got.base).replace(/\D/g, "").slice(0, 8) } : {}) });
}
// 로봇(이카운트 웹 재고현황)이 읽어 온 재고 반영 — websalesPush 가 부른다
export async function ecountRobotStock(env, stock, by = "GitHub 로봇") {
  const inv = Array.isArray(stock && stock.inv) ? stock.inv : [];
  const got = buildStockItems(inv, []);
  return ecountSyncStock(env, by, { got: { ...got, test: false, base: (stock && stock.base) || "" }, robot: true });
}
const robotOn = (env) => !!env.GITHUB_ACTIONS_TOKEN && env.WEBSALES_GH !== "off";
export async function ecountStatus(env) {
  const S = env.FIREBASE_DB_SECRET;
  const [st, req, seen, rb] = ecountConfigured(env) ? await Promise.all([fbGet(ECOUNT_STATUS_PATH, S).catch(() => null), fbGet(ECOUNT_REQ_PATH, S).catch(() => null), fbGet(ECOUNT_SEEN_PATH, S).catch(() => null), websalesBrief(env).catch(() => null)]) : [null, null, null, null];
  // 로봇(GitHub) — 재고 요청이 걸려 있거나(판매 반영에 붙은 것 포함) 마지막 실행이 재고였으면 그 상태
  const rq = rb && rb.req, rl = rb && rb.last;
  const robot = { on: robotOn(env), req: rq && (rq.mode === "stock" || rq.alsoStock) ? rq : null, last: rl && (rl.mode === "stock" || rl.stock) ? rl : null };
  // 중계 컴퓨터별 마지막 확인 시각 — 1분마다 요청을 확인하므로, 몇 분 넘게 소식이 없으면 꺼졌거나 잠자기 중
  const relays = Object.entries(seen || {}).map(([dev, ts]) => ({ dev, label: relayDevLabel(dev), ts: Number(ts) || 0 })).sort((a, b) => b.ts - a.ts);
  // 테스트/실서버는 실제로 성공한 마지막 동기화 기준 (키 종류를 자동 판별하므로)
  return { configured: ecountConfigured(env), direct: ecountDirect(env), test: st && typeof st.test === "boolean" ? st.test : String(env.ECOUNT_TEST ?? "true") !== "false", last: st || null, request: liveReq(req), relays, robot, now: Date.now() };
}

// ── 새로고침 요청 (정해진 시간 없이, 부를 때만) ──
// 앱 「새로고침」 단추나 Claude 가 요청을 걸어 두면, 사무실 맥이 1분마다 확인하다가 그때만 이카운트를 조회해 보낸다.
// 맥이 잠자기 중이면 깨어난 뒤 처리한다. 12시간 지난 요청은 버린다(어제 저녁 요청이 다음 날 아침에 도는 것 방지).
const ECOUNT_REQ_PATH = "/frw_ecount_request";
const REQ_TTL = 12 * 3600e3;
const liveReq = (r) => (r && r.ts && Date.now() - Number(r.ts) < REQ_TTL ? r : null);
const kstAtMs = (at) => Date.parse(String(at || "").replace(" ", "T") + ":00+09:00");
export async function ecountRequest(env, by = "app", { cancel = false } = {}) {
  if (!ecountConfigured(env)) return { ok: false, configured: false, error: "이카운트 연동 정보가 아직 등록되지 않았습니다" };
  if (cancel) { await clearReq(env); await websalesCancelStock(env).catch(() => null); return { ok: true, cancelled: true, message: "새로고침 요청을 취소했어요" }; }
  if (ecountDirect(env)) return ecountSyncStock(env, by);
  const S = env.FIREBASE_DB_SECRET;
  const [st, req, seen] = await Promise.all([fbGet(ECOUNT_STATUS_PATH, S).catch(() => null), fbGet(ECOUNT_REQ_PATH, S).catch(() => null), fbGet(ECOUNT_SEEN_PATH, S).catch(() => null)]);
  // 켜져 있는 중계 컴퓨터(사무실 맥·집 PC)가 없으면 로봇이 이카운트 웹 「재고현황」을 읽어 온다 —
  // GitHub 로봇은 매번 문자 인증(인증번호 한 번)이 필요하다. 판매 로봇이 깔린 맥이 켜져 있으면 그 맥이 먼저(인증 없이) 가져간다.
  const relayAlive = Object.values(seen || {}).some((ts) => Date.now() - Number(ts) < 3 * 60e3);
  if (!relayAlive && robotOn(env)) {
    if (liveReq(req)) await clearReq(env);   // 아무도 안 가져가던 중계 요청은 치운다 (로봇이 대신 가져온다)
    const r = await websalesRequest(env, { mode: "stock", by });
    return { ...r, robot: true, queued: !!r.ok, message: r.message || (r.ok ? "로봇이 이카운트에 접속해요 — 문자 인증번호가 오면 넣어 주세요" : r.error) };
  }
  if (liveReq(req)) return { ok: true, queued: true, already: true, message: "이미 요청돼 있어요 — 켜져 있는 중계 컴퓨터가 1분 안에 가져옵니다", requestedAt: req.at };
  // 이카운트 실서버는 같은 조회를 10분에 1번만 받는다 → 막힐 요청은 걸지 않는다
  const lastMs = st && st.at ? kstAtMs(st.at) : NaN;
  if (Number.isFinite(lastMs) && Date.now() - lastMs < 10 * 60e3) {
    const next = new Date(lastMs + 11 * 60e3 + 9 * 3600e3).toISOString().slice(11, 16);
    return { ok: false, wait: true, error: `이카운트는 10분에 한 번만 조회돼요 — ${next} 이후에 다시 눌러 주세요 (마지막 ${String(st.at).slice(11)})` };
  }
  const at = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 16).replace("T", " ");
  await fetch(`https://${FB_HOST}${ECOUNT_REQ_PATH}.json?auth=${encodeURIComponent(S)}`, { method: "PUT", body: JSON.stringify({ at, ts: Date.now(), by }) });
  return { ok: true, queued: true, message: "새로고침을 요청했어요 — 사무실 맥·집 PC 중 켜져 있는 컴퓨터가 1분 안에 가져옵니다", requestedAt: at };
}
// 중계 컴퓨터 이름 (헤더 X-Relay-Dev) — 사무실 맥·집 PC 가 같은 요청을 둘 다 처리하지 않게 먼저 잡은 한 대만 처리한다
const RELAY_DEVS = { "office-mac": "사무실 맥", "home-pc": "집 PC" };
export const relayDevLabel = (dev) => RELAY_DEVS[dev] || (dev ? String(dev).slice(0, 20) : "사무실 맥");
const CLAIM_TTL = 3 * 60e3;   // 잡은 컴퓨터가 3분 안에 못 보내면(꺼짐·끊김) 다른 컴퓨터가 이어받는다
const ECOUNT_SEEN_PATH = "/frw_ecount_seen";   // { <dev>: 마지막으로 요청을 확인한 시각(ms) }
export async function ecountPending(env, dev = "") {
  const S = env.FIREBASE_DB_SECRET;
  if (dev && /^[a-z0-9-]{1,20}$/.test(dev)) {
    try { await fetch(`https://${FB_HOST}${ECOUNT_SEEN_PATH}/${dev}.json?auth=${encodeURIComponent(S)}`, { method: "PUT", body: String(Date.now()) }); } catch {}
  }
  const { etag, value } = await fbGetTagged(ECOUNT_REQ_PATH, S);
  const req = liveReq(value);
  if (!req) return { pending: false };
  const c = req.claim;
  if (c && c.dev !== dev && Date.now() - Number(c.ts) < CLAIM_TTL) return { pending: false };
  const won = await fbPutIfMatch(ECOUNT_REQ_PATH, { ...req, claim: { dev, ts: Date.now(), label: relayDevLabel(dev) } }, etag, S);
  return won ? { pending: true, at: req.at } : { pending: false };
}
const clearReq = (env) => fetch(`https://${FB_HOST}${ECOUNT_REQ_PATH}.json?auth=${encodeURIComponent(env.FIREBASE_DB_SECRET)}`, { method: "DELETE" }).catch(() => {});
// ── 출고·입고 추정 ──
// 새로고침마다 「직전 이카운트 수량 → 이번 수량」 차이를 남긴다. 줄어든 만큼 = 출고(판매·샘플·불량 포함), 늘어난 만큼 = 입고(반품 포함).
// 앱에서 손으로 고친 수량(실사 조정·엑셀)과 섞이지 않게, 기준은 늘 직전 「이카운트 원본 수량」(/frw_ecount_last)이다.
//   /frw_ecount_last          = { at, qty: { 품목코드(이스케이프): 수량 } }
//   /frw_stock_moves/<날짜>/<id> = { at, from, by, out: {코드: 수량}, in: {코드: 수량} }   — 날짜 = 새로고침한 날(KST)
const ECOUNT_LAST_PATH = "/frw_ecount_last";
const MOVES_PATH = "/frw_stock_moves";
async function recordStockMoves(env, fresh, prev, at, by) {
  const S = env.FIREBASE_DB_SECRET;
  const last = await fbGet(ECOUNT_LAST_PATH, S).catch(() => null);
  let base = null, from = "";
  if (last && last.qty) { base = {}; for (const [k, v] of Object.entries(last.qty)) base[fbUnesc(k)] = toNumber(v); from = last.at || ""; }
  else if (prev && prev.source === "ecount") {   // 처음 한 번: 직전 재고가 이카운트에서 온 것이면 그걸 기준으로
    base = {}; for (const it of prev.items) if (String(it.code || "").trim()) base[String(it.code).trim()] = toNumber(it.qty);
    from = prev.at;
  }
  const now = {}; for (const it of fresh) now[it.code] = toNumber(it.qty);
  if (base) {
    const out = {}, inn = {};
    for (const code of new Set([...Object.keys(base), ...Object.keys(now)])) {
      const d = (now[code] || 0) - (base[code] || 0);
      if (d < 0) out[fbEsc(code)] = -d; else if (d > 0) inn[fbEsc(code)] = d;
    }
    if (Object.keys(out).length || Object.keys(inn).length) {
      const day = at.slice(0, 10);
      await fetch(`https://${FB_HOST}${MOVES_PATH}/${day}/${Date.now()}.json?auth=${encodeURIComponent(S)}`, { method: "PUT", body: JSON.stringify({ at, from, by, out, in: inn }) });
    }
  }
  const qty = {}; for (const [k, v] of Object.entries(now)) qty[fbEsc(k)] = v;
  await fetch(`https://${FB_HOST}${ECOUNT_LAST_PATH}.json?auth=${encodeURIComponent(S)}`, { method: "PUT", body: JSON.stringify({ at, qty }) });
}

// 기간(KST 날짜, 양끝 포함) 출고·입고 합계 — 품목(사이즈 묶음)별·날짜별
export async function stockMoves(env, from, to) {
  const S = env.FIREBASE_DB_SECRET;
  const q = `orderBy=${encodeURIComponent('"$key"')}&startAt=${encodeURIComponent(JSON.stringify(from))}&endAt=${encodeURIComponent(JSON.stringify(to))}`;
  const r = await fetch(`https://${FB_HOST}${MOVES_PATH}.json?${q}&auth=${encodeURIComponent(S)}`);
  if (!r.ok) throw new Error(`Firebase ${r.status}`);
  const byDay = (await r.json()) || {};
  const stock = await fbGet("/frw/stock", S).catch(() => null);
  const info = new Map(asList(stock && stock.items).map((it) => [String(it.code || "").trim(), it]));
  const per = new Map(), days = [];
  let syncs = 0, first = "", lastAt = "";
  for (const day of Object.keys(byDay).sort()) {
    let dOut = 0, dIn = 0;
    for (const e of Object.values(byDay[day] || {})) {
      if (!e) continue;
      syncs++; if (!first || (e.from || e.at) < first) first = e.from || e.at; if (e.at > lastAt) lastAt = e.at;
      for (const [kind, map] of [["out", e.out], ["in", e.in]]) for (const [k, v] of Object.entries(map || {})) {
        const code = fbUnesc(k), n = toNumber(v);
        if (/제작건|공임|택배|운임/.test(String((info.get(code) || {}).name || ""))) continue;   // 물건이 아닌 줄 — 앱 「종합」의 재고 합계와 같은 기준
        const row = per.get(code) || { code, out: 0, in: 0 }; row[kind] += n; per.set(code, row);
        if (kind === "out") dOut += n; else dIn += n;
      }
    }
    days.push({ date: day, out: dOut, in: dIn });
  }
  // 「방염 춘추복 상의(2025) [100]」 → 품목 「방염 춘추복 상의(2025)」 · 사이즈 「100」 으로 묶는다
  const groups = new Map();
  for (const row of per.values()) {
    const it = info.get(row.code) || {};
    const name = String(it.name || row.code);
    const m = name.match(/^(.*?)\s*\[([^\]]+)\]\s*$/);
    const base = m ? m[1] : name, size = m ? m[2] : (row.code.includes("/") ? row.code.split("/").pop() : "");
    const g = groups.get(base) || { name: base, out: 0, in: 0, sizes: [] };
    g.out += row.out; g.in += row.in; g.sizes.push({ code: row.code, size, out: row.out, in: row.in, qty: it.qty != null ? toNumber(it.qty) : null });
    groups.set(base, g);
  }
  const products = [...groups.values()].map((g) => ({ ...g, sizes: g.sizes.sort((a, b) => String(a.size).localeCompare(String(b.size), "ko", { numeric: true })) }))
    .sort((a, b) => b.out - a.out || b.in - a.in);
  const sum = (k) => products.reduce((t, g) => t + g[k], 0);
  return { from, to, syncs, span: syncs ? { from: first, to: lastAt } : null, totalOut: sum("out"), totalIn: sum("in"), products, days };
}

// 이카운트는 등록된 IP 에서만 API 를 받는다(테스트 서버 포함). Cloudflare 는 나가는 IP 가 계속 바뀌어
// 직접 호출이 막히므로, 기본은 사무실 맥(등록된 고정 IP)이 받아서 보내 주는 중계 방식이다.
// ECOUNT_DIRECT="true" 면(고정 IP 를 쓸 수 있게 되면) 서버가 직접 가져온다.
export const ecountDirect = (env) => String(env.ECOUNT_DIRECT || "") === "true";

// 사무실 맥이 보낸 이카운트 원본 → 재고 반영. body = { inv: <재고 API 응답>, prod: <품목조회 응답>, error?, api? }
// 인증: 헤더 X-Relay-Key = SHA-256(ECOUNT_API_KEY) 16진수 — 맥과 서버가 같은 키를 갖고 있을 때만 통과.
export async function ecountRelayKey(env) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(env.ECOUNT_API_KEY || "").trim()));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
export async function ecountRelayPush(env, body, dev = "") {
  const label = relayDevLabel(dev);
  const S = env.FIREBASE_DB_SECRET;
  const at = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 16).replace("T", " ");
  await clearReq(env);   // 성공이든 실패든 요청은 처리됨 (실패는 띠에 이유가 뜨고, 다시 누르면 된다)
  if (body && body.error) {
    try { await fetch(`https://${FB_HOST}${ECOUNT_STATUS_PATH}.json?auth=${encodeURIComponent(S)}`, { method: "PUT", body: JSON.stringify({ ok: false, error: `[${label}] ${String(body.error).slice(0, 300)}`, at, by: label }) }); } catch {}
    return { ok: false, recorded: true };
  }
  const inv = ecountRows((body && body.inv) || {}), prod = ecountRows((body && body.prod) || {});
  const got = { ...buildStockItems(inv, prod), test: false, base: (body && body.base) || "" };   // 예전엔 없는 변수 b 를 읽어 매번 실패했다
  return ecountSyncStock(env, label, { got });
}

// ═══════════ 일정 › 플래너 (planner 구역) — 읽기·고치기·넣기·하루 기록·점수·일정으로 보내기 ═══════════
// 앱과 같은 저장(safeSectionWrite: _revs 증가·_sigs 갱신). 앱은 플래너 충돌을 id 기준으로 합치므로 서버에서 고친 칸이 살아남는다.
const PL_ITEM_COLL = { week: "weeks", quarter: "quarters", action: "actions", year: "years", theme: "themes", routine: "routines", score: "scores", plan: "plans", month: "monthReviews", rule: "checkRules" };
const plList = (v) => todoList(v);   // 배열·객체 모두 [key, row]
async function plannerRead(env) { return plannerNormalize(await fbGet("/frw/planner", env.FIREBASE_DB_SECRET)); }
function plPickPlan(P, planId) { return (planId && P.plans.find((p) => p.id === planId || p.title === planId)) || P.plans[0] || null; }
// 묶음 안 한 항목을 고치거나 새로 넣는다 (fn 이 errContent 를 돌려주면 그대로 실패)
async function plannerUpsert(env, coll, id, fn, init) {
  let out = null;
  const plan = await safeSectionWrite("planner", (d) => {
    const list = d && d[coll];
    const hit = plList(list).find(([, r]) => String(r.id) === String(id));
    const cur = hit ? hit[1] : (init ? init() : null);
    if (!cur) return errContent(`${coll} 에 id=${id} 인 항목이 없습니다. get_planner 로 먼저 확인하세요.`);
    const next = fn(JSON.parse(JSON.stringify(cur)));
    if (next && next.isError) return next;
    if (hit && JSON.stringify(next) === JSON.stringify(cur)) { out = cur; return { done: true }; }
    const key = hit ? hit[0] : (Array.isArray(list) || list == null ? String(Array.isArray(list) ? list.length : 0) : `c${Date.now()}`);
    const row = { ...next, updatedAt: Date.now() };
    out = row;
    return {
      patch: { [`${coll}/${key}`]: row },
      apply: (dd) => ({ ...(dd || {}), [coll]: todoWithRow(dd && dd[coll], key, row) }),
      check: (dd) => { const e = plList(dd && dd[coll]).find(([, r]) => String(r.id) === String(id)); return !!e && e[1].updatedAt === row.updatedAt; },
    };
  }, env);
  if (plan.isError) return plan;
  return { row: out, unchanged: !!plan.done };
}
async function plannerDelete(env, coll, id) {
  const plan = await safeSectionWrite("planner", (d) => {
    const list = d && d[coll];
    if (!plList(list).some(([, r]) => String(r.id) === String(id))) return { done: true };
    const nextList = plList(list).map(([, r]) => r).filter((r) => String(r.id) !== String(id));
    return { patch: { [coll]: nextList }, apply: (dd) => ({ ...(dd || {}), [coll]: nextList }), check: (dd) => !plList(dd && dd[coll]).some(([, r]) => String(r.id) === String(id)) };
  }, env);
  return plan;
}
const plWeekBrief = (w, todo) => w && ({ id: w.id, 주차: `W${w.weekNo}`, 기간: `${w.startDate}~${w.endDate}`, 축: w.track, 주제: w.topic,
  주간목표: w.weeklyGoal || "", 산출물: plArr(w.outputs).map((o) => ({ id: o.id, 내용: o.text, 완료: !!o.done })), 외부약속: w.appointment || "", 약속완료: !!w.apptDone,
  마무리: todo ? !!todo.done : !!w.done, 일정연결: todo ? { id: todo.id, 완료: !!todo.done } : null });
const plLinked = (todos, item, type) => { const ids = plArr(item && item.todoIds).map(String); return todos.find((t) => ids.includes(String(t.id))) || todos.find((t) => t.plannerRef && t.plannerRef.type === type && t.plannerRef.id === item.id) || null; };
const plBlockBrief = (b) => ({ id: b.todo ? `todo:${b.todo.id}` : b.id, 이름: b.label, 시작: b.start, 끝: b.end, 완료: !!b.done, ...((b.todo ? b.todo.memo : b.note) ? { 메모: b.todo ? b.todo.memo : b.note } : {}),
  종류: b.todo ? (b.todo.ttOnly ? "시간표 전용 일정" : "일정") : b.stepKey ? `학습 ${b.stepNo}` : b.kind, ...(b.doing ? { 할일: b.doing } : {}), ...(b.aiRole ? { AI역할: b.aiRole } : {}) });

async function toolGetPlanner(args, env) {
  const P = await plannerRead(env);
  const plan = plPickPlan(P, args.planId);
  if (!plan) return errContent("플래너에 계획이 아직 없습니다. 앱의 일정 › 플래너를 한 번 열면 기본 계획이 들어갑니다.");
  const view = String(args.view || "week");
  const date = args.date ? String(args.date) : kstToday();
  if (!isRealDate(date)) return errContent(`date 가 잘못됐습니다: "${date}"`);
  const todos = plList(await fbGet("/frw/todos", env.FIREBASE_DB_SECRET)).map(([, r]) => r);
  const monday = plMonday(date);
  const stats = plWeekStats(P, plan, monday);
  const week = plWeekOf(P, plan, date);
  const yearRec = plRangeOf(P.years, plan, date), quarter = plRangeOf(P.quarters, plan, date);
  const base = { 계획: { id: plan.id, 이름: plan.title, 분류: plan.category, 기간: `${plan.startDate}~${plan.endDate}` }, 날짜: date, 위치: `${yearRec ? yearRec.yearIndex + "년차 · " : ""}${quarter ? "Q" + quarter.q + " · " : ""}W${week ? week.weekNo : plWeekNo(plan, date)}` };
  const ym = date.slice(0, 7), mrec = P.monthReviews.find((m) => m.id === `${plan.id}|${ym}`) || { routines: {} };
  const routines = P.routines.filter((r) => r.planId === plan.id).map((r) => { const d = plRoutineDate(r.rule, ym); return { id: r.id, 할일: r.task, 언제: d ? (d.from === d.to ? d.from : `${d.from}~${d.to}`) : r.when, 소요: r.duration, 완료: !!(mrec.routines || {})["r_" + r.id], 외부앵커: !!r.anchor }; });
  if (view === "day") {
    const log = plLogOf(P, plan, date);
    const day = plDayBlocks(P, plan, date, log);
    const th = plThemeOf(P, plan, date);
    const all = [...day.blocks, ...plTodoBlocks(todos, date)].sort((a, b) => plMin(a.start) - plMin(b.start));
    return textContent({ ...base, 요일: PL_WK[plDow(date)], 모드: { normal: "평소", peak: "성수기 유지(학습 없음)", "peak-study": "성수기 학습일", weekend: "주말" }[day.mode], 주제: th ? { 축: th.track, 내용: th.description, 시간: th.hours } : null,
      블록: all.map(plBlockBrief), 학습완료: !!(log && log.blocks && log.blocks.study && log.blocks.study.done), 세줄기록: (log && log.note3) || {},
      도움말: "블록 수정은 update_planner_item(type:\"block\", date, id, fields:{start,end,label,done,note,doing,aiRole,hidden}). id 가 todo:… 인 것은 일정 — update_todo 로." });
  }
  if (view === "week") {
    const wt = week ? plLinked(todos, week, "week") : null;
    return textContent({ ...base, 주: plWeekBrief(week, wt) || `W${plWeekNo(plan, date)} 세부 계획 없음 — add_planner_item(type:\"week\") 로 넣을 수 있음`,
      실행: { 학습블록: `${stats.study}/${plan.studyTarget || 4}`, 노트: `${stats.note}/${plan.noteTarget || 4}`, 날마다: stats.days.map((d) => ({ 날짜: d.date, 요일: PL_WK[plDow(d.date)], 주제: (plThemeOf(P, plan, d.date) || {}).track || "", 학습: d.study, 노트: d.note, 운동: d.ex, 세줄: d.log })) },
      월간루틴: routines, 다음주차: P.weeks.filter((w) => w.planId === plan.id && w.startDate > monday).sort((a, b) => a.weekNo - b.weekNo).slice(0, 4).map((w) => ({ id: w.id, 주차: `W${w.weekNo}`, 시작: w.startDate, 축: w.track, 주제: w.topic })),
      실행30일: P.actions.filter((a) => a.planId === plan.id).map((a) => { const t = plLinked(todos, a, "action"); return { id: a.id, 내용: a.text, 기간: `${a.date}~${a.endDate || a.date}`, 완료: t ? !!t.done : !!a.done, 일정연결: !!t }; }) });
  }
  if (view === "year" || view === "quarter") {
    const ys = P.years.filter((y) => y.planId === plan.id).sort((a, b) => a.yearIndex - b.yearIndex);
    const qs = P.quarters.filter((q) => q.planId === plan.id).sort((a, b) => a.yearIndex - b.yearIndex || a.q - b.q).map((q) => { const t = plLinked(todos, q, "quarter"); return { id: q.id, 연차: q.yearIndex, 분기: `Q${q.q}`, 월: q.months, 기간: `${q.startDate}~${q.endDate}`, 모드: q.mode, 주당: q.weeklyHours, 과제: q.task, 산출물: q.deliverable, 완료: t ? !!t.done : !!q.done, 외부앵커: q.anchor, 지금: !!(quarter && quarter.id === q.id) }; });
    if (view === "quarter") return textContent({ ...base, 분기: qs, 이번분기주차: quarter ? P.weeks.filter((w) => w.planId === plan.id && w.startDate >= quarter.startDate && w.startDate <= quarter.endDate).sort((a, b) => a.weekNo - b.weekNo).map((w) => ({ id: w.id, 주차: `W${w.weekNo}`, 시작: w.startDate, 축: w.track, 주제: w.topic })) : [] });
    return textContent({ ...base, 증명: plArr(plan.proofs), 목표선: plArr(plan.targets), 연차: ys.map((y) => ({ id: y.id, 연차: y.yearIndex, 기간: y.period, 테마: y.theme, 축별: y.items })), 분기: qs });
  }
  if (view === "dashboard") {
    const scores = P.scores.filter((x) => x.planId === plan.id).sort((a, b) => String(a.date).localeCompare(String(b.date)));
    const logs = P.dayLogs.filter((l) => l.planId === plan.id);
    return textContent({ ...base, 이번주: { 학습블록: `${stats.study}/${plan.studyTarget || 4}`, 노트: `${stats.note}/${plan.noteTarget || 4}` },
      이번달외부앵커: routines.some((r) => r.외부앵커 && r.완료) ? "완료" : "미정", 이번분기산출물: quarter ? { 내용: quarter.deliverable, 완료: !!(plLinked(todos, quarter, "quarter") || quarter).done } : null,
      점수: scores.map((x) => ({ id: x.id, 날짜: x.date, 점수: x.score, 메모: x.note || "" })), 목표선: plArr(plan.targets),
      누적: { 학습블록: logs.filter((l) => l.blocks && l.blocks.study && l.blocks.study.done).length, 노트: logs.filter((l) => l.steps && l.steps.s2).length, 진단기록: scores.length },
      점검기준: P.checkRules.filter((r) => r.planId === plan.id).map((r) => ({ 주기: r.cycle, 지표: r.metric, 기준: r.standard })) });
  }
  if (view === "plan") {
    return textContent({ ...base, 계획들: P.plans.map((p) => ({ id: p.id, 이름: p.title, 분류: p.category, 기간: `${p.startDate}~${p.endDate}` })), 요일주제: P.themes.filter((t) => t.planId === plan.id).map((t) => ({ id: t.id, 요일: PL_WK[t.weekday], 축: t.track, 내용: t.description, 시간: t.hours })),
      하루틀: P.dayTemplates.filter((t) => t.planId === plan.id).map((t) => ({ id: t.id, 모드: t.mode, 블록: plArr(t.blocks).map((b) => ({ id: b.id, 이름: b.label, 시작: b.start, 끝: b.end, 종류: b.kind, 단계: plArr(b.steps).map((x) => ({ key: x.key, 이름: x.label, 분: x.mins, 할일: x.doing })) })) })), 설정: { 학습목표: plan.studyTarget, 노트목표: plan.noteTarget, 성수기월: plan.peakMonths, 성수기학습요일: plan.peakStudyDays } });
  }
  return errContent(`view 는 day·week·year·quarter·dashboard·plan 중 하나입니다 (받은 값: ${view})`);
}

// 연결된 일정 완료도 같이 (앱과 같이 노션까지)
async function plSyncTodoDone(env, item, type, done) {
  const todos = plList(await fbGet("/frw/todos", env.FIREBASE_DB_SECRET)).map(([, r]) => r);
  const t = plLinked(todos, item, type);
  if (!t || !!t.done === !!done) return null;
  await toolUpdateTodo({ id: t.id, done: !!done }, env);
  return t.id;
}

async function toolUpdatePlannerItem(args, env) {
  const type = String(args.type || ""), f = args.fields && typeof args.fields === "object" ? args.fields : {};
  const P = await plannerRead(env);
  const plan = plPickPlan(P, args.planId);
  if (!plan) return errContent("플래너에 계획이 없습니다.");
  const pick = (o, keys) => Object.fromEntries(keys.filter((k) => f[k] !== undefined).map((k) => [k, f[k]]));
  const timeOk = (v) => v === undefined || /^([01]?\d|2[0-3]):[0-5]\d$/.test(String(v));
  // 주차 id 는 "W3" 처럼 써도 된다
  let id = args.id != null ? String(args.id) : "";
  if (type === "week" && /^w?\d+$/i.test(id)) { const n = Number(id.replace(/\D/g, "")); const w = P.weeks.find((x) => x.planId === plan.id && x.weekNo === n); if (w) id = w.id; }
  if (f.delete === true && ["week", "action", "score", "quarter"].includes(type)) {
    const r = await plannerDelete(env, PL_ITEM_COLL[type], id); if (r.isError) return r;
    return textContent({ 결과: "삭제", 종류: type, id });
  }
  if (type === "week" || type === "quarter" || type === "action" || type === "year" || type === "theme" || type === "rule") {
    const allow = { week: ["topic", "track", "weeklyGoal", "appointment", "apptDone", "deliverable", "startDate", "endDate"], quarter: ["task", "deliverable", "anchor", "mode", "weeklyHours", "months", "startDate", "endDate"],
      action: ["text", "date", "endDate"], year: ["theme", "period"], theme: ["track", "label", "description", "hours"], rule: ["cycle", "metric", "standard"] }[type];
    const ch = pick(f, allow);
    const r = await plannerUpsert(env, PL_ITEM_COLL[type], id, (cur) => {
      const n = { ...cur, ...ch };
      if (type === "week" && f.deliverable !== undefined) { const old = plArr(cur.outputs); n.outputs = String(f.deliverable).split(" · ").filter(Boolean).map((text, j) => ({ id: `o${j + 1}`, text, done: !!(old.find((o) => o.text === text) || {}).done })); }
      if (type === "week" && Array.isArray(f.outputs)) n.outputs = plArr(n.outputs).map((o) => { const u = f.outputs.find((x) => x && (x.id === o.id || x.text === o.text)); return u && u.done !== undefined ? { ...o, done: !!u.done } : o; });
      if (type === "year" && f.items && typeof f.items === "object") n.items = { ...(cur.items || {}), ...f.items };
      if (f.done !== undefined && ["week", "quarter", "action"].includes(type)) n.done = !!f.done;
      return n;
    });
    if (r.isError) return r;
    let todoSync = null;
    if (f.done !== undefined && ["week", "quarter", "action"].includes(type)) todoSync = await plSyncTodoDone(env, r.row, type, f.done);
    return textContent({ 결과: r.unchanged ? "변경 없음" : "수정", 종류: type, 항목: type === "week" ? plWeekBrief(r.row) : r.row, ...(todoSync ? { 연결된일정도완료변경: todoSync } : {}) });
  }
  if (type === "routine") {
    const ym = String(f.month || kstToday().slice(0, 7));
    const rt = P.routines.find((x) => x.id === id || x.rule === id);
    if (!rt) return errContent(`월간 루틴 id 가 없습니다: ${id}`);
    if (f.done === undefined) {
      const r = await plannerUpsert(env, "routines", rt.id, (cur) => ({ ...cur, ...pick(f, ["task", "when", "duration"]) })); if (r.isError) return r;
      return textContent({ 결과: "루틴 수정", 루틴: r.row });
    }
    const mid = `${plan.id}|${ym}`;
    const r = await plannerUpsert(env, "monthReviews", mid, (cur) => ({ ...cur, routines: { ...(cur.routines || {}), ["r_" + rt.id]: !!f.done } }), () => ({ id: mid, planId: plan.id, month: ym, routines: {}, learned: "", unknown: "", nextAnchor: "" }));
    if (r.isError) return r;
    return textContent({ 결과: `${ym} 루틴 ${f.done ? "완료" : "완료 취소"}`, 루틴: rt.task });
  }
  if (type === "month") {
    const ym = /^\d{4}-\d{2}$/.test(id) ? id : kstToday().slice(0, 7), mid = `${plan.id}|${ym}`;
    const r = await plannerUpsert(env, "monthReviews", mid, (cur) => ({ ...cur, ...pick(f, ["learned", "unknown", "nextAnchor"]) }), () => ({ id: mid, planId: plan.id, month: ym, routines: {}, learned: "", unknown: "", nextAnchor: "" }));
    if (r.isError) return r;
    return textContent({ 결과: `${ym} 월간 1페이지 저장`, 내용: pick(r.row, ["learned", "unknown", "nextAnchor"]) });
  }
  if (type === "block") {
    const date = String(args.date || "");
    if (!isRealDate(date)) return errContent("block 은 date(YYYY-MM-DD)가 필요합니다.");
    if (!timeOk(f.start) || !timeOk(f.end)) return errContent("start·end 는 HH:MM 형식입니다.");
    const log = plLogOf(P, plan, date);
    const blocks = plDayBlocks(P, plan, date, log).blocks;
    const b = blocks.find((x) => x.id === id);
    if (!b) return errContent(`${date} 에 id=${id} 블록이 없습니다. get_planner(view:"day", date) 로 id 를 확인하세요. (일정 블록은 update_todo)`);
    const lid = `${plan.id}|${date}`;
    const r = await plannerUpsert(env, "dayLogs", lid, (l) => {
      const n = { ...l, blocks: { ...(l.blocks || {}) }, steps: { ...(l.steps || {}) }, extra: { ...(l.extra || {}) } };
      if (b.custom) { n.extra[b.id] = { ...(n.extra[b.id] || {}), ...pick(f, ["start", "end", "label", "done", "note"]) }; if (f.hidden) delete n.extra[b.id]; return n; }
      const o = { ...(n.blocks[b.id] || {}) };
      ["start", "end", "label", "hidden", "note"].forEach((k) => { if (f[k] !== undefined) o[k] = k === "note" ? String(f[k]).slice(0, 500) : f[k]; });
      if (f.doing !== undefined && b.parentId) { const po = { ...(n.blocks[b.parentId] || {}) }; po.stepText = { ...(po.stepText || {}), [b.stepKey]: String(f.doing) }; n.blocks[b.parentId] = po; }
      if (f.aiRole !== undefined && b.parentId) { const po = { ...(n.blocks[b.parentId] || {}) }; po.aiText = { ...(po.aiText || {}), [b.stepKey]: String(f.aiRole) }; n.blocks[b.parentId] = po; }
      if (f.done !== undefined) {
        if (b.stepKey) { n.steps[b.stepKey] = !!f.done; const all = plArr(b.groupKeys).every((k) => n.steps[k]); n.blocks[b.parentId] = { ...(n.blocks[b.parentId] || {}), done: all }; }
        else o.done = !!f.done;
      }
      n.blocks[b.id] = { ...(n.blocks[b.id] || {}), ...o };
      return n;
    }, () => ({ id: lid, planId: plan.id, date, blocks: {}, steps: {}, note3: {} }));
    if (r.isError) return r;
    const after = plDayBlocks(plannerNormalize({ ...P, dayLogs: [...P.dayLogs.filter((x) => x.id !== lid), r.row] }), plan, date, r.row).blocks.find((x) => x.id === id);
    return textContent({ 결과: "블록 수정 (이 날만)", 날짜: date, 블록: after ? plBlockBrief(after) : "숨김" });
  }
  if (type === "template") {
    const mode = f.mode === "peak" ? "peak" : "normal";
    if (!timeOk(f.start) || !timeOk(f.end)) return errContent("start·end 는 HH:MM 형식입니다.");
    const tpl = P.dayTemplates.find((t) => t.planId === plan.id && t.mode === mode);
    if (!tpl) return errContent("하루 틀이 없습니다.");
    const r = await plannerUpsert(env, "dayTemplates", tpl.id, (t) => {
      let blocks = plArr(t.blocks);
      const [bid, sk] = id.split("_");
      if (f.delete === true) blocks = blocks.filter((b) => b.id !== id);
      else if (sk) blocks = blocks.map((b) => b.id !== bid ? b : { ...b, steps: plArr(b.steps).map((x) => x.key !== sk ? x : { ...x, ...pick(f, ["start", "end", "doing", "aiRole"]), ...(f.label ? { label: f.label } : {}), ...(f.start && f.end ? { mins: plMin(f.end) - plMin(f.start) } : {}) }) });
      else if (blocks.some((b) => b.id === id)) blocks = blocks.map((b) => b.id !== id ? b : { ...b, ...pick(f, ["start", "end", "label", "note"]) });
      else if (f.start && f.end && f.label) blocks = [...blocks, { id: id || `c${Date.now()}`, start: f.start, end: f.end, label: f.label, kind: "custom" }];
      else return errContent(`틀에 id=${id} 블록이 없습니다 (새로 넣으려면 start·end·label 을 모두).`);
      return { ...t, blocks: blocks.sort((a, b) => plMin(a.start) - plMin(b.start)) };
    });
    if (r.isError) return r;
    return textContent({ 결과: `하루 틀(${mode === "peak" ? "성수기 유지" : "평소"}) 수정 — 앞으로의 모든 날에 적용`, 블록: plArr(r.row.blocks).map((b) => ({ id: b.id, 이름: b.label, 시작: b.start, 끝: b.end })) });
  }
  if (type === "plan") {
    const r = await plannerUpsert(env, "plans", plan.id, (p) => {
      const n = { ...p, ...pick(f, ["title", "weeklyHours", "studyTarget", "noteTarget", "autoMonday", "endDate"]) };
      if (f.proofs && typeof f.proofs === "object") n.proofs = plArr(p.proofs).map((x) => f.proofs[x.key] !== undefined ? { ...x, value: Number(f.proofs[x.key]) || 0 } : x);
      return n;
    });
    if (r.isError) return r;
    return textContent({ 결과: "계획 설정 수정", 계획: pick(r.row, ["title", "weeklyHours", "studyTarget", "noteTarget", "autoMonday"]), 증명: plArr(r.row.proofs) });
  }
  return errContent("type 은 week·quarter·action·year·theme·rule·routine·month·block·template·plan 중 하나입니다.");
}

async function toolAddPlannerItem(args, env) {
  const type = String(args.type || ""), f = args.fields && typeof args.fields === "object" ? args.fields : {};
  const token = args.token != null && String(args.token).trim() ? String(args.token).trim().slice(0, 64) : null;
  const P = await plannerRead(env);
  const plan = plPickPlan(P, args.planId);
  if (!plan) return errContent("플래너에 계획이 없습니다.");
  const coll = PL_ITEM_COLL[type];
  if (token && coll && P[coll].some((x) => x.campusToken === token)) return textContent({ 결과: "이미 반영됨 (같은 token)" });
  const now = Date.now();
  if (type === "block") {
    // 그 날만의 일정 — 앱처럼 「시간표에만 있는 항목」(달력·노션에는 안 올림)
    const date = String(f.date || args.date || ""), start = String(f.start || ""), end = String(f.end || "");
    if (!isRealDate(date) || plMin(start) == null || plMin(end) == null || plMin(end) <= plMin(start)) return errContent("block 은 fields.date(YYYY-MM-DD)·start·end(HH:MM, 끝이 뒤)·label 이 필요합니다.");
    const label = String(f.label || "").trim(); if (!label) return errContent("label(이름)이 필요합니다.");
    let row = null;
    const plan2 = await safeSectionWrite("todos", (d) => {
      if (token && todoList(d).some(([, r]) => r.campusToken === token)) return { done: true };
      const ids = new Set(todoList(d).map(([, r]) => String(r.id))); let id = now; while (ids.has(String(id))) id++;
      const key = Array.isArray(d) || d == null ? String(Array.isArray(d) ? d.length : 0) : `c${id}`;
      row = { id, date, endDate: "", text: label, memo: "", done: false, createdAt: id, atts: [], ttOnly: true, startMin: plMin(start), durMin: plMin(end) - plMin(start), ...(token ? { campusToken: token } : {}) };
      return { patch: { [key]: row }, apply: (dd) => todoWithRow(dd, key, row), check: (dd) => !!findRecordKey(dd, id) };
    }, env);
    if (plan2.isError) return plan2;
    if (plan2.done) return textContent({ 결과: "이미 반영됨 (같은 token)" });
    return textContent({ 결과: "하루 시간표에 추가 (일정 탭 타임테이블에만, 달력·노션 안 올림)", 일정: { id: row.id, 날짜: date, 시작: start, 끝: end, 이름: label } });
  }
  let item = null;
  if (type === "week") {
    const startDate = String(f.startDate || ""); if (!isRealDate(startDate)) return errContent("week 는 fields.startDate(그 주 월요일 YYYY-MM-DD)가 필요합니다.");
    const mon = plMonday(startDate), weekNo = Number(f.weekNo) || plWeekNo(plan, mon);
    if (P.weeks.some((w) => w.planId === plan.id && w.startDate === mon)) return errContent(`${mon} 주(W${weekNo})는 이미 있습니다 — update_planner_item(type:"week") 로 고치세요.`);
    const deliverable = String(f.deliverable || "");
    item = { id: `${plan.id}-w${weekNo}`, planId: plan.id, weekNo, startDate: mon, endDate: plAdd(mon, 6), track: String(f.track || ""), topic: String(f.topic || ""), deliverable, appointment: String(f.appointment || ""),
      outputs: deliverable.split(" · ").filter(Boolean).map((text, j) => ({ id: `o${j + 1}`, text, done: false })), apptDone: false, weeklyGoal: String(f.weeklyGoal || ""), todoIds: [], done: false };
    if (P.weeks.some((w) => w.id === item.id)) item.id = `${plan.id}-w${weekNo}-${now}`;
  } else if (type === "action") {
    if (!isRealDate(String(f.date || "")) || !String(f.text || "").trim()) return errContent("action 은 fields.text·date(YYYY-MM-DD)가 필요합니다 (endDate 선택).");
    item = { id: `${plan.id}-a${now}`, planId: plan.id, text: String(f.text).trim(), date: String(f.date), endDate: isRealDate(String(f.endDate || "")) ? String(f.endDate) : "", done: false, todoIds: [] };
  } else if (type === "quarter") {
    const yi = Number(f.yearIndex), q = Number(f.q);
    if (!(yi >= 1) || !(q >= 1 && q <= 4) || !isRealDate(String(f.startDate || "")) || !isRealDate(String(f.endDate || ""))) return errContent("quarter 는 fields.yearIndex·q(1~4)·startDate·endDate 가 필요합니다.");
    item = { id: `${plan.id}-y${yi}q${q}`, planId: plan.id, yearIndex: yi, q, months: String(f.months || ""), startDate: f.startDate, endDate: f.endDate, mode: String(f.mode || ""), weeklyHours: String(f.weeklyHours || ""), task: String(f.task || ""), deliverable: String(f.deliverable || ""), anchor: String(f.anchor || ""), done: false, todoIds: [] };
    if (P.quarters.some((x) => x.id === item.id)) return errContent(`${yi}년차 Q${q} 는 이미 있습니다 — update_planner_item(type:"quarter") 로 고치세요.`);
  } else return errContent("type 은 week·action·quarter·block 중 하나입니다.");
  if (token) item.campusToken = token;
  const r = await plannerUpsert(env, coll, item.id, (x) => x, () => item);
  if (r.isError) return r;
  return textContent({ 결과: "추가", 종류: type, 항목: type === "week" ? plWeekBrief(r.row) : r.row });
}

async function toolLogDay(args, env) {
  const P = await plannerRead(env);
  const plan = plPickPlan(P, args.planId);
  if (!plan) return errContent("플래너에 계획이 없습니다.");
  const date = String(args.date || kstToday());
  if (!isRealDate(date)) return errContent(`date 가 잘못됐습니다: "${date}"`);
  const note3 = args.note3 && typeof args.note3 === "object" ? args.note3 : null;
  const done = Array.isArray(args.blocksDone) ? args.blocksDone.map(String) : [];
  const undone = Array.isArray(args.blocksUndone) ? args.blocksUndone.map(String) : [];
  const blocks = plDayBlocks(P, plan, date, plLogOf(P, plan, date)).blocks;
  const unknown = [...done, ...undone].filter((id) => !blocks.some((b) => b.id === id));
  if (unknown.length) return errContent(`${date} 에 없는 블록 id: ${unknown.join(", ")} — get_planner(view:"day") 로 확인하세요.`);
  const lid = `${plan.id}|${date}`;
  const r = await plannerUpsert(env, "dayLogs", lid, (l) => {
    const n = { ...l, blocks: { ...(l.blocks || {}) }, steps: { ...(l.steps || {}) }, extra: { ...(l.extra || {}) } };
    if (note3) n.note3 = { ...(l.note3 || {}), ...Object.fromEntries(["did", "learned", "next"].filter((k) => note3[k] !== undefined).map((k) => [k, String(note3[k]).slice(0, 500)])) };
    const set = (id, v) => { const b = blocks.find((x) => x.id === id); if (!b) return; if (b.custom) n.extra[id] = { ...(n.extra[id] || {}), done: v }; else if (b.stepKey) n.steps[b.stepKey] = v; else n.blocks[id] = { ...(n.blocks[id] || {}), done: v }; };
    done.forEach((id) => set(id, true)); undone.forEach((id) => set(id, false));
    blocks.filter((b) => b.stepKey).forEach((b) => { n.blocks[b.parentId] = { ...(n.blocks[b.parentId] || {}), done: plArr(b.groupKeys).every((k) => n.steps[k]) }; });
    return n;
  }, () => ({ id: lid, planId: plan.id, date, blocks: {}, steps: {}, note3: {} }));
  if (r.isError) return r;
  const after = plDayBlocks(plannerNormalize({ ...P, dayLogs: [...P.dayLogs.filter((x) => x.id !== lid), r.row] }), plan, date, r.row).blocks;
  return textContent({ 결과: r.unchanged ? "변경 없음" : "하루 기록 저장", 날짜: date, 세줄기록: r.row.note3 || {}, 완료블록: after.filter((b) => b.done).map((b) => b.id), 학습완료: !!(r.row.blocks && r.row.blocks.study && r.row.blocks.study.done) });
}

async function toolAddScore(args, env) {
  const P = await plannerRead(env);
  const plan = plPickPlan(P, args.planId);
  if (!plan) return errContent("플래너에 계획이 없습니다.");
  const date = String(args.date || kstToday()), score = Number(args.score);
  if (!isRealDate(date)) return errContent(`date 가 잘못됐습니다: "${date}"`);
  if (!Number.isFinite(score) || score < 0 || score > 100) return errContent("score 는 0~100 숫자입니다.");
  const token = args.token != null && String(args.token).trim() ? String(args.token).trim().slice(0, 64) : null;
  if (token && P.scores.some((x) => x.campusToken === token)) return textContent({ 결과: "이미 반영됨 (같은 token)" });
  const id = `${plan.id}-sc${Date.now()}`;
  const row = { id, planId: plan.id, date, score: Math.round(score * 10) / 10, note: String(args.note || "").slice(0, 200), createdAt: Date.now(), ...(token ? { campusToken: token } : {}) };
  const r = await plannerUpsert(env, "scores", id, (x) => x, () => row);
  if (r.isError) return r;
  return textContent({ 결과: "진단 점수 기록", 점수: { id, 날짜: date, 점수: row.score, 메모: row.note }, 기록수: P.scores.filter((x) => x.planId === plan.id).length + 1 });
}

async function toolPushToTodos(args, env) {
  const type = String(args.type || "");
  if (!["week", "quarter", "action"].includes(type)) return errContent("type 은 week·quarter·action 중 하나입니다.");
  const P = await plannerRead(env);
  const plan = plPickPlan(P, args.planId);
  if (!plan) return errContent("플래너에 계획이 없습니다.");
  let id = String(args.id || "");
  if (type === "week" && /^w?\d+$/i.test(id)) { const n = Number(id.replace(/\D/g, "")); const w = P.weeks.find((x) => x.planId === plan.id && x.weekNo === n); if (w) id = w.id; }
  const coll = PL_ITEM_COLL[type], item = P[coll].find((x) => x.id === id);
  if (!item) return errContent(`${type} id=${id} 가 없습니다. get_planner 로 확인하세요.`);
  const todos = plList(await fbGet("/frw/todos", env.FIREBASE_DB_SECRET)).map(([, r]) => r);
  const had = plLinked(todos, item, type);
  if (had) return textContent({ 결과: "이미 일정에 있음 (중복 안 만듦)", 일정: todoBrief(had) });
  const short = plan.short || plan.title;
  const spec = type === "week"
    ? { date: item.startDate, endDate: item.endDate, text: `W${item.weekNo} ${item.topic}${item.weeklyGoal ? ` — ${item.weeklyGoal}` : ""}`, memo: `[${short} W${item.weekNo}] 산출물: ${plArr(item.outputs).map((o) => o.text).join(" · ")}${item.appointment ? ` / 외부 약속: ${item.appointment}` : ""}` }
    : type === "quarter"
      ? { date: item.startDate, endDate: item.endDate, text: `Q${item.q} 산출물 — ${item.deliverable}`, memo: `[${short} ${item.yearIndex}년차 Q${item.q}] 외부 앵커: ${item.anchor}` }
      : { date: item.date, endDate: item.endDate, text: item.text, memo: `[${short} 30일 실행]` };
  // 앱의 「일정으로 보내기」와 같은 칸 (category·memo·plannerRef) + 노션
  const token = `planner:${type}:${item.id}`;
  const added = await toolAddTodo({ ...spec, category: plan.category || "", token }, env);
  if (added.isError) return added;
  const all = plList(await fbGet("/frw/todos", env.FIREBASE_DB_SECRET)).map(([, r]) => r);
  const made = all.find((t) => t.campusToken === token);
  if (made) {
    await safeSectionWrite("todos", (d) => {
      const g = findRecordKey(d, made.id); if (!g || g.record.plannerRef) return { done: true };
      const row = { ...g.record, plannerRef: { planId: plan.id, type, id: item.id } };
      return { patch: { [g.key]: row }, apply: (dd) => todoWithRow(dd, g.key, row), check: (dd) => { const h = findRecordKey(dd, made.id); return !!h && !!h.record.plannerRef; } };
    }, env);
    await plannerUpsert(env, coll, item.id, (x) => ({ ...x, todoIds: [...plArr(x.todoIds), made.id] }));
  }
  let obj = {}; try { obj = JSON.parse(added.content[0].text); } catch {}
  return textContent({ ...obj, 결과: "플래너 → 일정으로 보냄", 연결: made ? `${type} ${item.id} ↔ 일정 ${made.id}` : "연결 실패" });
}

// 하루 시간표 한 번에 — 플래너 블록 옮기기·빼기 + 새 일정(타임테이블 전용) 넣기
async function toolSetDayTimetable(args, env) {
  const P = await plannerRead(env);
  const plan = plPickPlan(P, args.planId);
  if (!plan) return errContent("플래너에 계획이 없습니다.");
  const date = String(args.date || "");
  if (!isRealDate(date)) return errContent(`date 가 잘못됐습니다: "${date}" (YYYY-MM-DD, 필수)`);
  const items = Array.isArray(args.items) ? args.items.slice(0, 40) : [];
  const hide = Array.isArray(args.hideBlocks) ? args.hideBlocks.map(String) : [];
  const token = args.token != null && String(args.token).trim() ? String(args.token).trim().slice(0, 64) : null;
  const tm = (v) => /^([01]?\d|2[0-3]):[0-5]\d$/.test(String(v || ""));
  for (const it of items) if (!tm(it.start) || !tm(it.end) || plMin(it.end) <= plMin(it.start)) return errContent(`시각이 잘못된 줄이 있습니다: ${JSON.stringify(it)} (HH:MM, 끝이 시작보다 뒤)`);
  const blocks = plDayBlocks(P, plan, date, plLogOf(P, plan, date)).blocks;
  const moves = items.filter((it) => it.blockId), adds = items.filter((it) => !it.blockId);
  const bad = [...moves.map((m) => String(m.blockId)), ...hide].filter((id) => !blocks.some((b) => b.id === id && !b.custom));
  if (bad.length) return errContent(`${date} 에 없는 플래너 블록 id: ${bad.join(", ")} — get_planner(view:"day") 로 확인하세요.`);
  if (adds.some((it) => !String(it.label || "").trim())) return errContent("새 일정 줄에는 label(이름)이 필요합니다.");
  // 1) 플래너 블록 (그 날만)
  if (moves.length || hide.length) {
    const lid = `${plan.id}|${date}`;
    const r = await plannerUpsert(env, "dayLogs", lid, (l) => {
      const n = { ...l, blocks: { ...(l.blocks || {}) } };
      moves.forEach((m) => { n.blocks[m.blockId] = { ...(n.blocks[m.blockId] || {}), start: m.start, end: m.end, ...(m.label ? { label: String(m.label) } : {}), hidden: false }; });
      hide.forEach((id) => { n.blocks[id] = { ...(n.blocks[id] || {}), hidden: true }; });
      return n;
    }, () => ({ id: lid, planId: plan.id, date, blocks: {}, steps: {}, note3: {} }));
    if (r.isError) return r;
  }
  // 2) 새 일정 — 타임테이블 전용(ttOnly). clearPrevious 면 이 도구로 그 날 넣었던 것부터 지운다
  let added = 0, removed = 0;
  if (adds.length || args.clearPrevious) {
    const plan2 = await safeSectionWrite("todos", (d) => {
      if (token && todoList(d).some(([, r]) => r.campusToken === token)) return { done: true };
      let rows = todoList(d).map(([, r]) => r);
      const before = rows.length;
      if (args.clearPrevious) rows = rows.filter((r) => !(r.ttOnly && r.dayTimetable && r.date === date));
      removed = before - rows.length;
      const ids = new Set(rows.map((r) => String(r.id))); let id = Date.now();
      adds.forEach((it, i) => {
        while (ids.has(String(id))) id++; ids.add(String(id));
        rows.push({ id, date, endDate: "", text: String(it.label).trim().slice(0, 200), memo: "", done: false, createdAt: id, atts: [], ttOnly: true, dayTimetable: true,
          startMin: plMin(it.start), durMin: plMin(it.end) - plMin(it.start), ...(token && i === 0 ? { campusToken: token } : {}) });
        id++;
      });
      added = adds.length;
      const want = rows.length;
      return { replace: true, patch: {}, apply: () => rows, check: (dd) => todoList(dd).length === want };
    }, env);
    if (plan2.isError) return plan2;
    if (plan2.done) return textContent({ 결과: "이미 반영됨 (같은 token)" });
  }
  const view = await toolGetPlanner({ view: "day", date, planId: plan.id }, env);
  let day = {}; try { day = JSON.parse(view.content[0].text); } catch {}
  return textContent({ 결과: "하루 시간표 반영", 날짜: date, 옮긴블록: moves.map((m) => m.blockId), 뺀블록: hide, 새일정: added, 지운일정: removed, 지금시간표: day.블록 || [] });
}

async function toolDeletePlannerItem(args, env) {
  const type = String(args.type || ""), id0 = String(args.id || "");
  if (!id0) return errContent("id 가 필요합니다.");
  const P = await plannerRead(env);
  const plan = plPickPlan(P, args.planId);
  if (!plan) return errContent("플래너에 계획이 없습니다.");
  if (id0.startsWith("todo:")) return await toolDeleteTodo({ id: id0.slice(5) }, env);
  if (["week", "quarter", "action", "score"].includes(type)) {
    let id = id0;
    if (type === "week" && /^w?\d+$/i.test(id)) { const n = Number(id.replace(/\D/g, "")); const w = P.weeks.find((x) => x.planId === plan.id && x.weekNo === n); if (w) id = w.id; }
    const coll = PL_ITEM_COLL[type], it = P[coll].find((x) => x.id === id);
    if (!it) return textContent({ 결과: "이미 없음", 종류: type, id });
    const r = await plannerDelete(env, coll, id); if (r.isError) return r;
    return textContent({ 결과: "삭제", 종류: type, id, 내용: it.topic || it.text || it.deliverable || (it.score != null ? `${it.date} ${it.score}%` : ""), 참고: plArr(it.todoIds).length ? "연결된 일정은 그대로 있습니다 — 지우려면 delete_todo" : undefined });
  }
  if (type === "block") return await toolUpdatePlannerItem({ type: "block", id: id0, date: args.date, planId: plan.id, fields: { hidden: true } }, env);
  if (type === "template") return await toolUpdatePlannerItem({ type: "template", id: id0, planId: plan.id, fields: { mode: args.mode === "peak" ? "peak" : "normal", delete: true } }, env);
  return errContent("type 은 week·quarter·action·score·block·template 중 하나입니다.");
}
