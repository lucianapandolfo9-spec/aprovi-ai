// aprovi.ai — publicação automática (Instagram + Página do Facebook + TikTok + YouTube).
//
// v26 (27/12/2026): Graph API da Meta v21.0 → v25.0 (a v21.0 vence em 21/01/2027). Só o endereço muda.
//
// v25 (09/12/2026): selo "Informações de IA" no Instagram (is_ai_generated). Liga por marca
// (brands.selo_ia_padrao) ou por post (posts.feito_com_ia, vence a marca). rpc_feito_com_ia, migration 15.
//
// v24 (02/12/2026): collab no Instagram (feed, reel, carrossel). Lista vem de
// rpc_colaboradores_post (migration 14). Se a Meta recusar, publica sem collab.
//
// v23 (30/11/2026): canal youtube (./youtube.ts), mesmo molde do TikTok: fase 1 envia (resumable),
// fase 2 confere o processamento. Privado até a auditoria do Google (D6-b). Segredos:
// GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET.
//
// v22 (26/11/2026): canal tiktok com caminho próprio (processarJobRede + ./tiktok.ts), em 2
// execuções (envia → confirma). Instagram/Facebook seguem o caminho da v21 sem mudança.
//
// v21 (06/10/2026, fase "Certo Agro no aprovi.ai"): passa a publicar POR
// CANAL. Cada post vira um lote de jobs em posta_ai.publish_jobs, um por
// canal ligado na marca (social_accounts.publicar_instagram / _facebook).
// Gigi e Luh Panda continuam só Instagram; o Certo Agro sai nos dois.
//   - fila:      rpc_proximo_job_publicacao()  (devolve UM job: um canal)
//   - resultado: rpc_marcar_resultado_job()    (fecha o post quando o lote acaba)
// As RPCs da v20 (rpc_proximo_post_agendado / rpc_marcar_resultado_publicacao)
// continuam no banco, intactas, mas esta versão não as usa.
//
// Histórico: v19 baixada do deploy em 01/10/2026 · v20 em 05/10/2026
// (1 post por execução, poll 100s — job órfão do Organic2).
//
// Roda a cada 10 min (pg_cron jobid 1 + pg_net). UM job por execução: o 2º
// canal do mesmo post sai no cron seguinte (+10 min). É isso que mantém a
// execução longe do teto de ~150s de wall-clock da org free, que mata a
// função sem passar pelo `catch` (o ceifador, cron jobid 3, cobre o resto).
//
// A lógica da Graph API mora em ./meta.ts (testável sem Deno).
//
// 🔴 A CREDENCIAL: usa SUPABASE_SERVICE_ROLE_KEY, injetada pelo runtime. As
// duas RPCs são service_role-only. Nunca troque por anon key.
//
// 📌 Erro de RPC NÃO vira HTTP != 200: entra em `resultados` e a resposta
// continua 200. Pra saber se publicou, olhe posta_ai.publish_jobs.
//
// META_GRAPH_BASE: teste local (aponta pra um mock da Graph API) ou volta de emergência
// de versão, sem novo deploy (ex.: https://graph.facebook.com/v24.0). No dia a dia NÃO
// existe em produção e vale o GRAPH_PADRAO de ./meta.ts (v25.0).

import { createClient } from "npm:@supabase/supabase-js@2.45.4";
import {
  type Asset,
  OPCOES_PADRAO,
  type Opcoes,
  publicarNoFacebook,
  publicarNoInstagram,
} from "./meta.ts";

import { conferirEnvio, enviarVideo, renovarToken, TIKTOK_API_PADRAO } from "./tiktok.ts";
import * as yt from "./youtube.ts";

const MAX_JOBS_POR_EXECUCAO = 1;
const TIKTOK_API = Deno.env.get("TIKTOK_API_BASE") || TIKTOK_API_PADRAO;
// *_BASE só para teste local com mock
const YT_UPLOAD = Deno.env.get("YT_UPLOAD_BASE") || yt.YT_UPLOAD_PADRAO;
const YT_API = Deno.env.get("YT_API_BASE") || yt.YT_API_PADRAO;
const GOOGLE_TOKEN = Deno.env.get("GOOGLE_TOKEN_URL") || yt.GOOGLE_TOKEN_PADRAO;

// deno-lint-ignore no-explicit-any
type Supa = any;

// Um job de tiktok/youtube. Nunca lança: tudo vira resultado gravado no banco.
async function processarJobRede(supabase: Supa, jobId: string, postId: string, canal: string) {
  const falhar = async (erro: string) => {
    const m = await supabase.rpc("rpc_marcar_resultado_job_rede", {
      p_job_id: jobId, p_sucesso: false, p_erro: erro,
    });
    return { post_id: postId, canal, status: "falhou", erro, post_status: m.data, rpc_erro: m.error?.message };
  };

  const { data: d, error } = await supabase.rpc("rpc_dados_job_rede", { p_job_id: jobId });
  if (error || !d) return await falhar(`rpc_dados_job_rede: ${error?.message ?? "vazio"}`);

  try {
    // token (TikTok 24 h, Google 1 h): renova se faltar menos de 10 min
    let access = d.access_token as string;
    if (!d.expira_em || new Date(d.expira_em).getTime() < Date.now() + 10 * 60 * 1000) {
      if (!d.refresh_token) throw new Error(`token do ${canal} vencido e sem refresh: reconectar a conta`);
      const agora = Date.now();
      let novo: { access: string; refresh: string | null; expira: string; refreshExpira: string | null };
      if (canal === "youtube") {
        const t = await yt.renovarToken(
          GOOGLE_TOKEN, Deno.env.get("GOOGLE_CLIENT_ID")!, Deno.env.get("GOOGLE_CLIENT_SECRET")!, d.refresh_token,
        );
        novo = { access: t.access_token, refresh: t.refresh_token ?? null,
          expira: new Date(agora + t.expires_in * 1000).toISOString(), refreshExpira: null };
      } else {
        const t = await renovarToken(
          TIKTOK_API, Deno.env.get("TIKTOK_CLIENT_KEY")!, Deno.env.get("TIKTOK_CLIENT_SECRET")!, d.refresh_token,
        );
        novo = { access: t.access_token, refresh: t.refresh_token,
          expira: new Date(agora + t.expires_in * 1000).toISOString(),
          refreshExpira: new Date(agora + t.refresh_expires_in * 1000).toISOString() };
      }
      const u = await supabase.rpc("rpc_atualizar_tokens_rede", {
        p_conta_rede_id: d.conta_rede_id,
        p_access_token: novo.access,
        p_refresh_token: novo.refresh,
        p_expira_em: novo.expira,
        p_refresh_expira_em: novo.refreshExpira,
      });
      if (u.error) throw new Error(`token renovado mas nao gravado: ${u.error.message}`);
      access = novo.access;
    }

    if (canal === "youtube") {
      if (d.etapa !== "confirmar") {
        const r = await yt.enviarVideo(YT_UPLOAD, { ...d, access_token: access });
        const m = await supabase.rpc("rpc_job_aguardar_confirmacao", { p_job_id: jobId, p_externo_id: r.videoId });
        return { post_id: postId, canal, status: "enviado", video_id: r.videoId, fila: m.data, rpc_erro: m.error?.message };
      }
      const s = await yt.conferirEnvio(YT_API, access, d.externo_id);
      if (s.estado === "processando") {
        const m = await supabase.rpc("rpc_job_aguardar_confirmacao", { p_job_id: jobId, p_externo_id: d.externo_id });
        return { post_id: postId, canal, status: "processando", fila: m.data };
      }
      if (s.estado === "falhou") return await falhar(s.motivo);
      const m = await supabase.rpc("rpc_marcar_resultado_job_rede", {
        p_job_id: jobId, p_sucesso: true, p_externo_id: s.postId, p_visibilidade: s.visibilidade,
      });
      return { post_id: postId, canal, status: "concluido", visibilidade: s.visibilidade, post_status: m.data, rpc_erro: m.error?.message };
    }

    if (d.etapa !== "confirmar") {
      // fase 1: envia o arquivo e devolve o job para a fila
      const r = await enviarVideo(TIKTOK_API, { ...d, access_token: access });
      const m = await supabase.rpc("rpc_job_aguardar_confirmacao", { p_job_id: jobId, p_externo_id: r.publishId });
      return { post_id: postId, canal, status: "enviado", publish_id: r.publishId, fila: m.data, rpc_erro: m.error?.message };
    }

    // fase 2: confirma
    const s = await conferirEnvio(TIKTOK_API, access, d.externo_id, d.modo, d.opcoes_tiktok?.privacy_level ?? null);
    if (s.estado === "processando") {
      const m = await supabase.rpc("rpc_job_aguardar_confirmacao", { p_job_id: jobId, p_externo_id: d.externo_id });
      return { post_id: postId, canal, status: "processando", fila: m.data };
    }
    if (s.estado === "falhou") return await falhar(s.motivo);

    const m = await supabase.rpc("rpc_marcar_resultado_job_rede", {
      p_job_id: jobId,
      p_sucesso: true,
      p_externo_id: s.postId ?? d.externo_id,
      p_visibilidade: s.visibilidade,
    });
    return { post_id: postId, canal, status: "concluido", visibilidade: s.visibilidade, post_status: m.data, rpc_erro: m.error?.message };
  } catch (e) {
    return await falhar(String(e instanceof Error ? e.message : e));
  }
}

const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const opcoes: Opcoes = {
  ...OPCOES_PADRAO,
  graph: Deno.env.get("META_GRAPH_BASE") || OPCOES_PADRAO.graph,
};

Deno.serve(async (_req) => {
  const supabase = createClient(supabaseUrl, serviceRoleKey);
  const resultados: unknown[] = [];

  for (let i = 0; i < MAX_JOBS_POR_EXECUCAO; i++) {
    const { data, error } = await supabase.rpc("rpc_proximo_job_publicacao");
    if (error) {
      resultados.push({ erro: `rpc_proximo_job_publicacao falhou: ${error.message}` });
      break;
    }

    const linha = Array.isArray(data) ? data[0] : data;
    if (!linha || !linha.job_id) {
      break; // fila seca (ou o post falhou na validação e já foi gravado)
    }

    const { job_id, post_id, canal, conta_id, token, caption, media_type } = linha;

    // v22: TikTok (e, depois, YouTube) têm caminho próprio. Instagram/Facebook seguem abaixo, intactos.
    if (canal === "tiktok" || canal === "youtube") {
      resultados.push(await processarJobRede(supabase, job_id, post_id, canal));
      continue;
    }

    let assets: Asset[] = [];
    try {
      assets = Array.isArray(linha.assets) ? linha.assets : JSON.parse(linha.assets ?? "[]");
    } catch {
      assets = [];
    }

    let marcado;
    try {
      if (canal === "facebook") {
        const r = await publicarNoFacebook(conta_id, token, caption ?? "", media_type, assets, opcoes);
        marcado = await supabase.rpc("rpc_marcar_resultado_job", {
          p_job_id: job_id,
          p_sucesso: true,
          p_fb_objeto_id: r.objetoId,
          p_fb_post_id: r.postId,
        });
        resultados.push({ post_id, canal, media_type, status: "publicado", fb_post_id: r.postId });
      } else {
        // v24: collab = padrão da marca + o do post, até 3 (rpc_colaboradores_post)
        const colab = media_type === "STORIES"
          ? { data: [] }
          : await supabase.rpc("rpc_colaboradores_post", { p_post_id: post_id });
        if (colab.error) resultados.push({ post_id, aviso: `sem collab: ${colab.error.message}` });
        const ia = await supabase.rpc("rpc_feito_com_ia", { p_post_id: post_id });
        if (ia.error) throw new Error(`rpc_feito_com_ia: ${ia.error.message}`); // sem saber, não publica sem selo
        const r = await publicarNoInstagram(
          conta_id, token, caption ?? "", media_type, assets, opcoes, colab.error ? [] : colab.data ?? [], ia.data === true,
        );
        // shortcut: o aviso de collab recusado só fica na resposta da função (net._http_response); se virar rotina, gravar no job
        if (r.avisoCollab) resultados.push({ post_id, canal, aviso: r.avisoCollab });
        marcado = await supabase.rpc("rpc_marcar_resultado_job", {
          p_job_id: job_id,
          p_sucesso: true,
          p_ig_creation_id: r.creationId,
          p_ig_media_id: r.igMediaId,
        });
        resultados.push({ post_id, canal, media_type, status: "publicado", ig_media_id: r.igMediaId });
      }
    } catch (e) {
      marcado = await supabase.rpc("rpc_marcar_resultado_job", {
        p_job_id: job_id,
        p_sucesso: false,
        p_erro: String(e),
      });
      resultados.push({ post_id, canal, media_type, status: "falhou", erro: String(e) });
    }

    if (marcado?.error) {
      resultados.push({ post_id, canal, erro: `rpc_marcar_resultado_job falhou: ${marcado.error.message}` });
    } else {
      resultados.push({ post_id, post_status: marcado?.data });
    }
  }

  return new Response(JSON.stringify({ processados: resultados.length, resultados }), {
    headers: { "Content-Type": "application/json" },
    status: 200,
  });
});
