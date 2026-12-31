// 하루 풍경 배경용 날씨 — 노르웨이 기상청(MET Norway) 시간별 예보를 서버가 받아 필요한 값만 준다.
// 한국 자료는 3시간 넘게 보관하라는 이용 조건이 있어 지역마다 3시간 담아 두고 나눠 쓴다. 좌표는 도시 단위(소수 둘째 자리)까지만 보낸다.
const TTL = 3 * 3600;
export async function weatherHours(latRaw, lonRaw, ctx) {
  const lat = Math.round(Number(latRaw) * 100) / 100, lon = Math.round(Number(lonRaw) * 100) / 100;
  if (!(lat >= 33 && lat <= 39 && lon >= 124 && lon <= 132)) return { ok: false, error: "한국 안의 위치만 됩니다." };
  const cache = globalThis.caches && caches.default, key = new Request(`https://weather.cache/v1/${lat},${lon}`);
  const hit = cache && (await cache.match(key)); if (hit) return hit.json();
  const r = await fetch(`https://api.met.no/weatherapi/locationforecast/2.0/compact?lat=${lat}&lon=${lon}`, { headers: { "User-Agent": "hanriver-sky/1.0", Accept: "application/json" } });
  if (!r.ok) return { ok: false, error: `날씨 자료 응답 ${r.status}` };
  const j = await r.json(), list = (j && j.properties && j.properties.timeseries) || [];
  const hours = list.slice(0, 60).map((x) => { const d = x.data || {}, n = d.next_1_hours || d.next_6_hours || {}, i = (d.instant && d.instant.details) || {}; return { t: x.time, sym: (n.summary && n.summary.symbol_code) || "", temp: i.air_temperature ?? null }; }).filter((x) => x.sym);
  if (!hours.length) return { ok: false, error: "날씨 자료가 비어 있습니다." };
  const out = { ok: true, at: new Date().toISOString(), hours };
  if (cache) { const put = cache.put(key, new Response(JSON.stringify(out), { headers: { "Content-Type": "application/json", "Cache-Control": `max-age=${TTL}` } })); if (ctx && ctx.waitUntil) ctx.waitUntil(put); else await put; }
  return out;
}
