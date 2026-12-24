import type { RecordingsConfig } from "./config.js";

export interface Summary {
  title: string;
  summary: string;
  keyPoints: string[];
  /** Pessoas citadas ou identificáveis pelo texto. A transcrição do iPhone não separa vozes. */
  speakers: string[];
}

export interface Summarizer {
  /** Nunca lança: se a IA falhar, devolve um resumo mínimo para a gravação não se perder. */
  summarize(transcript: string, cfg: RecordingsConfig): Promise<{ summary: Summary; ai: "ok" | "fallback" }>;
}

export const fallbackSummary = (transcript: string): Summary => ({
  title: transcript.split(/\s+/).slice(0, 8).join(" ").slice(0, 80) || "Gravação",
  summary: "",
  keyPoints: [],
  speakers: [],
});

const strings = (v: unknown, max: number): string[] =>
  Array.isArray(v) ? v.map((x) => String(x).trim()).filter(Boolean).slice(0, max) : [];

/** Extrai o primeiro objeto JSON da resposta (alguns modelos cercam com ```json). */
export function parseSummary(raw: string): Summary | undefined {
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) return undefined;
  try {
    const p = JSON.parse(raw.slice(start, end + 1)) as Record<string, unknown>;
    const title = String(p.title ?? "").trim().replace(/^["']|["']$/g, "").slice(0, 100);
    if (!title) return undefined;
    return {
      title,
      summary: String(p.summary ?? "").trim(),
      keyPoints: strings(p.key_points, 8),
      speakers: strings(p.speakers, 10),
    };
  } catch {
    return undefined;
  }
}

const PROMPT =
  "Abaixo está a transcrição automática de uma gravação de voz (pode ter erros de reconhecimento e não separa quem fala). " +
  "Responda SOMENTE com um JSON válido, SEMPRE em português do Brasil (título, resumo e pontos-chave), mesmo que a transcrição esteja em outro idioma, neste formato: " +
  '{"title": "título curto e descritivo, até 70 caracteres, sem aspas", ' +
  '"summary": "resumo em 2 a 4 frases", ' +
  '"key_points": ["até 6 pontos-chave, decisões ou tarefas citadas"], ' +
  '"speakers": ["nomes das pessoas que falam ou são citadas, SOMENTE se aparecerem no texto; senão lista vazia"]}. ' +
  "Mantenha os nomes próprios como aparecem na transcrição. Não invente nomes.\n\nTRANSCRIÇÃO:\n";

export function createOpenRouterSummarizer(fetchImpl: typeof fetch = fetch): Summarizer {
  return {
    async summarize(transcript, cfg) {
      if (!cfg.openrouterKey) return { summary: fallbackSummary(transcript), ai: "fallback" };
      try {
        const res = await fetchImpl("https://openrouter.ai/api/v1/chat/completions", {
          method: "POST",
          headers: { Authorization: `Bearer ${cfg.openrouterKey}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            model: cfg.model,
            temperature: 0.2,
            max_tokens: 1200,
            response_format: { type: "json_object" },
            messages: [{ role: "user", content: PROMPT + transcript.slice(0, 100_000) }],
          }),
          signal: AbortSignal.timeout(cfg.requestTimeoutMs),
        });
        if (!res.ok) return { summary: fallbackSummary(transcript), ai: "fallback" };
        const data = (await res.json()) as { choices?: { message?: { content?: string } }[] };
        const parsed = parseSummary(data.choices?.[0]?.message?.content ?? "");
        return parsed ? { summary: parsed, ai: "ok" } : { summary: fallbackSummary(transcript), ai: "fallback" };
      } catch {
        return { summary: fallbackSummary(transcript), ai: "fallback" };
      }
    },
  };
}
