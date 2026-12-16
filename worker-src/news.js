// ─── 뉴스 (뉴스 탭) ───
// 앱이 rss2json(외부 무료 서비스)로 구글 뉴스를 읽던 건 막히면 「Load failed」. 서버가 직접 받게 했더니
// 구글 뉴스는 Cloudflare 서버에서 오는 요청을 503 으로 막을 때가 많다 → 출처를 차례로 시도한다:
//   ① 네이버 뉴스 검색 API (시크릿 NAVER_CLIENT_ID · NAVER_CLIENT_SECRET 이 있을 때만, 한국어 피드)
//   ② 구글 뉴스 RSS (브라우저처럼 요청)   ③ 빙 뉴스 RSS (같은 검색어)   ④ rss2json 경유 구글 뉴스
//   ⑤ 국내 언론사 RSS 직접(연합뉴스·한국경제 — 검색어 대신 주제 낱말로 거름, 한국어 피드만)  (2026-12-16 구글 503·빙 0건·rss2json 하루 한도가 겹쳐 뉴스가 비던 일)
//   ⑤-2 GDELT 세계 뉴스 검색(무료·키 없음) — 영어 피드와 한국어 피드 둘 다 (gdelt 검색식이 있을 때)
//   ⑥ 다 안 되면 마지막으로 받아 둔 결과(최대 7일)를 「예전 뉴스」 표시와 함께 돌려준다
// 아무 주소나 대신 받아 주지 않게 피드(검색어)는 여기 정한 것만.
//   GET /api/news?feed=ko-economy[&fresh=1] → { ok, feed, via, items:[{ title, link, date, source, desc }], fetchedAt, tried }
// 성공한 결과는 30분 동안 Cloudflare 캐시에 둔다.
export const NEWS_FEEDS = {
  // press: 언론사 RSS 주소 — 문자열이면 주제 낱말(kw)로 거르고, { url, all:true } 면 그 매체 기사는 다 넣는다(안전·소방 전문 매체)
  "ko-economy": { q: "경제 OR 제조업 OR 수출", naver: "제조업 수출 경제", lang: "ko", press: ["https://www.yna.co.kr/rss/economy.xml", "https://www.hankyung.com/feed/economy"], kw: null },
  "fr-safety": { q: "방염 OR 난연 OR 방화복 OR 소방복 OR 산업안전", naver: "방염복 산업안전", lang: "ko",
    press: [{ url: "https://www.safetynews.co.kr/rss/allArticle.xml", all: true }, { url: "https://www.anjunj.com/rss/allArticle.xml", all: true }, { url: "https://www.fpn119.co.kr/rss/allArticle.xml", all: true },
      "https://www.yna.co.kr/rss/news.xml", "https://www.yna.co.kr/rss/society.xml", "https://www.hankyung.com/feed/all-news"],
    kw: /방염|난연|방화복|소방복|안전복|보호복|보호구|작업복|산업안전|중대재해|산재|화재|소방|폭발|안전보건/,
    gdelt: "(방염 OR 방화복 OR 산업안전 OR 중대재해) sourcelang:korean", bingQ: "산업안전 방화복" },
  "fr-industry": { q: "조선 OR 플랜트 OR 석유화학 안전", naver: "조선 플랜트 석유화학 안전", lang: "ko",
    press: ["https://www.yna.co.kr/rss/industry.xml", "https://www.yna.co.kr/rss/economy.xml", "https://www.yna.co.kr/rss/news.xml", "https://www.hankyung.com/feed/all-news", "https://www.hankyung.com/feed/economy",
      "https://www.energy-news.co.kr/rss/allArticle.xml", "https://www.gasnews.com/rss/allArticle.xml"],
    // 「조선」만 쓰면 조선대·조선일보·조선시대가 걸려서 조선업 쪽 말로만
    kw: /조선업|조선소|조선사|조선해양|조선 ?3사|중공업|한화오션|HD현대|수주|선박|플랜트|석유화학|정유|화학공장|제철|철강|발전소|발전사|LNG|해양플랜트|원전|건설현장|가스안전/,
    bingQ: "조선소 플랜트 안전",
    gdelt: "(조선 OR 플랜트 OR 석유화학) sourcelang:korean" },
  "global-fr": { q: "flame resistant workwear OR FR clothing", lang: "en", bingQ: "flame resistant clothing", yahooQ: "flame resistant clothing",
    gdelt: '("flame resistant" OR "flame-resistant" OR "fire resistant clothing" OR "arc flash" OR "protective clothing" OR "FR clothing") sourcelang:english' },
};
const BROWSER_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";
const decode = (s) => String(s || "")
  .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
  .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
  .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n))).replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
  .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&");
const tag = (xml, name) => { const m = xml.match(new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`, "i")); return m ? decode(m[1]).trim() : ""; };
const stripHtml = (s) => decode(String(s || "")).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
// 빙 뉴스 링크는 bing.com/news/apiclick.aspx?…&url=원문 — 원문 주소로 바꾼다
const unwrapLink = (link) => { try { const u = new URL(link); if (/bing\.com$/i.test(u.hostname) && u.searchParams.get("url")) return u.searchParams.get("url"); } catch {} return link; };
export function parseRss(xml) {
  const items = [];
  for (const m of String(xml || "").matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)) {
    const x = m[1];
    const source = tag(x, "source") || tag(x, "News:Source");
    let title = stripHtml(tag(x, "title"));
    if (source && title.endsWith(` - ${source}`)) title = title.slice(0, -(source.length + 3));   // 구글 뉴스는 제목 끝에 「 - 언론사」
    const desc = stripHtml(tag(x, "description")).slice(0, 200);
    const link = unwrapLink(tag(x, "link"));
    if (!title || !/^https?:\/\//.test(link)) continue;
    items.push({ title, link, date: tag(x, "pubDate"), source, desc: desc === title || desc.startsWith(title) ? "" : desc });
    if (items.length >= 40) break;
  }
  return items;
}
const host = (u) => { try { return new URL(u).hostname.replace(/^www\./, ""); } catch { return ""; } };
async function viaNaver(f, env) {
  if (!env.NAVER_CLIENT_ID || !env.NAVER_CLIENT_SECRET || f.lang !== "ko") return null;
  const r = await fetch(`https://openapi.naver.com/v1/search/news.json?query=${encodeURIComponent(f.naver || f.q)}&display=40&sort=date`, { headers: { "X-Naver-Client-Id": env.NAVER_CLIENT_ID, "X-Naver-Client-Secret": env.NAVER_CLIENT_SECRET } });
  if (!r.ok) throw new Error(`네이버 ${r.status}`);
  const j = await r.json();
  return (j.items || []).map(it => ({ title: stripHtml(it.title), link: it.originallink || it.link, date: it.pubDate, source: host(it.originallink || it.link), desc: stripHtml(it.description).slice(0, 200) })).filter(x => x.title && x.link);
}
async function viaGoogle(f) {
  const loc = f.lang === "en" ? "hl=en-US&gl=US&ceid=US:en" : "hl=ko&gl=KR&ceid=KR:ko";
  const r = await fetch(`https://news.google.com/rss/search?q=${encodeURIComponent(f.q)}&${loc}`, { headers: { "User-Agent": BROWSER_UA, "Accept": "application/rss+xml, application/xml;q=0.9, */*;q=0.8", "Accept-Language": f.lang === "en" ? "en-US,en;q=0.9" : "ko-KR,ko;q=0.9" } });
  if (!r.ok) throw new Error(`구글 ${r.status}`);
  return parseRss(await r.text());
}
async function viaBing(f) {
  try { return await viaBingQ(f, f.q); }
  catch (e) { if (!f.bingQ) throw e; try { return await viaBingQ(f, f.bingQ); } catch (e2) { throw new Error(`${e.message} / 단순 검색어도 ${e2.message.replace(/^빙 /, "")}`); } }
}
async function viaBingQ(f, q) {
  const loc = f.lang === "en" ? "cc=US&setlang=en-US" : "cc=KR&setlang=ko-KR";
  const r = await fetch(`https://www.bing.com/news/search?q=${encodeURIComponent(q)}&format=rss&${loc}`, { headers: { "User-Agent": BROWSER_UA, "Accept": "application/rss+xml, application/xml;q=0.9, */*;q=0.8", "Accept-Language": f.lang === "en" ? "en-US,en;q=0.9" : "ko-KR,ko;q=0.9" } });
  if (!r.ok) throw new Error(`빙 ${r.status}`);
  const txt = await r.text(), items = parseRss(txt);
  if (!items.length) throw new Error(`빙 0건 (${(r.headers.get("content-type") || "").split(";")[0]} ${txt.length}자)`);
  return items;
}
// 국내 언론사 RSS — 여러 곳을 한꺼번에 받아 합치고, 주제 낱말(kw)이 있으면 제목·요약에 그 낱말이 든 기사만 남긴다
async function viaPress(f) {
  if (!f.press || !f.press.length) return null;
  const errs = [], stat = [];
  const lists = await Promise.all(f.press.map(async (src) => {
    const u = typeof src === "string" ? src : src.url, all = typeof src === "object" && src.all;
    try {
      const r = await fetch(u, { headers: { "User-Agent": BROWSER_UA, "Accept": "application/rss+xml, application/xml;q=0.9, */*;q=0.8", "Accept-Language": "ko-KR,ko;q=0.9" } });
      if (!r.ok) { errs.push(`${host(u)} ${r.status}`); return []; }
      const got = parseRss(await r.text()).map(it => ({ ...it, source: it.source || pressName(u), _all: all }));
      stat.push(`${host(u)} ${got.length}`);
      return got;
    } catch (e) { errs.push(`${host(u)} 연결 실패`); return []; }
  }));
  const seen = new Set(), out = [];
  for (const it of lists.flat()) {
    if (f.kw && !it._all && !f.kw.test(`${it.title} ${it.desc}`)) continue;
    const k = it.title.replace(/\s+/g, ""); if (seen.has(k)) continue; seen.add(k);
    const { _all, ...rest } = it; out.push(rest);
  }
  out.sort((a, b) => (Date.parse(b.date) || 0) - (Date.parse(a.date) || 0));
  if (!out.length) throw new Error(`언론사 RSS 맞는 기사 없음 (받음: ${stat.join(", ") || "없음"}${errs.length ? ` · 실패: ${errs.join(", ")}` : ""})`);
  return out.slice(0, 40);
}
// 야후 뉴스 검색 RSS — 영어 묶음 예비 출처
async function viaYahoo(f) {
  if (!f.yahooQ) return null;
  const r = await fetch(`https://news.search.yahoo.com/rss?p=${encodeURIComponent(f.yahooQ)}`, { headers: { "User-Agent": BROWSER_UA, "Accept": "application/rss+xml, application/xml;q=0.9, */*;q=0.8", "Accept-Language": "en-US,en;q=0.9" } });
  if (!r.ok) throw new Error(`야후 ${r.status}`);
  const txt = await r.text(), items = parseRss(txt);
  if (!items.length) throw new Error(`야후 0건 (${(r.headers.get("content-type") || "").split(";")[0]} ${txt.length}자)`);
  return items.map(it => ({ ...it, source: it.source || host(it.link) }));
}
// GDELT 세계 뉴스 검색 — 키 없이 쓰는 공개 검색. 최근 2주 기사를 최신순으로
async function viaGdelt(f) {
  if (!f.gdelt) return null;
  const url = `https://api.gdeltproject.org/api/v2/doc/doc?query=${encodeURIComponent(f.gdelt)}&mode=artlist&format=json&maxrecords=40&sort=datedesc&timespan=14d`;
  let r = await fetch(url, { headers: { "User-Agent": BROWSER_UA } });
  // GDELT 는 같은 곳에서 5초에 한 번만 받는다 — 여러 서버가 같이 쓰는 주소라 429 가 잦아 6초 쉬고 한 번 더
  if (r.status === 429) { await new Promise(ok => setTimeout(ok, 6000)); r = await fetch(url, { headers: { "User-Agent": BROWSER_UA } }); }
  if (!r.ok) throw new Error(`GDELT ${r.status}`);
  const txt = await r.text(); let j; try { j = JSON.parse(txt); } catch { throw new Error(`GDELT 응답 이상 (${txt.slice(0, 40).replace(/\s+/g, " ")})`); }
  const d = (s) => { const m = String(s || "").match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/); return m ? `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z` : ""; };
  const seen = new Set();
  return (j.articles || []).map(a => ({ title: stripHtml(a.title), link: a.url, date: d(a.seendate), source: a.domain || host(a.url), desc: "" }))
    .filter(x => { const k = x.title.replace(/\s+/g, "").toLowerCase(); if (!x.title || !/^https?:\/\//.test(x.link) || seen.has(k)) return false; seen.add(k); return true; });
}
const pressName = (u) => /yna\.co\.kr/.test(u) ? "연합뉴스" : /hankyung\.com/.test(u) ? "한국경제" : host(u);
async function viaRss2json(f) {
  const loc = f.lang === "en" ? "hl=en-US&gl=US&ceid=US:en" : "hl=ko&gl=KR&ceid=KR:ko";
  const r = await fetch(`https://api.rss2json.com/v1/api.json?rss_url=${encodeURIComponent(`https://news.google.com/rss/search?q=${encodeURIComponent(f.q)}&${loc}`)}`);
  const j = await r.json().catch(() => ({}));
  if (j.status !== "ok") throw new Error(/limit/i.test(j.message || "") ? "rss2json 하루 사용량 초과" : `rss2json ${r.status}`);
  return (j.items || []).map(it => ({ title: stripHtml(it.title), link: it.link, date: it.pubDate, source: it.author || "", desc: stripHtml(it.description).slice(0, 200) }));
}
export async function newsFeed(feedKey, { fresh = false, env = {} } = {}) {
  const f = NEWS_FEEDS[feedKey];
  if (!f) return { ok: false, error: "없는 뉴스 묶음입니다" };
  const cache = typeof caches !== "undefined" ? caches.default : null;
  const ck = new Request(`https://nj-news-cache.local/v2/${feedKey}`);
  const lastK = new Request(`https://nj-news-cache.local/v2-last/${feedKey}`);   // 마지막 성공 결과 — 모든 출처가 막힐 때 대신 보여 줌 (7일)
  if (cache && !fresh) { const hit = await cache.match(ck); if (hit) return await hit.json(); }
  const tried = [];
  for (const [via, fn] of [["naver", viaNaver], ["google", viaGoogle], ["bing", viaBing], ["press", viaPress], ["yahoo", viaYahoo], ["gdelt", viaGdelt], ["rss2json", viaRss2json]]) {
    try {
      const items = await fn(f, env);
      if (items == null) continue;                       // 이 출처는 안 씀(키 없음)
      if (!items.length) { tried.push(`${via}: 0건`); continue; }
      const out = { ok: true, feed: feedKey, via, items, fetchedAt: new Date().toISOString(), tried };
      if (cache) {
        await cache.put(ck, new Response(JSON.stringify(out), { headers: { "Content-Type": "application/json", "Cache-Control": "max-age=1800" } }));
        await cache.put(lastK, new Response(JSON.stringify(out), { headers: { "Content-Type": "application/json", "Cache-Control": "max-age=604800" } }));
      }
      return out;
    } catch (e) { tried.push(e && e.message || String(e)); }
  }
  const msg = `뉴스 출처가 모두 응답하지 않아요 (${tried.join(" · ")})`;
  if (cache) { const last = await cache.match(lastK); if (last) { const j = await last.json(); return { ...j, stale: true, staleReason: msg, tried }; } }
  return { ok: false, error: msg, tried };
}
