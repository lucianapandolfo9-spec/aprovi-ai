-- 17 · Arquivar cliente + collab no painel (17/12/2026)
--
-- Depende da 14 (colunas brands.colaboradores_padrao e posts.colaboradores, já no banco desde 02/12).
-- Só ADICIONA: uma coluna nova (brands.arquivada_em) e funções novas. Não muda nenhuma função
-- que já existe, nem a fila de publicação.
--
-- 1) Arquivar cliente: esconde a marca do painel (visão geral, calendário, lista). Reversível.
--    NÃO para a fila: post já agendado de marca arquivada continua saindo (a tela avisa antes).
--    O link do cliente continua abrindo. Excluir de verdade segue em posta_ai_admin_delete_brand.
--    posta_ai_admin_list_brands devolve b.* e passa a trazer arquivada_em sem precisar mudar.
--
-- 2) Collab no painel: antes só dava pelo banco. Agora a equipe edita o collab do post e o
--    padrão do cliente, e o cliente vê no link dele com quem o post sai em collab.
--    Regra igual à da 14 (rpc_colaboradores_post): padrão da marca + as do post, sem repetir,
--    cortada em 3. Story não leva collab (a Meta não aceita).

alter table posta_ai.brands add column if not exists arquivada_em timestamptz;

-- ---------- arquivar ----------
create or replace function public.posta_ai_admin_arquivar_brand(p_brand_id uuid, p_arquivar boolean)
returns void language plpgsql security definer set search_path to ''
as $$
begin
  if not public.posta_ai_is_admin() then raise exception 'forbidden'; end if;
  update posta_ai.brands
     set arquivada_em = case when p_arquivar then coalesce(arquivada_em, now()) else null end
   where id = p_brand_id;
  if not found then raise exception 'marca nao encontrada'; end if;
end $$;

-- ---------- collab: normalizar e validar ----------
-- tira @ e espaço, passa pra minúscula, tira repetida; recusa @ inválida e mais de 3
create or replace function posta_ai.normalizar_colaboradores(p_lista text[])
returns text[] language plpgsql immutable set search_path to ''
as $$
declare v text[];
begin
  select coalesce(array_agg(u order by ord), '{}') into v
    from (
      select lower(ltrim(btrim(x), '@')) u, min(o) ord
        from unnest(coalesce(p_lista, '{}')) with ordinality t(x, o)
       where btrim(coalesce(x, '')) not in ('', '@')
       group by 1
    ) s;
  if exists (select 1 from unnest(v) u where u !~ '^[a-z0-9._]{1,30}$') then
    raise exception 'conta invalida no collab (use so letras, numeros, ponto e _)';
  end if;
  if cardinality(v) > 3 then raise exception 'o Instagram aceita ate 3 contas no collab'; end if;
  return v;
end $$;

create or replace function public.posta_ai_admin_set_colaboradores_post(p_post_id uuid, p_colaboradores text[])
returns text[] language plpgsql security definer set search_path to ''
as $$
declare v text[]; v_handle text;
begin
  if not public.posta_ai_is_admin() then raise exception 'forbidden'; end if;
  select lower(ltrim(coalesce(b.handle, ''), '@')) into v_handle
    from posta_ai.posts p join posta_ai.brands b on b.id = p.brand_id
   where p.id = p_post_id;
  if not found then raise exception 'post nao encontrado'; end if;
  v := posta_ai.normalizar_colaboradores(p_colaboradores);
  v := array_remove(v, nullif(v_handle, ''));  -- a própria conta não se convida
  update posta_ai.posts set colaboradores = v where id = p_post_id;
  return v;
end $$;

create or replace function public.posta_ai_admin_set_colaboradores_padrao(p_brand_id uuid, p_colaboradores text[])
returns text[] language plpgsql security definer set search_path to ''
as $$
declare v text[]; v_handle text;
begin
  if not public.posta_ai_is_admin() then raise exception 'forbidden'; end if;
  select lower(ltrim(coalesce(handle, ''), '@')) into v_handle from posta_ai.brands where id = p_brand_id;
  if not found then raise exception 'marca nao encontrada'; end if;
  v := posta_ai.normalizar_colaboradores(p_colaboradores);
  v := array_remove(v, nullif(v_handle, ''));
  update posta_ai.brands set colaboradores_padrao = v where id = p_brand_id;
  return v;
end $$;

-- detalhe de um post: o que é dele, o padrão do cliente e a lista final que vai pra Meta
create or replace function public.posta_ai_admin_colaboradores_post(p_post_id uuid)
returns jsonb language plpgsql stable security definer set search_path to ''
as $$
declare r jsonb;
begin
  if not public.posta_ai_is_admin() then raise exception 'forbidden'; end if;
  select jsonb_build_object(
           'proprios', to_jsonb(p.colaboradores),
           'padrao',   to_jsonb(b.colaboradores_padrao),
           'final',    to_jsonb(case when p.formato = 'story' then '{}'::text[]
                                     else public.rpc_colaboradores_post(p.id) end))
    into r
    from posta_ai.posts p join posta_ai.brands b on b.id = p.brand_id
   where p.id = p_post_id;
  if r is null then raise exception 'post nao encontrado'; end if;
  return r;
end $$;

-- lista de uma marca, pro card do kanban e a visão geral (só posts com collab)
create or replace function public.posta_ai_admin_colaboradores_posts(p_brand_id uuid)
returns table (post_id uuid, proprios text[], final text[])
language sql stable security definer set search_path to ''
as $$
  select p.id, p.colaboradores, public.rpc_colaboradores_post(p.id)
    from posta_ai.posts p join posta_ai.brands b on b.id = p.brand_id
   where p.brand_id = p_brand_id and public.posta_ai_is_admin()
     and p.formato <> 'story'
     and cardinality(b.colaboradores_padrao || p.colaboradores) > 0;
$$;

-- link do cliente: só leitura, só os posts da marca do token
create or replace function public.posta_ai_client_colaboradores(p_token text)
returns table (post_id uuid, colaboradores text[])
language plpgsql stable security definer set search_path to ''
as $$
declare v_brand uuid;
begin
  v_brand := public.posta_ai_brand_from_token(p_token);
  if v_brand is null then raise exception 'invalid token'; end if;
  return query
    select p.id, public.rpc_colaboradores_post(p.id)
      from posta_ai.posts p join posta_ai.brands b on b.id = p.brand_id
     where p.brand_id = v_brand and p.status <> 'rascunho' and p.formato <> 'story'
       and cardinality(b.colaboradores_padrao || p.colaboradores) > 0;
end $$;

-- ---------- permissões ----------
revoke all on function public.posta_ai_admin_arquivar_brand(uuid, boolean) from public, anon;
revoke all on function public.posta_ai_admin_set_colaboradores_post(uuid, text[]) from public, anon;
revoke all on function public.posta_ai_admin_set_colaboradores_padrao(uuid, text[]) from public, anon;
revoke all on function public.posta_ai_admin_colaboradores_post(uuid) from public, anon;
revoke all on function public.posta_ai_admin_colaboradores_posts(uuid) from public, anon;
revoke all on function posta_ai.normalizar_colaboradores(text[]) from public, anon, authenticated;
grant execute on function public.posta_ai_admin_arquivar_brand(uuid, boolean) to authenticated;
grant execute on function public.posta_ai_admin_set_colaboradores_post(uuid, text[]) to authenticated;
grant execute on function public.posta_ai_admin_set_colaboradores_padrao(uuid, text[]) to authenticated;
grant execute on function public.posta_ai_admin_colaboradores_post(uuid) to authenticated;
grant execute on function public.posta_ai_admin_colaboradores_posts(uuid) to authenticated;

revoke all on function public.posta_ai_client_colaboradores(text) from public;
grant execute on function public.posta_ai_client_colaboradores(text) to anon, authenticated;

notify pgrst, 'reload schema';
