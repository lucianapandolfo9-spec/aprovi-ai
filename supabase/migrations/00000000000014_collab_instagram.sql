-- 14 · Collab no Instagram (02/12/2026)
-- Até 3 contas convidadas por post de feed/reel/carrossel (limite da Meta; story não aceita).
-- Lista final = padrão da marca + as do post, sem repetir, na ordem, cortada em 3.

alter table posta_ai.brands
  add column if not exists colaboradores_padrao text[] not null default '{}'
  check (cardinality(colaboradores_padrao) <= 3);

alter table posta_ai.posts
  add column if not exists colaboradores text[] not null default '{}'
  check (cardinality(colaboradores) <= 3);

create or replace function public.rpc_colaboradores_post(p_post_id uuid)
returns text[]
language sql
stable
security definer
set search_path = posta_ai, public
as $$
  select coalesce((array_agg(u order by min_ord))[1:3], '{}')
  from (
    select lower(ltrim(trim(u), '@')) u, min(ord) min_ord
    from posta_ai.posts p
    join posta_ai.brands b on b.id = p.brand_id
    cross join lateral unnest(b.colaboradores_padrao || p.colaboradores) with ordinality as x(u, ord)
    where p.id = p_post_id and trim(u) <> ''
    group by 1
  ) s;
$$;

revoke all on function public.rpc_colaboradores_post(uuid) from public, anon, authenticated;
grant execute on function public.rpc_colaboradores_post(uuid) to service_role;
