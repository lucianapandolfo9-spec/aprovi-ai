-- 15 · Selo "Informações de IA" no Instagram (09/12/2026)
-- JÁ APLICADA em produção em 09/12/2026 (histórico: 20261209184014 selo_ia). Só faltava neste repo.
-- Texto igual ao aplicado. Reaplicar não muda nada.
-- Por post (posts.feito_com_ia) vence o padrão da marca (brands.selo_ia_padrao).

alter table posta_ai.brands
  add column if not exists selo_ia_padrao boolean not null default false;

alter table posta_ai.posts
  add column if not exists feito_com_ia boolean;

create or replace function public.rpc_feito_com_ia(p_post_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(p.feito_com_ia, b.selo_ia_padrao, false)
  from posta_ai.posts p
  join posta_ai.brands b on b.id = p.brand_id
  where p.id = p_post_id;
$$;

revoke all on function public.rpc_feito_com_ia(uuid) from public, anon, authenticated;
grant execute on function public.rpc_feito_com_ia(uuid) to service_role;
