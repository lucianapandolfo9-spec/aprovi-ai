-- Story automático só nasce de reel (9:16).
-- Foto de feed é 4:5: como story ela saía desenquadrada. Pedido da Luciana (17/12/2026).
-- Única mudança em relação à migration 10: o filtro de formato.
-- Não mexe em post que já existe nem em story já agendado.

create or replace function posta_ai.gerar_story_companheiro(p_post_id uuid)
 returns uuid
 language plpgsql
 security definer
 set search_path to 'posta_ai', 'public'
as $function$
declare
  v_brand_id uuid;
  v_formato text;
  v_agendado_para timestamptz;
  v_titulo text;
  v_desligados text[];
  v_quando timestamptz;
  v_story_id uuid;
  v_asset record;
  v_corpo text;
begin
  select brand_id, formato, agendado_para, titulo_interno, coalesce(canais_desligados, '{}')
  into v_brand_id, v_formato, v_agendado_para, v_titulo, v_desligados
  from posta_ai.posts
  where id = p_post_id;

  if v_formato <> 'reel'
     or exists (select 1 from posta_ai.posts where post_origem_id = p_post_id) then
    return null;
  end if;

  -- 27/11/2026: story só sai em IG/FB. Sem nenhum dos dois ligado (na marca e no post), não cria.
  if not exists (
    select 1 from unnest(posta_ai.canais_da_marca(v_brand_id, 'story')) c
    where not (c = any(v_desligados))
  ) then
    return null;
  end if;

  select ordem, tipo, url, duracao_seg into v_asset
  from posta_ai.post_assets
  where post_id = p_post_id
  order by ordem asc
  limit 1;

  -- 27/11/2026 (migration 10): story de vídeo com mais de 60 s não entra no Instagram
  -- (a Graph API recusa: 2207032 / status ERROR). Sai só no Facebook; se não sobrar canal, não cria.
  if v_asset.tipo = 'video' and coalesce(v_asset.duracao_seg, 0) > posta_ai.limite_story_ig_seg() then
    v_desligados := array(select distinct d from unnest(v_desligados || array['instagram']) d);
    if not exists (
      select 1 from unnest(posta_ai.canais_da_marca(v_brand_id, 'story')) c
      where not (c = any(v_desligados))
    ) then
      return null;
    end if;
  end if;

  v_quando := posta_ai.proximo_horario_livre(v_brand_id, 'repost', now());
  if v_quando is null then
    v_quando := v_agendado_para + interval '1 day';
  end if;

  insert into posta_ai.posts (brand_id, titulo_interno, formato, status, agendado_para, post_origem_id, canais_desligados)
  values (v_brand_id, v_titulo || ' — Story (auto)', 'story', 'agendado', v_quando, p_post_id,
          array(select d from unnest(v_desligados) d where d in ('instagram', 'facebook')))
  returning id into v_story_id;

  insert into posta_ai.post_assets (post_id, ordem, tipo, url, duracao_seg)
  values (v_story_id, 0, v_asset.tipo, v_asset.url, v_asset.duracao_seg);

  select corpo into v_corpo
  from posta_ai.post_captions
  where post_id = p_post_id
  order by versao desc
  limit 1;

  if v_corpo is not null then
    insert into posta_ai.post_captions (post_id, versao, corpo, autor)
    values (v_story_id, 1, v_corpo, 'auto');
  end if;

  return v_story_id;
end;
$function$;

revoke all on function posta_ai.gerar_story_companheiro(uuid) from public, anon, authenticated;
