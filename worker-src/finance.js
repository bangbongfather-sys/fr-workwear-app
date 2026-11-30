// ── 재무제표(손익계산서) 읽기 ──
// 경영 대시보드 「실 순이익·종합소득세 예상」: 세무사에게 받은 재무제표 PDF·사진을 올리면
// Claude 가 손익계산서 항목(매출·매출원가·판관비·영업외·당기순이익)과 판관비 내역을 읽어 정해진 틀(JSON)로 돌려준다.
// 저장은 앱이 한다(사용자가 숫자를 확인·수정한 뒤). 서버는 읽기만 하고 파일을 보관하지 않는다.
// Anthropic API 키(ANTHROPIC_API_KEY)는 Cloudflare Secret 에만 있다.

const won = { type: "integer", description: "원 단위 정수. 표가 천원·백만원 단위면 원으로 환산. 없으면 0" };

// 구조화 출력 틀 — 응답이 반드시 이 모양의 JSON 으로 온다
export const FIN_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["found", "year", "entity", "bizType", "revenue", "cogs", "sga", "nonOpIncome", "nonOpExpense", "incomeTax", "netIncome", "sgaItems", "cogsItems", "confidence", "memo"],
  properties: {
    found: { type: "boolean", description: "손익계산서를 찾아 읽었으면 true" },
    year: { type: "integer", description: "당기 회계연도(예: 2025). 모르면 0" },
    entity: { type: "string", description: "상호(회사명). 없으면 빈 문자열" },
    bizType: { type: "string", enum: ["개인", "법인", "모름"], description: "개인사업자 / 법인" },
    revenue: { ...won, description: "매출액(당기). " + won.description },
    cogs: { ...won, description: "매출원가(당기). " + won.description },
    sga: { ...won, description: "판매비와관리비 합계(당기). " + won.description },
    nonOpIncome: { ...won, description: "영업외수익 합계(당기). " + won.description },
    nonOpExpense: { ...won, description: "영업외비용 합계(당기). " + won.description },
    incomeTax: { ...won, description: "법인세비용·소득세비용(당기). 개인사업자는 보통 0. " + won.description },
    netIncome: { ...won, description: "당기순이익(당기, 손실이면 음수). " + won.description },
    sgaItems: {
      type: "array", description: "판매비와관리비 세부 계정(금액 큰 순, 최대 25개)",
      items: {
        type: "object", additionalProperties: false, required: ["name", "amount", "kind"],
        properties: {
          name: { type: "string", description: "계정과목 이름(예: 직원급여, 지급임차료, 운반비)" },
          amount: won,
          kind: { type: "string", enum: ["고정", "변동", "혼합"], description: "매출이 늘어도 거의 그대로면 고정(급여·임차료·감가상각비·보험료·이자 등), 매출에 따라 움직이면 변동(운반비·포장비·판매수수료·외주비 등), 애매하면 혼합" },
        },
      },
    },
    cogsItems: {
      type: "array", description: "매출원가·제조원가명세서의 큰 항목(원재료비·외주가공비·노무비·제조경비 등, 있으면 최대 12개)",
      items: { type: "object", additionalProperties: false, required: ["name", "amount"], properties: { name: { type: "string" }, amount: won } },
    },
    confidence: { type: "string", enum: ["높음", "보통", "낮음"], description: "숫자를 얼마나 확실히 읽었는지" },
    memo: { type: "string", description: "읽으면서 확인이 필요한 점(검산이 안 맞는 곳, 흐린 숫자, 단위 추정 등). 없으면 빈 문자열" },
  },
};

export const FIN_PROMPT = (yearHint) => `첨부한 문서는 한국 회사의 결산 재무제표(손익계산서, 있으면 제조원가명세서·재무상태표 포함)입니다. 손익계산서의 「당기」 숫자를 읽어 주세요.${yearHint ? ` (찾는 회계연도: ${yearHint}년)` : ""}

읽는 규칙
- 당기(이번 회계연도) 열만 읽습니다. 전기 열과 헷갈리지 마세요. 누계·합계 열이 따로 있으면 합계 쪽입니다.
- 금액은 원 단위 정수로. 표 머리에 (단위: 천원)·(단위: 백만원)이 있으면 원으로 환산합니다. 괄호나 △ 표시는 음수입니다.
- 매출원가가 「기초재고 + 당기매입(또는 당기제품제조원가) − 기말재고」로 풀어져 있으면 최종 매출원가 한 줄을 씁니다.
- 판매비와관리비는 합계와 세부 계정을 모두 읽습니다. 세부 계정은 금액 큰 순으로 최대 25개.
- 읽은 뒤 검산하세요: 매출액 − 매출원가 − 판관비 + 영업외수익 − 영업외비용 − 소득세·법인세비용 = 당기순이익. 안 맞으면 다시 읽어 보고, 그래도 안 맞으면 memo 에 어느 숫자가 의심스러운지 적습니다.
- 손익계산서가 아니거나 숫자를 읽을 수 없으면 found 를 false 로 하고 memo 에 이유를 적습니다. 숫자를 지어내지 마세요.`;

const num = (v) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? n : 0; };

export function finClean(j, model) {
  const items = (arr, withKind) => (Array.isArray(arr) ? arr : []).map((x) => ({
    name: String((x && x.name) || "").trim().slice(0, 40), amount: num(x && x.amount),
    ...(withKind ? { kind: ["고정", "변동", "혼합"].includes(x && x.kind) ? x.kind : "혼합" } : {}),
  })).filter((x) => x.name && x.amount);
  const out = {
    found: !!(j && j.found), year: num(j && j.year), entity: String((j && j.entity) || "").trim().slice(0, 60),
    bizType: ["개인", "법인"].includes(j && j.bizType) ? j.bizType : "모름",
    revenue: num(j && j.revenue), cogs: num(j && j.cogs), sga: num(j && j.sga),
    nonOpIncome: num(j && j.nonOpIncome), nonOpExpense: num(j && j.nonOpExpense), incomeTax: num(j && j.incomeTax), netIncome: num(j && j.netIncome),
    sgaItems: items(j && j.sgaItems, true).slice(0, 25), cogsItems: items(j && j.cogsItems, false).slice(0, 12),
    confidence: ["높음", "보통", "낮음"].includes(j && j.confidence) ? j.confidence : "보통",
    memo: String((j && j.memo) || "").slice(0, 600), model: model || "",
  };
  // 서버에서도 한 번 더 검산 — 어긋난 금액을 앱이 보여 준다
  out.checkDiff = out.revenue - out.cogs - out.sga + out.nonOpIncome - out.nonOpExpense - out.incomeTax - out.netIncome;
  return out;
}

export async function finRead(env, body) {
  if (!env.ANTHROPIC_API_KEY) return { ok: false, code: "no_key", error: "서버에 Claude API 키(ANTHROPIC_API_KEY)가 없습니다" };
  const files = (Array.isArray(body && body.files) ? body.files : []).slice(0, 8)
    .filter((f) => f && typeof f.data === "string" && f.data.length > 100 && f.data.length < 12_000_000 && /^(application\/pdf|image\/(jpeg|png|webp|gif))$/.test(f.type || ""));
  if (!files.length) return { ok: false, error: "읽을 파일이 없습니다 (PDF 또는 사진)" };
  if (files.reduce((s, f) => s + f.data.length, 0) > 24_000_000) return { ok: false, error: "파일이 너무 큽니다 — 손익계산서가 있는 쪽만 올려 주세요" };
  const yearHint = Number(body && body.year) > 2000 ? Number(body.year) : 0;
  const content = [
    ...files.map((f) => f.type === "application/pdf"
      ? { type: "document", source: { type: "base64", media_type: "application/pdf", data: f.data } }
      : { type: "image", source: { type: "base64", media_type: f.type, data: f.data } }),
    { type: "text", text: FIN_PROMPT(yearHint) },
  ];
  const model = env.FIN_MODEL || "claude-opus-5-5";
  try {
    const ctrl = new AbortController(); const tm = setTimeout(() => ctrl.abort(), 110000);
    const r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST", signal: ctrl.signal,
      headers: {
        "content-type": "application/json", "x-api-key": env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01",
        // 안전 검사에 걸려 거절되면 서버가 알아서 다른 모델로 다시 해 준다
        "anthropic-beta": "server-side-fallback-2026-07-01",
      },
      body: JSON.stringify({
        model, max_tokens: 16000, fallbacks: "default",
        output_config: { effort: env.FIN_EFFORT || "medium", format: { type: "json_schema", schema: FIN_SCHEMA } },
        messages: [{ role: "user", content }],
      }),
    });
    clearTimeout(tm);
    const j = await r.json().catch(() => ({}));
    if (!r.ok) return { ok: false, error: `Claude API 응답 ${r.status}: ${(j.error && j.error.message) || ""}`.slice(0, 300) };
    if (j.stop_reason === "refusal") return { ok: false, error: "AI가 이 문서를 읽지 않았습니다(안전 정책). 숫자를 직접 넣어 주세요." };
    if (j.stop_reason === "max_tokens") return { ok: false, error: "문서가 너무 길어 읽다가 끊겼습니다 — 손익계산서가 있는 쪽만 올려 주세요" };
    const text = (j.content || []).filter((b) => b.type === "text").map((b) => b.text).join("");
    let parsed; try { parsed = JSON.parse(text); } catch { return { ok: false, error: "읽은 결과를 해석하지 못했습니다 — 다시 시도해 주세요" }; }
    const out = finClean(parsed, j.model || model);
    if (!out.found || !out.revenue) return { ok: false, error: out.memo || "손익계산서를 찾지 못했습니다", data: out };
    return { ok: true, data: out };
  } catch (e) {
    return { ok: false, error: e && e.name === "AbortError" ? "시간 초과(110초) — 손익계산서가 있는 쪽만 올려 다시 해 주세요" : `읽기 실패: ${e && e.message}` };
  }
}
