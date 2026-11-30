// aprovi.ai — dados ao vivo da conta TikTok da marca, para o link de aprovação (D3).
//
// A TikTok exige consultar o creator_info ao montar a tela de "postar no TikTok":
// apelido (a pessoa precisa ver em qual conta vai sair), opções de privacidade, interações
// desligadas no app e duração máxima. (Content Sharing Guidelines, lidas em 30/11/2026.)
//
// Entrada: { token } — o token do link da cliente (o mesmo do cliente.html).
// Autorização: o token da marca, validado em rpc_tiktok_conta_por_token (service_role).
// verify_jwt=true: o front manda a anon key só para passar o portão.
// O access token do TikTok NUNCA sai daqui.
//
// Segredos: TIKTOK_CLIENT_KEY, TIKTOK_CLIENT_SECRET (os mesmos da oauth-redes e do publicador).

import { createClient } from "npm:@supabase/supabase-js@2.45.4";

const TIKTOK_API = Deno.env.get("TIKTOK_API_BASE") || "https://open.tiktokapis.com";
const ORIGENS = ["https://luhpanda.online", "http://localhost:8000", "http://127.0.0.1:8000"];

function cors(req: Request) {
  const origem = req.headers.get("origin") ?? "";
  return {
    "Access-Control-Allow-Origin": ORIGENS.includes(origem) ? origem : ORIGENS[0],
    "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Vary": "Origin",
  };
}
const resposta = (req: Request, corpo: unknown, status = 200) =>
  new Response(JSON.stringify(corpo), { status, headers: { ...cors(req), "Content-Type": "application/json" } });

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors(req) });
  if (req.method !== "POST") return resposta(req, { erro: "metodo" }, 405);

  let token: string | undefined;
  try {
    token = (await req.json())?.token;
  } catch {
    return resposta(req, { erro: "json invalido" }, 400);
  }
  if (!token || typeof token !== "string" || token.length > 200) return resposta(req, { erro: "token ausente" }, 400);

  const supabase = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  const { data: c, error } = await supabase.rpc("rpc_tiktok_conta_por_token", { p_token: token });
  if (error) return resposta(req, { erro: "link invalido" }, 403);
  if (!c) return resposta(req, { conectado: false });

  try {
    let access = c.access_token as string;
    if (!c.expira_em || new Date(c.expira_em).getTime() < Date.now() + 10 * 60 * 1000) {
      const r = await fetch(`${TIKTOK_API}/v2/oauth/token/`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          client_key: Deno.env.get("TIKTOK_CLIENT_KEY")!,
          client_secret: Deno.env.get("TIKTOK_CLIENT_SECRET")!,
          grant_type: "refresh_token",
          refresh_token: c.refresh_token,
        }),
      });
      const t = await r.json().catch(() => ({}));
      if (!r.ok || !t.access_token) throw new Error("conta do TikTok precisa ser reconectada");
      const agora = Date.now();
      await supabase.rpc("rpc_atualizar_tokens_rede", {
        p_conta_rede_id: c.conta_rede_id,
        p_access_token: t.access_token,
        p_refresh_token: t.refresh_token,
        p_expira_em: new Date(agora + t.expires_in * 1000).toISOString(),
        p_refresh_expira_em: new Date(agora + t.refresh_expires_in * 1000).toISOString(),
      });
      access = t.access_token;
    }

    const r = await fetch(`${TIKTOK_API}/v2/post/publish/creator_info/query/`, {
      method: "POST",
      headers: { Authorization: `Bearer ${access}`, "Content-Type": "application/json; charset=UTF-8" },
      body: "{}",
    });
    const j = await r.json().catch(() => ({}));
    const codigo = j?.error?.code;
    if (codigo && codigo !== "ok") {
      // spam_risk_too_many_posts / reached_active_user_cap etc.: a tela avisa e não deixa postar agora
      return resposta(req, { conectado: true, modo: c.modo, apelido: c.apelido, bloqueado: codigo });
    }
    const d = j.data ?? {};
    return resposta(req, {
      conectado: true,
      modo: c.modo,
      apelido: d.creator_nickname ?? c.apelido,
      usuario: d.creator_username ?? null,
      avatar: d.creator_avatar_url ?? null,
      privacy_level_options: d.privacy_level_options ?? [],
      comment_disabled: !!d.comment_disabled,
      duet_disabled: !!d.duet_disabled,
      stitch_disabled: !!d.stitch_disabled,
      max_video_post_duration_sec: d.max_video_post_duration_sec ?? null,
    });
  } catch (e) {
    return resposta(req, { conectado: true, modo: c.modo, apelido: c.apelido, erro: String(e instanceof Error ? e.message : e) });
  }
});
