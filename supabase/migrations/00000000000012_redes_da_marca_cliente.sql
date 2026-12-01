-- aprovi.ai — migration 12 (01/12/2026): todas as redes da marca no link da cliente.
--
-- Por quê: no "Onde vai sair" a cliente via só as redes que aceitam aquele formato
-- (carrossel → Instagram e Facebook). Parecia que o TikTok tinha sumido. Agora a tela
-- mostra todas as redes conectadas da marca e explica por que uma não está disponível
-- naquele formato (ex.: TikTok e YouTube só publicam vídeo hoje).
--
-- Só ADICIONA uma função de leitura. Devolve apenas nomes de rede, nada de token/id.
-- Usa canais_da_marca(..., 'reel') porque reel é o formato que aceita todas as redes.

create or replace function public.posta_ai_client_redes_marca(p_token text)
returns text[]
language plpgsql
stable
security definer
set search_path to 'public', 'posta_ai'
as $function$
declare v_brand uuid;
begin
  v_brand := public.posta_ai_brand_from_token(p_token);
  if v_brand is null then raise exception 'invalid token'; end if;
  return posta_ai.canais_da_marca(v_brand, 'reel');
end;
$function$;

revoke all on function public.posta_ai_client_redes_marca(text) from public;
grant execute on function public.posta_ai_client_redes_marca(text) to anon, authenticated;
