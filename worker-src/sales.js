// ── 이카운트 판매현황 (엑셀로 가져오기) ──
// 이카운트 OpenAPI 에 판매 「조회」가 없어서, 앱 재고 탭에 판매현황 엑셀을 끌어다 놓으면 앱이 읽어 여기로 보낸다.
//   /frw_sales/<YYYY-MM-DD> = [ { d, c(거래처), code, name, spec, qty, price, supply(공급가), vat, total(합계), wh(창고), slip?, no? } ]
//   두 가지 엑셀을 받는다: 품목 줄(수량 있음) / 「판매조회」 전표 목록(slip:true — 전표당 금액합계만, 품목별 수량 없음)
//   /frw_sales_meta        = { imports: [ { at, fileName, from, to, count, qty, total } ](최근 30회), ranges: [ { from, to } ](들어온 기간 전부 — 30회가 지나도 남는다) }
// 같은 기간을 다시 올리면 그 기간의 날짜들을 통째로 바꾼다 → 중복 없이 몇 번이고 다시 올려도 된다.

const FB_HOST = "njsafety-2ee24-default-rtdb.asia-southeast1.firebasedatabase.app";   // mcp.js·worker.js 와 같게
const SALES_PATH = "/frw_sales";
const META_PATH = "/frw_sales_meta";
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const n = (v) => { const x = Number(String(v ?? "").replace(/[,\s원]/g, "")); return Number.isFinite(x) ? x : 0; };
const str = (v, max = 80) => String(v ?? "").trim().slice(0, max);
const url = (path, S, q = "") => `https://${FB_HOST}${path}.json?${q ? q + "&" : ""}auth=${encodeURIComponent(S)}`;
const addDay = (d, k) => { const t = new Date(d + "T00:00:00Z"); t.setUTCDate(t.getUTCDate() + k); return t.toISOString().slice(0, 10); };
const kstNow = () => new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 16).replace("T", " ");

// 겹치거나 맞닿은 기간을 하나로 잇는다
function mergeRanges(list) {
  const out = [];
  for (const x of (list || []).filter((i) => i && DAY.test(i.from || "") && DAY.test(i.to || "") && i.from <= i.to).sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : 0))) {
    const l = out[out.length - 1];
    if (l && x.from <= addDay(l.to, 1)) { if (x.to > l.to) l.to = x.to; } else out.push({ from: x.from, to: x.to });
  }
  return out;
}
const arr = (v) => (Array.isArray(v) ? v : v && typeof v === "object" ? Object.values(v) : []);
const metaRanges = (meta) => [...arr(meta && meta.ranges), ...arr(meta && meta.imports)];
// from~to 가운데 자료가 들어온 기간. 예전에는 최근 30회 기록만 남겨서, 그보다 앞서 올린 달은 매출이 있는데도 「엑셀 없음」으로 보였다(2026-12-30).
// 이미 밀려난 기록은 되살릴 수 없어서, 한 달 넘게 지난 날은 판매가 있는 날들로 미루어 잇는다(빈 날이 10일 넘게 이어지면 잇지 않는다).
export function coveredSpans(meta, from, to, saleDays, today = kstNow().slice(0, 10)) {
  const old = addDay(today, -31), GAP = 10, guess = [];
  const days = (saleDays || []).filter((d) => DAY.test(d) && d <= old).sort();
  for (const d of days) { const l = guess[guess.length - 1]; if (l && d <= addDay(l.to, GAP)) l.to = d; else guess.push({ from: d, to: d }); }
  if (guess.length) {
    const a = guess[0], z = guess[guess.length - 1];
    if (a.from <= addDay(from, 5)) a.from = from;                       // 1월 1일처럼 달 첫머리가 쉬는 날인 때
    if (to <= old && z.to >= addDay(to, -5)) z.to = to;
  }
  return mergeRanges([...metaRanges(meta), ...guess]).filter((i) => i.to >= from && i.from <= to)
    .map((i) => ({ from: i.from < from ? from : i.from, to: i.to > to ? to : i.to }));
}

export async function salesImport(env, body) {
  const S = env.FIREBASE_DB_SECRET;
  const from = String(body && body.from || ""), to = String(body && body.to || "");
  if (!DAY.test(from) || !DAY.test(to) || from > to) return { ok: false, error: "기간(from·to)이 잘못됐습니다" };
  const span = Math.round((Date.parse(to) - Date.parse(from)) / 86400e3) + 1;
  if (span > 800) return { ok: false, error: "한 번에 800일까지만 올릴 수 있습니다" };
  const raw = Array.isArray(body.rows) ? body.rows : [];
  if (raw.length > 20000) return { ok: false, error: "행이 너무 많습니다 (2만 줄까지)" };
  const byDay = {};
  for (const r of raw) {
    const d = String(r && r.d || "");
    if (!DAY.test(d) || d < from || d > to) continue;
    const row = { d, c: str(r.c), code: str(r.code, 40), name: str(r.name, 120), spec: str(r.spec, 40), qty: n(r.qty), price: n(r.price), supply: n(r.supply), vat: n(r.vat), total: n(r.total), wh: str(r.wh, 30) };
    if (r.slip) { row.slip = true; row.no = str(r.no, 10); }
    if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(r.w || "")) row.w = r.w;   // 이카운트에 마지막으로 입력·수정한 시각 (판매 로봇)
    if (Number(r.v) > 0) row.v = Math.round(Number(r.v));                    // 고친 횟수+1 — 1 이면 w 가 처음 입력한 시각   // 「판매조회」 전표 목록 — 품목별 수량 없음 (품목명은 「○○ 외 n건」 요약)
    if (!row.name && !row.code) continue;
    (byDay[d] = byDay[d] || []).push(row);
  }
  // 기간 안의 모든 날짜를 바꾼다 (판매가 없던 날은 지운다)
  const patch = {};
  for (let d = from; d <= to; d = addDay(d, 1)) patch[d] = byDay[d] || null;
  const r = await fetch(url(SALES_PATH, S), { method: "PATCH", body: JSON.stringify(patch) });
  if (!r.ok) return { ok: false, error: `저장 실패 (Firebase ${r.status})` };
  const rows = Object.values(byDay).flat();
  const sum = (k) => rows.reduce((t, x) => t + x[k], 0);
  const entry = { at: kstNow(), fileName: str(body.fileName, 100), from, to, count: rows.length, qty: sum("qty"), total: sum("total") || sum("supply"), kind: rows.some((x) => x.slip) ? "slip" : "item" };
  try {
    const m = await (await fetch(url(META_PATH, S))).json();
    const imports = (m && Array.isArray(m.imports) ? m.imports : []).concat(entry).slice(-30);
    const ranges = mergeRanges([...metaRanges(m), entry]);
    await fetch(url(META_PATH, S), { method: "PUT", body: JSON.stringify({ imports, ranges }) });
  } catch {}
  return { ok: true, ...entry };
}

// 품목명 「방염 춘추복 상의(2025) [100]」 → 품목 「방염 춘추복 상의(2025)」 · 사이즈 「100」
function splitName(name, spec, code) {
  const m = String(name || "").match(/^(.*?)\s*\[([^\]]+)\]\s*$/);
  if (m) return [m[1], m[2]];
  if (spec) return [name, spec];
  return [name || code, String(code || "").includes("/") ? String(code).split("/").pop() : ""];
}

// 기간 요약 — 합계 · 품목(사이즈 묶음)별 · 거래처별 · 날짜별 + 그 기간 중 엑셀이 들어온 범위
export async function salesSummary(env, from, to, { top = 80 } = {}) {
  const S = env.FIREBASE_DB_SECRET;
  const q = `orderBy=${encodeURIComponent('"$key"')}&startAt=${encodeURIComponent(JSON.stringify(from))}&endAt=${encodeURIComponent(JSON.stringify(to))}`;
  const [rr, mr] = await Promise.all([fetch(url(SALES_PATH, S, q)), fetch(url(META_PATH, S))]);
  if (!rr.ok) throw new Error(`Firebase ${rr.status}`);
  const byDay = (await rr.json()) || {};
  const meta = mr.ok ? await mr.json() : null;
  const groups = new Map(), clients = new Map(), days = [], slips = [];
  const tot = { count: 0, qty: 0, supply: 0, vat: 0, total: 0, slips: 0, itemRows: 0 };
  const SLIP_CAP = 4000;   // 달력·거래처 상세용 전표 목록 (전표당 한 줄, 품목 줄 엑셀은 전표(일자·거래처)로 묶는다)
  let dayCount = 0;
  for (const d of Object.keys(byDay).sort()) {
    const list = Array.isArray(byDay[d]) ? byDay[d] : Object.values(byDay[d] || {});
    let dq = 0, dt = 0;
    for (const r of list) {
      if (!r) continue;
      const amt = r.total || r.supply || 0;
      tot.count++; tot.qty += r.qty || 0; tot.supply += r.supply || 0; tot.vat += r.vat || 0; tot.total += amt;
      dq += r.qty || 0; dt += amt;
      const ck = r.c || "(거래처 없음)";
      const c = clients.get(ck) || { name: ck, qty: 0, total: 0, count: 0, first: d, last: d };
      c.qty += r.qty || 0; c.total += amt; c.count++; if (d > c.last) c.last = d; if (d < c.first) c.first = d; clients.set(ck, c);
      dayCount++;
      if (r.slip) {
        tot.slips++;
        if (slips.length < SLIP_CAP) slips.push({ d, c: ck, name: r.name || "", total: amt, no: r.no || "" });
        continue;      // 전표 목록은 품목별로 나눌 수 없다
      }
      // 품목 줄 엑셀: 같은 날·같은 거래처를 전표 하나로 묶어 보여 준다
      const sk = `${d}|${ck}`;
      let sl = slips.find((x) => x.key === sk);
      if (!sl && slips.length < SLIP_CAP) { sl = { key: sk, d, c: ck, name: r.name || "", total: 0, qty: 0, lines: 0 }; slips.push(sl); }
      if (sl) { sl.total += amt; sl.qty += r.qty || 0; sl.lines++; if (sl.lines > 1) sl.name = `${sl.name.replace(/ 외 \d+건$/, "")} 외 ${sl.lines - 1}건`; }
      tot.itemRows++;
      const [base, size] = splitName(r.name, r.spec, r.code);
      const g = groups.get(base) || { name: base, qty: 0, total: 0, sizes: new Map() };
      g.qty += r.qty || 0; g.total += amt;
      const zk = size || r.code || "";
      const z = g.sizes.get(zk) || { size: size || "", code: r.code || "", qty: 0, total: 0 };
      z.qty += r.qty || 0; z.total += amt; g.sizes.set(zk, z);
      groups.set(base, g);
    }
    days.push({ date: d, qty: dq, total: dt, count: dayCount });
    dayCount = 0;
  }
  for (const sl of slips) delete sl.key;
  const products = [...groups.values()]
    .map((g) => ({ name: g.name, qty: g.qty, total: g.total, sizes: [...g.sizes.values()].sort((a, b) => String(a.size).localeCompare(String(b.size), "ko", { numeric: true })) }))
    .sort((a, b) => b.qty - a.qty || b.total - a.total);
  const clientList = [...clients.values()].sort((a, b) => b.total - a.total || b.qty - a.qty);
  // 이 기간 중 엑셀로 들어온 범위 (빈 날이 「판매 없음」인지 「아직 안 올림」인지 구분용)
  const covered = coveredSpans(meta, from, to, Object.keys(byDay));
  const imports = meta && Array.isArray(meta.imports) ? meta.imports : [];
  const lastImport = imports.length ? imports[imports.length - 1] : null;
  return { from, to, totals: tot, products: products.slice(0, top), productCount: products.length, clients: clientList.slice(0, 200), clientCount: clientList.length, days, slips, slipsTruncated: tot.count > SLIP_CAP, covered, lastImport, imports: imports.slice(-10).reverse() };
}

// 거래처 주문 주기(캠퍼스 거래처 군도 · 이탈 레이더) — 기간 안 거래처마다 주문한 날짜와 그날 합계.
// covered_to = 엑셀이 들어온 마지막 날(이 날 뒤로는 '주문 없음'이 아니라 '아직 안 올림').
export async function salesCadence(env, from, to) {
  const S = env.FIREBASE_DB_SECRET;
  const q = `orderBy=${encodeURIComponent('"$key"')}&startAt=${encodeURIComponent(JSON.stringify(from))}&endAt=${encodeURIComponent(JSON.stringify(to))}`;
  const [rr, mr] = await Promise.all([fetch(url(SALES_PATH, S, q)), fetch(url(META_PATH, S))]);
  if (!rr.ok) throw new Error(`Firebase ${rr.status}`);
  const byDay = (await rr.json()) || {};
  const meta = mr.ok ? await mr.json() : null;
  const cl = new Map();
  for (const d of Object.keys(byDay).sort()) {
    const list = Array.isArray(byDay[d]) ? byDay[d] : Object.values(byDay[d] || {});
    for (const r of list) {
      if (!r || !r.c) continue;
      const amt = r.total || r.supply || 0;
      if (amt <= 0) continue;                       // 반품·0원 줄은 주문으로 안 셈
      const m = cl.get(r.c) || new Map(); m.set(d, (m.get(d) || 0) + amt); cl.set(r.c, m);
    }
  }
  const imports = meta && Array.isArray(meta.imports) ? meta.imports : [];
  const coveredTo = imports.reduce((a, i) => (i && i.to > a ? i.to : a), "");
  const coveredFrom = metaRanges(meta).reduce((a, i) => (i && i.from && (!a || i.from < a) ? i.from : a), "");
  const clients = [...cl.entries()].map(([name, m]) => ({ name, d: [...m.entries()].map(([d, t]) => [d, Math.round(t)]) }));
  return { from, to, coveredFrom, coveredTo, clients };
}

// 거래처별 월별 매출 — 판매 현황 「거래처」 탭에서 거래처를 고르면 달마다 얼마였는지 본다.
//   반품(마이너스)도 그대로 더한다(판매 현황 합계와 같은 기준). 전표 수 = 전표 목록 엑셀은 줄마다 1건, 품목 줄 엑셀은 같은 날·같은 거래처를 1건.
//   한 번에 모든 거래처를 돌려준다(거래처를 바꿔도 다시 받지 않게). covered = 엑셀이 들어온 기간(그 밖의 달은 「판매 없음」이 아니라 「아직 안 올림」).
export async function salesMonthly(env, from, to) {
  const S = env.FIREBASE_DB_SECRET;
  const q = `orderBy=${encodeURIComponent('"$key"')}&startAt=${encodeURIComponent(JSON.stringify(from))}&endAt=${encodeURIComponent(JSON.stringify(to))}`;
  const [rr, mr] = await Promise.all([fetch(url(SALES_PATH, S, q)), fetch(url(META_PATH, S))]);
  if (!rr.ok) throw new Error(`Firebase ${rr.status}`);
  const byDay = (await rr.json()) || {};
  const meta = mr.ok ? await mr.json() : null;
  const cl = {};                // 거래처 → { "YYYY-MM": [합계, 전표 수] }
  for (const d of Object.keys(byDay).sort()) {
    const ym = d.slice(0, 7);
    const list = Array.isArray(byDay[d]) ? byDay[d] : Object.values(byDay[d] || {});
    const seen = new Set();
    for (const r of list) {
      if (!r) continue;
      const c = r.c || "(거래처 없음)";
      const amt = r.total || r.supply || 0;
      const m = (cl[c] = cl[c] || {}); const cell = (m[ym] = m[ym] || [0, 0]);
      cell[0] += amt;
      if (r.slip) cell[1]++; else if (!seen.has(c)) { seen.add(c); cell[1]++; }
    }
  }
  for (const c of Object.keys(cl)) for (const ym of Object.keys(cl[c])) cl[c][ym][0] = Math.round(cl[c][ym][0]);
  const covered = coveredSpans(meta, from, to, Object.keys(byDay));
  return { from, to, covered, clients: cl };
}

// 재주문 레이더 표시 — 「연락함」·「나중에」(그날까지 목록에서 숨김). 맥·집 PC·핸드폰이 같이 보게 서버에 둔다.
//   /frw_reorder_marks/<거래처(fbEsc)> = { at:"YYYY-MM-DD HH:mm", kind:"contact"|"snooze", until?:"YYYY-MM-DD", note? }
// ── 날짜별 「그날 이카운트에 입력한 전표」 (전표 날짜와 상관없이) ──
//   /frw_sales_entered/<YYYY-MM-DD> = { at, src: "작성일" | "수정일", items: [ { d, no, c, total, w, v } ] }
//   판매 로봇이 판매조회의 「최초 작성일」 조건으로 하루씩 받아 온 것(작성일). 그 조건이 안 먹으면 전표의 마지막 입력·수정 시각으로 대신(수정일).
const ENTERED_PATH = "/frw_sales_entered";
const entItem = (r) => ({ d: str(r.d, 10), no: str(r.no, 10), c: str(r.c), total: n(r.total), ...(r.w ? { w: str(r.w, 16) } : {}), ...(Number(r.v) > 0 ? { v: Math.round(Number(r.v)) } : {}) });
export async function salesEnteredSave(env, { entered, rows } = {}) {
  const S = env.FIREBASE_DB_SECRET, at = kstNow(), today = at.slice(0, 10), patch = {};
  const near = (d) => DAY.test(d) && d <= today && d >= addDay(today, -10);
  if (entered && entered.ok && entered.days) {
    for (const [d, list] of Object.entries(entered.days)) if (near(d) && Array.isArray(list)) patch[d] = { at, src: "작성일", items: list.slice(0, 2000).map(entItem) };
  } else if (Array.isArray(rows)) {
    // 작성일 조건을 못 쓴 경우 — 전표의 마지막 입력·수정 시각으로 묶는다(고친 전표는 고친 날로 잡힌다). 이미 작성일로 받은 날은 건드리지 않는다.
    let cur = {}; try { cur = (await (await fetch(url(ENTERED_PATH, S, `orderBy=${encodeURIComponent('"$key"')}&startAt=${encodeURIComponent(JSON.stringify(addDay(today, -10)))}`))).json()) || {}; } catch {}
    const by = {}; for (const r of rows) { const d = String(r.w || "").slice(0, 10); if (near(d)) (by[d] = by[d] || []).push(entItem(r)); }
    for (let d = addDay(today, -6); d <= today; d = addDay(d, 1)) if (!(cur[d] && cur[d].src === "작성일")) patch[d] = { at, src: "수정일", items: by[d] || [] };
  }
  if (!Object.keys(patch).length) return { ok: false };
  const r = await fetch(url(ENTERED_PATH, S), { method: "PATCH", body: JSON.stringify(patch) });
  return { ok: r.ok, days: Object.keys(patch).sort() };
}
// 그날 입력한 전표 + 그 앞의 마지막 입력일 (앱 「오늘 입력한 매출」 카드)
export async function salesEntered(env, day) {
  const S = env.FIREBASE_DB_SECRET;
  const q = `orderBy=${encodeURIComponent('"$key"')}&startAt=${encodeURIComponent(JSON.stringify(addDay(day, -30)))}&endAt=${encodeURIComponent(JSON.stringify(day))}`;
  const all = (await (await fetch(url(ENTERED_PATH, S, q))).json()) || {};
  const sum = (d) => { const x = all[d]; if (!x) return null; const items = (x.items || []).slice().sort((a, b) => String(b.w || "").localeCompare(String(a.w || "")));
    return { date: d, at: x.at, src: x.src, count: items.length, total: items.reduce((t, i) => t + (Number(i.total) || 0), 0), items }; };
  const prevDay = Object.keys(all).filter((d) => d < day && all[d] && (all[d].items || []).length).sort().pop();
  return { day, today: sum(day), prev: prevDay ? sum(prevDay) : null };
}

const MARKS_PATH = "/frw_reorder_marks";
const markKey = (name) => encodeURIComponent(String(name).replace(/[.#$\[\]\/]/g, (c) => "~" + c.charCodeAt(0).toString(16).toUpperCase()));
const markUnkey = (k) => String(k).replace(/~([0-9A-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
export async function reorderMarks(env, body) {
  const S = env.FIREBASE_DB_SECRET;
  if (body) {
    const name = str(body.client, 80);
    if (!name) return { ok: false, error: "거래처가 없습니다" };
    let val = null;
    if (body.kind === "contact" || body.kind === "snooze") {
      val = { at: kstNow(), kind: body.kind, note: str(body.note, 120) };
      if (body.kind === "snooze") { if (!DAY.test(String(body.until || ""))) return { ok: false, error: "until 날짜가 필요합니다" }; val.until = body.until; }
    }
    const r = await fetch(url(`${MARKS_PATH}/${markKey(name)}`, S), { method: "PUT", body: JSON.stringify(val) });
    if (!r.ok) return { ok: false, error: `저장 실패 (Firebase ${r.status})` };
  }
  const r = await fetch(url(MARKS_PATH, S));
  const raw = r.ok ? (await r.json()) || {} : {};
  const marks = {};
  for (const [k, v] of Object.entries(raw)) if (v) marks[markUnkey(k)] = v;
  return { ok: true, marks };
}
