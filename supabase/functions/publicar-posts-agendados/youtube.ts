// aprovi.ai — publicação no YouTube (Data API v3, videos.insert resumable). Testável sem Deno.
//
// D8 (27/11): reel vertical vira Shorts, vídeo horizontal vira vídeo normal no canal. A API NÃO tem
// campo "Shorts": o próprio YouTube classifica como Shorts o vídeo vertical/quadrado de até 3 min.
// Então é o mesmo upload para os dois; quem decide é o arquivo.
//
// Privacidade (contas_rede.modo, reaproveitado):
//   rascunho → privacyStatus "private"   (padrão: até a auditoria o YouTube trava privado de qualquer jeito)
//   direto   → privacyStatus "public"    (só depois da auditoria do projeto no Google Cloud)
// D6-b: vídeo enviado por projeto NÃO auditado fica travado privado e nem o dono destrava. Por isso a
// conta do YouTube conecta com publicar_por_padrao=false; a Lotta sobe à mão até a auditoria.
//
// Em DUAS execuções do cron (teto de ~150 s da Edge Function):
//   fase 1 (etapa null):        baixa do Storage, abre sessão resumable e manda o arquivo num PUT só
//                               (bucket tem teto de 50 MB) → devolve o id do vídeo
//   fase 2 (etapa 'confirmar'): videos.list status,processingDetails até uploadStatus = processed

export const YT_UPLOAD_PADRAO = "https://www.googleapis.com/upload/youtube/v3";
export const YT_API_PADRAO = "https://www.googleapis.com/youtube/v3";
export const GOOGLE_TOKEN_PADRAO = "https://oauth2.googleapis.com/token";

export type DadosJobYoutube = {
  modo: "rascunho" | "direto";
  access_token: string;
  video_url: string;
  titulo: string | null;
  descricao: string | null;
};

export type ResultadoFase2 =
  | { estado: "processando" }
  | { estado: "concluido"; visibilidade: "publico" | "privado"; postId: string }
  | { estado: "falhou"; motivo: string };

// YouTube recusa "<" e ">" em título e descrição (invalidTitle / invalidDescription).
export function limparTexto(s: string | null | undefined, max: number): string {
  return (s ?? "").replace(/[<>]/g, "").trim().slice(0, max);
}

export function montarMetadados(d: DadosJobYoutube) {
  const titulo = limparTexto(d.titulo, 100) || "Vídeo";
  return {
    snippet: {
      title: titulo,
      description: limparTexto(d.descricao, 5000),
      categoryId: "22", // People & Blogs
    },
    status: {
      privacyStatus: d.modo === "direto" ? "public" : "private",
      selfDeclaredMadeForKids: false,
    },
  };
}

async function erroGoogle(r: Response, onde: string): Promise<never> {
  const j = await r.json().catch(() => ({}));
  const motivo = j?.error?.errors?.[0]?.reason ?? j?.error?.status ?? j?.error ?? r.status;
  const msg = j?.error?.message ?? j?.error_description ?? "";
  throw new Error(`YouTube ${onde}: ${motivo} ${msg}`.trim());
}

export async function renovarToken(tokenUrl: string, clientId: string, clientSecret: string, refresh: string) {
  const r = await fetch(tokenUrl, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      grant_type: "refresh_token",
      refresh_token: refresh,
    }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) {
    // invalid_grant = refresh revogado/expirado: só reconectando
    throw new Error(`Google nao renovou o token: ${j.error ?? r.status}. Reconectar o YouTube no painel.`);
  }
  // O Google normalmente NÃO devolve refresh novo: o antigo continua valendo.
  return j as { access_token: string; expires_in: number; refresh_token?: string };
}

export async function enviarVideo(uploadBase: string, d: DadosJobYoutube): Promise<{ videoId: string }> {
  if (!d.video_url) throw new Error("post sem video para o YouTube");

  const arquivo = await fetch(d.video_url);
  if (!arquivo.ok) throw new Error(`nao baixou o video do Storage (${arquivo.status})`);
  const bytes = new Uint8Array(await arquivo.arrayBuffer());
  const tamanho = bytes.byteLength;
  const tipo = arquivo.headers.get("content-type")?.startsWith("video/") ? arquivo.headers.get("content-type")! : "video/mp4";

  // 1. abre a sessão resumable com os metadados
  const ini = await fetch(`${uploadBase}/videos?uploadType=resumable&part=snippet,status`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${d.access_token}`,
      "Content-Type": "application/json; charset=UTF-8",
      "X-Upload-Content-Length": String(tamanho),
      "X-Upload-Content-Type": tipo,
    },
    body: JSON.stringify(montarMetadados(d)),
  });
  if (!ini.ok) await erroGoogle(ini, "abrir envio");
  const sessao = ini.headers.get("location");
  if (!sessao) throw new Error("YouTube nao devolveu a URL de envio");

  // 2. manda o arquivo inteiro
  const put = await fetch(sessao, {
    method: "PUT",
    headers: { "Content-Type": tipo, "Content-Length": String(tamanho) },
    body: bytes,
  });
  if (!put.ok) await erroGoogle(put, "envio do video");
  const v = await put.json().catch(() => ({}));
  if (!v.id) throw new Error("YouTube aceitou o envio mas nao devolveu o id do video");
  return { videoId: String(v.id) };
}

export async function conferirEnvio(apiBase: string, token: string, videoId: string): Promise<ResultadoFase2> {
  const r = await fetch(`${apiBase}/videos?part=status,processingDetails&id=${encodeURIComponent(videoId)}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!r.ok) await erroGoogle(r, "conferir video");
  const j = await r.json().catch(() => ({}));
  const v = j?.items?.[0];
  if (!v) return { estado: "falhou", motivo: `video ${videoId} nao encontrado no canal (apagado?)` };

  const st = v.status ?? {};
  const visibilidade = st.privacyStatus === "public" ? "publico" : "privado";
  switch (st.uploadStatus) {
    case "processed":
      return { estado: "concluido", visibilidade, postId: videoId };
    case "failed":
      return { estado: "falhou", motivo: `YouTube nao processou o video: ${st.failureReason ?? "sem motivo"}` };
    case "rejected":
      return { estado: "falhou", motivo: `YouTube rejeitou o video: ${st.rejectionReason ?? "sem motivo"}` };
    case "deleted":
      return { estado: "falhou", motivo: "video apagado no YouTube" };
    default: // uploaded = ainda processando
      return { estado: "processando" };
  }
}
