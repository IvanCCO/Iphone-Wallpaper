import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import type { AppEnv } from "../../app-env.js";
import type { AuthConfig } from "../../config.js";
import { badParams } from "../../errors.js";
import { requireToken } from "../../lib/auth.js";
import type { RecordingsConfig } from "../../recordings/config.js";
import type { RecordingWriter } from "../../recordings/notion.js";
import type { Summarizer } from "../../recordings/summarize.js";

export interface RecordingsRouteDeps {
  getAuth: () => AuthConfig;
  getRecordings: () => RecordingsConfig;
  summarizer: Summarizer;
  writer: RecordingWriter;
  now: () => Date;
}

const bodySchema = z.object({
  transcript: z.string().trim().min(1),
  /** ISO 8601 (o Atalho manda a data/hora do início da gravação). Sem isso, usa o momento da chamada. */
  date: z.string().optional(),
});

/**
 * POST /recordings: recebe a transcrição de uma gravação de voz, gera título/resumo/participantes
 * e cria uma página no database do Notion. O conteúdo da gravação NUNCA vai para o log.
 */
export function recordingsRoutes(deps: RecordingsRouteDeps): Hono<AppEnv> {
  const r = new Hono<AppEnv>();
  r.use("*", requireToken(deps.getAuth));

  r.post(
    "/",
    bodyLimit({
      maxSize: 1024 * 1024,
      onError: (c) => c.json({ error: { code: "TOO_LARGE", message: "Corpo maior que 1 MB." } }, 413),
    }),
    async (c) => {
      const cfg = deps.getRecordings();
      const body = bodySchema.safeParse(await c.req.json().catch(() => undefined));
      if (!body.success) throw badParams('Envie JSON {"transcript": "...", "date": "ISO opcional"}.');
      if (body.data.transcript.length > cfg.maxTranscriptChars) throw badParams("Transcrição grande demais.");

      const parsedDate = body.data.date ? new Date(body.data.date) : undefined;
      const date = parsedDate && !Number.isNaN(parsedDate.getTime()) ? parsedDate : deps.now();

      const { summary, ai } = await deps.summarizer.summarize(body.data.transcript, cfg);
      const page = await deps.writer.createPage({ summary, transcript: body.data.transcript, date }, cfg);

      Object.assign(c.get("logFields"), { transcriptChars: body.data.transcript.length, blocks: page.blocks, ai });
      return c.json({ ok: true, title: summary.title, url: page.url, ai }, 201);
    },
  );

  return r;
}
