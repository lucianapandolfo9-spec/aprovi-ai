// aprovi.ai — Edge Function `avisar-cliente` (27/12/2026, migration 19)
//
// Manda a notificação "tem conteúdo pra aprovar" pros aparelhos que o cliente ligou.
// QUEM avisar e QUANDO é decisão do banco (posta_ai.marcas_com_aviso). Aqui só se envia.
//
// verify_jwt = true (config.toml): o pg_cron chama com a ANON key, como o publicador. Quem
// chamar de fora só adianta um aviso que já sairia: a função não recebe nenhum dado de entrada.
//
// A chave que assina os avisos nasce na primeira chamada e fica só no Vault. A resposta e os
// logs nunca trazem chave, token nem endereço de aparelho.

import { createClient } from "npm:@supabase/supabase-js@2.45.4";
import { type Aparelho, type Chave, gerarChave, mandar } from "./push.ts";

const SITE = "https://luhpanda.online";

// Formato declarativo (iPhone com iOS 18.4+ mostra e abre sozinho, até com o app fechado).
// Nos outros, o sw.js lê este mesmo JSON. `navigate` leva só o id da marca, NUNCA o token.
export function montarMensagem(marca: { brand_id: string; marca: string; qtd: number }): string {
  return JSON.stringify({
    web_push: 8030,
    notification: {
      title: marca.qtd === 1 ? "Conteúdo novo pra aprovar" : `${marca.qtd} conteúdos novos pra aprovar`,
      body: `${marca.marca}: toque pra ver e aprovar.`,
      lang: "pt-BR",
      tag: "aprovar-" + marca.brand_id,
      navigate: `${SITE}/cliente.html?m=${marca.brand_id}`,
    },
  });
}

Deno.serve(async () => {
  const resposta = (status: number, corpo: unknown) =>
    new Response(JSON.stringify(corpo), { status, headers: { "content-type": "application/json" } });
  const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

  // chave ANTES de reservar: sem ela nada sai da fila
  let { data: chave, error } = await sb.rpc("rpc_avisos_chave");
  if (!error && !chave) ({ data: chave, error } = await sb.rpc("rpc_avisos_chave", { p_nova: await gerarChave() }));
  if (error || !chave) return resposta(500, { erro: "chave: " + (error?.message ?? "vazia") });

  const { data: marcas, error: e2 } = await sb.rpc("rpc_avisos_reservar");
  if (e2) return resposta(500, { erro: "reservar: " + e2.message });

  const saida = [];
  for (const m of (marcas ?? []) as { brand_id: string; marca: string; qtd: number; aparelhos: Aparelho[] }[]) {
    const mensagem = montarMensagem(m);
    const topico = m.brand_id.replaceAll("-", "");
    const resultados = await Promise.all(m.aparelhos.map(async (a) => ({
      id: a.id, codigo: await mandar(a, mensagem, chave as Chave, SITE, topico),
    })));
    const { error: e3 } = await sb.rpc("rpc_avisos_resultado", { p_brand_id: m.brand_id, p_resultados: resultados });
    if (e3) console.error("aviso: resultado não gravou:", e3.message);
    saida.push({ marca: m.brand_id, conteudos: m.qtd, codigos: resultados.map((r) => r.codigo) });
  }
  return resposta(200, { avisos: saida });
});
