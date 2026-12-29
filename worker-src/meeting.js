// ── 회의 녹음 → 받아쓰기 → 요약 ──
//
// 앱(회의록 화면 「회의 녹음」)이 녹음을 12~30초 조각(16kHz 모노 WAV)으로 잘라 보내면,
// 서버가 Cloudflare Workers AI 의 위스퍼(whisper-large-v3-turbo)로 글로 바꿔 돌려준다 — 따로 가입한 서비스 없이 회사 서버 안에서.
// 요약: 녹음 중 2분마다 하는 중간 정리는 Workers AI 의 언어 모델, 끝낼 때의 최종 정리만 Claude(키가 있을 때)로 한다.
// Claude 가 안 되면(한도·크레딧 소진·오류) Workers AI 로 이어서 정리한다 — 키를 넣기 전에 되던 요약이 멈추지 않게.
//  - 녹음·받아쓰기·요약은 서버에 남기지 않는다(하루 사용 횟수만 센다). 녹음은 글로 바꾸자마자 버린다.
//
//   GET  /api/meeting/summarize           → { configured, engine }
//   POST /api/meeting/summarize {title, transcript, notes, final}  → { ok, summary:{...}, engine }
//   POST /api/meeting/transcribe  (본문 = audio/wav, 머리글 X-Prompt = 앞 문맥)  → { ok, text, segments:[{start,end,text}] }

import { aiCall, aiText as claudeSaid } from "./aibook.js";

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
입력은 회의 녹음을 음성 인식으로 받아 적은 글입니다([분:초] 는 녹음 시각). 음성 인식이라 글자가 틀리거나, 말이 끊기거나, 여러 사람 말이 한 줄에 섞여 있을 수 있습니다. 누가 말했는지는 표시되지 않습니다.
할 일: 회의 내용을 한국어 회의록으로 정리합니다.
지킬 것:
- 회의에서 실제로 나온 내용만 씁니다. 추측해서 채우지 않습니다. 담당자·기한도 말에 나온 경우에만 씁니다.
- 음성 인식 오타는 문맥상 확실할 때만 바로잡습니다(예: 회사·제품 이름). 금액·수량·날짜는 들린 그대로 씁니다.
- 「다음 주 금요일」처럼 상대 날짜는 오늘 날짜를 기준으로 YYYY-MM-DD 로 바꿉니다.
- 짧고 쉬운 말로 씁니다. 회의가 아직 진행 중이면 지금까지 나온 것만 정리합니다.
- 대표님이 회의 중 직접 적은 메모가 있으면 중요하게 반영합니다.
출력은 아래 모양의 JSON 하나만 씁니다(설명·코드 블록 없이):
{"title":"회의 제목(20자 안)","summary":"핵심 2~4가지를 ' · ' 로 이은 한 줄씩의 요약","decisions":["결정된 것"],"points":["「주제: 내용」 꼴의 주요 논의 — 주제마다 한 줄, 숫자(단가·수량·규격)는 빠짐없이"],"actions":[{"text":"할 일","owner":"담당(없으면 빈칸)","due":"YYYY-MM-DD 또는 빈칸"}],"open":["아직 안 정해진 것·다음에 볼 것"],"attendees":["말에 나온 참석자 이름"]}`;

// Claude 최종 정리의 답 모양 — 이 틀대로만 오게 한다
const MEET_SCHEMA = (() => {
  const str = { type: "string" }, list = { type: "array", items: str };
  const props = { title: str, summary: str, decisions: list, points: list, open: list, attendees: list,
    actions: { type: "array", items: { type: "object", additionalProperties: false, required: ["text", "owner", "due"], properties: { text: str, owner: str, due: str } } } };
  return { type: "object", additionalProperties: false, required: Object.keys(props), properties: props };
})();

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

// Workers AI 언어 모델 — 앞에서부터 차례로 시도(계정에서 안 되는 모델은 건너뛴다). MEETING_CF_MODEL 로 맨 앞을 바꿀 수 있다.
// 2026-12-14 진단: 이 계정에서 qwen3.8-27b 가 바로 됐고(한국어 요약 양호), deepseek·kimi 는 실패해 뒤로 뺐다.
const CF_MODELS = [
  ["@cf/qwen/qwen3.8-27b", { reasoning_effort: "low" }],
  ["@cf/openai/gpt-oss-120b", { reasoning_effort: "low" }],
  ["@cf/moonshotai/kimi-k2.6", { reasoning_effort: "none" }],
  ["@cf/deepseek-ai/deepseek-v4-pro-0813", { reasoning_effort: "none" }],
  ["@cf/meta/llama-3.3-70b-instruct-fp8-fast", {}],
];
const aiText = (o) => {   // 모델마다 다른 결과 모양에서 글만 꺼낸다
  if (!o) return "";
  if (typeof o === "string") return o;
  const c = o.choices && o.choices[0];
  if (c && c.message) { const m = c.message.content; return typeof m === "string" ? m : Array.isArray(m) ? m.map((x) => x.text || "").join("") : ""; }
  if (typeof o.response === "string") return o.response;
  if (o.response && typeof o.response === "object") return JSON.stringify(o.response);
  if (typeof o.output_text === "string") return o.output_text;
  if (Array.isArray(o.output)) return o.output.flatMap((x) => (x && x.content) || []).map((x) => x.text || "").join("");
  if (o.result) return aiText(o.result);
  return "";
};
export function meetingEngine(env) { return env.ANTHROPIC_API_KEY ? "claude" : env.AI ? "workers-ai" : ""; }
async function cfChat(env, system, user) {
  const list = env.MEETING_CF_MODEL ? [[env.MEETING_CF_MODEL, {}], ...CF_MODELS.filter((m) => m[0] !== env.MEETING_CF_MODEL)] : CF_MODELS;
  let last = null; const tried = [];
  for (const [model, extra] of list) {
    const t0 = Date.now();
    try {
      const o = await env.AI.run(model, { messages: [{ role: "system", content: system }, { role: "user", content: user }], max_tokens: 4000, temperature: 0.2, response_format: { type: "json_object" }, ...extra });
      const t = aiText(o);
      if (t && t.includes("{")) return { text: t, model, tried };
      last = new Error(`${model}: 빈 응답`);
    } catch (e) { last = e; }
    tried.push({ model, ms: Date.now() - t0, 오류: clip(last && last.message, 160) });
  }
  throw last || new Error("요약 모델을 쓰지 못했어요");
}
export async function meetingSummarize(env, b = {}) {
  const engine = meetingEngine(env);
  if (!engine) return { ok: false, code: "no_key", error: "서버에 요약 기능이 꺼져 있어요(Claude 키·Workers AI 둘 다 없음) — 받아쓰기는 그대로 됩니다" };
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
  let why = "";
  if (env.ANTHROPIC_API_KEY && (b.final || !env.AI)) {
    try {
      const d = await aiCall(env, "meeting", {
        model: env.MEETING_MODEL || "claude-opus-5-5",
        max_tokens: 16000,   // 생각하는 분량도 여기에 들어간다 — 4000이면 긴 회의의 결과가 중간에 끊긴다
        fallbacks: "default",
        output_config: { effort: "medium", format: { type: "json_schema", schema: MEET_SCHEMA } },
        system: SYSTEM,
        messages: [{ role: "user", content: user }],
      }, { beta: "server-side-fallback-2026-07-01", timeoutMs: 100000 });
      if (d.stop_reason !== "end_turn") throw new Error(d.stop_reason === "max_tokens" ? "결과가 너무 길어 끊겼어요" : "클로드가 정리를 끝내지 못했어요");
      return { ok: true, summary: meetingShape(claudeSaid(d)), ms: Date.now() - t0, engine: "claude" };
    } catch (e) {
      why = clip(e && e.message, 160);
      if (!env.AI) return { ok: false, code: (e && e.code) || "", error: why };
    }
  }
  const r = await cfChat(env, SYSTEM, user);
  return { ok: true, summary: meetingShape(r.text), ms: Date.now() - t0, engine: "workers-ai", model: r.model, tried: r.tried, ...(why ? { claude: why } : {}) };
}

// ── 받아쓰기 — 녹음 조각(WAV) → 글 ──
const STT_MODEL = "@cf/openai/whisper-large-v3-turbo";
const STT_DAY_LIMIT = 6000;          // 하루 조각 수 안전장치 (20초 조각 기준 약 33시간)
const STT_MAX_BYTES = 4 * 1024 * 1024;
// 회사 말 — 위스퍼에게 미리 알려 주면 이 낱말들을 더 잘 알아듣는다
const STT_VOCAB = "나정엔터프라이즈(NJ SAFETY) 회의입니다. 방염 작업복의 아라미드와 노멕스 원단 단가, 혼용률, 기모 플리스와 후드티, 한전 입찰과 성적서, 원단 수축률과 텀블 가공, 발주와 납품 일정을 이야기합니다.";   // 쉼표 나열은 위스퍼가 글투를 따라 해 쉼표가 많아지므로 문장으로
// 위스퍼가 조용한 구간에서 지어내는 흔한 문장(영상 자막 학습 탓)
const STT_JUNK = [/시청해\s*주셔서\s*감사/, /구독(과|이랑)?\s*좋아요/, /좋아요(와|랑)?\s*구독/, /다음\s*영상에서/, /MBC\s*뉴스/, /자막\s*(제공|by)/i, /^감사합니다[.!]?$/, /^네[.]?$/, /^\(.*\)$/, /^♪+$/, /^[.\s…]+$/];
const b64 = (buf) => { const u = new Uint8Array(buf); let s = ""; for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000)); return btoa(s); };
export async function meetingTranscribe(env, buf, prompt, opt = {}) {
  if (!env.AI) return { ok: false, code: "no_ai", error: "서버에 받아쓰기(Workers AI)가 연결돼 있지 않아요" };
  if (!buf || buf.byteLength < 2000) return { ok: true, text: "", segments: [] };
  if (buf.byteLength > STT_MAX_BYTES) return { ok: false, error: "녹음 조각이 너무 커요" };
  const cfg = (await fbGet(env, CFG_PATH)) || {};
  const today = kstNow().toISOString().slice(0, 10);
  const n = cfg.sttDay === today ? Number(cfg.sttCount) || 0 : 0;
  if (n >= STT_DAY_LIMIT) return { ok: false, code: "limit", error: "오늘 받아쓰기 양을 다 썼어요 — 녹음은 이 기기에 남아 있고 내일 이어서 바꿀 수 있어요" };
  fbPatch(env, CFG_PATH, { sttDay: today, sttCount: n + 1 });
  const t0 = Date.now();
  const o = await env.AI.run(STT_MODEL, {
    audio: b64(buf), task: "transcribe", language: "ko", vad_filter: true,
    initial_prompt: opt.noVocab ? (clip(prompt, 160) || undefined) : clip(`${STT_VOCAB} ${clip(prompt, 160)}`, 400),
    condition_on_previous_text: false, no_speech_threshold: 0.6, hallucination_silence_threshold: 2,
  });
  const junk = (t) => STT_JUNK.some((re) => re.test(t.trim()));
  const segs = (Array.isArray(o && o.segments) ? o.segments : [])
    .filter((g) => g && String(g.text || "").trim() && !junk(String(g.text)) && !((g.no_speech_prob || 0) > 0.7 && (g.avg_logprob || 0) < -0.9))
    .map((g) => ({ start: Math.round((g.start || 0) * 10) / 10, end: Math.round((g.end || 0) * 10) / 10, text: String(g.text).trim() }));
  const text = segs.length ? segs.map((g) => g.text).join(" ") : (o && o.text && !junk(o.text) ? String(o.text).trim() : "");
  return { ok: true, text, segments: segs, ms: Date.now() - t0 };
}
export async function handleMeetingTranscribe(request, env, corsHeaders) {
  const H = { ...corsHeaders, "Content-Type": "application/json" };
  if (request.method !== "POST") return new Response(JSON.stringify({ ok: false, error: "POST 만 돼요" }), { status: 405, headers: H });
  let prompt = ""; try { prompt = decodeURIComponent(request.headers.get("X-Prompt") || ""); } catch {}
  try {
    const buf = await request.arrayBuffer();
    return new Response(JSON.stringify(await meetingTranscribe(env, buf, prompt)), { headers: H });
  } catch (e) { return new Response(JSON.stringify({ ok: false, error: `받아쓰기 실패: ${clip(e && e.message, 200)}` }), { status: 502, headers: H }); }
}
// 진단 — 커넥터(get_business_section "_meeting:selftest")로 서버에서 받아쓰기·요약이 실제로 도는지 본다
export async function meetingSelfTest(env) {
  const out = { 요약엔진: meetingEngine(env) || "없음", WorkersAI: !!env.AI };
  if (!env.AI) return out;
  // 1) 1초짜리 조용한 소리(WAV) — 형식이 받아들여지는지
  try {
    const sr = 16000, n = sr, buf = new ArrayBuffer(44 + n * 2), v = new DataView(buf);
    const w = (o, str) => { for (let i = 0; i < str.length; i++) v.setUint8(o + i, str.charCodeAt(i)); };
    w(0, "RIFF"); v.setUint32(4, 36 + n * 2, true); w(8, "WAVE"); w(12, "fmt "); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
    v.setUint32(24, sr, true); v.setUint32(28, sr * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); w(36, "data"); v.setUint32(40, n * 2, true);
    for (let i = 0; i < n; i++) v.setInt16(44 + i * 2, Math.round(Math.sin(i / sr * 2 * Math.PI * 440) * 800), true);
    const t0 = Date.now();
    const o = await env.AI.run(STT_MODEL, { audio: b64(buf), language: "ko", vad_filter: true });
    out.받아쓰기_WAV = { ok: true, ms: Date.now() - t0, 글: clip(o && o.text, 80) };
  } catch (e) { out.받아쓰기_WAV = { ok: false, 오류: clip(e && e.message, 300) }; }
  // 2) 한국어 시험 녹음(stt-test/ko-sample.wav — 기계 음성) → 받아쓰기 (알아듣는지)
  try {
    const say = "다음 주 화요일까지 아라미드 원단 삼백사십 그램 단가를 삼만 구천 원으로 맞춰 주세요. 공급처는 육십 인치 폭이 되는지 확인해 주기로 했습니다.";
    const f = env.ASSETS && await env.ASSETS.fetch(new Request("https://assets.local/stt-test/ko-sample.wav"));
    if (f && f.ok) {
      const buf = await f.arrayBuffer(), t0 = Date.now();
      const r = await meetingTranscribe(env, buf, "");
      const r2 = await meetingTranscribe(env, buf, "", { noVocab: true });
      out.받아쓰기_한국어 = { 말한것: say, 알아들은것: r.text, 낱말안내없이: r2.text, ms: Date.now() - t0 };
    } else out.받아쓰기_한국어 = { 건너뜀: `시험 녹음을 못 읽음 ${f ? f.status : ""}` };
  } catch (e) { out.받아쓰기_한국어 = { 건너뜀: clip(e && e.message, 200) }; }
  // 3) 요약
  try {
    const r = await meetingSummarize(env, { title: "시험", final: true, transcript: "[0:05] 후드티 원단은 340그램으로 낮추고 단가는 39,000원으로 세팅하기로 했습니다.\n[0:40] 공급처에서 다음 주 월요일까지 60인치 폭 가능 여부를 알려 주기로 했어요.\n[1:10] 버프 원단 색상은 아직 못 정했습니다." });
    out.요약 = r.ok ? { ok: true, 엔진: r.engine, 모델: r.model || "", 건너뛴모델: r.tried || [], ...(r.claude ? { 클로드안된이유: r.claude } : {}), ms: r.ms, 결과: r.summary } : r;
  } catch (e) { out.요약 = { ok: false, 오류: clip(e && e.message, 300) }; }
  return out;
}

export async function handleMeetingApi(request, env, corsHeaders) {
  const H = { ...corsHeaders, "Content-Type": "application/json" };
  if (request.method !== "POST") return new Response(JSON.stringify({ configured: !!meetingEngine(env), engine: meetingEngine(env), stt: !!env.AI }), { headers: H });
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
