-- 18: agente por marca (20/12/2026)
-- Para o agente de quem usa a skill Social Media Total (Codex, Claude Code) enviar post para
-- aprovação e ter o post agendado sozinho quando o cliente aprova. Estende a porta de automação
-- que já existe (posta_ai.automacoes + posta_ai_automacao_criar_post), em vez de abrir outra.
--
-- ADITIVA. Nada muda para as automações de hoje (certo-agro-story-cotacao, palacio-drive-entrada):
--   * janela_dias nasce 8 (o valor que estava fixo) e agenda_ao_aprovar nasce false.
--   * rpc_validar_upload continua aceitando o segredo global; passa a aceitar TAMBÉM o segredo
--     de uma automação ativa DAQUELA marca (um segredo só por agente: envia mídia e cria post).
--   * posta_ai_client_decide só ganha um passo no fim, e só para post de automação com
--     agenda_ao_aprovar ligado.
-- Só CREATE OR REPLACE com a mesma assinatura: os grants ficam (lição de 01/10/2026).
-- Conferido em 20/12/2026 que as 3 funções em produção eram iguais às do repositório.

alter table posta_ai.automacoes
  add column if not exists janela_dias int not null default 8,
  add column if not exists agenda_ao_aprovar boolean not null default false;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'automacoes_janela_dias_check') then
    alter table posta_ai.automacoes
      add constraint automacoes_janela_dias_check check (janela_dias between 1 and 90);
  end if;
end $$;

comment on column posta_ai.automacoes.janela_dias is
  'Até quantos dias à frente esta automação pode agendar. 8 = o limite fixo de antes de 20/12/2026.';
comment on column posta_ai.automacoes.agenda_ao_aprovar is
  'true: quando o cliente aprova pelo link um post desta automação com data futura, ele vira '
  '`agendado` sozinho. false (padrão): fica `aprovado` e alguém agenda no painel.';

-- ---------------------------------------------------------------------
-- 1. criar_post: a janela passa a vir da automação (era 8 dias fixos)
-- ---------------------------------------------------------------------
create or replace function public.posta_ai_automacao_criar_post(
  p_automacao text,
  p_chave text,
  p_titulo text,
  p_formato text,
  p_agendado_para timestamptz,
  p_assets jsonb,
  p_legenda text default null,
  p_legenda_fb text default null
)
returns jsonb
language plpgsql
security definer
set search_path to 'posta_ai', 'public', 'extensions'
as $function$
declare
  v_headers json;
  v_segredo text;
  v_auto posta_ai.automacoes%rowtype;
  v_post_id uuid;
  v_status text;
  v_item jsonb;
  v_ordem int := 0;
begin
  begin
    v_headers := nullif(current_setting('request.headers', true), '')::json;
  exception when others then
    v_headers := null;
  end;
  v_segredo := coalesce(v_headers ->> 'x-automacao-secret', '');

  select * into v_auto
  from posta_ai.automacoes
  where nome = coalesce(p_automacao, '') and ativo;

  -- coalesce em tudo: comparação com NULL não é false (bug de 29/jul/2026)
  if not found
     or v_segredo = ''
     or encode(extensions.digest(v_segredo, 'sha256'), 'hex') <> coalesce(v_auto.segredo_sha256, '') then
    raise exception 'nao autorizado' using errcode = '42501';
  end if;

  if coalesce(p_formato, '') <> all (v_auto.formatos) then
    raise exception 'formato % nao permitido para a automacao %', p_formato, v_auto.nome
      using errcode = '22023';
  end if;

  if coalesce(trim(p_chave), '') = '' or length(p_chave) > 120 then
    raise exception 'chave_externa obrigatoria (ate 120 caracteres)' using errcode = '22023';
  end if;

  if p_agendado_para is null
     or p_agendado_para < now() - interval '5 minutes'
     or p_agendado_para > now() + make_interval(days => v_auto.janela_dias) then
    raise exception 'agendado_para fora da janela (agora-5min .. agora+% dias): %', v_auto.janela_dias, p_agendado_para
      using errcode = '22023';
  end if;

  if jsonb_typeof(p_assets) is distinct from 'array'
     or jsonb_array_length(p_assets) < 1
     or jsonb_array_length(p_assets) > 10
     or (p_formato = 'story' and jsonb_array_length(p_assets) <> 1) then
    raise exception 'assets invalido (story = 1 item; demais = 1 a 10)' using errcode = '22023';
  end if;

  for v_item in select * from jsonb_array_elements(p_assets) loop
    if coalesce(v_item ->> 'tipo', '') not in ('imagem', 'video')
       or left(coalesce(v_item ->> 'url', ''), length(v_auto.url_base_midia)) <> v_auto.url_base_midia then
      raise exception 'asset recusado: tipo imagem/video e url dentro de %', v_auto.url_base_midia
        using errcode = '22023';
    end if;
  end loop;

  -- idempotente: a mesma chave devolve o post que já existe
  select id into v_post_id
  from posta_ai.posts
  where automacao_id = v_auto.id and chave_externa = p_chave;

  if v_post_id is not null then
    return jsonb_build_object('post_id', v_post_id, 'criado', false);
  end if;

  v_status := case when v_auto.molde_aprovado then 'agendado' else 'em_aprovacao' end;

  begin
    insert into posta_ai.posts
      (brand_id, titulo_interno, formato, status, agendado_para, automacao_id, chave_externa)
    values
      (v_auto.brand_id, coalesce(nullif(trim(p_titulo), ''), v_auto.nome || ' ' || p_chave),
       p_formato, v_status, p_agendado_para, v_auto.id, p_chave)
    returning id into v_post_id;
  exception when unique_violation then
    -- corrida entre duas execuções da mesma chave
    select id into v_post_id
    from posta_ai.posts
    where automacao_id = v_auto.id and chave_externa = p_chave;
    return jsonb_build_object('post_id', v_post_id, 'criado', false);
  end;

  for v_item in select * from jsonb_array_elements(p_assets) loop
    insert into posta_ai.post_assets (post_id, ordem, tipo, url)
    values (v_post_id, v_ordem, v_item ->> 'tipo', v_item ->> 'url');
    v_ordem := v_ordem + 1;
  end loop;

  insert into posta_ai.post_captions (post_id, versao, corpo, corpo_fb, autor)
  values (v_post_id, 1, coalesce(p_legenda, ''), p_legenda_fb, 'auto');

  insert into posta_ai.post_events (post_id, de_status, para_status, autor)
  values (v_post_id, null, v_status, 'automacao:' || v_auto.nome);

  return jsonb_build_object('post_id', v_post_id, 'criado', true, 'status', v_status);
end;
$function$;

-- ---------------------------------------------------------------------
-- 2. Upload: aceita o segredo global (como hoje) OU o de uma automação ativa da marca
-- ---------------------------------------------------------------------
create or replace function public.rpc_validar_upload(p_hash text, p_brand_id uuid)
 returns text
 language plpgsql
 security definer
 set search_path to 'public', 'vault', 'posta_ai'
as $function$
declare
  v_esperado text;
  v_hash text := lower(trim(coalesce(p_hash, '')));
begin
  select decrypted_secret into v_esperado
  from vault.decrypted_secrets
  where name = 'aprovi_upload_secret_sha256';

  -- coalesce obrigatorio: comparacao com NULL nao e false, e NULL
  if (v_esperado is null or lower(trim(v_esperado)) <> v_hash)
     and not exists (
       select 1 from posta_ai.automacoes a
       where a.brand_id = p_brand_id and a.ativo and a.segredo_sha256 = v_hash
     ) then
    return 'nao_autorizado';
  end if;

  if not exists (select 1 from posta_ai.brands where id = p_brand_id) then
    return 'marca_inexistente';
  end if;

  return 'ok';
end;
$function$;

-- ---------------------------------------------------------------------
-- 3. Aprovação do cliente agenda sozinha (só automação com agenda_ao_aprovar)
-- ---------------------------------------------------------------------
-- Data já vencida NÃO agenda: sairia na hora, de surpresa. Fica `aprovado` e o agente avisa.
create or replace function public.posta_ai_client_decide(p_token text, p_post_id uuid, p_decisao text, p_comentario text default null::text, p_legenda text default null::text)
 returns void
 language plpgsql
 security definer
 set search_path to 'public', 'posta_ai'
as $function$
declare v_brand uuid; v_post_brand uuid; v_old_status text;
begin
  v_brand := public.posta_ai_brand_from_token(p_token);
  if v_brand is null then raise exception 'invalid token'; end if;
  if p_decisao not in ('aprovado','ajuste_pedido') then raise exception 'invalid decision'; end if;

  select brand_id, status into v_post_brand, v_old_status from posta_ai.posts where id = p_post_id;
  if v_post_brand is null or v_post_brand <> v_brand then raise exception 'post not found for this brand'; end if;

  if p_legenda is not null and length(trim(p_legenda)) > 0 then
    insert into posta_ai.post_captions (post_id, versao, corpo, autor)
    values (p_post_id, coalesce((select max(versao) from posta_ai.post_captions where post_id = p_post_id),0)+1, p_legenda, 'aprovador');
  end if;

  if p_comentario is not null and length(trim(p_comentario)) > 0 then
    insert into posta_ai.post_comments (post_id, autor, texto) values (p_post_id, 'aprovador', p_comentario);
  end if;

  update posta_ai.posts set status = p_decisao, atualizado_em = now() where id = p_post_id;
  insert into posta_ai.post_events (post_id, de_status, para_status, autor) values (p_post_id, v_old_status, p_decisao, 'aprovador');

  if p_decisao = 'aprovado' then
    update posta_ai.posts p set status = 'agendado', atualizado_em = now()
    from posta_ai.automacoes a
    where p.id = p_post_id and a.id = p.automacao_id and a.ativo and a.agenda_ao_aprovar
      and p.agendado_para is not null and p.agendado_para > now();
    if found then
      insert into posta_ai.post_events (post_id, de_status, para_status, autor)
      values (p_post_id, 'aprovado', 'agendado', 'automacao:aprovado-pelo-cliente');
    end if;
  end if;
end;
$function$;

-- ---------------------------------------------------------------------
-- 4. Quem é a automação desta chamada (segredo no header x-automacao-secret)
-- ---------------------------------------------------------------------
-- Mesmo teste do criar_post. Fica em posta_ai (sem USAGE para anon/authenticated): só as
-- funções SECURITY DEFINER abaixo chegam nela.
create or replace function posta_ai.automacao_da_chamada(p_automacao text)
returns posta_ai.automacoes
language plpgsql stable security definer
set search_path to 'posta_ai', 'public', 'extensions'
as $function$
declare
  v_headers json;
  v_segredo text;
  v_auto posta_ai.automacoes%rowtype;
begin
  begin
    v_headers := nullif(current_setting('request.headers', true), '')::json;
  exception when others then
    v_headers := null;
  end;
  v_segredo := coalesce(v_headers ->> 'x-automacao-secret', '');

  select * into v_auto from posta_ai.automacoes
  where nome = coalesce(p_automacao, '') and ativo;

  -- coalesce em tudo: comparação com NULL não é false (bug de 29/jul/2026)
  if not found
     or v_segredo = ''
     or encode(extensions.digest(v_segredo, 'sha256'), 'hex') <> coalesce(v_auto.segredo_sha256, '') then
    raise exception 'nao autorizado' using errcode = '42501';
  end if;
  return v_auto;
end;
$function$;
revoke all on function posta_ai.automacao_da_chamada(text) from public, anon, authenticated;

-- ---------------------------------------------------------------------
-- 5. Estado: o agente lê o que o cliente decidiu (só os posts da própria automação)
-- ---------------------------------------------------------------------
create or replace function public.posta_ai_automacao_estado(p_automacao text)
returns jsonb
language plpgsql stable security definer
set search_path to 'posta_ai', 'public', 'extensions'
as $function$
declare v_auto posta_ai.automacoes%rowtype;
begin
  v_auto := posta_ai.automacao_da_chamada(p_automacao);
  return coalesce((
    select jsonb_agg(x order by x.agendado_para)
    from (
      select p.id as post_id, p.chave_externa as chave, p.titulo_interno as titulo, p.formato,
             p.status, p.agendado_para,
             (select c.corpo from posta_ai.post_captions c where c.post_id = p.id
              order by c.versao desc limit 1) as legenda,
             coalesce((select jsonb_agg(jsonb_build_object('texto', m.texto, 'em', m.criado_em) order by m.criado_em)
                       from posta_ai.post_comments m
                       where m.post_id = p.id and m.autor = 'aprovador'), '[]'::jsonb) as pedidos_do_cliente
      from posta_ai.posts p
      where p.automacao_id = v_auto.id and p.criado_em > now() - interval '120 days'
    ) x
  ), '[]'::jsonb);
end;
$function$;

-- ---------------------------------------------------------------------
-- 6. Atualizar: nova versão de um post que ainda não foi aprovado
-- ---------------------------------------------------------------------
-- Só em `em_aprovacao` ou `ajuste_pedido`. Volta para `em_aprovacao`: o cliente vê de novo.
-- Post aprovado, agendado ou publicado não se mexe por aqui.
create or replace function public.posta_ai_automacao_atualizar_post(
  p_automacao text,
  p_chave text,
  p_assets jsonb default null,
  p_legenda text default null,
  p_agendado_para timestamptz default null
)
returns jsonb
language plpgsql security definer
set search_path to 'posta_ai', 'public', 'extensions'
as $function$
declare
  v_auto posta_ai.automacoes%rowtype;
  v_post posta_ai.posts%rowtype;
  v_item jsonb;
  v_ordem int := 0;
begin
  v_auto := posta_ai.automacao_da_chamada(p_automacao);

  select * into v_post from posta_ai.posts
  where automacao_id = v_auto.id and chave_externa = coalesce(p_chave, '')
  for update;
  if not found then
    raise exception 'post nao encontrado para a chave %', p_chave using errcode = '22023';
  end if;
  if v_post.status not in ('em_aprovacao', 'ajuste_pedido') then
    raise exception 'post em % nao pode ser alterado', v_post.status using errcode = '22023';
  end if;

  if p_agendado_para is not null then
    if p_agendado_para < now() - interval '5 minutes'
       or p_agendado_para > now() + make_interval(days => v_auto.janela_dias) then
      raise exception 'agendado_para fora da janela (agora-5min .. agora+% dias): %', v_auto.janela_dias, p_agendado_para
        using errcode = '22023';
    end if;
  end if;

  if p_assets is not null then
    if jsonb_typeof(p_assets) is distinct from 'array'
       or jsonb_array_length(p_assets) < 1
       or jsonb_array_length(p_assets) > 10
       or (v_post.formato = 'story' and jsonb_array_length(p_assets) <> 1) then
      raise exception 'assets invalido (story = 1 item; demais = 1 a 10)' using errcode = '22023';
    end if;
    for v_item in select * from jsonb_array_elements(p_assets) loop
      if coalesce(v_item ->> 'tipo', '') not in ('imagem', 'video')
         or left(coalesce(v_item ->> 'url', ''), length(v_auto.url_base_midia)) <> v_auto.url_base_midia then
        raise exception 'asset recusado: tipo imagem/video e url dentro de %', v_auto.url_base_midia
          using errcode = '22023';
      end if;
    end loop;
    delete from posta_ai.post_assets where post_id = v_post.id;
    for v_item in select * from jsonb_array_elements(p_assets) loop
      insert into posta_ai.post_assets (post_id, ordem, tipo, url)
      values (v_post.id, v_ordem, v_item ->> 'tipo', v_item ->> 'url');
      v_ordem := v_ordem + 1;
    end loop;
  end if;

  if p_legenda is not null then
    insert into posta_ai.post_captions (post_id, versao, corpo, autor)
    values (v_post.id, coalesce((select max(versao) from posta_ai.post_captions where post_id = v_post.id), 0) + 1,
            p_legenda, 'auto');
  end if;

  update posta_ai.posts
  set status = 'em_aprovacao',
      agendado_para = coalesce(p_agendado_para, agendado_para),
      atualizado_em = now()
  where id = v_post.id;

  insert into posta_ai.post_events (post_id, de_status, para_status, autor)
  values (v_post.id, v_post.status, 'em_aprovacao', 'automacao:' || v_auto.nome);

  return jsonb_build_object('post_id', v_post.id, 'status', 'em_aprovacao');
end;
$function$;

-- Funções NOVAS: grants explícitos (CREATE FUNCTION concede EXECUTE a PUBLIC por padrão).
-- A autorização está dentro (segredo no header), como no criar_post.
revoke all on function public.posta_ai_automacao_estado(text) from public;
grant execute on function public.posta_ai_automacao_estado(text) to anon, authenticated, service_role;
revoke all on function public.posta_ai_automacao_atualizar_post(text, text, jsonb, text, timestamptz) from public;
grant execute on function public.posta_ai_automacao_atualizar_post(text, text, jsonb, text, timestamptz) to anon, authenticated, service_role;
