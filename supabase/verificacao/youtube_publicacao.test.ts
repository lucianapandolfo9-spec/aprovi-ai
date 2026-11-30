// Testes do youtube.ts com fetch falso. Rodar: node --experimental-strip-types supabase/verificacao/youtube_publicacao.test.ts
import * as yt from "../functions/publicar-posts-agendados/youtube.ts";
let ok = 0, falha = 0;
const t = async (nome: string, f: () => Promise<void>) => { try { await f(); ok++; console.log("ok  ", nome); } catch (e) { falha++; console.log("FAIL", nome, e); } };
const eq = (a: unknown, b: unknown) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${JSON.stringify(a)} != ${JSON.stringify(b)}`); };
let chamadas: any[] = [];
let respostas: ((url: string, init: any) => Response)[] = [];
(globalThis as any).fetch = async (url: string, init: any) => { chamadas.push({ url, init }); return respostas.shift()!(url, init); };
const J = (o: any, s = 200, h: any = {}) => new Response(JSON.stringify(o), { status: s, headers: { "content-type": "application/json", ...h } });
const base = { modo: "rascunho" as const, access_token: "AT", video_url: "https://st/v.mp4", titulo: "Oi <b>mundo</b>", descricao: "desc >x" };

await t("metadados: privado no rascunho, limpa < >, titulo 100", async () => {
  const m = yt.montarMetadados({ ...base, titulo: "a".repeat(150) });
  eq(m.status.privacyStatus, "private"); eq(m.snippet.title.length, 100);
  eq(yt.montarMetadados(base).snippet.title, "Oi bmundo/b"); eq(yt.montarMetadados(base).snippet.description, "desc x");
  eq(yt.montarMetadados({ ...base, modo: "direto" }).status.privacyStatus, "public");
  eq(yt.montarMetadados({ ...base, titulo: "  " }).snippet.title, "Vídeo");
});
await t("fase 1: baixa, abre sessão, PUT, devolve id", async () => {
  chamadas = [];
  respostas = [
    () => new Response(new Uint8Array(1234), { status: 200, headers: { "content-type": "video/mp4" } }),
    () => new Response("", { status: 200, headers: { location: "https://up/sessao1" } }),
    () => J({ id: "VID123" }),
  ];
  const r = await yt.enviarVideo("https://up", base);
  eq(r.videoId, "VID123");
  eq(chamadas[1].url, "https://up/videos?uploadType=resumable&part=snippet,status");
  eq(chamadas[1].init.headers["X-Upload-Content-Length"], "1234");
  eq(chamadas[1].init.headers.Authorization, "Bearer AT");
  eq(chamadas[2].url, "https://up/sessao1"); eq(chamadas[2].init.method, "PUT");
});
await t("fase 1: erro de cota vira mensagem legível", async () => {
  respostas = [
    () => new Response(new Uint8Array(10), { status: 200 }),
    () => J({ error: { message: "quota", errors: [{ reason: "quotaExceeded" }] } }, 403),
  ];
  try { await yt.enviarVideo("https://up", base); throw new Error("nao lançou"); }
  catch (e: any) { if (!/quotaExceeded/.test(e.message)) throw e; }
});
await t("fase 1: sem video_url falha", async () => {
  try { await yt.enviarVideo("https://up", { ...base, video_url: "" }); throw new Error("x"); }
  catch (e: any) { if (!/sem video/.test(e.message)) throw e; }
});
await t("fase 2: uploaded = processando", async () => {
  respostas = [() => J({ items: [{ status: { uploadStatus: "uploaded", privacyStatus: "private" } }] })];
  eq(await yt.conferirEnvio("https://api", "AT", "VID123"), { estado: "processando" });
});
await t("fase 2: processed privado", async () => {
  respostas = [() => J({ items: [{ status: { uploadStatus: "processed", privacyStatus: "private" } }] })];
  eq(await yt.conferirEnvio("https://api", "AT", "VID123"), { estado: "concluido", visibilidade: "privado", postId: "VID123" });
});
await t("fase 2: processed público", async () => {
  respostas = [() => J({ items: [{ status: { uploadStatus: "processed", privacyStatus: "public" } }] })];
  eq((await yt.conferirEnvio("https://api", "AT", "V")) as any, { estado: "concluido", visibilidade: "publico", postId: "V" });
});
await t("fase 2: rejected e sumido viram falha", async () => {
  respostas = [() => J({ items: [{ status: { uploadStatus: "rejected", rejectionReason: "duplicate" } }] })];
  const r: any = await yt.conferirEnvio("https://api", "AT", "V"); eq(r.estado, "falhou"); if (!/duplicate/.test(r.motivo)) throw new Error(r.motivo);
  respostas = [() => J({ items: [] })];
  eq(((await yt.conferirEnvio("https://api", "AT", "V")) as any).estado, "falhou");
});
await t("renovar: ok sem refresh novo; invalid_grant pede reconexão", async () => {
  respostas = [() => J({ access_token: "N", expires_in: 3599 })];
  const r = await yt.renovarToken("https://tok", "id", "sec", "R"); eq(r.access_token, "N"); eq(r.refresh_token, undefined);
  respostas = [() => J({ error: "invalid_grant" }, 400)];
  try { await yt.renovarToken("https://tok", "id", "sec", "R"); throw new Error("x"); }
  catch (e: any) { if (!/Reconectar/.test(e.message)) throw e; }
});
console.log(`\n${ok} ok, ${falha} falha(s)`);
