import { describe, expect, it, vi } from "vitest";
import { createApp } from "../src/create-app.js";
import { silentLogger } from "../src/lib/logger.js";
import { buildBlocks, chunkText, createNotionRecordingWriter, type RecordingWriter } from "../src/recordings/notion.js";
import { createOpenRouterSummarizer, parseSummary, type Summarizer } from "../src/recordings/summarize.js";
import { createOpenRouterTranscriber, readCreationDate, readDurationSeconds, sniffAudioFilename, type Transcriber } from "../src/recordings/transcribe.js";
import { AppError } from "../src/errors.js";
import { loadRecordingsConfig } from "../src/recordings/config.js";
import { NOW, TEST_ENV } from "./fixtures.js";

const ENV = { ...TEST_ENV, NOTION_TOKEN_RECORDINGS: "secret_notion_x", OPENROUTER_API_KEY: "sk-or-x", RECORDINGS_CREATED_BY: "eu@example.com" };
const auth = { Authorization: `Bearer ${TEST_ENV.API_TOKEN}`, "Content-Type": "application/json" };

const okSummary = { title: "Ideia do app", summary: "Resumo.", keyPoints: ["a"], speakers: ["Ana"] };

function makeApp(env: Record<string, string> = ENV) {
  const summarizer: Summarizer = { summarize: vi.fn(async () => ({ summary: okSummary, ai: "ok" as const })) };
  const writer: RecordingWriter = { exists: vi.fn(async () => false), createPage: vi.fn(async () => ({ url: "https://notion.so/p", blocks: 5 })) };
  const transcriber: Transcriber = { transcribe: vi.fn(async () => "  olá do áudio  ") };
  const app = createApp({ env, config: {}, summarizer, transcriber, recordingWriter: writer, now: () => NOW, logger: silentLogger });
  return { app, summarizer, writer, transcriber };
}
const post = (app: ReturnType<typeof makeApp>["app"], body: unknown, headers: Record<string, string> = auth) =>
  app.request("/recordings", { method: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body) });

describe("POST /recordings", () => {
  it("401 sem token e não chama IA nem Notion", async () => {
    const { app, summarizer, writer } = makeApp();
    expect((await post(app, { transcript: "oi" }, {})).status).toBe(401);
    expect(summarizer.summarize).not.toHaveBeenCalled();
    expect(writer.createPage).not.toHaveBeenCalled();
  });

  it("400 para JSON inválido, transcrição vazia ou grande demais", async () => {
    const { app } = makeApp();
    expect((await post(app, "não é json")).status).toBe(400);
    expect((await post(app, { transcript: "   " })).status).toBe(400);
    expect((await post(app, { transcript: "x".repeat(200_001) })).status).toBe(400);
  });

  it("413 acima de 1 MB", async () => {
    const res = await post(makeApp().app, { transcript: "x".repeat(1024 * 1024 + 10) });
    expect(res.status).toBe(413);
  });

  it("cria a página com título da IA e a data enviada pelo Atalho", async () => {
    const { app, writer } = makeApp();
    const res = await post(app, { transcript: "  olá mundo  ", date: "2026-12-24T10:00:00-03:00" });
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ ok: true, title: "Ideia do app", url: "https://notion.so/p", ai: "ok" });
    const [input] = vi.mocked(writer.createPage).mock.calls[0]!;
    expect(input.transcript).toBe("olá mundo");
    expect(input.date.toISOString()).toBe("2026-12-24T13:00:00.000Z");
  });

  it("data ausente ou inválida cai no relógio do servidor", async () => {
    const { app, writer } = makeApp();
    await post(app, { transcript: "a", date: "ontem" });
    await post(app, { transcript: "b" });
    for (const [input] of vi.mocked(writer.createPage).mock.calls) expect(input.date).toEqual(NOW);
  });

  it("falha fechado sem NOTION_TOKEN_RECORDINGS (500 CONFIG_ERROR)", async () => {
    const { NOTION_TOKEN_RECORDINGS: _omit, ...env } = ENV;
    const res = await post(makeApp(env).app, { transcript: "oi" });
    expect(res.status).toBe(500);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("CONFIG_ERROR");
  });
});

describe("summarizer (OpenRouter)", () => {
  const cfg = loadRecordingsConfig(ENV);
  const reply = (content: string, ok = true) =>
    vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: ok ? 200 : 500 }));

  it("lê JSON dentro de cerca de código e normaliza campos", async () => {
    const f = reply('```json\n{"title":"\\"Reunião X\\"","summary":"s","key_points":["1","2"],"speakers":["Ana"," "]}\n```');
    const { summary, ai } = await createOpenRouterSummarizer(f as never).summarize("texto", cfg);
    expect(ai).toBe("ok");
    expect(summary).toEqual({ title: "Reunião X", summary: "s", keyPoints: ["1", "2"], speakers: ["Ana"] });
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://openrouter.ai/api/v1/chat/completions");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer sk-or-x");
    expect(JSON.parse(init.body as string).model).toBe("deepseek/deepseek-chat");
  });

  it("usa título de fallback quando a IA falha, devolve lixo ou não há chave", async () => {
    for (const f of [reply("x", false), reply("sem json")]) {
      const r = await createOpenRouterSummarizer(f as never).summarize("uma duas três quatro cinco seis sete oito nove dez", cfg);
      expect(r.ai).toBe("fallback");
      expect(r.summary.title).toBe("uma duas três quatro cinco seis sete oito");
    }
    const noKey = loadRecordingsConfig({ ...ENV, OPENROUTER_API_KEY: "" });
    const f = vi.fn();
    expect((await createOpenRouterSummarizer(f as never).summarize("oi", noKey)).ai).toBe("fallback");
    expect(f).not.toHaveBeenCalled();
    expect(parseSummary('{"title":""}')).toBeUndefined();
  });
});

describe("Notion writer", () => {
  const cfg = loadRecordingsConfig(ENV, {
    dataSourceId: "ds-1",
    properties: { title: "Title", date: "Date", createdBy: "Created by", attendees: "Attendees" },
  });

  it("nenhum bloco passa de 2000 caracteres", () => {
    const chunks = chunkText(`${"palavra ".repeat(900)}\n${"x".repeat(5000)}`);
    expect(chunks.length).toBeGreaterThan(3);
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(2000);
  });

  it("cria a página com propriedades e anexa blocos além de 100", async () => {
    const calls: { url: string; method: string; body: any }[] = [];
    const f = vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, method: init.method!, body: JSON.parse(init.body as string) });
      return new Response(JSON.stringify({ id: "page-1", url: "https://notion.so/page-1" }), { status: 200 });
    });
    const transcript = Array.from({ length: 250 }, (_, i) => `parágrafo ${i}`).join("\n");
    const out = await createNotionRecordingWriter(f as never).createPage(
      { summary: okSummary, transcript, date: NOW },
      cfg,
    );
    expect(out.url).toBe("https://notion.so/page-1");
    expect(calls[0]!.url).toBe("https://api.notion.com/v1/pages");
    expect(calls[0]!.body.parent).toEqual({ type: "data_source_id", data_source_id: "ds-1" });
    expect(calls[0]!.body.properties.Title.title[0].text.content).toBe("Ideia do app");
    expect(calls[0]!.body.properties["Created by"]).toEqual({ select: { name: "eu@example.com" } });
    expect(calls[0]!.body.properties.Attendees).toEqual({ multi_select: [{ name: "Ana" }] });
    expect(calls[0]!.body.children).toHaveLength(100);
    expect(calls.slice(1).every((c) => c.method === "PATCH" && c.url.endsWith("/v1/blocks/page-1/children"))).toBe(true);
    const sent = calls.reduce((n, c) => n + c.body.children.length, 0);
    expect(sent).toBe(buildBlocks({ summary: okSummary, transcript }).length);
  });

  it("mapeia erros do Notion sem vazar conteúdo", async () => {
    const f = vi.fn(async () => new Response("{}", { status: 404 }));
    await expect(
      createNotionRecordingWriter(f as never).createPage({ summary: okSummary, transcript: "segredo", date: NOW }, cfg),
    ).rejects.toMatchObject({ code: "NOTION_NOT_FOUND", status: 502 });
  });
});

const AUDIO = new Uint8Array([0, 0, 0, 20, 0x66, 0x74, 0x79, 0x70, 0x71, 0x74, 0x20, 0x20, ...new Array(200).fill(1)]);
const audioAuth = { Authorization: `Bearer ${TEST_ENV.API_TOKEN}` };

describe("POST /recordings com áudio", () => {
  it("aceita o arquivo cru no corpo, transcreve e salva", async () => {
    const { app, transcriber, writer } = makeApp();
    const res = await app.request("/recordings?date=2026-12-24T10:00:00-03:00", {
      method: "POST",
      headers: { ...audioAuth, "Content-Type": "application/octet-stream" },
      body: AUDIO,
    });
    expect(res.status).toBe(201);
    expect(transcriber.transcribe).toHaveBeenCalledOnce();
    const input = vi.mocked(writer.createPage).mock.calls[0]![0];
    expect(input.transcript).toBe("olá do áudio");
    expect(input.date.toISOString()).toBe("2026-12-24T13:00:00.000Z");
  });

  it("ignora gravação com menos de 1 minuto (sem transcrever) e aceita a de 1 minuto", async () => {
    const { app, transcriber } = makeApp();
    const short = await app.request("/recordings", { method: "POST", headers: audioAuth, body: movieWithDuration(59) });
    expect(short.status).toBe(200);
    expect(await short.json()).toMatchObject({ skipped: "too_short" });
    expect(transcriber.transcribe).not.toHaveBeenCalled();
    const ok = await app.request("/recordings", { method: "POST", headers: audioAuth, body: movieWithDuration(60) });
    expect(ok.status).toBe(201);
    expect(transcriber.transcribe).toHaveBeenCalledOnce();
  });

  it("aceita multipart com o campo file", async () => {
    const { app, transcriber } = makeApp();
    const form = new FormData();
    form.set("file", new Blob([AUDIO]), "x.qta");
    const res = await app.request("/recordings", { method: "POST", headers: audioAuth, body: form });
    expect(res.status).toBe(201);
    expect(transcriber.transcribe).toHaveBeenCalledOnce();
  });

  it("400 para multipart sem file; áudio vazio é ignorado (200); não chama Notion", async () => {
    const { app, writer } = makeApp();
    const form = new FormData();
    form.set("x", "y");
    expect((await app.request("/recordings", { method: "POST", headers: audioAuth, body: form })).status).toBe(400);
    const empty = await app.request("/recordings", { method: "POST", headers: audioAuth, body: new Uint8Array(5) });
    expect(empty.status).toBe(200);
    expect(await empty.json()).toMatchObject({ skipped: "empty_audio" });
    expect(writer.createPage).not.toHaveBeenCalled();
  });

  it("pula (200) gravação que já virou página, sem transcrever", async () => {
    const { app, transcriber, writer } = makeApp();
    vi.mocked(writer.exists).mockResolvedValueOnce(true);
    const res = await app.request("/recordings?date=2026-12-24T10:00:00-03:00", { method: "POST", headers: audioAuth, body: AUDIO });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ skipped: "duplicate" });
    expect(transcriber.transcribe).not.toHaveBeenCalled();
    expect(writer.createPage).not.toHaveBeenCalled();
  });

  it("áudio sem fala é ignorado (200) em vez de falhar o lote", async () => {
    const { app, transcriber, writer } = makeApp();
    vi.mocked(transcriber.transcribe).mockRejectedValueOnce(new AppError("EMPTY_TRANSCRIPT", 422, "x"));
    const res = await app.request("/recordings", { method: "POST", headers: audioAuth, body: AUDIO });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ skipped: "no_speech" });
    expect(writer.createPage).not.toHaveBeenCalled();
  });

  it("propaga a falha da transcrição sem criar página", async () => {
    const { app, transcriber, writer } = makeApp();
    vi.mocked(transcriber.transcribe).mockRejectedValueOnce(new AppError("TRANSCRIBE_FAILED", 502, "x"));
    const res = await app.request("/recordings", { method: "POST", headers: audioAuth, body: AUDIO });
    expect(res.status).toBe(502);
    expect(writer.createPage).not.toHaveBeenCalled();
  });
});

describe("transcriber (OpenRouter)", () => {
  const cfg = loadRecordingsConfig(ENV);
  it("manda multipart com o modelo e devolve o texto", async () => {
    const f = vi.fn(async () => new Response(JSON.stringify({ text: " oi " }), { status: 200 }));
    expect(await createOpenRouterTranscriber(f as never).transcribe(AUDIO, cfg)).toBe("oi");
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://openrouter.ai/api/v1/audio/transcriptions");
    const form = init.body as FormData;
    expect(form.get("model")).toBe("openai/whisper-large-v3-turbo");
    expect(form.get("language")).toBe("pt");
    expect((form.get("file") as File).name).toBe("audio.mov");
  });
  it("erro do provedor vira 502; texto vazio vira 422", async () => {
    const bad = vi.fn(async () => new Response("no", { status: 500 }));
    await expect(createOpenRouterTranscriber(bad as never).transcribe(AUDIO, cfg)).rejects.toMatchObject({ status: 502 });
    const empty = vi.fn(async () => new Response(JSON.stringify({ text: " " }), { status: 200 }));
    await expect(createOpenRouterTranscriber(empty as never).transcribe(AUDIO, cfg)).rejects.toMatchObject({ status: 422 });
  });
  it("descobre o formato pelo conteúdo", () => {
    expect(sniffAudioFilename(new Uint8Array([0, 0, 0, 1, 0x66, 0x74, 0x79, 0x70, 0x4d, 0x34, 0x41, 0x20]))).toBe("audio.m4a");
    expect(sniffAudioFilename(new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0]))).toBe("audio.wav");
  });
});

describe("writer.exists", () => {
  it("consulta o database pela janela do minuto da data", async () => {
    const cfg = loadRecordingsConfig(ENV);
    const f = vi.fn(async () => new Response(JSON.stringify({ results: [{ id: "x" }] }), { status: 200 }));
    expect(await createNotionRecordingWriter(f as never).exists(new Date("2026-12-24T13:00:30Z"), cfg)).toBe(true);
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toContain(`/v1/data_sources/${cfg.dataSourceId}/query`);
    const body = JSON.parse(init.body as string);
    expect(body.filter.and[0].date.on_or_after).toBe("2026-12-24T13:00:00.000Z");
    expect(body.filter.and[1].date.on_or_before).toBe("2026-12-24T13:00:59.999Z");
  });
});


// Arquivo QuickTime mínimo (moov/mvhd v0) com a duração dada, para testar o corte de gravações curtas.
const movieWithDuration = (seconds: number) => {
  const box = (type: string, payload: number[]) => {
    const size = 8 + payload.length;
    return [size >>> 24, (size >> 16) & 255, (size >> 8) & 255, size & 255, ...[...type].map((c) => c.charCodeAt(0)), ...payload];
  };
  const u32 = (n: number) => [n >>> 24, (n >> 16) & 255, (n >> 8) & 255, n & 255];
  const mvhd = box("mvhd", [0, 0, 0, 0, ...u32(0), ...u32(0), ...u32(1000), ...u32(seconds * 1000), ...new Array(80).fill(0)]);
  return new Uint8Array([...box("ftyp", [0x71, 0x74, 0x20, 0x20, 0, 0, 0, 0]), ...box("moov", mvhd), ...new Array(200).fill(7)]);
};

describe("readCreationDate", () => {
  const box = (type: string, payload: number[]) => {
    const size = 8 + payload.length;
    return [size >>> 24, (size >> 16) & 255, (size >> 8) & 255, size & 255, ...[...type].map((c) => c.charCodeAt(0)), ...payload];
  };
  const mvhd = (secs: number) => box("mvhd", [0, 0, 0, 0, secs >>> 24, (secs >> 16) & 255, (secs >> 8) & 255, secs & 255, ...new Array(90).fill(0)]);
  const secs = Math.floor(Date.parse("2026-12-24T20:51:00Z") / 1000) + 2_082_844_800;

  it("lê a data do mvhd dentro do moov, depois de outros átomos", () => {
    const file = new Uint8Array([...box("ftyp", [0x71, 0x74, 0x20, 0x20, 0, 0, 0, 0]), ...box("mdat", [1, 2, 3]), ...box("moov", mvhd(secs))]);
    expect(readCreationDate(file, new Date("2026-12-25T00:00:00Z"))?.toISOString()).toBe("2026-12-24T20:51:00.000Z");
  });
  it("lê a duração do mvhd (v0)", () => {
    expect(readDurationSeconds(movieWithDuration(75))).toBe(75);
    expect(readDurationSeconds(new Uint8Array([1, 2, 3, 4, 5]))).toBeUndefined();
  });
  it("ignora data zerada, absurda ou arquivo sem moov", () => {
    const now = new Date("2026-12-25T00:00:00Z");
    expect(readCreationDate(new Uint8Array(box("moov", mvhd(0))), now)).toBeUndefined();
    expect(readCreationDate(new Uint8Array(box("moov", mvhd(secs + 10_000_000_000 % 4_000_000_000))), now)).toBeUndefined();
    expect(readCreationDate(new Uint8Array([1, 2, 3, 4, 5]), now)).toBeUndefined();
  });
});
