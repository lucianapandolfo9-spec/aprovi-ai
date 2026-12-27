// Teste do service worker (sw.js): mostrar a notificação e o que o toque abre.
// Rodar: node supabase/verificacao/19_sw.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
const O = 'https://luhpanda.online', codigo = readFileSync(new URL('../../sw.js', import.meta.url), 'utf8');

function montar(janelas = []){
  const ev = {}, log = { mostradas: [], abertas: [], cache: [] };
  const self = { location: { origin: O }, addEventListener: (n, f) => { ev[n] = f; }, skipWaiting(){},
    registration: { scope: O + '/', showNotification: async (t, o) => { log.mostradas.push({ t, ...o }); } },
    clients: { claim(){}, matchAll: async () => janelas, openWindow: async u => { log.abertas.push(u); } } };
  vm.runInNewContext(codigo, { self, URL, console, fetch: async () => ({ ok: true, type: 'basic', clone(){ return this; } }),
    caches: { open: async () => ({ put: (k) => log.cache.push(k), match: async () => null, add: async () => {} }), keys: async () => [] } });
  const dispara = async (n, e) => { let p; ev[n]({ waitUntil: x => { p = x; }, respondWith: x => { p = x; }, ...e }); await p; };
  return { log, dispara };
}
const janela = (url, foco = true) => ({ url, msgs: [], focada: false, postMessage(m){ this.msgs.push(m); }, async focus(){ if(!foco) throw new Error('não deixou'); this.focada = true; } });
const clique = url => ({ notification: { close(){}, data: { url } } });

let s = montar();
await s.dispara('push', { data: { json: () => ({ web_push: 8030, notification: { title: '3 conteúdos novos pra aprovar', body: 'Pandoka: toque', tag: 'aprovar-a', navigate: O + '/cliente.html?m=a' } }) } });
assert.equal(s.log.mostradas[0].t, '3 conteúdos novos pra aprovar'); assert.equal(s.log.mostradas[0].data.url, O + '/cliente.html?m=a');
await s.dispara('push', { data: null }); await s.dispara('push', { data: { json(){ throw new Error('lixo'); } } });
assert.equal(s.log.mostradas.length, 3);
console.log('ok - todo push mostra notificação, até o quebrado (regra da Apple)');

await s.dispara('notificationclick', clique(O + '/cliente.html?m=a'));
await s.dispara('notificationclick', clique('https://golpe.com/cliente.html'));
await s.dispara('notificationclick', clique(O + '/index.html'));
await s.dispara('notificationclick', clique(''));
assert.deepEqual(s.log.abertas, [O + '/cliente.html?m=a', O + '/cliente.html', O + '/cliente.html', O + '/cliente.html']);
console.log('ok - app fechado: abre a tela do cliente, nunca outro site');

const agencia = janela(O + '/cliente.html?t=x&agencia=1'), painel = janela(O + '/index.html'), app = janela(O + '/cliente.html?t=x');
s = montar([painel, agencia, app]); await s.dispara('notificationclick', clique(O + '/cliente.html?m=a'));
assert.equal(app.msgs[0].tipo + app.msgs[0].marca, 'avisoa'); assert.ok(app.focada && !agencia.msgs.length && !painel.msgs.length && !s.log.abertas.length);
s = montar([janela(O + '/cliente.html', false)]); await s.dispara('notificationclick', clique(O + '/cliente.html?m=a'));
assert.equal(s.log.abertas.length, 1);
console.log('ok - app aberto: traz pra frente; se o sistema não deixar, abre de novo');

s = montar(); await s.dispara('fetch', { request: { method: 'GET', url: O + '/cliente.html?t=SEGREDO', headers: { has: () => false }, mode: 'navigate' } });
assert.deepEqual(s.log.cache, [O + '/cliente.html']);
console.log('ok - token continua fora do cache');
