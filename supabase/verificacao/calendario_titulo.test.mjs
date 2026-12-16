// node supabase/verificacao/calendario_titulo.test.mjs
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
const html = readFileSync(new URL('../../cliente.html', import.meta.url), 'utf8');
const fonte = html.match(/function tituloCliente\(t\)\{[\s\S]*?\n\}/)[0];
const tituloCliente = new Function(`${fonte}; return tituloCliente;`)();
for (const [de, para] of [
  ['14/12 Carrossel · 5 jeitos de pedir engajamento (explicativo)', '5 jeitos de pedir engajamento (explicativo)'],
  ['15/12 Reel · 3 erros da casa de show (Lote 1)', '3 erros da casa de show'],
  ['Dez26 · Card 26/12 · Luva de goleiro R$ 90', 'Luva de goleiro R$ 90'],
  ['Lote 4 · Feed 09 · Isso ou aquilo? — Story (auto)', 'Isso ou aquilo?'],
  ['Story vivo 17/01 · Hoje é a despedida', 'Hoje é a despedida'],
  ['Rotina esgotadas · 17/01', 'Rotina esgotadas'],
  ['Reel — 98 FM: a Mari apresenta a peça', '98 FM: a Mari apresenta a peça'],
  ['Feed · Reel Massagem pé na areia (16/12)', 'Massagem pé na areia'],
  ['Feed · Agenda da semana 18 a 24/01', 'Agenda da semana 18 a 24/01'],
  ['Story 29/12 14h — del-06-fome', 'Fome'],
  ['✋ POSTAR À MÃO sex 18/12 11h · Caixinha: quem você levaria?', 'Caixinha: quem você levaria?'],
  ['Cantores · DJ Cris 24/01', 'Cantores · DJ Cris 24/01'],
  ['Seu Antônio — ep. 4 Aí não, moço', 'Seu Antônio · ep. 4 Aí não, moço'],
  ['S7 C2 (28/10 15:00)', 'S7 C2'],
  ['Story 29/12 14h', ''], [null, ''],
]) assert.equal(tituloCliente(de), para, String(de));
console.log('ok');
