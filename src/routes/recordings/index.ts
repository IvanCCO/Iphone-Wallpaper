import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import type { AppEnv } from "../../app-env.js";
import type { AuthConfig } from "../../config.js";
import { AppError, badParams } from "../../errors.js";
import { requireToken } from "../../lib/auth.js";
import type { RecordingsConfig } from "../../recordings/config.js";
import type { RecordingWriter } from "../../recordings/notion.js";
import type { Summarizer } from "../../recordings/summarize.js";
import { readCreationDate, readDurationSeconds, type Transcriber } from "../../recordings/transcribe.js";

export interface RecordingsRouteDeps {
  getAuth: () => AuthConfig;
  getRecordings: () => RecordingsConfig;
  summarizer: Summarizer;
  transcriber: Transcriber;
  writer: RecordingWriter;
  now: () => Date;
}

const MAX_BODY = 4 * 1024 * 1024;
const MAX_JSON = 1024 * 1024;
/** Gravações mais curtas que isso são ignoradas (não vão para o Notion). */
const MIN_AUDIO_SECONDS = 60;
const safeJson = (t: string): unknown => {
  try {
    return JSON.parse(t);
  } catch {
    return undefined;
  }
};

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
    // A Vercel corta em 4,5 MB; áudio de voz do iPhone (.qta) fica em ~2 KB/s, então cabem horas.
    bodyLimit({
      maxSize: MAX_BODY,
      onError: (c) => c.json({ error: { code: "TOO_LARGE", message: "Corpo maior que 4 MB." } }, 413),
    }),
    async (c) => {
      const cfg = deps.getRecordings();
      const type = (c.req.header("content-type") ?? "").toLowerCase();

      let transcript: string;
      let dateInput: string | undefined;
      let audioBytes = 0;
      if (type.includes("application/json")) {
        const text = await c.req.text();
        if (text.length > MAX_JSON) {
          return c.json({ error: { code: "TOO_LARGE", message: "Corpo maior que 1 MB." } }, 413);
        }
        const body = bodySchema.safeParse(safeJson(text));
        if (!body.success) throw badParams('Envie JSON {"transcript": "...", "date": "ISO opcional"} ou o arquivo de áudio.');
        transcript = body.data.transcript;
        dateInput = body.data.date;
      } else {
        // Áudio: multipart (campo "file", opcional "date") ou o arquivo cru no corpo (?date=ISO opcional).
        let bytes: Uint8Array;
        if (type.includes("multipart/form-data")) {
          const form = await c.req.formData().catch(() => undefined);
          const file = form?.get("file");
          if (!file || typeof file === "string") throw badParams('Envie o áudio no campo "file".');
          bytes = new Uint8Array(await file.arrayBuffer());
          const d = form?.get("date");
          dateInput = typeof d === "string" ? d : undefined;
        } else {
          bytes = new Uint8Array(await c.req.arrayBuffer());
          dateInput = c.req.query("date");
        }
        // Envios em lote (Atalho que reenvia a janela recente): vazio não é erro, senão uma gravação ruim trava as outras.
        if (bytes.length < 100) {
          Object.assign(c.get("logFields"), { skipped: "empty_audio", audioBytes: bytes.length, contentType: type.slice(0, 60) });
          return c.json({ ok: true, skipped: "empty_audio" }, 200);
        }
        audioBytes = bytes.length;
        // Fica no log mesmo se a transcrição falhar (só tamanho e formato, nunca o conteúdo).
        Object.assign(c.get("logFields"), { audioBytes, contentType: type.slice(0, 60), head: Array.from(bytes.slice(0, 16), (x) => x.toString(16).padStart(2, "0")).join("") });
        // Gravações curtas (< 1 min) não valem a pena: pula antes de gastar transcrição.
        const seconds = readDurationSeconds(bytes);
        if (seconds !== undefined && seconds < MIN_AUDIO_SECONDS) {
          Object.assign(c.get("logFields"), { skipped: "too_short", seconds: Math.round(seconds) });
          return c.json({ ok: true, skipped: "too_short" }, 200);
        }
        // Com a data da gravação, uma que já virou página não é transcrita de novo.
        const fromFile = readCreationDate(bytes, deps.now());
        const known = dateInput ? new Date(dateInput) : fromFile;
        if (!dateInput && fromFile) dateInput = fromFile.toISOString();
        if (known && !Number.isNaN(known.getTime()) && (await deps.writer.exists(known, cfg))) {
          Object.assign(c.get("logFields"), { skipped: "duplicate" });
          return c.json({ ok: true, skipped: "duplicate" }, 200);
        }
        const text = await deps.transcriber.transcribe(bytes, cfg).catch((err: unknown) => {
          if (err instanceof AppError && err.code === "EMPTY_TRANSCRIPT") return "";
          throw err;
        });
        if (!text.trim()) {
          Object.assign(c.get("logFields"), { skipped: "no_speech" });
          return c.json({ ok: true, skipped: "no_speech" }, 200);
        }
        transcript = text.trim();
      }
      if (transcript.length > cfg.maxTranscriptChars) throw badParams("Transcrição grande demais.");

      const parsedDate = dateInput ? new Date(dateInput) : undefined;
      const date = parsedDate && !Number.isNaN(parsedDate.getTime()) ? parsedDate : deps.now();

      const { summary, ai } = await deps.summarizer.summarize(transcript, cfg);
      const page = await deps.writer.createPage({ summary, transcript, date }, cfg);

      Object.assign(c.get("logFields"), { transcriptChars: transcript.length, audioBytes, blocks: page.blocks, ai });
      return c.json({ ok: true, title: summary.title, url: page.url, ai }, 201);
    },
  );

  return r;
}
