// ── 실시간 회의록 — 회의 중 받아쓰기(앱의 음성 인식)를 Claude 가 정리 ──
//
// 앱(회의록 화면 「실시간 회의 기록」)이 회의 중 1~2분마다, 그리고 끝낼 때 지금까지의 받아쓰기를 보낸다.
// 서버는 Claude 에게 넘겨 요약·결정 사항·할 일(담당·기한)·남은 문제를 JSON 으로 받아 돌려준다. 저장은 앱이 한다.
//  - Anthropic API 키(ANTHROPIC_API_KEY)는 Cloudflare Secret 에만 있다. 없으면 configured:false — 앱은 받아쓰기만 한다.
//  - 받아쓰기·요약은 서버에 남기지 않는다(하루 사용 횟수만 센다).
//
//   GET  /api/meeting/summarize           → { configured }
//   POST /api/meeting/summarize {title, transcript, notes, final}  → { ok, summary:{...} }

const FB_HOST = "njsafety-2ee24-default-rtdb.asia-southeast1.firebasedatabase.app";
const CFG_PATH = "/frw_meeting_ai";
const DAY_LIMIT = 400;               // 하루 요약 요청 안전장치 (1시간 회의 ≈ 40번)
const MAX_CHARS = 60000;             // 아주 긴 회의는 앞부분을 줄여 보낸다
const fbUrl = (env, p) => `https://${FB_HOST}${p}.json?auth=${encodeURIComponent(env.FIREBASE_DB_SECRET)}`;
async function fbGet(env, p) { const r = await fetch(fbUrl(env, p)); return r.ok ? r.json() : null; }
async function fbPatch(env, p, v) { await fetch(fbUrl(env, p), { method: "PATCH", body: JSON.stringify(v) }).catch(() => {}); }
const kstNow = () => new Date(Date.now() + 9 * 3600e3);
const DOW = ["일", "월", "화", "수", "목", "금", "토"];
const clip = (s, n) => String(s == null ? "" : s).slice(0, n);

const SYSTEM = `당신은 방염 작업복 제조·유통 회사(나정엔터프라이즈 / NJ SAFETY)의 회의 기록 담당입니다.
입력은 회의를 휴대폰 음성 인식으로 받아 적은 글입니다. 음성 인식이라 글자가 틀리거나, 말이 끊기거나, 여러 사람 말이 한 줄에 섞여 있을 수 있습니다. 누가 말했는지는 표시되지 않습니다.
할 일: 회의 내용을 한국어 회의록으로 정리합니다.
지킬 것:
- 회의에서 실제로 나온 내용만 씁니다. 추측해서 채우지 않습니다. 담당자·기한도 말에 나온 경우에만 씁니다.
- 음성 인식 오타는 문맥상 확실할 때만 바로잡습니다(예: 회사·제품 이름). 금액·수량·날짜는 들린 그대로 씁니다.
- 「다음 주 금요일」처럼 상대 날짜는 오늘 날짜를 기준으로 YYYY-MM-DD 로 바꿉니다.
- 짧고 쉬운 말로 씁니다. 회의가 아직 진행 중이면 지금까지 나온 것만 정리합니다.
- 대표님이 회의 중 직접 적은 메모가 있으면 중요하게 반영합니다.
출력은 아래 모양의 JSON 하나만 씁니다(설명·코드 블록 없이):
{"title":"회의 제목(20자 안)","summary":"2~4문장 요약","decisions":["결정된 것"],"points":["주요 논의 내용"],"actions":[{"text":"할 일","owner":"담당(없으면 빈칸)","due":"YYYY-MM-DD 또는 빈칸"}],"open":["아직 안 정해진 것·다음에 볼 것"],"attendees":["말에 나온 참석자 이름"]}`;

async function claude(env, body) {
  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01" },
    body: JSON.stringify(body),
  });
  const d = await r.json().catch(() => null);
  if (!r.ok) throw new Error((d && d.error && d.error.message) || `Claude 응답 ${r.status}`);
  return d;
}

// 응답 글에서 JSON 한 덩어리를 꺼내 모양을 맞춘다 (모르는 칸은 버리고, 길이는 자른다)
export function meetingShape(text) {
  const t = String(text || "");
  const a = t.indexOf("{"), b = t.lastIndexOf("}");
  if (a < 0 || b <= a) throw new Error("요약 결과를 읽지 못했어요");
  const j = JSON.parse(t.slice(a, b + 1));
  const list = (v, n = 30) => (Array.isArray(v) ? v : []).map((x) => clip(typeof x === "string" ? x : "", 300).trim()).filter(Boolean).slice(0, n);
  const day = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || "")) ? String(v) : "");
  return {
    title: clip(j.title, 40).trim(),
    summary: clip(j.summary, 1200).trim(),
    decisions: list(j.decisions), points: list(j.points), open: list(j.open), attendees: list(j.attendees, 20),
    actions: (Array.isArray(j.actions) ? j.actions : []).map((x) => ({ text: clip(x && x.text, 200).trim(), owner: clip(x && x.owner, 30).trim(), due: day(x && x.due) })).filter((x) => x.text).slice(0, 30),
  };
}

export async function meetingSummarize(env, b = {}) {
  if (!env.ANTHROPIC_API_KEY) return { ok: false, code: "no_key", error: "서버에 Claude API 키(ANTHROPIC_API_KEY)가 없어 자동 요약은 꺼져 있어요 — 받아쓰기는 그대로 됩니다" };
  let transcript = String(b.transcript || "").trim();
  const notes = String(b.notes || "").trim().slice(0, 6000);
  if (transcript.length + notes.length < 20) return { ok: false, code: "short", error: "아직 정리할 내용이 적어요" };
  if (transcript.length > MAX_CHARS) transcript = "(앞부분 일부 생략)\n" + transcript.slice(-MAX_CHARS);
  const cfg = (await fbGet(env, CFG_PATH)) || {};
  const now = kstNow(), today = now.toISOString().slice(0, 10);
  const count = cfg.day === today ? Number(cfg.count) || 0 : 0;
  if (count >= DAY_LIMIT) return { ok: false, code: "limit", error: "오늘 요약 횟수를 다 썼어요 — 받아쓰기는 계속되고, 내일 다시 정리할 수 있어요" };
  await fbPatch(env, CFG_PATH, { day: today, count: count + 1, lastAt: now.toISOString().slice(0, 16).replace("T", " ") });
  const user = `오늘: ${today} (${DOW[now.getUTCDay()]}요일) ${now.toISOString().slice(11, 16)} 한국 시간
회의 제목(정해 둔 것): ${clip(b.title, 60) || "(없음)"}
상태: ${b.final ? "회의가 끝났습니다 — 최종 회의록으로 정리해 주세요." : "회의가 아직 진행 중입니다 — 지금까지 나온 것만 정리해 주세요."}

[대표님 메모]
${notes || "(없음)"}

[받아쓰기]
${transcript || "(없음)"}`;
  const t0 = Date.now();
  const d = await claude(env, {
    model: env.MEETING_MODEL || "claude-opus-5-5",
    max_tokens: 2500,
    system: SYSTEM,
    messages: [{ role: "user", content: user }],
  });
  const text = (d.content || []).filter((c) => c.type === "text").map((c) => c.text).join("");
  return { ok: true, summary: meetingShape(text), ms: Date.now() - t0 };
}

export async function handleMeetingApi(request, env, corsHeaders) {
  const H = { ...corsHeaders, "Content-Type": "application/json" };
  if (request.method !== "POST") return new Response(JSON.stringify({ configured: !!env.ANTHROPIC_API_KEY }), { headers: H });
  let b = {}; try { b = await request.json(); } catch { return new Response(JSON.stringify({ ok: false, error: "본문을 읽지 못했습니다" }), { status: 400, headers: H }); }
  try { return new Response(JSON.stringify(await meetingSummarize(env, b)), { headers: H }); }
  catch (e) { return new Response(JSON.stringify({ ok: false, error: `요약 실패: ${clip(e && e.message, 200)}` }), { status: 502, headers: H }); }
}

// ── 회의 카드뉴스 — 회의록에 붙이는 카드 그림(PDF 를 앱이 쪽마다 그림으로 바꿔 올림) ──
// 그림은 회의록 자료(meetings — 기기마다 내려받는 묶음)와 따로 /frw_meeting_cards/<키> 에 둔다. 볼 때만 내려받는다.
//   GET    /api/meeting/cards/<키>  → { ok, pages:[dataURL], name, at }
//   PUT    /api/meeting/cards/<키>  {pages:[dataURL], name}  → { ok, count }
//   DELETE /api/meeting/cards/<키>
const CARDS = "/frw_meeting_cards";
const CARD_MAX_PAGES = 40, CARD_MAX_BYTES = 12 * 1024 * 1024;
export async function handleMeetingCards(request, env, corsHeaders, key) {
  const H = { ...corsHeaders, "Content-Type": "application/json" };
  const bad = (msg, st = 400) => new Response(JSON.stringify({ ok: false, error: msg }), { status: st, headers: H });
  if (!/^[A-Za-z0-9_-]{4,40}$/.test(String(key || ""))) return bad("카드뉴스 키가 잘못됐습니다");
  const path = `${CARDS}/${key}`;
  if (request.method === "GET") {
    const v = await fbGet(env, path);
    return new Response(JSON.stringify(v && Array.isArray(v.pages) ? { ok: true, ...v } : { ok: false, error: "카드뉴스가 없어요" }), { headers: H });
  }
  if (request.method === "DELETE") {
    await fetch(fbUrl(env, path), { method: "DELETE" }).catch(() => {});
    return new Response(JSON.stringify({ ok: true }), { headers: H });
  }
  if (request.method !== "PUT" && request.method !== "POST") return bad("지원하지 않는 요청입니다", 405);
  let b = {}; try { b = await request.json(); } catch { return bad("본문을 읽지 못했습니다"); }
  const pages = Array.isArray(b.pages) ? b.pages : [];
  if (!pages.length || pages.length > CARD_MAX_PAGES) return bad(`카드는 1~${CARD_MAX_PAGES}장이어야 해요`);
  let bytes = 0;
  for (const p of pages) {
    if (typeof p !== "string" || !/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(p)) return bad("그림 형식이 아니에요");
    bytes += p.length;
  }
  if (bytes > CARD_MAX_BYTES) return bad("카드뉴스가 너무 커요 (12MB 까지)");
  const at = kstNow().toISOString().slice(0, 16).replace("T", " ");
  const r = await fetch(fbUrl(env, path), { method: "PUT", body: JSON.stringify({ pages, name: clip(b.name, 120), at }) });
  if (!r.ok) return bad(`저장 실패 (${r.status})`, 502);
  return new Response(JSON.stringify({ ok: true, count: pages.length, at }), { headers: H });
}
