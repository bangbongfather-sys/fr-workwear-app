// ── 이카운트 전표별 품목 줄 (판매 로봇이 읽어 온다) ──
// 「판매 현황」의 전표 자료(/frw_sales)는 전표당 합계 한 줄뿐이라 품목별 매출을 낼 수 없다. 품목 줄은 여기 따로 둔다 —
// 같은 칸에 섞으면 매출 합계가 두 번 더해지므로 절대 /frw_sales 에 넣지 않는다.
//   /frw_sales_items/<YYYY-MM-DD>/n<전표번호> = { no, c(거래처), t(줄 합계), l: [ { code, name, spec, qty, price, supply, vat, total } ] }
//   /frw_sales_items_meta = { imports: [ { at, from, to, slips, lines, total, bad } ] }   (최근 60회 — 어느 기간을 받았는지)
// 같은 기간을 다시 받으면 그 기간의 날짜들을 통째로 바꾼다 → 몇 번을 받아도 중복이 없다.
const FB_HOST = "njsafety-2ee24-default-rtdb.asia-southeast1.firebasedatabase.app";   // sales.js 와 같게
const ITEMS = "/frw_sales_items", IMETA = "/frw_sales_items_meta", SALES = "/frw_sales";
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const url = (path, S, q = "") => `https://${FB_HOST}${path}.json?${q ? q + "&" : ""}auth=${encodeURIComponent(S)}`;
const range = (from, to) => `orderBy=${encodeURIComponent('"$key"')}&startAt=${encodeURIComponent(JSON.stringify(from))}&endAt=${encodeURIComponent(JSON.stringify(to))}`;
const n = (v) => { const x = Number(String(v ?? "").replace(/[,\s원]/g, "")); return Number.isFinite(x) ? x : 0; };
const str = (v, max = 80) => String(v ?? "").trim().slice(0, max);
const addDay = (d, k) => { const t = new Date(d + "T00:00:00Z"); t.setUTCDate(t.getUTCDate() + k); return t.toISOString().slice(0, 10); };
const kstNow = () => new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 16).replace("T", " ");
const listOf = (v) => (Array.isArray(v) ? v : Object.values(v || {})).filter(Boolean);
async function get(env, path, q) { const r = await fetch(url(path, env.FIREBASE_DB_SECRET, q)); if (!r.ok) throw new Error(`Firebase ${r.status}`); return r.json(); }

// 줄들을 전표로 묶는다 → Map("날짜|번호" → { d, no, c, t, l })
export function groupItemRows(rows, from, to) {
  const m = new Map();
  for (const r of rows || []) {
    const d = String(r && r.d || ""), no = str(r && r.no, 10).replace(/^0+(?=\d)/, "");
    if (!DAY.test(d) || d < from || d > to || !/^\d+$/.test(no)) continue;
    const l = { code: str(r.code, 40), name: str(r.name, 120), spec: str(r.spec, 40), qty: n(r.qty), price: n(r.price), supply: n(r.supply), vat: n(r.vat), total: n(r.total) };
    if (!l.name && !l.code) continue;
    if (!l.total) l.total = l.supply + l.vat;
    for (const k of ["code", "spec"]) if (!l[k]) delete l[k];
    const key = `${d}|${no}`, s = m.get(key) || { d, no, c: str(r.c), t: 0, l: [] };
    if (!s.c && r.c) s.c = str(r.c);
    s.l.push(l); s.t += l.total; m.set(key, s);
  }
  return m;
}

// 전표 합계(/frw_sales)와 품목 줄 합계를 견준다 — 1원까지. 품목이 없는 전표·합계가 다른 전표를 센다.
export function checkItems(slipsByDay, items) {
  const bad = []; let ok = 0, slips = 0;
  for (const [d, list] of Object.entries(slipsByDay || {})) for (const r of listOf(list)) {
    if (!r.slip || !r.no) continue;
    slips++;
    const s = items.get(`${d}|${String(r.no).replace(/^0+(?=\d)/, "")}`), diff = s ? Math.round(s.t - (r.total || 0)) : null;
    if (s && diff === 0) ok++; else bad.push({ d, no: String(r.no), c: r.c || "", total: r.total || 0, items: s ? Math.round(s.t) : null });
  }
  return { slips, ok, bad };
}

export async function salesItemsImport(env, { from, to, rows } = {}) {
  if (!DAY.test(from || "") || !DAY.test(to || "") || from > to) return { ok: false, error: "품목 기간이 잘못됐습니다" };
  if (!Array.isArray(rows) || !rows.length) return { ok: false, error: "품목 줄이 없습니다" };
  if (rows.length > 60000) return { ok: false, error: "품목 줄이 너무 많습니다 (6만 줄까지) — 기간을 나눠 주세요" };
  const m = groupItemRows(rows, from, to);
  if (!m.size) return { ok: false, error: "품목 줄에서 전표 날짜·번호를 읽지 못했습니다" };
  const chk = checkItems(await get(env, SALES, range(from, to)), m);
  // 전표의 절반도 안 맞으면 자료 모양을 잘못 읽은 것이다 — 있던 품목을 덮지 않는다
  if (chk.slips >= 5 && chk.ok < chk.slips / 2) return { ok: false, error: `전표 ${chk.slips}건 중 ${chk.ok}건만 합계가 맞아 저장하지 않았습니다`, slips: chk.slips, matched: chk.ok, bad: chk.bad.slice(0, 5) };
  const by = {};
  for (const s of m.values()) { const o = (by[s.d] = by[s.d] || {}); o[`n${s.no}`] = { no: s.no, c: s.c, t: Math.round(s.t), l: s.l }; }
  let patch = {}, k = 0;
  const flush = async () => { if (!Object.keys(patch).length) return; const r = await fetch(url(ITEMS, env.FIREBASE_DB_SECRET, "print=silent"), { method: "PATCH", body: JSON.stringify(patch) }); if (!r.ok) throw new Error(`품목 저장 실패 (Firebase ${r.status})`); patch = {}; };
  for (let d = from; d <= to; d = addDay(d, 1)) { patch[d] = by[d] || null; if (++k % 92 === 0) await flush(); }   // 석 달씩 나눠 쓴다
  await flush();
  const lines = [...m.values()].reduce((t, s) => t + s.l.length, 0), total = Math.round([...m.values()].reduce((t, s) => t + s.t, 0));
  const entry = { at: kstNow(), from, to, slips: m.size, lines, total, bad: chk.bad.length };
  const meta = await get(env, IMETA).catch(() => null);
  await fetch(url(IMETA, env.FIREBASE_DB_SECRET), { method: "PUT", body: JSON.stringify({ imports: listOf(meta && meta.imports).concat(entry).slice(-60) }) });
  return { ok: true, ...entry, matched: chk.ok, badList: chk.bad.slice(0, 20) };
}

// 전표 상세 — 하루치(그날 전표들의 품목 줄)
export async function salesItemsDay(env, d) {
  const o = await get(env, `${ITEMS}/${d}`);
  const slips = {}; for (const s of listOf(o)) slips[s.no] = { c: s.c, total: s.t, lines: listOf(s.l) };
  return { ok: true, day: d, slips };
}

// 품목명 「방염 춘추복 상의(2025) [100]」 → ["방염 춘추복 상의(2025)", "100"]
export function splitItem(name, spec) {
  const m = String(name || "").match(/^(.*?)\s*\[([^\]]*)\]\s*$/);
  return m && m[1] ? [m[1].trim(), m[2].trim() || spec || ""] : [String(name || "").trim(), spec || ""];
}

// 품목별 월 매출 — 금액은 부가세 포함(판매 현황의 다른 합계와 같은 기준), 반품은 빼서 계산.
//   products: [ { name, code, m: { "YYYY-MM": [수량, 금액] }, z: { 사이즈: { "YYYY": [수량, 금액] } }, c: { 거래처: { "YYYY": [수량, 금액] } } } ]
//   months:   { "YYYY-MM": { s: 전표 합계, i: 품목으로 풀린 금액, n: 전표 수, k: 품목이 있는 전표 수 } }  — 품목 자료가 다 들어왔는지
export async function salesProductsMonthly(env, from, to) {
  const [items, slips, meta] = await Promise.all([get(env, ITEMS, range(from, to)), get(env, SALES, range(from, to)), get(env, IMETA).catch(() => null)]);
  const P = new Map(), months = {};
  const mo = (d) => { const k = d.slice(0, 7); return (months[k] = months[k] || { s: 0, i: 0, n: 0, k: 0 }); };
  for (const [d, list] of Object.entries(slips || {})) for (const r of listOf(list)) { const x = mo(d); x.s += r.total || r.supply || 0; if (r.slip) x.n++; }
  const add = (o, k, q, a) => { const c = (o[k] = o[k] || [0, 0]); c[0] += q; c[1] += a; };
  for (const [d, day] of Object.entries(items || {})) for (const s of listOf(day)) {
    const x = mo(d), ym = d.slice(0, 7), y = d.slice(0, 4); x.k++; x.i += s.t || 0;
    for (const l of listOf(s.l)) {
      const [base, size] = splitItem(l.name, l.spec); const key = base || l.code || "(이름 없음)";
      const p = P.get(key) || { name: key, code: l.code || "", m: {}, z: {}, c: {} };
      add(p.m, ym, l.qty || 0, l.total || 0);
      add((p.z[size || "-"] = p.z[size || "-"] || {}), y, l.qty || 0, l.total || 0);
      add((p.c[s.c || "(거래처 없음)"] = p.c[s.c || "(거래처 없음)"] || {}), y, l.qty || 0, l.total || 0);
      P.set(key, p);
    }
  }
  const imports = listOf(meta && meta.imports);
  return { ok: true, from, to, products: [...P.values()], months, last: imports.length ? imports[imports.length - 1] : null };
}
