-- aprovi.ai — migration 13 (02/12/2026): botão "Ver resultados" no link da cliente.
--
-- Por quê: a marca que tem dash de resultados (schema `dash`) ganha um botão no portal
-- de aprovação, pra cliente abrir a dash sem guardar outro link. Primeira: Radialista.
--
-- O link da dash leva um token secreto, então não fica em coluna: fica no cofre
-- (vault), com o nome `dash_link_<painel_id>`, gravado à mão fora do repo:
--   select vault.create_secret('<url com #t=...>', 'dash_link_<painel_id>');
-- Trocou o token da dash? Atualize o segredo com vault.update_secret.
--
-- Só ADICIONA uma função de leitura. Quem tem o token de aprovação da marca recebe
-- o link da dash dela (mesmo nível de confiança: os dois links vão pra mesma pessoa).
-- Marca sem dash, ou dash sem segredo no cofre: devolve null e o botão não aparece.

create or replace function public.posta_ai_client_link_resultados(p_token text)
returns text
language plpgsql
stable
security definer
set search_path to ''
as $function$
declare v_brand uuid; v_link text;
begin
  v_brand := public.posta_ai_brand_from_token(p_token);
  if v_brand is null then raise exception 'invalid token'; end if;
  select s.decrypted_secret into v_link
    from dash.paineis p
    join vault.decrypted_secrets s on s.name = 'dash_link_' || p.id
   where p.brand_id = v_brand and p.ativo
   order by p.criado_em desc
   limit 1;
  return v_link;
end;
$function$;

revoke all on function public.posta_ai_client_link_resultados(text) from public;
grant execute on function public.posta_ai_client_link_resultados(text) to anon, authenticated;
