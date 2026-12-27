-- 19 · Notificação no celular do cliente quando tem conteúdo pra aprovar (27/12/2026)
--
-- Pedido da Luciana: o próprio app avisa o cliente, sem ela precisar chamar no WhatsApp.
-- (A 18 está nos PRs #35 e #37. Esta não depende dela.)
--
-- Só ADICIONA: 2 tabelas, funções novas e 1 gatilho em posta_ai.posts. O gatilho engole o
-- próprio erro: aviso com problema nunca impede um post de mudar de status.
--
-- Caminho: post entra em `em_aprovacao` (pelo painel, pelo robô do Drive ou pela skill)
--   → gatilho põe na fila, só se a marca tiver aparelho ligado
--   → cron de 5 em 5 min (posta_ai.disparar_avisos) chama a Edge Function `avisar-cliente`
--   → ela reserva o que venceu, manda e devolve o resultado.
--
-- Regras do aviso (posta_ai.marcas_com_aviso):
--   · um aviso por marca, com a contagem: espera 5 min sem entrar nada novo (30 min no máximo),
--     então subir o mês inteiro vira 1 notificação e não 20;
--   · só das 8h às 21h no fuso da marca. O que entra de madrugada sai às 8h;
--   · se o cliente já decidiu, ou o post saiu de aprovação, ele sai da fila;
--   · marca arquivada não recebe.
--
-- Segurança: tabelas fechadas (RLS sem policy). O cliente só mexe no aparelho dele, pelo token.
-- O token NUNCA vai na notificação. A chave que assina os avisos nasce dentro da Edge Function,
-- fica só no Vault e nunca passa por tela, repo ou chat.

-- ---------- tabelas ----------
create table if not exists posta_ai.avisos_aparelhos (
  id              uuid primary key default gen_random_uuid(),
  brand_id        uuid not null references posta_ai.brands(id) on delete cascade,
  endpoint        text not null,
  p256dh          text not null,
  auth            text not null,
  sistema         text not null default 'outro' check (sistema in ('iphone', 'android', 'computador', 'outro')),
  criado_em       timestamptz not null default now(),
  ultimo_aviso_em timestamptz,
  ultimo_erro     text,
  unique (brand_id, endpoint)
);
alter table posta_ai.avisos_aparelhos enable row level security;
revoke all on posta_ai.avisos_aparelhos from anon, authenticated;

create table if not exists posta_ai.avisos_fila (
  post_id      uuid primary key references posta_ai.posts(id) on delete cascade,
  brand_id     uuid not null references posta_ai.brands(id) on delete cascade,
  criado_em    timestamptz not null default now(),
  reservado_em timestamptz,
  tentativas   int not null default 0
);
alter table posta_ai.avisos_fila enable row level security;
revoke all on posta_ai.avisos_fila from anon, authenticated;

-- ---------- gatilho: entrou em aprovação → fila; saiu → tira da fila ----------
create or replace function posta_ai.aviso_ao_mudar_status()
returns trigger language plpgsql security definer set search_path to ''
as $$
begin
  if new.status = 'em_aprovacao' then
    if exists (select 1 from posta_ai.avisos_aparelhos a where a.brand_id = new.brand_id) then
      insert into posta_ai.avisos_fila (post_id, brand_id) values (new.id, new.brand_id)
      on conflict (post_id) do update set criado_em = now(), reservado_em = null, tentativas = 0;
    end if;
  else
    delete from posta_ai.avisos_fila where post_id = new.id;
  end if;
  return null;
exception when others then
  raise warning 'aviso de aprovacao: %', sqlerrm;
  return null;
end $$;

drop trigger if exists aviso_post_novo on posta_ai.posts;
create trigger aviso_post_novo after insert on posta_ai.posts
  for each row when (new.status = 'em_aprovacao')
  execute function posta_ai.aviso_ao_mudar_status();
drop trigger if exists aviso_post_status on posta_ai.posts;
create trigger aviso_post_status after update of status on posta_ai.posts
  for each row when (old.status is distinct from new.status)
  execute function posta_ai.aviso_ao_mudar_status();

-- ---------- quem está na hora de avisar ----------
-- p_agora existe pra testar horário; em produção é sempre now().
create or replace function posta_ai.marcas_com_aviso(p_agora timestamptz default now())
returns table (brand_id uuid) language sql stable security definer set search_path to ''
as $$
  select f.brand_id
    from posta_ai.avisos_fila f
    join posta_ai.brands b on b.id = f.brand_id
   where b.arquivada_em is null
     and f.tentativas < 3
     and (f.reservado_em is null or f.reservado_em < p_agora - interval '10 minutes')
     and extract(hour from p_agora at time zone b.timezone) between 8 and 20
   group by f.brand_id
  having max(f.criado_em) <= p_agora - interval '5 minutes'
      or min(f.criado_em) <= p_agora - interval '30 minutes';
$$;

-- ---------- só a Edge Function (service_role) ----------
create or replace function public.rpc_avisos_reservar(p_agora timestamptz default now())
returns table (brand_id uuid, marca text, qtd int, aparelhos jsonb)
language plpgsql security definer set search_path to ''
as $$
#variable_conflict use_column
begin
  perform pg_advisory_xact_lock(hashtext('posta_ai.avisos'));  -- duas chamadas juntas não avisam em dobro
  -- desligou todos os aparelhos depois que o post entrou: não tem pra quem mandar
  delete from posta_ai.avisos_fila f
   where not exists (select 1 from posta_ai.avisos_aparelhos a where a.brand_id = f.brand_id);
  return query
    with reservados as (
      update posta_ai.avisos_fila f
         set reservado_em = p_agora, tentativas = f.tentativas + 1
       where f.brand_id in (select m.brand_id from posta_ai.marcas_com_aviso(p_agora) m)
         and f.tentativas < 3
      returning f.brand_id
    )
    select b.id, b.nome, count(*)::int,
           (select jsonb_agg(jsonb_build_object('id', a.id, 'endpoint', a.endpoint, 'p256dh', a.p256dh, 'auth', a.auth))
              from posta_ai.avisos_aparelhos a where a.brand_id = b.id)
      from reservados r join posta_ai.brands b on b.id = r.brand_id
     group by b.id, b.nome;
end $$;

-- p_resultados: [{"id": "<aparelho>", "codigo": 201}, ...]
-- 404/410 = o celular desligou ou desinstalou: apaga. Outro erro = fica pra tentar de novo.
create or replace function public.rpc_avisos_resultado(p_brand_id uuid, p_resultados jsonb)
returns void language plpgsql security definer set search_path to ''
as $$
declare r record; v_foi boolean := false; v_pendente boolean := false;
begin
  for r in select (x->>'id')::uuid as id, (x->>'codigo')::int as codigo from jsonb_array_elements(p_resultados) x loop
    if r.codigo between 200 and 299 then
      v_foi := true;
      update posta_ai.avisos_aparelhos set ultimo_aviso_em = now(), ultimo_erro = null where id = r.id;
    elsif r.codigo in (404, 410) then
      delete from posta_ai.avisos_aparelhos
       where endpoint = (select a.endpoint from posta_ai.avisos_aparelhos a where a.id = r.id);
    else
      v_pendente := true;
      update posta_ai.avisos_aparelhos set ultimo_erro = 'código ' || r.codigo where id = r.id;
    end if;
  end loop;
  -- chegou em alguém, ou não sobrou aparelho: acabou. Senão tenta de novo em 10 min, até 3 vezes.
  if v_foi or not v_pendente then
    delete from posta_ai.avisos_fila where brand_id = p_brand_id and reservado_em is not null;
  end if;
end $$;

-- chave que assina os avisos (VAPID). Nasce uma vez só; a segunda chamada devolve a que já existe.
create or replace function public.rpc_avisos_chave(p_nova jsonb default null)
returns jsonb language plpgsql security definer set search_path to ''
as $$
declare v text;
begin
  perform pg_advisory_xact_lock(hashtext('posta_ai.avisos_chave'));
  select decrypted_secret into v from vault.decrypted_secrets where name = 'aprovi_avisos_vapid';
  if v is null and p_nova is not null then
    if coalesce(p_nova->>'publica', '') = '' or p_nova->'privada' is null then raise exception 'chave invalida'; end if;
    perform vault.create_secret(p_nova::text, 'aprovi_avisos_vapid', 'aprovi.ai: chave das notificacoes. Trocar obriga todo cliente a ligar de novo.');
    v := p_nova::text;
  end if;
  return v::jsonb;
end $$;

-- ---------- cliente (token) ----------
-- estado deste aparelho + a parte PÚBLICA da chave. chave null = ainda não ligado no servidor (a tela esconde o botão)
create or replace function public.posta_ai_client_aviso_estado(p_token text, p_endpoint text default null)
returns jsonb language plpgsql stable security definer set search_path to ''
as $$
declare v_brand uuid;
begin
  v_brand := public.posta_ai_brand_from_token(p_token);
  if v_brand is null then raise exception 'invalid token'; end if;
  return jsonb_build_object(
    'marca', v_brand,
    'chave', (select s.decrypted_secret::jsonb->>'publica' from vault.decrypted_secrets s where s.name = 'aprovi_avisos_vapid'),
    'ligado', exists (select 1 from posta_ai.avisos_aparelhos a where a.brand_id = v_brand and a.endpoint = p_endpoint));
end $$;

create or replace function public.posta_ai_client_aviso_ligar(p_token text, p_endpoint text, p_p256dh text, p_auth text, p_sistema text)
returns void language plpgsql security definer set search_path to ''
as $$
declare v_brand uuid;
begin
  v_brand := public.posta_ai_brand_from_token(p_token);
  if v_brand is null then raise exception 'invalid token'; end if;
  -- só serviços de notificação de verdade: sem isso, dava pra fazer o servidor chamar qualquer endereço
  if length(p_endpoint) > 1000 or p_endpoint !~ '^https://(fcm\.googleapis\.com|[a-z0-9.-]+\.push\.apple\.com|[a-z0-9.-]+\.push\.services\.mozilla\.com|[a-z0-9.-]+\.notify\.windows\.com)/' then
    raise exception 'endereco de notificacao invalido';
  end if;
  if p_p256dh !~ '^[A-Za-z0-9_-]{87}$' or p_auth !~ '^[A-Za-z0-9_-]{22}$' then raise exception 'chave do aparelho invalida'; end if;

  insert into posta_ai.avisos_aparelhos (brand_id, endpoint, p256dh, auth, sistema)
  values (v_brand, p_endpoint, p_p256dh, p_auth,
          case when p_sistema in ('iphone', 'android', 'computador') then p_sistema else 'outro' end)
  on conflict (brand_id, endpoint) do update
    set p256dh = excluded.p256dh, auth = excluded.auth, sistema = excluded.sistema;

  -- até 20 aparelhos por marca: passou disso, sai o mais antigo
  delete from posta_ai.avisos_aparelhos where id in (
    select a.id from posta_ai.avisos_aparelhos a where a.brand_id = v_brand and a.endpoint <> p_endpoint
     order by a.criado_em desc offset 19);
end $$;

create or replace function public.posta_ai_client_aviso_desligar(p_token text, p_endpoint text)
returns void language plpgsql security definer set search_path to ''
as $$
declare v_brand uuid;
begin
  v_brand := public.posta_ai_brand_from_token(p_token);
  if v_brand is null then raise exception 'invalid token'; end if;
  delete from posta_ai.avisos_aparelhos where brand_id = v_brand and endpoint = p_endpoint;
end $$;

-- ---------- painel: quem já ligou ----------
-- falhou = o aviso foi tentado 3 vezes e não chegou em ninguém: melhor avisar à mão
create or replace function public.posta_ai_admin_avisos()
returns table (brand_id uuid, iphone int, android int, outros int, ultimo_aviso_em timestamptz, falhou boolean)
language sql stable security definer set search_path to ''
as $$
  select b.id,
         (count(*) filter (where a.sistema = 'iphone'))::int,
         (count(*) filter (where a.sistema = 'android'))::int,
         (count(*) filter (where a.sistema in ('computador', 'outro')))::int,
         max(a.ultimo_aviso_em),
         exists (select 1 from posta_ai.avisos_fila f where f.brand_id = b.id and f.tentativas >= 3)
    from posta_ai.brands b left join posta_ai.avisos_aparelhos a on a.brand_id = b.id
   where public.posta_ai_is_admin()
   group by b.id;
$$;

-- ---------- cron ----------
-- Só chama a Edge Function quando tem o que mandar (ou quando a chave ainda não nasceu).
-- p_anon é a anon key, pública: só passa o portão do verify_jwt, igual ao publicador.
create or replace function posta_ai.disparar_avisos(p_url text, p_anon text)
returns void language plpgsql security definer set search_path to ''
as $$
begin
  if exists (select 1 from posta_ai.marcas_com_aviso())
     or not exists (select 1 from vault.secrets where name = 'aprovi_avisos_vapid') then
    perform net.http_post(url := p_url, body := '{}'::jsonb,
      headers := jsonb_build_object('Content-Type', 'application/json', 'Authorization', 'Bearer ' || p_anon));
  end if;
end $$;

-- ---------- permissões ----------
revoke all on function posta_ai.aviso_ao_mudar_status(), posta_ai.marcas_com_aviso(timestamptz),
  posta_ai.disparar_avisos(text, text) from public, anon, authenticated;
revoke all on function public.rpc_avisos_reservar(timestamptz), public.rpc_avisos_resultado(uuid, jsonb),
  public.rpc_avisos_chave(jsonb) from public, anon, authenticated;
grant execute on function public.rpc_avisos_reservar(timestamptz), public.rpc_avisos_resultado(uuid, jsonb),
  public.rpc_avisos_chave(jsonb) to service_role;
revoke all on function public.posta_ai_admin_avisos() from public, anon;
grant execute on function public.posta_ai_admin_avisos() to authenticated;
revoke all on function public.posta_ai_client_aviso_estado(text, text), public.posta_ai_client_aviso_ligar(text, text, text, text, text),
  public.posta_ai_client_aviso_desligar(text, text) from public;
grant execute on function public.posta_ai_client_aviso_estado(text, text), public.posta_ai_client_aviso_ligar(text, text, text, text, text),
  public.posta_ai_client_aviso_desligar(text, text) to anon, authenticated;

notify pgrst, 'reload schema';

-- ---------- LIGAR (só em produção, por último, depois da Edge Function no ar) ----------
-- Comentado de propósito, como na migration 02: réplica não pode notificar cliente de verdade.
-- select cron.schedule('avisar-cliente-job', '*/5 * * * *', $$
--   select posta_ai.disparar_avisos('https://<REF>.supabase.co/functions/v1/avisar-cliente', '<ANON_KEY>');
-- $$);
-- DESLIGAR: select cron.unschedule('avisar-cliente-job');
