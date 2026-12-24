import { z } from "zod";
import { configError } from "../errors.js";
import type { Env } from "../config.js";
import rawFileConfig from "../../config/recordings.json" with { type: "json" };

/** Tudo que não é segredo vive em config/recordings.json (chaves desconhecidas são erro). */
const fileSchema = z.strictObject({
  /** Data source do database onde as gravações viram páginas (aceita o ID do database ou do data source). */
  dataSourceId: z.string().min(1),
  /** Nomes das propriedades no Notion. Use "-" para não preencher uma opcional. */
  properties: z
    .strictObject({
      title: z.string().min(1).default("Title"),
      date: z.string().min(1).default("Date"),
      createdBy: z.string().min(1).default("-"),
      attendees: z.string().min(1).default("-"),
    })
    .prefault({}),
  /** Modelo do OpenRouter usado para título, resumo e participantes. */
  model: z.string().min(1).default("deepseek/deepseek-chat"),
  /** Modelo de transcrição (endpoint /audio/transcriptions do OpenRouter), usado quando o Atalho envia o áudio. */
  transcriptionModel: z.string().min(1).default("openai/whisper-large-v3-turbo"),
  transcribeTimeoutMs: z.number().int().min(1000).max(60_000).default(50_000),
  /** Idioma falado (ISO 639-1). Fixar evita o modelo "adivinhar" inglês em áudio com ruído ou palavras soltas. */
  transcriptionLanguage: z.string().regex(/^[a-z]{2}$/).default("pt"),
  maxTranscriptChars: z.number().int().min(1000).max(500_000).default(200_000),
  requestTimeoutMs: z.number().int().min(1000).max(60_000).default(25_000),
});

export interface RecordingsConfig {
  notionToken: string;
  dataSourceId: string;
  properties: { title: string; date: string; createdBy: string; attendees: string };
  /** Valor da propriedade "Created by" (select). Vem do ambiente porque é um e-mail e o repositório é público. */
  createdBy?: string;
  openrouterKey?: string;
  model: string;
  transcriptionModel: string;
  transcribeTimeoutMs: number;
  transcriptionLanguage: string;
  maxTranscriptChars: number;
  requestTimeoutMs: number;
}

export function loadRecordingsConfig(env: Env, raw: unknown = rawFileConfig): RecordingsConfig {
  const parsed = fileSchema.safeParse(raw);
  if (!parsed.success) {
    const names = [...new Set(parsed.error.issues.map((i) => i.path.join(".") || "(raiz)"))];
    throw configError(`config/recordings.json inválido: ${names.join(", ")}`);
  }
  const notionToken = env.NOTION_TOKEN_RECORDINGS?.trim();
  if (!notionToken) {
    throw configError("Defina NOTION_TOKEN_RECORDINGS (integração com permissão de inserir conteúdo).");
  }
  const f = parsed.data;
  return {
    notionToken,
    dataSourceId: f.dataSourceId,
    properties: f.properties,
    createdBy: env.RECORDINGS_CREATED_BY?.trim() || undefined,
    openrouterKey: env.OPENROUTER_API_KEY?.trim() || undefined,
    model: env.OPENROUTER_MODEL?.trim() || f.model,
    transcriptionModel: env.OPENROUTER_TRANSCRIPTION_MODEL?.trim() || f.transcriptionModel,
    transcribeTimeoutMs: f.transcribeTimeoutMs,
    transcriptionLanguage: f.transcriptionLanguage,
    maxTranscriptChars: f.maxTranscriptChars,
    requestTimeoutMs: f.requestTimeoutMs,
  };
}
