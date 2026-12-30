// ── 명세서(거래명세서·송장) 사진 → 입고 행 ──
// 매입 현황 「송장 사진 입고」: 앱이 사진·PDF(여러 장)를 줄여 보내면 Claude 비전이 품목·사이즈·수량·단가를 읽어 JSON 으로 돌려준다.
// 등록은 앱이 한다(미리보기에서 사용자가 고친 뒤). 서버는 읽기만 — ANTHROPIC_API_KEY(시크릿)가 없으면 no_key 로 알린다.
// 부르는 돈·횟수는 AI 가계부(aibook.js)가 센다.

import { aiCall, aiText } from "./aibook.js";

export const INVOICE_PROMPT = (supplier, names, suppliers = [], today = "") => `사진은 공장·업체가 보낸 거래명세서(송장·납품서)입니다. ${supplier ? `보낸 곳: ${supplier}. ` : ""}표의 품목을 읽어 JSON 만 출력하세요.

형식:
{"date":"YYYY-MM-DD 또는 빈 문자열","supplier":"명세서에 적힌 공급자 상호 또는 빈 문자열","items":[{"name":"품목명","size":"사이즈(없으면 빈 문자열)","qty":수량,"unit":"벌·yard·개 등(없으면 빈 문자열)","unitPrice":단가 또는 null,"amount":금액 또는 null}],"total":합계 또는 null,"memo":"읽기 애매한 부분 한 줄(없으면 빈 문자열)"}

규칙:
- 헤더·합계·소계·부가세 줄은 items 에 넣지 않는다.
- 사이즈가 가로로 칸칸이(90·95·100… 아래 수량) 적힌 표면, 수량이 있는 사이즈마다 item 을 하나씩 만든다. 수량 0·빈칸은 뺀다.
- 손글씨 숫자는 자릿수를 주의해서 읽고, 수량×단가=금액이 맞는지 확인한다. 안 맞으면 memo 에 적는다.
- 숫자는 쉼표·원 없이 숫자로.
- supplier 는 물건을 보낸 쪽(공급자)이다. 받는 쪽(공급받는자·「귀하」·「귀중」 앞의 이름)을 쓰지 않는다. 안 적혀 있으면 빈 문자열.
- total 은 부가세를 뺀 공급가 합계를 우선 쓰고, 그것이 없으면 적힌 합계를 쓴다. 적힌 합계가 없으면 null(직접 더하지 않는다). 전잔액·미수금이 섞인 합계는 쓰지 않는다.
${today ? `- 오늘은 ${today} 이다. 날짜에 연도가 없으면 오늘을 넘지 않는 가장 가까운 날짜로 본다.\n` : ""}${suppliers.length ? `- supplier 가 이 목록의 곳과 같으면 목록의 이름 그대로 쓴다: ${suppliers.join(" / ")}\n` : ""}${names && names.length ? `- 품목명은 가능하면 이 목록의 이름으로 맞춘다(같은 물건일 때만): ${names.slice(0, 40).join(" / ")}\n` : ""}- 명세서가 아니거나 표를 못 읽으면 {"items":[],"memo":"이유"} 만 출력한다.
- JSON 외의 글은 쓰지 않는다.`;

export function parseInvoiceJson(text) {
  const t = String(text || "").trim().replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "");
  const s = t.indexOf("{"), e = t.lastIndexOf("}");
  if (s < 0 || e < s) throw new Error("명세서 내용을 읽지 못했습니다");
  const j = JSON.parse(t.slice(s, e + 1));
  const num = (v) => { if (v == null || v === "") return null; const n = Number(String(v).replace(/[,\s원]/g, "")); return Number.isFinite(n) ? n : null; };
  const items = (Array.isArray(j.items) ? j.items : []).map((x) => ({
    name: String(x && x.name || "").trim().slice(0, 80),
    size: String(x && x.size != null ? x.size : "").trim().slice(0, 20),
    qty: num(x && x.qty),
    unit: String(x && x.unit || "").trim().slice(0, 10),
    unitPrice: num(x && x.unitPrice),
    amount: num(x && x.amount),
  })).filter((x) => x.name && x.qty);
  const date = /^\d{4}-\d{2}-\d{2}$/.test(String(j.date || "")) ? j.date : "";
  return { date, supplier: String(j.supplier || "").trim().slice(0, 60), items, total: num(j.total), memo: String(j.memo || "").slice(0, 300) };
}

export async function invoiceOcr(env, body) {
  if (!env.ANTHROPIC_API_KEY) return { ok: false, code: "no_key", error: "서버에 Claude API 키(ANTHROPIC_API_KEY)가 없습니다" };
  const images = (Array.isArray(body && body.images) ? body.images : []).slice(0, 6)
    .filter((im) => im && /^(application\/pdf|image\/(jpeg|png|webp|gif))$/.test(im.type || "") && typeof im.data === "string" && im.data.length < (im.type === "application/pdf" ? 11_500_000 : 6_000_000));
  if (!images.length) return { ok: false, error: "사진이 없습니다" };
  if (images.reduce((s, im) => s + im.data.length, 0) > 24_000_000) return { ok: false, error: "파일이 너무 커요. 나눠서 올려 주세요" };
  const supplier = String(body.supplier || "").slice(0, 60);
  const names = Array.isArray(body.names) ? body.names.map((n) => String(n).slice(0, 60)).slice(0, 40) : [];
  const suppliers = Array.isArray(body.suppliers) ? body.suppliers.map((n) => String(n).slice(0, 60)).slice(0, 60) : [];
  const content = [
    ...images.map((im) => ({ type: im.type === "application/pdf" ? "document" : "image", source: { type: "base64", media_type: im.type, data: im.data } })),
    { type: "text", text: INVOICE_PROMPT(supplier, names, suppliers, new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10)) + (images.length > 1 ? `\n- 사진 ${images.length}장은 같은 명세서의 여러 쪽이거나 여러 장입니다. 모두 합쳐 items 하나로 만든다(같은 줄이 두 사진에 겹쳐 찍혔으면 한 번만).` : "") },
  ];
  const model = env.OCR_MODEL || "claude-sonnet-5-5";
  try {
    // 생각(thinking) 분량도 max_tokens 에 들어간다 — 4000이면 품목 많은 명세서의 JSON이 중간에 끊길 수 있다
    const j = await aiCall(env, "invoice", { model, max_tokens: 16000, output_config: { effort: "medium" }, messages: [{ role: "user", content }] });
    if (j.stop_reason === "refusal") return { ok: false, error: "AI가 이 사진을 읽지 않았습니다. 직접 입력해 주세요." };
    if (j.stop_reason === "max_tokens") return { ok: false, error: "품목이 너무 많아 읽다가 끊겼습니다. 사진을 나눠서 다시 해 주세요" };
    const text = aiText(j);
    return { ok: true, model, ...parseInvoiceJson(text) };
  } catch (e) {
    return { ok: false, error: e && e.code === "timeout" ? "시간 초과(85초) — 사진 수를 줄여 다시 해 주세요" : e && e.code ? e.message : `읽기 실패: ${e && e.message}` };
  }
}
