import { AppError } from "../errors.js";
import type { RecordingsConfig } from "./config.js";
import type { Summary } from "./summarize.js";

const API = "https://api.notion.com";
const API_VERSION = "2025-09-03";
const MAX_BLOCK = 1900; // o Notion aceita no máximo 2000 caracteres por rich_text
const MAX_CHILDREN = 100; // blocos por requisição

export interface RecordingInput {
  summary: Summary;
  transcript: string;
  date: Date;
}

export interface RecordingWriter {
  /** Cria a página da gravação e devolve a URL. Nunca lança mensagens com o conteúdo da gravação. */
  createPage(input: RecordingInput, cfg: RecordingsConfig): Promise<{ url: string; blocks: number }>;
  /** Já existe uma gravação com essa data (mesmo minuto)? Evita duplicar quando o Atalho reenvia o que já foi enviado. */
  exists(date: Date, cfg: RecordingsConfig): Promise<boolean>;
}

/** Quebra por parágrafo e, se algum passar do limite, em frases ou espaços. */
export function chunkText(text: string, size = MAX_BLOCK): string[] {
  const out: string[] = [];
  for (const para of text.split(/\n+/).map((p) => p.trim()).filter(Boolean)) {
    let rest = para;
    while (rest.length > size) {
      let cut = rest.lastIndexOf(". ", size);
      if (cut < size * 0.5) cut = rest.lastIndexOf(" ", size);
      if (cut < 1) cut = size - 1;
      out.push(rest.slice(0, cut + 1).trim());
      rest = rest.slice(cut + 1).trim();
    }
    if (rest) out.push(rest);
  }
  return out;
}

const rt = (content: string) => [{ type: "text", text: { content } }];
const heading = (content: string) => ({ object: "block", type: "heading_2", heading_2: { rich_text: rt(content) } });
const paragraph = (content: string) => ({ object: "block", type: "paragraph", paragraph: { rich_text: rt(content) } });
const bullet = (content: string) => ({
  object: "block",
  type: "bulleted_list_item",
  bulleted_list_item: { rich_text: rt(content.slice(0, MAX_BLOCK)) },
});

export function buildBlocks({ summary, transcript }: Pick<RecordingInput, "summary" | "transcript">) {
  const blocks: unknown[] = [];
  if (summary.speakers.length) blocks.push(paragraph(`Participantes: ${summary.speakers.join(", ")}`.slice(0, MAX_BLOCK)));
  if (summary.summary) blocks.push(heading("Resumo"), ...chunkText(summary.summary).map(paragraph));
  if (summary.keyPoints.length) blocks.push(heading("Pontos-chave"), ...summary.keyPoints.map(bullet));
  blocks.push(heading("Transcrição"), ...chunkText(transcript).map(paragraph));
  return blocks;
}

function mapHttpError(status: number): AppError {
  if (status === 401) return new AppError("NOTION_AUTH", 502, "Notion recusou o token (401).");
  if (status === 403) return new AppError("NOTION_FORBIDDEN", 502, "A integração não pode inserir conteúdo neste database (403).");
  if (status === 404)
    return new AppError("NOTION_NOT_FOUND", 502, "Database não encontrado. Compartilhe-o com a integração (Connections).");
  if (status === 429) return new AppError("NOTION_RATE_LIMIT", 503, "Notion limitou as requisições (429).", { "Retry-After": "5" });
  if (status === 400) return new AppError("NOTION_BAD_REQUEST", 502, "Notion rejeitou a página (400): confira os nomes das propriedades.");
  return new AppError("NOTION_UPSTREAM", 502, `Falha no Notion (HTTP ${status}).`);
}

export function createNotionRecordingWriter(fetchImpl: typeof fetch = fetch): RecordingWriter {
  async function call<T = { id: string; url: string }>(cfg: RecordingsConfig, method: "POST" | "PATCH", path: string, body: unknown) {
    let res: Response;
    try {
      res = await fetchImpl(`${API}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${cfg.notionToken}`,
          "Notion-Version": API_VERSION,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(cfg.requestTimeoutMs),
      });
    } catch (err) {
      const name = (err as Error)?.name;
      if (name === "TimeoutError" || name === "AbortError")
        throw new AppError("NOTION_TIMEOUT", 504, "Notion não respondeu a tempo.");
      throw new AppError("NOTION_NETWORK", 502, "Sem conexão com o Notion.");
    }
    if (!res.ok) throw mapHttpError(res.status);
    return (await res.json()) as T;
  }

  return {
    async exists(date, cfg) {
      const start = new Date(Math.floor(date.getTime() / 60_000) * 60_000);
      const end = new Date(start.getTime() + 59_999);
      const r = await call<{ results: unknown[] }>(cfg, "POST", `/v1/data_sources/${cfg.dataSourceId}/query`, {
        filter: {
          and: [
            { property: cfg.properties.date, date: { on_or_after: start.toISOString() } },
            { property: cfg.properties.date, date: { on_or_before: end.toISOString() } },
          ],
        },
        page_size: 1,
      });
      return r.results.length > 0;
    },
    async createPage({ summary, transcript, date }, cfg) {
      const props = cfg.properties;
      const properties: Record<string, unknown> = {
        [props.title]: { title: rt(summary.title) },
        [props.date]: { date: { start: date.toISOString() } },
      };
      if (props.createdBy !== "-" && cfg.createdBy) properties[props.createdBy] = { select: { name: cfg.createdBy } };

      if (props.attendees !== "-" && summary.speakers.length) {
        // multi_select não aceita vírgula no nome e limita a 100 caracteres
        const names = [...new Set(summary.speakers.map((n) => n.replace(/,/g, " ").trim().slice(0, 100)).filter(Boolean))];
        properties[props.attendees] = { multi_select: names.slice(0, 10).map((name) => ({ name })) };
      }

      const blocks = buildBlocks({ summary, transcript });
      const page = await call(cfg, "POST", "/v1/pages", {
        parent: { type: "data_source_id", data_source_id: cfg.dataSourceId },
        properties,
        children: blocks.slice(0, MAX_CHILDREN),
      });
      for (let i = MAX_CHILDREN; i < blocks.length; i += MAX_CHILDREN) {
        await call(cfg, "PATCH", `/v1/blocks/${page.id}/children`, { children: blocks.slice(i, i + MAX_CHILDREN) });
      }
      return { url: page.url, blocks: blocks.length };
    },
  };
}
