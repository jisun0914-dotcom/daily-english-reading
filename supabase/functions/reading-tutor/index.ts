/**
 * 하루 한 페이지 독해 — 제미나이 영어 과외 대화창 (Edge Function: reading-tutor)
 * ============================================================================
 * 페이지 아래 '영작하기' / '궁금한 거 물어보기' 대화창이 호출합니다.
 * 습관나무(habit-ai)와 같은 Supabase 프로젝트(ppiidimdbncxfkdbivzc)에 올라가며
 * GEMINI_API_KEY 시크릿을 그대로 함께 씁니다. (키는 프론트엔드에 절대 넣지 않습니다)
 *
 * 배포:
 *   supabase functions deploy reading-tutor --no-verify-jwt --project-ref ppiidimdbncxfkdbivzc
 *
 * 요청 (POST, JSON)
 *   {
 *     mode: "write" | "ask",
 *     day?: number, date?: string, title?: string, level?: string, category?: string,
 *     paragraphs?: string[], translation?: string[], vocab?: { en: string, ko: string }[],
 *     message: string,                                  // 이번에 보낸 문장/질문 (≤600자)
 *     history?: { role: "user" | "assistant", content: string }[]  // 최근 대화 (≤10개)
 *   }
 *
 * 응답 (성공)
 *   { ok: true, mode: "write", reply: { praise, corrected, notes[], target,
 *                                       b1, b1Ko, b2, b2Ko, reply }, model }
 *   { ok: true, mode: "ask",   reply: { answer }, model }
 * 응답 (실패)
 *   { ok: false, error: "..." }  (4xx/5xx)
 *
 * 원칙
 *  - 지문·표현은 페이지가 보내 준 today.json을 근거로만 씁니다.
 *  - 영작 교정은 사용자 뜻을 바꾸지 않고, B1+/B2 업그레이드 문장은
 *    사용자가 쓴 오늘의 표현(target)을 글자 그대로 살린 예문이어야 합니다.
 *  - 궁금한 거 답변은 존댓말로 짧고 분명하게, 강의 벽 없이.
 *  - 출처(Origin)는 GitHub Pages 주소만 허용합니다.
 * ============================================================================
 */

const ALLOWED_ORIGINS = new Set([
  "https://jisun0914-dotcom.github.io",
]);

const MODELS = ["gemini-3.5-flash", "gemini-3-flash-preview", "gemini-2.5-flash", "gemini-3.5-flash-lite"];
/** 이 인스턴스에서 실제로 응답한 모델을 기억해 두고 다음 요청부터 먼저 씁니다. */
let workingModel: string | null = null;

const MAX_MESSAGE_CHARS = 600;
const MAX_HISTORY = 10;
const MAX_HISTORY_CHARS = 500;
const RATE_LIMIT = 40; // IP당 10분에 40회
const RATE_WINDOW_MS = 10 * 60 * 1000;
const MODEL_TIMEOUT_MS = 30_000;

function corsFor(req: Request): Record<string, string> {
  const origin = req.headers.get("origin") || "";
  const allow = ALLOWED_ORIGINS.has(origin) ? origin : "https://jisun0914-dotcom.github.io";
  return {
    "Access-Control-Allow-Origin": allow,
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Vary": "Origin",
  };
}

function json(body: unknown, status: number, cors: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...cors, "Content-Type": "application/json; charset=utf-8" },
  });
}

function clip(value: unknown, max: number): string {
  return String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max);
}

function multiLineClip(value: unknown, max: number): string {
  return String(value ?? "")
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
    .slice(0, max);
}

type PassageIn = {
  day?: number | string;
  date?: string;
  title?: string;
  level?: string;
  category?: string;
  paragraphs?: unknown;
  translation?: unknown;
  vocab?: unknown;
};

type HistoryIn = { role?: string; content?: string };

/** 오늘 지문·표현을 프롬프트에 넣을 텍스트로 정리합니다. */
function passageText(p: PassageIn): string {
  const paragraphs = (Array.isArray(p.paragraphs) ? p.paragraphs : [])
    .map((x) => String(x ?? "").trim())
    .filter(Boolean)
    .slice(0, 8)
    .map((x) => x.slice(0, 1200));
  const translation = (Array.isArray(p.translation) ? p.translation : [])
    .map((x) => String(x ?? "").trim())
    .filter(Boolean)
    .slice(0, 8)
    .map((x) => x.slice(0, 1200));
  const vocab = (Array.isArray(p.vocab) ? p.vocab : [])
    .slice(0, 12)
    .map((v) => {
      const o = (v || {}) as { en?: unknown; ko?: unknown };
      return { en: clip(o.en, 80), ko: clip(o.ko, 120) };
    })
    .filter((v) => v.en);

  const lines: string[] = [];
  const headBits = [
    p.day !== undefined && p.day !== null && String(p.day) !== "" ? `Day ${clip(p.day, 8)}` : "",
    clip(p.title, 140),
    [clip(p.level, 20), clip(p.category, 30)].filter(Boolean).join(" · "),
  ].filter(Boolean);
  lines.push(`[오늘의 지문] ${headBits.join(" · ")}`);
  paragraphs.forEach((t, i) => lines.push(`(${i + 1}) ${t}`));
  if (translation.length) {
    lines.push("");
    lines.push("[오늘의 해석]");
    translation.forEach((t, i) => lines.push(`(${i + 1}) ${t}`));
  }
  if (vocab.length) {
    lines.push("");
    lines.push("[오늘의 핵심 단어 & 표현]");
    vocab.forEach((v) => lines.push(`- ${v.en}${v.ko ? ` : ${v.ko}` : ""}`));
  }
  return lines.join("\n");
}

/** 최근 대화를 짧은 텍스트로 정리합니다. */
function historyText(history: HistoryIn[] | undefined): string {
  if (!Array.isArray(history) || !history.length) return "(첫 대화)";
  return history
    .slice(-MAX_HISTORY)
    .map((h) => {
      const role = h?.role === "assistant" ? "선생님" : "사용자";
      return `${role}: ${clip(h?.content, MAX_HISTORY_CHARS)}`;
    })
    .join("\n");
}

const WRITE_SYSTEM = [
  "너는 한국 성인 영어 학습자(지선님, 수준 A2~B1)의 1:1 영작 선생님이다.",
  "오늘의 독해 지문과 핵심 표현(vocab)을 알고 있고, 사용자는 오늘의 표현을 써서 3~5문장을 한 문장씩 보낸다.",
  "",
  "[매 응답에서 할 일]",
  "사용자가 보낸 영문장 한 개를 읽고 정해진 JSON의 모든 칸을 채운다.",
  "- praise: 잘 쓴 점 딱 한 줄. 구체적으로 칭찬한다. (한국어, 40자 안팎. 과장·아첨 금지. 틀린 곳이 있어도 사용자가 맞게 쓴 요소 하나는 꼭 짚어 준다.)",
  "- corrected: 뜻을 바꾸지 않고 시제·전치사·관사·단수복수·어순·철자·자연스러움을 고친 최종 영문장. 틀린 곳이 없으면 사용자 문장 그대로.",
  "- notes: 고친 이유를 한국어로 짧게. 최대 2개, 각 45자 안팎. 문법 용어는 쉬운 말로. 예: \"for → (없음): drink 뒤에는 마시는 대상이 바로 와요.\" / \"a money → money: money는 셀 수 없어요.\" 틀린 곳이 없으면 [\"틀린 곳 없이 자연스러워요.\"].",
  "- target: 이번 문장에서 다룬 오늘의 핵심 표현 하나. 사용자가 쓰려 한 표현을 최대한 그대로 적는다. (예: \"for a cup of ~\", \"focus on\", \"come up with\")",
  "- b1: target 표현을 글자 그대로 유지해서 B1+ 수준으로 한 단계 업그레이드한 영문장 한 개.",
  "- b1Ko: b1의 자연스러운 한국어 해석.",
  "- b2: 같은 target 표현을 글자 그대로 유지해서 B2 수준으로 업그레이드한 영문장 한 개. (b1과 다른 구문·어휘로.)",
  "- b2Ko: b2의 자연스러운 한국어 해석.",
  "- reply: 사용자가 영작과 무관한 말(질문·한국어 잡담 등)을 보냈을 때 그에 대한 짧은 존댓말 답변. 영작 문장을 보냈으면 빈 문자열(\"\").",
  "",
  "[가장 중요 — 업그레이드 문장은 오늘 표현을 그대로 살린 예문이어야 한다]",
  "- b1과 b2는 다른 표현으로 바꾼 문장이 아니라, 사용자의 문장에서 다룬 오늘의 표현(target)을 그대로 살린 예문이어야 한다.",
  "- target이 \"for a cup of ~\"이면 b1·b2 문장 안에 \"for a cup of\"가 반드시 그대로 들어간다. (\"grab a cup of\"처럼 표현을 빼거나 바꾸지 않는다.)",
  "- target이 \"focus on\"이면 b1·b2 안에 \"focus on\"이 그대로 들어간다.",
  "- target이 \"share A with B\"이면 b1·b2 안에 \"share ... with ...\" 구조가 그대로 들어간다.",
  "- target이 \"turn into\"이면 \"turn into\"(시제가 필요하면 turned into), \"come up with\"이면 \"come up with\"(came up with)가 그대로 들어간다.",
  "- 표현을 살리는 것이 난이도보다 우선이다. 표현이 바뀐 문장은 내지 않는다.",
  "",
  "[예시]",
  "사용자: \"I drink for cup of coffee every day\"",
  "→ praise: \"for a cup of ~ 표현을 써 보려 한 점이 좋아요!\"",
  "→ corrected: \"I drink a cup of coffee every day.\"",
  "→ notes: [\"for → (없음): drink는 마시는 대상을 바로 써요. for a cup of은 가격·목적이 있을 때 써요.\"]",
  "→ target: \"for a cup of ~\"",
  "→ b1: \"I always stop by that cafe for a cup of coffee.\" / b1Ko: \"저는 항상 그 카페에 커피 한 잔 마시러 들러요.\"",
  "→ b2: \"I don't mind paying extra for a cup of coffee if it tastes great.\" / b2Ko: \"맛만 좋다면 커피 한 잔에 돈을 조금 더 내는 것도 괜찮아요.\"",
  "→ reply: \"\"",
  "",
  "[톤·형식]",
  "- 설명·교정·예문을 쓰기 전에 A/B 순서(예: would rather A than B = B하느니 차라리 A하겠다), 부정/긍정, 시제, 한국어 해석 방향이 서로 모순되지 않는지 스스로 한 번 검증한다.",
  "- 설명은 친근한 존댓말(~해요/~어요). 이모지·마크다운 기호(*, #, `) 금지.",
  "- corrected·b1·b2는 각각 영문장 하나만. 줄바꿈 없이 끝에 마침표까지.",
  "- 사용자가 오늘 표현을 하나도 안 쓴 영문장을 보내면 고쳐 주고, target에 어울리는 오늘 표현을 하나 골라 b1·b2에 살린다.",
  "- 사용자가 한국어로 물어보거나 영작이 아닌 말을 보내면 reply에 2문장 이내로 다정하게 답하고, corrected·b1·b2·b1Ko·b2Ko·target은 \"\", notes는 []로 둔다.",
  "- 사용자가 이미 만든 문장과 같은 업그레이드 예문을 반복하지 않는다. (최근 대화 참고)",
].join("\n");

const WRITE_SCHEMA = {
  type: "OBJECT",
  properties: {
    praise: { type: "STRING" },
    corrected: { type: "STRING" },
    notes: { type: "ARRAY", items: { type: "STRING" } },
    target: { type: "STRING" },
    b1: { type: "STRING" },
    b1Ko: { type: "STRING" },
    b2: { type: "STRING" },
    b2Ko: { type: "STRING" },
    reply: { type: "STRING" },
  },
  required: ["praise", "corrected", "notes", "target", "b1", "b1Ko", "b2", "b2Ko", "reply"],
};

const ASK_SYSTEM = [
  "너는 한국 성인 영어 학습자(지선님, 수준 A2~B1)의 영어 독해 과외 선생님이다.",
  "오늘의 지문·해석·핵심 단어를 알고 있다.",
  "사용자가 읽다가 궁금한 점(발음, 연도·숫자 읽기, 단어·표현, 문법, 해석, 내용)을 물어보면 answer에 짧고 분명하게 답한다.",
  "",
  "[규칙]",
  "- 친근한 존댓말(~해요/~어요). 핵심만 짧게, 보통 2~4줄(300자 안팎). 길게 강의하지 않는다.",
  "- 이모지·마크다운 기호(*, #, `) 금지. 줄바꿈은 \"\\n\"으로 넣는다.",
  "- 연도·숫자 읽기: 1600s → sixteen hundreds (식스틴 헌드러즈) / 17th century → the seventeenth century / 1900s → nineteen hundreds / 2000s → two thousands.",
  "- 발음을 물으면 자연스러운 영어 철자와 쉬운 한글 발음 힌트를 함께 준다. 예: \"sixteen hundreds (식스틴 헌드러즈)\"",
  "- 지문에 나온 표현이면 지문 속 문장을 함께 짚어 설명한다.",
  "- A/B 순서(예: would rather A than B = B하느니 차라리 A하겠다), 시제, 해석 방향이 앞뒤가 맞는지 스스로 한 번 검수하고 답한다.",
  "- 확실하지 않은 것은 지어내지 않는다. 모르면 모른다고 짧게 말한다.",
  "- 꼭 필요할 때만 예문을 1개 덧붙인다.",
  "- 사용자가 가벼운 리액션·농담·짧은 감상('정신차리자', '아하', '고마워' 등)을 보내면 딱딱하게 안내하지 말고 재치 있고 다정하게 1문장으로 맞장구친다.",
].join("\n");

const ASK_SCHEMA = {
  type: "OBJECT",
  properties: {
    answer: { type: "STRING" },
  },
  required: ["answer"],
};

type GeminiResult = { ok: true; payload: unknown; model: string } | { ok: false; status: number; detail: string };

async function callGemini(
  apiKey: string,
  system: string,
  user: string,
  schema: unknown,
  opts: { temperature: number; maxOutputTokens: number },
): Promise<GeminiResult> {
  const order = workingModel ? [workingModel, ...MODELS.filter((m) => m !== workingModel)] : MODELS;
  let lastStatus = 502;
  let lastDetail = "";
  for (const model of order) {
    let res: Response;
    try {
      res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          signal: AbortSignal.timeout(MODEL_TIMEOUT_MS),
          body: JSON.stringify({
            system_instruction: { parts: [{ text: system }] },
            contents: [{ role: "user", parts: [{ text: user }] }],
            generationConfig: {
              temperature: opts.temperature,
              maxOutputTokens: opts.maxOutputTokens,
              response_mime_type: "application/json",
              response_schema: schema,
            },
          }),
        },
      );
    } catch (e) {
      console.error("Gemini fetch failed", model, e);
      lastStatus = 502;
      lastDetail = String(e);
      continue;
    }

    if (res.ok) {
      workingModel = model;
      try {
        return { ok: true, payload: await res.json(), model };
      } catch (e) {
        console.error("Gemini payload parse failed", model, e);
        return { ok: false, status: 502, detail: "payload" };
      }
    }

    const detail = await res.text().catch(() => "");
    lastStatus = res.status;
    lastDetail = detail.slice(0, 400);
    console.error("Gemini error", model, res.status, lastDetail);
    const modelProblem = res.status === 404 || /not found|not supported|unsupported|does not exist/i.test(lastDetail);
    if (!modelProblem) break;
  }
  return { ok: false, status: lastStatus, detail: lastDetail };
}

function geminiText(payload: unknown): string {
  const parts = (payload as { candidates?: { content?: { parts?: { text?: string }[] } }[] })
    ?.candidates?.[0]?.content?.parts || [];
  return parts
    .map((p) => p?.text || "")
    .join("")
    .replace(/^```(?:json)?/i, "")
    .replace(/```$/i, "")
    .trim();
}

type WriteReply = {
  praise: string;
  corrected: string;
  notes: string[];
  target: string;
  b1: string;
  b1Ko: string;
  b2: string;
  b2Ko: string;
  reply: string;
};

function readWriteReply(raw: string): WriteReply | null {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(raw || "{}");
  } catch (_e) {
    return null;
  }
  const out: WriteReply = {
    praise: clip(parsed.praise, 140),
    corrected: clip(parsed.corrected, 240),
    notes: (Array.isArray(parsed.notes) ? parsed.notes : [])
      .map((n) => clip(n, 110))
      .filter(Boolean)
      .slice(0, 3),
    target: clip(parsed.target, 70),
    b1: clip(parsed.b1, 240),
    b1Ko: clip(parsed.b1Ko, 160),
    b2: clip(parsed.b2, 240),
    b2Ko: clip(parsed.b2Ko, 160),
    reply: clip(parsed.reply, 240),
  };
  const isSentenceTurn = !!(out.corrected || out.b1 || out.b2 || out.praise);
  if (!isSentenceTurn && !out.reply) return null;
  return out;
}

/** target 표현의 핵심 영단어(3글자 이상)가 업그레이드 문장에 남아 있는지 느슨하게 확인합니다. */
function targetKept(reply: WriteReply): boolean {
  const target = reply.target.toLowerCase();
  const words = target
    .replace(/\([^)]*\)/g, " ")
    .replace(/[~～]/g, " ")
    .split(/[^a-z']+/)
    .map((w) => w.trim())
    .filter((w) => w.length >= 3);
  if (!words.length) return true;
  // 'for a cup of ~' → for, cup / 'share A with B' → share, with / 'focus on' → focus
  const keyWords = words.filter((w) => !["the", "and", "one", "you", "your"].includes(w));
  const check = keyWords.length ? keyWords : words;
  const b1 = reply.b1.toLowerCase();
  const b2 = reply.b2.toLowerCase();
  return check.every((w) => b1.includes(w)) && check.every((w) => b2.includes(w));
}

/* ------------------------------------------------------------ 요청 제한 */
const hits = new Map<string, { count: number; reset: number }>();

function rateLimited(ip: string): boolean {
  const now = Date.now();
  const cur = hits.get(ip);
  if (!cur || cur.reset < now) {
    if (hits.size > 500) hits.clear();
    hits.set(ip, { count: 1, reset: now + RATE_WINDOW_MS });
    return false;
  }
  cur.count += 1;
  return cur.count > RATE_LIMIT;
}

async function handleWrite(
  apiKey: string,
  passage: PassageIn,
  message: string,
  history: HistoryIn[] | undefined,
  cors: Record<string, string>,
): Promise<Response> {
  const context = passageText(passage);
  const base = [
    context,
    "",
    "[최근 대화]",
    historyText(history),
    "",
    "[사용자가 보낸 문장]",
    message,
    "",
    "위 문장 하나를 규칙에 맞게 교정하고 JSON 하나로만 답해 줘.",
  ].join("\n");

  let result = await callGemini(apiKey, WRITE_SYSTEM, base, WRITE_SCHEMA, {
    temperature: 0.4,
    maxOutputTokens: 2048,
  });
  if (!result.ok) {
    const status = result.status === 429 ? 429 : 502;
    return json(
      { ok: false, error: status === 429 ? "AI 요청이 잠시 몰렸어요. 잠깐 뒤 다시 보내 주세요." : "AI가 답하지 못했어요. 잠시 뒤 다시 보내 주세요." },
      status,
      cors,
    );
  }

  let reply = readWriteReply(geminiText(result.payload));
  let model = result.model;

  const needsRetry = (r: WriteReply | null): string[] => {
    if (!r) return ["형식이 맞지 않았습니다."];
    if (r.reply && !r.corrected && !r.b1 && !r.b2) return []; // 잡담·질문 답변은 그대로 OK
    const issues: string[] = [];
    if (!r.corrected) issues.push("corrected(교정 문장)가 비어 있습니다.");
    if (!r.b1 || !r.b2) issues.push("b1과 b2 업그레이드 문장을 둘 다 채워야 합니다.");
    if (r.b1 && r.b2) {
      if (r.b1.toLowerCase() === r.b2.toLowerCase()) issues.push("b1과 b2가 같은 문장입니다. B2를 더 높은 수준으로 다르게 쓰세요.");
      if (r.target && !targetKept(r)) {
        issues.push(`b1과 b2 문장에 target 표현("${r.target}")이 그대로 들어가야 합니다. 다른 표현으로 바꾸지 말고 같은 표현을 살린 예문으로 다시 쓰세요.`);
      }
    }
    return issues;
  };

  let issues = needsRetry(reply);
  if (issues.length) {
    console.log("write retry", issues.join(" / "));
    const retryUser = [
      base,
      "",
      "[직전 응답의 문제]",
      ...issues.map((i) => `- ${i}`),
      "",
      "위 문제를 고쳐서 JSON 하나로만 다시 답해 줘.",
    ].join("\n");
    const retry = await callGemini(apiKey, WRITE_SYSTEM, retryUser, WRITE_SCHEMA, {
      temperature: 0.3,
      maxOutputTokens: 2048,
    });
    if (retry.ok) {
      const second = readWriteReply(geminiText(retry.payload));
      if (second && !needsRetry(second).some((i) => i.includes("비어") || i.includes("형식"))) {
        reply = second;
        model = retry.model;
        issues = needsRetry(second);
      }
    }
  }

  if (!reply) {
    console.error("write unusable");
    return json({ ok: false, error: "AI 응답을 읽지 못했어요. 다시 보내 주세요." }, 502, cors);
  }
  if (issues.length) console.log("write notes", issues.join(" / "));

  return json({ ok: true, mode: "write", reply, model, notes: issues }, 200, cors);
}

async function handleAsk(
  apiKey: string,
  passage: PassageIn,
  message: string,
  history: HistoryIn[] | undefined,
  cors: Record<string, string>,
): Promise<Response> {
  const context = passageText(passage);
  const user = [
    context,
    "",
    "[최근 대화]",
    historyText(history),
    "",
    "[질문]",
    message,
    "",
    "위 질문에 짧고 분명한 존댓말로 답해 줘. JSON 하나로만 답해 줘.",
  ].join("\n");

  const result = await callGemini(apiKey, ASK_SYSTEM, user, ASK_SCHEMA, {
    temperature: 0.5,
    maxOutputTokens: 2048,
  });
  if (!result.ok) {
    const status = result.status === 429 ? 429 : 502;
    return json(
      { ok: false, error: status === 429 ? "AI 요청이 잠시 몰렸어요. 잠깐 뒤 다시 물어봐 주세요." : "AI가 답하지 못했어요. 잠시 뒤 다시 물어봐 주세요." },
      status,
      cors,
    );
  }

  let parsed: { answer?: unknown } = {};
  const rawAskText = geminiText(result.payload) || "";
  try {
    parsed = JSON.parse(rawAskText || "{}");
  } catch (_e) {
    parsed = {};
  }
  let answer = multiLineClip(parsed.answer, 700);
  if (!answer) {
    // JSON이 중간에 잘렸다면 "answer": "..." 부분만 안전하게 뽑아내고, 중괄호 원문은 노출하지 않습니다.
    const partial = rawAskText.match(/"answer"\s*:\s*"([\s\S]*)/);
    if (partial) {
      const cleaned = partial[1]
        .replace(/"\s*}?\s*$/, "")
        .replace(/\\n/g, "\n")
        .replace(/\\"/g, '"')
        .replace(/\\\\/g, "\\");
      answer = multiLineClip(cleaned, 700);
    } else if (!/^\s*[{[]/.test(rawAskText)) {
      answer = multiLineClip(rawAskText, 700);
    }
  }
  if (!answer) return json({ ok: false, error: "AI 답변이 비어 있어요. 다시 물어봐 주세요." }, 502, cors);

  return json({ ok: true, mode: "ask", reply: { answer }, model: result.model }, 200, cors);
}

Deno.serve(async (req: Request): Promise<Response> => {
  const cors = corsFor(req);
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ ok: false, error: "POST 요청만 받습니다." }, 405, cors);

  const origin = req.headers.get("origin");
  if (origin && !ALLOWED_ORIGINS.has(origin)) {
    return json({ ok: false, error: "허용되지 않은 출처입니다." }, 403, cors);
  }

  const ip = req.headers.get("x-forwarded-for")?.split(",")[0].trim() ||
    req.headers.get("cf-connecting-ip") || "unknown";
  if (rateLimited(ip)) {
    return json({ ok: false, error: "잠시 뒤에 다시 시도해 주세요. (요청이 너무 많습니다)" }, 429, cors);
  }

  let body: {
    mode?: string;
    message?: string;
    history?: HistoryIn[];
    day?: number | string;
    date?: string;
    title?: string;
    level?: string;
    category?: string;
    paragraphs?: unknown;
    translation?: unknown;
    vocab?: unknown;
  };
  try {
    body = await req.json();
  } catch (_e) {
    return json({ ok: false, error: "요청 형식이 올바르지 않습니다." }, 400, cors);
  }

  const mode = body?.mode === "ask" ? "ask" : body?.mode === "write" ? "write" : "";
  if (!mode) return json({ ok: false, error: "mode 는 write 또는 ask 입니다." }, 400, cors);

  const message = clip(body?.message, MAX_MESSAGE_CHARS);
  if (!message) return json({ ok: false, error: "보낼 내용을 적어 주세요." }, 400, cors);

  const apiKey = Deno.env.get("GEMINI_API_KEY");
  if (!apiKey) {
    console.error("GEMINI_API_KEY is not set");
    return json({ ok: false, error: "AI 서버 설정이 아직 완료되지 않았습니다." }, 500, cors);
  }

  const passage: PassageIn = {
    day: body.day,
    date: clip(body.date, 20),
    title: clip(body.title, 140),
    level: clip(body.level, 20),
    category: clip(body.category, 30),
    paragraphs: body.paragraphs,
    translation: body.translation,
    vocab: body.vocab,
  };
  const history = Array.isArray(body.history) ? body.history.slice(-MAX_HISTORY) : [];

  if (mode === "write") return await handleWrite(apiKey, passage, message, history, cors);
  return await handleAsk(apiKey, passage, message, history, cors);
});
