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

const MAC_EPOCH_OFFSET_S = 2_082_844_800; // segundos entre 1904-01-01 e 1970-01-01

/**
 * Data de criação gravada no arquivo (átomo `mvhd` de MP4/QuickTime). O Atalho não precisa mandar a data:
 * é ela que identifica a gravação para não duplicar. Devolve undefined se não houver uma data plausível.
 */
/** Acha o átomo mvhd (cabeçalho do filme) e devolve a posição do conteúdo e a versão. */
function findMvhd(b: Uint8Array): { dv: DataView; body: number; version: number } | undefined {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const type = (at: number) => String.fromCharCode(...b.slice(at + 4, at + 8));
  const walk = (from: number, to: number): { dv: DataView; body: number; version: number } | undefined => {
    let pos = from;
    while (pos + 8 <= to) {
      let size = dv.getUint32(pos);
      let header = 8;
      if (size === 1 && pos + 16 <= to) {
        size = Number(dv.getBigUint64(pos + 8));
        header = 16;
      } else if (size === 0) size = to - pos;
      if (size < header || pos + size > to) return undefined;
      const t = type(pos);
      if (t === "moov") return walk(pos + header, pos + size);
      if (t === "mvhd") return { dv, body: pos + header, version: dv.getUint8(pos + header) };
      pos += size;
    }
    return undefined;
  };
  try {
    return walk(0, b.length);
  } catch {
    return undefined;
  }
}

/** Data de criação gravada no arquivo (mvhd, QuickTime/MP4). */
export function readCreationDate(b: Uint8Array, now = new Date()): Date | undefined {
  const m = findMvhd(b);
  if (!m) return undefined;
  try {
    const secs = m.version === 1 ? Number(m.dv.getBigUint64(m.body + 4)) : m.dv.getUint32(m.body + 4);
    const d = new Date((secs - MAC_EPOCH_OFFSET_S) * 1000);
    return d.getFullYear() >= 2015 && d.getTime() <= now.getTime() + 86_400_000 ? d : undefined;
  } catch {
    return undefined;
  }
}

/** Duração em segundos gravada no arquivo (mvhd), ou undefined se não der para ler. */
export function readDurationSeconds(b: Uint8Array): number | undefined {
  const m = findMvhd(b);
  if (!m) return undefined;
  try {
    const v1 = m.version === 1;
    const timescale = m.dv.getUint32(m.body + (v1 ? 20 : 12));
    const duration = v1 ? Number(m.dv.getBigUint64(m.body + 24)) : m.dv.getUint32(m.body + 16);
    return timescale > 0 ? duration / timescale : undefined;
  } catch {
    return undefined;
  }
}
