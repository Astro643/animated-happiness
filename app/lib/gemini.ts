const BASE = "https://generativelanguage.googleapis.com/v1beta/models";

const KEYS = [
  ...(process.env.GEMINI_API_KEYS ?? "").split(","),
  process.env.GEMINI_API_KEY ?? "",
  ...[1, 2, 3, 4].map((n) => process.env[`GEMINI_API_KEY_${n}`] ?? ""),
]
  .map((k) => k.trim())
  .filter(Boolean);

let cursor = 0;

export const MODELS = {
  agent: process.env.MODEL_AGENT ?? "gemini-4-hydrogen",
  decision: process.env.MODEL_DECISION ?? "gemini-decision-1",
  support: process.env.MODEL_SUPPORT ?? "gemini-flash-latest",
} as const;

// Agent chain: primary model first, then these in order.
const FALLBACK_MODELS = [
  "gemini-3.8-flash",
  "gemini-3.5-flash-lite",
  "gemini-3.1-flash-lite",
] as const;

// The decision model gets its own small chain: if it can't answer, a lite model
// decides instead of falling all the way back to the agent model deciding alone.
export const DECISION_FALLBACK_MODELS = [
  "gemini-3.5-flash-lite",
  "gemini-flash-lite-latest",
] as const;

const SUPPORT_FALLBACK = "gemini-flash-lite-latest";

export function keyCount() {
  return KEYS.length;
}

type GeminiError = Error & { status?: number; quota?: boolean };

export const isQuota = (e: unknown) =>
  (e as GeminiError)?.quota === true ||
  (e as GeminiError)?.status === 429 ||
  /RESOURCE_EXHAUSTED|quota|rate/i.test(String((e as Error)?.message ?? ""));

async function callModel(model: string, prompt: string, system?: string, json = false): Promise<string> {
  if (!KEYS.length) throw new Error("GEMINI_API_KEY is not configured");

  const contents = [
    ...(system ? [{ role: "user", parts: [{ text: `System: ${system}` }] }] : []),
    { role: "user", parts: [{ text: prompt }] },
  ];

  let lastError: unknown;
  for (let n = 0; n < KEYS.length; n++) {
    const key = KEYS[(cursor + n) % KEYS.length];
    cursor = (cursor + n + 1) % KEYS.length;
    try {
      const res = await fetch(`${BASE}/${model}:generateContent?key=${key}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents,
          generationConfig: {
            ...(json ? { responseMimeType: "application/json" } : {}),
            temperature: 0.7,
          },
        }),
        signal: AbortSignal.timeout(90_000),
      });

      if (!res.ok) {
        const text = await res.text().catch(() => "");
        const error: GeminiError = new Error(`Gemini ${res.status}: ${text.slice(0, 500)}`);
        error.status = res.status;
        error.quota = res.status === 429;
        throw error;
      }

      const data = (await res.json()) as {
        candidates?: { content?: { parts?: { text?: string }[] } }[];
      };
      const text = data.candidates?.[0]?.content?.parts?.map((p) => p.text ?? "").join("") ?? "";
      if (!text.trim()) throw new Error("Gemini returned an empty response");
      return text.trim();
    } catch (error) {
      lastError = error;
      // Quota errors move on to the next key; anything else is fatal for this model.
      if (!isQuota(error)) throw error;
    }
  }
  throw lastError;
}

async function generateWithFallback(
  primaryModel: string,
  prompt: string,
  system?: string,
  json = false,
  isSupport = false,
): Promise<string> {
  const modelsToTry = isSupport
    ? [primaryModel, SUPPORT_FALLBACK]
    : [primaryModel, ...FALLBACK_MODELS];
  let lastError: unknown;

  for (const model of modelsToTry) {
    try {
      return await callModel(model, prompt, system, json);
    } catch (error) {
      lastError = error;
      console.error(`Model ${model} failed:`, error);
      // Continue to next model
    }
  }

  throw lastError;
}

export async function generateJson<T>(model: string, prompt: string, system: string): Promise<T> {
  let text = await generateWithFallback(model, prompt, system, true, model === MODELS.support);
  // Models sometimes wrap JSON in markdown fences despite responseMimeType.
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text);
  if (fenced) text = fenced[1].trim();
  return JSON.parse(text) as T;
}

// Asks one model (then any fallbacks, in order) and returns its plain text, without JSON mode. Used by the
// decision model, which only chooses between options: it must never be asked to write, so it never uses the
// agent fallback chain — only DECISION_FALLBACK_MODELS.
export async function askModel(model: string, prompt: string, system: string, fallbacks: readonly string[] = []): Promise<string> {
  let lastError: unknown;
  for (const candidate of [model, ...fallbacks]) {
    try {
      return await callModel(candidate, prompt, system, false);
    } catch (error) {
      lastError = error;
      console.error(`Model ${candidate} failed:`, error);
    }
  }
  throw lastError;
}

// Google renames and retires models, so the names above are checked against what this API key can actually use,
// once at startup. A wrong name would otherwise only show up as a failed (then silently downgraded) request.
export async function verifyModels() {
  const key = KEYS[0];
  if (!key) return;
  try {
    const available = new Set<string>();
    let pageToken = "";
    for (let page = 0; page < 5; page++) {
      const res = await fetch(`${BASE}?pageSize=1000&key=${key}${pageToken ? `&pageToken=${pageToken}` : ""}`, {
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) {
        console.warn(`[gemini] could not list models (${res.status}); skipping the model-name check`);
        return;
      }
      const data = (await res.json()) as { models?: { name?: string }[]; nextPageToken?: string };
      for (const model of data.models ?? []) if (model.name) available.add(model.name.replace(/^models\//, ""));
      if (!data.nextPageToken) break;
      pageToken = data.nextPageToken;
    }
    const wanted = [...new Set<string>([...Object.values(MODELS), ...FALLBACK_MODELS, ...DECISION_FALLBACK_MODELS, SUPPORT_FALLBACK])];
    const missing = wanted.filter((model) => !available.has(model));
    if (missing.length) {
      console.warn(
        `[gemini] not in the model list for your API key: ${missing.join(", ")}. They may still work (some AI Studio models are not listed); if requests fail, set MODEL_AGENT / MODEL_DECISION / MODEL_SUPPORT.`,
      );
    }
  } catch (error) {
    console.warn("[gemini] model-name check failed:", error);
  }
}
