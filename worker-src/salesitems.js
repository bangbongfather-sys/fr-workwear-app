// ── 이카운트 전표별 품목 줄 (판매 로봇이 읽어 온다) ──
// 「판매 현황」의 전표 자료(/frw_sales)는 전표당 합계 한 줄뿐이라 품목별 매출을 낼 수 없다. 품목 줄은 여기 따로 둔다 —
// 같은 칸에 섞으면 매출 합계가 두 번 더해지므로 절대 /frw_sales 에 넣지 않는다.
//   /frw_sales_items/<YYYY-MM-DD>/n<전표번호> = { no, c(거래처), t(줄 합계), v(이카운트에서 고친 횟수), l: [ { code, name, spec, qty, price, supply, vat, total } ] }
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
const noOf = (v) => str(v, 10).replace(/^0+(?=\d)/, "");
const listOf = (v) => (Array.isArray(v) ? v : Object.values(v || {})).filter(Boolean);
async function get(env, path, q) { const r = await fetch(url(path, env.FIREBASE_DB_SECRET, q)); if (!r.ok) throw new Error(`Firebase ${r.status}`); return r.json(); }

// 줄들을 전표로 묶는다 → Map("날짜|번호" → { d, no, c, t, l })
export function groupItemRows(rows, from, to) {
  const m = new Map();
  for (const r of rows || []) {
    const d = String(r && r.d || ""), no = noOf(r && r.no);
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

// 전표 합계와 품목 줄 합계를 견준다 — 1원까지. slips: [ { d, no, c, total } ]
export function checkItems(slips, items) {
  const bad = []; let ok = 0;
  for (const r of slips || []) {
    const s = items.get(`${r.d}|${noOf(r.no)}`);
    if (s && Math.round(s.t - (n(r.total))) === 0) ok++; else bad.push({ d: r.d, no: noOf(r.no), c: str(r.c), total: n(r.total), items: s ? Math.round(s.t) : null });
  }
  return { slips: (slips || []).length, ok, bad };
}

// slips = 로봇이 같은 때 이카운트에서 읽은 그 기간 전표 목록(전부). 합계가 1원까지 맞는 전표만 저장한다.
//  · 안 맞은 전표 — 전에 저장해 둔 품목이 지금 전표 금액과 같으면 그대로 두고, 아니면 「품목 없음」으로 둔다
//  · 이카운트에서 지워진 전표의 품목은 지운다
export async function salesItemsImport(env, { from, to, rows, slips } = {}) {
  if (!DAY.test(from || "") || !DAY.test(to || "") || from > to) return { ok: false, error: "품목 기간이 잘못됐습니다" };
  if ((Date.parse(to) - Date.parse(from)) / 864e5 > 400) return { ok: false, error: "품목은 한 번에 1년까지만 받을 수 있습니다 — 기간을 나눠 주세요" };
  if (!Array.isArray(rows) || !Array.isArray(slips)) return { ok: false, error: "품목 줄이나 전표 목록이 없습니다" };
  if (rows.length > 60000) return { ok: false, error: "품목 줄이 너무 많습니다 (6만 줄까지) — 기간을 나눠 주세요" };
  const list = slips.filter((s) => s && DAY.test(s.d || "") && s.d >= from && s.d <= to && /^\d+$/.test(noOf(s.no)));
  const m = groupItemRows(rows, from, to), chk = checkItems(list, m);
  // 전표 목록이 비면 지울 것과 「못 읽은 것」을 가릴 수 없다 — 저장해 둔 품목을 지우지 않게 거절한다
  if (!list.length) return { ok: false, error: "그 기간의 전표 목록이 비어 있어 품목을 그대로 두었습니다", slips: 0, bad: 0 };
  if (!chk.ok) return { ok: false, error: `전표 ${chk.slips}건 중 합계가 맞는 것이 없어 저장하지 않았습니다`, slips: 0, bad: chk.bad.length };
  const old = (await get(env, ITEMS, range(from, to))) || {}, by = {}; let count = 0, lines = 0, total = 0, kept = 0;
  const badKeys = new Set(chk.bad.map((b) => `${b.d}|${b.no}`));
  for (const s of list) {
    const no = noOf(s.no), key = `${s.d}|${no}`; let v = null;
    if (!badKeys.has(key)) { const g = m.get(key); v = { no, c: str(s.c) || g.c, t: Math.round(g.t), l: g.l, ...(n(s.v) ? { v: n(s.v) } : {}) }; }
    else { const o = old[s.d] && old[s.d][`n${no}`]; if (o && Math.round(o.t) === Math.round(n(s.total))) { v = o; kept++; } }
    if (!v) continue;
    (by[s.d] = by[s.d] || {})[`n${no}`] = v; count++; lines += listOf(v.l).length; total += v.t;
  }
  let patch = {}, k = 0;
  const flush = async () => { if (!Object.keys(patch).length) return; const r = await fetch(url(ITEMS, env.FIREBASE_DB_SECRET, "print=silent"), { method: "PATCH", body: JSON.stringify(patch) }); if (!r.ok) throw new Error(`품목 저장 실패 (Firebase ${r.status})`); patch = {}; };
  for (let d = from; d <= to; d = addDay(d, 1)) { if (!by[d] && !old[d]) continue; patch[d] = by[d] || null; if (++k % 62 === 0) await flush(); }
  await flush();
  const entry = { at: kstNow(), from, to, slips: count, lines, total, bad: chk.bad.length - kept };
  const meta = await get(env, IMETA).catch(() => null);
  await fetch(url(IMETA, env.FIREBASE_DB_SECRET), { method: "PUT", body: JSON.stringify({ imports: listOf(meta && meta.imports).concat(entry).slice(-60) }) });
  return { ok: true, ...entry, of: list.length, badList: chk.bad.slice(0, 20) };
}

// 판매 반영 때 로봇이 묻는다 — 이 전표들 가운데 품목을 (다시) 읽어야 하는 것이 있는 기간. 읽기만 한다.
//   품목이 없거나, 합계가 다르거나, 품목을 읽은 뒤 이카운트에서 또 고친 전표(고친 횟수가 다름 — 금액은 같고 사이즈만 바꾼 것도 잡는다)
export async function salesItemsNeed(env, slips) {
  const list = (Array.isArray(slips) ? slips : []).filter((s) => s && DAY.test(s.d || "") && /^\d+$/.test(noOf(s.no)));
  if (!list.length) return { ok: true, need: 0 };
  const days = list.map((s) => s.d).sort(), old = (await get(env, ITEMS, range(days[0], days[days.length - 1]))) || {};
  const miss = list.filter((s) => { const o = old[s.d] && old[s.d][`n${noOf(s.no)}`]; return !o || Math.round(n(o.t)) !== Math.round(n(s.total)) || (n(s.v) && n(o.v) !== n(s.v)); }).map((s) => s.d).sort();
  return miss.length ? { ok: true, need: miss.length, from: miss[0], to: miss[miss.length - 1] } : { ok: true, need: 0 };
}

// 「같은 제품 묶기」에서 사람이 고른 것 — /frw_sales_prod_groups/<키> = { n, to, at }.  품목 자료는 건드리지 않고 보여 줄 때만 쓴다
//   n = "품목 이름" → to: "=" 따로 보기 · "묶음 이름" 그 묶음에 넣기 / n = "~묶음 이름" → to: 다른 묶음에 통째로 넣기 · "" 넣지 않기(기본으로 묶이던 것을 풀 때)
const GROUPS = "/frw_sales_prod_groups";
const groupKey = (t) => t.replace(/[%.$#\[\]\/\x00-\x1f\x7f]/g, (c) => "%" + c.charCodeAt(0).toString(16).padStart(2, "0"));
export async function prodGroups(env) { const o = {}; for (const x of listOf(await get(env, GROUPS))) if (x && x.n) o[x.n] = String(x.to ?? ""); return o; }
export async function prodGroupsSet(env, set) {
  const E = Object.entries(set && typeof set === "object" && !Array.isArray(set) ? set : {}), patch = {};
  if (!E.length || E.length > 50) return { ok: false, error: "바꿀 품목이 없거나 너무 많습니다" };
  for (const [name, to] of E) {
    if (!name.trim() || name.length > 160 || (to !== null && (typeof to !== "string" || to.length > 160))) return { ok: false, error: "품목 이름이 잘못됐습니다" };
    patch[groupKey(name)] = to === null ? null : { n: name, to, at: kstNow() };   // null = 사람이 고른 것을 지우고 기본으로
  }
  const r = await fetch(url(GROUPS, env.FIREBASE_DB_SECRET, "print=silent"), { method: "PATCH", body: JSON.stringify(patch) });
  if (!r.ok) throw new Error(`묶음 저장 실패 (Firebase ${r.status})`);
  return { ok: true, groups: await prodGroups(env) };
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
  const [items, slips, groups, meta] = await Promise.all([get(env, ITEMS, range(from, to)), get(env, SALES, range(from, to)), prodGroups(env).catch(() => null), get(env, IMETA).catch(() => null)]);
  const P = new Map(), months = {};
  const mo = (d) => { const k = d.slice(0, 7); return (months[k] = months[k] || { s: 0, i: 0, n: 0, k: 0 }); };
  const add = (o, k, q, a) => { const c = (o[k] = o[k] || [0, 0]); c[0] += q; c[1] += a; };
  const put = (d, s) => {
    const x = mo(d), ym = d.slice(0, 7), y = d.slice(0, 4); x.i += s.t || 0;
    for (const l of listOf(s.l)) {
      if (!l.qty && !l.total) continue;   // 송장번호·메모 줄은 전표에서만 보인다
      const [base, size] = splitItem(l.name, l.spec); const key = base || l.code || "(이름 없음)";
      const p = P.get(key) || { name: key, code: l.code || "", m: {}, z: {}, c: {} };
      add(p.m, ym, l.qty || 0, l.total || 0);
      add((p.z[size || "-"] = p.z[size || "-"] || {}), y, l.qty || 0, l.total || 0);
      add((p.c[s.c || "(거래처 없음)"] = p.c[s.c || "(거래처 없음)"] || {}), y, l.qty || 0, l.total || 0);
      P.set(key, p);
    }
  };
  // 판매 자료(전표 합계)와 1원까지 맞는 품목만 더한다 — 품목을 받은 뒤 전표가 고쳐졌거나 지워졌으면 빼고 「덜 들어온 달」로 센다
  const sold = new Set(Object.keys(slips || {}).map((d) => d.slice(0, 7)));   // 판매 자료가 있는 달
  for (const d of new Set([...Object.keys(slips || {}), ...Object.keys(items || {})])) {
    const rows = listOf(slips && slips[d]), its = listOf(items && items[d]), bySlip = new Map(), lines = []; let sum = 0;
    for (const r of rows) { const x = mo(d), t = r.total || r.supply || 0; x.s += t; if (r.slip) { x.n++; bySlip.set(noOf(r.no), Math.round(t)); } else { lines.push([r, t]); sum += t; } }
    if (bySlip.size || !rows.length) {
      if (!rows.length && sold.has(d.slice(0, 7))) continue;   // 그 달 판매 자료는 있는데 그날 전표가 없음 = 지워진 전표
      for (const s of its) if (!rows.length || bySlip.get(noOf(s.no)) === Math.round(s.t || 0)) { mo(d).k++; put(d, s); }
    } else if (its.length && Math.round(its.reduce((a, s) => a + (s.t || 0), 0) - sum) === 0) for (const s of its) put(d, s);
    // 예전에 품목이 한 줄씩 든 엑셀로 올린 날 — 로봇 품목이 그날 합계와 똑같지 않으면 엑셀 줄을 쓴다(둘 다 쓰면 두 번 더해진다)
    else for (const [r, t] of lines) put(d, { c: r.c, t, l: [{ code: r.code, name: r.name, spec: r.spec, qty: r.qty, total: t }] });
  }
  const imports = listOf(meta && meta.imports);
  return { ok: true, from, to, products: [...P.values()], groups, months, last: imports.length ? imports[imports.length - 1] : null };
}
