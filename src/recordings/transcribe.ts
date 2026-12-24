import { AppError } from "../errors.js";
import type { RecordingsConfig } from "./config.js";

export interface Transcriber {
  /** Transcreve o áudio. Lança AppError se não der (sem transcrição não há gravação a salvar). */
  transcribe(audio: Uint8Array, cfg: RecordingsConfig): Promise<string>;
}

/** O iPhone grava em .qta (contêiner QuickTime) e o Atalho nem sempre manda a extensão: descobre pelo conteúdo. */
export function sniffAudioFilename(b: Uint8Array): string {
  const ascii = (from: number, to: number) => String.fromCharCode(...b.slice(from, to));
  if (ascii(4, 8) === "ftyp") return ascii(8, 10) === "qt" ? "audio.mov" : "audio.m4a";
  if (ascii(0, 4) === "RIFF") return "audio.wav";
  if (ascii(0, 4) === "OggS") return "audio.ogg";
  if (ascii(0, 4) === "fLaC") return "audio.flac";
  if (ascii(0, 3) === "ID3" || (b[0] === 0xff && ((b[1] ?? 0) & 0xe0) === 0xe0)) return "audio.mp3";
  return "audio.m4a";
}

const fail = (code: string, status: number, message: string) => new AppError(code, status, message);

export function createOpenRouterTranscriber(fetchImpl: typeof fetch = fetch): Transcriber {
  return {
    async transcribe(audio, cfg) {
      if (!cfg.openrouterKey) throw fail("CONFIG_ERROR", 500, "Defina OPENROUTER_API_KEY para transcrever áudio.");
      const form = new FormData();
      form.set("model", cfg.transcriptionModel);
      form.set("language", cfg.transcriptionLanguage);
      form.set("file", new Blob([audio as unknown as ArrayBuffer]), sniffAudioFilename(audio));
      let res: Response;
      try {
        res = await fetchImpl("https://openrouter.ai/api/v1/audio/transcriptions", {
          method: "POST",
          headers: { Authorization: `Bearer ${cfg.openrouterKey}` },
          body: form,
          signal: AbortSignal.timeout(cfg.transcribeTimeoutMs),
        });
      } catch {
        throw fail("TRANSCRIBE_UNAVAILABLE", 502, "Não consegui falar com o serviço de transcrição.");
      }
      if (!res.ok) throw fail("TRANSCRIBE_FAILED", 502, `Transcrição falhou (HTTP ${res.status}).`);
      const data = (await res.json().catch(() => ({}))) as { text?: unknown; usage?: { seconds?: unknown } };
      const text = typeof data.text === "string" ? data.text.trim() : "";
      // Diagnóstico sem conteúdo: quantos segundos o provedor enxergou no áudio.
      if (!text) throw fail("EMPTY_TRANSCRIPT", 422, `Não encontrei fala no áudio (${String(data.usage?.seconds ?? "?")} s lidos).`);
      return text;
    },
  };
}
