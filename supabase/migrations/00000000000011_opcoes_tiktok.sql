-- D3 (grill 26/11/2026): opções do TikTok escolhidas pela cliente no link de aprovação.
-- Regras: Content Sharing Guidelines da TikTok, "Last updated November 30, 2026" (lidas em 30/11):
--   * privacidade escolhida à mão, sem padrão, entre as opções que o creator_info devolve
--   * comentário/dueto/stitch desligados por padrão (a cliente liga)
--   * divulgação comercial: se ligada, "Sua marca" e/ou "Conteúdo de marca"; conteúdo de marca NÃO pode ser privado
--   * declaração de consentimento (Music Usage / Branded Content Policy) antes de publicar
-- Só vale no modo 'direto' (depois da auditoria). No modo 'rascunho' quem escolhe é a pessoa, no app.
--
-- Aditiva: 3 funções novas, nenhuma tabela nova (posts.opcoes_tiktok já existe desde a migration 7).

begin;

-- ─────────────────────────────────────────────────────────────────────────────
-- 1. Para a Edge Function tiktok-criador (service_role): conta TikTok da marca do link
-- ─────────────────────────────────────────────────────────────────────────────
create or replace function public.rpc_tiktok_conta_por_token(p_token text)
 returns jsonb
 language plpgsql
 security definer
 set search_path to 'posta_ai', 'vault', 'public'
as $function$
declare
  v_brand uuid;
  v_conta posta_ai.contas_rede;
begin
  v_brand := public.posta_ai_brand_from_token(p_token);
  if v_brand is null then raise exception 'invalid token'; end if;

  select * into v_conta from posta_ai.contas_rede
   where brand_id = v_brand and rede = 'tiktok' and ativo;
  if v_conta.id is null then return null; end if;

  return jsonb_build_object(
    'conta_rede_id', v_conta.id,
    'apelido', v_conta.apelido,
    'modo', v_conta.modo,
    'access_token', (select decrypted_secret from vault.decrypted_secrets where id = v_conta.token_secret_id),
    'refresh_token', (select decrypted_secret from vault.decrypted_secrets where id = v_conta.refresh_secret_id),
    'expira_em', v_conta.expira_em
  );
end;
$function$;

-- ─────────────────────────────────────────────────────────────────────────────
-- 2. Link da cliente: ler as opções já gravadas (por post)
-- ─────────────────────────────────────────────────────────────────────────────
create or replace function public.posta_ai_client_opcoes_tiktok(p_token text)
 returns table(post_id uuid, opcoes_tiktok jsonb)
 language plpgsql
 security definer
 set search_path to 'public', 'posta_ai'
as $function$
declare v_brand uuid;
begin
  v_brand := public.posta_ai_brand_from_token(p_token);
  if v_brand is null then raise exception 'invalid token'; end if;
  return query
  select p.id, p.opcoes_tiktok
  from posta_ai.posts p
  where p.brand_id = v_brand and p.formato = 'reel' and p.status <> 'rascunho';
end;
$function$;

-- ─────────────────────────────────────────────────────────────────────────────
-- 3. Link da cliente: gravar as opções (validação do lado do servidor também)
--    p_opcoes = {privacy_level, allow_comment, allow_duet, allow_stitch,
--                divulgacao_comercial, sua_marca, conteudo_de_marca}
--    Grava no formato que o publicador usa (disable_*, brand_*_toggle) + consentimento.
-- ─────────────────────────────────────────────────────────────────────────────
create or replace function public.posta_ai_client_set_opcoes_tiktok(p_token text, p_post_id uuid, p_opcoes jsonb)
 returns jsonb
 language plpgsql
 security definer
 set search_path to 'public', 'posta_ai'
as $function$
declare
  v_brand uuid;
  v_p posta_ai.posts;
  v_priv text;
  v_comercial boolean;
  v_sua boolean;
  v_marca boolean;
  v_final jsonb;
begin
  v_brand := public.posta_ai_brand_from_token(p_token);
  if v_brand is null then raise exception 'invalid token'; end if;

  select * into v_p from posta_ai.posts where id = p_post_id;
  if not found or v_p.brand_id <> v_brand then raise exception 'post not found for this brand'; end if;
  if v_p.formato <> 'reel' then raise exception 'so reel vai para o TikTok'; end if;
  if v_p.status not in ('em_aprovacao', 'ajuste_pedido') then
    raise exception 'so da para mudar as opcoes do TikTok enquanto o post aguarda aprovacao';
  end if;

  v_priv := nullif(btrim(coalesce(p_opcoes->>'privacy_level', '')), '');
  if v_priv is null then raise exception 'escolha quem pode ver o video no TikTok'; end if;
  if v_priv not in ('PUBLIC_TO_EVERYONE', 'MUTUAL_FOLLOW_FRIENDS', 'FOLLOWER_OF_CREATOR', 'SELF_ONLY') then
    raise exception 'privacidade invalida: %', v_priv;
  end if;

  v_comercial := coalesce((p_opcoes->>'divulgacao_comercial')::boolean, false);
  v_sua := v_comercial and coalesce((p_opcoes->>'sua_marca')::boolean, false);
  v_marca := v_comercial and coalesce((p_opcoes->>'conteudo_de_marca')::boolean, false);
  if v_comercial and not v_sua and not v_marca then
    raise exception 'divulgacao comercial ligada: marque Sua marca e/ou Conteudo de marca';
  end if;
  if v_marca and v_priv = 'SELF_ONLY' then
    raise exception 'conteudo de marca nao pode ser privado (so eu)';
  end if;

  v_final := jsonb_build_object(
    'privacy_level', v_priv,
    'disable_comment', not coalesce((p_opcoes->>'allow_comment')::boolean, false),
    'disable_duet',    not coalesce((p_opcoes->>'allow_duet')::boolean, false),
    'disable_stitch',  not coalesce((p_opcoes->>'allow_stitch')::boolean, false),
    'brand_organic_toggle', v_sua,
    'brand_content_toggle', v_marca,
    'music_consent', true,
    'confirmado_em', now()
  );

  update posta_ai.posts set opcoes_tiktok = v_final, atualizado_em = now() where id = p_post_id;
  -- auditoria: quem mudou e quando (mesmo padrão do D7)
  insert into posta_ai.post_events (post_id, de_status, para_status, autor)
  values (p_post_id, v_p.status, v_p.status, 'aprovador');
  return v_final;
end;
$function$;

revoke all on function public.rpc_tiktok_conta_por_token(text) from public, anon, authenticated;
grant execute on function public.rpc_tiktok_conta_por_token(text) to service_role;

revoke all on function public.posta_ai_client_opcoes_tiktok(text) from public;
grant execute on function public.posta_ai_client_opcoes_tiktok(text) to anon, authenticated;

revoke all on function public.posta_ai_client_set_opcoes_tiktok(text, uuid, jsonb) from public;
grant execute on function public.posta_ai_client_set_opcoes_tiktok(text, uuid, jsonb) to anon, authenticated;

commit;
