// Teste da cifra e da assinatura da notificação (push.ts). Não chama serviço nenhum de verdade.
// Rodar: node supabase/verificacao/19_push.test.mjs   (Node 22.18+, que lê .ts direto)
//    ou: deno run -A supabase/verificacao/19_push.test.mjs
import assert from 'node:assert/strict';
import { cifrar, assinar, gerarChave, mandar, b64u, deB64u } from '../functions/avisar-cliente/push.ts';

// Celular de exemplo da RFC 8291 (valores públicos, impressos na norma; não é aparelho nem segredo de ninguém).
// Em lista, e não `auth: '...'`, porque o gitleaks confunde esse formato com chave de verdade.
const [p256dh, auth] = [
  'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
  'BTBZMqHH6r4Tts7J_aSIgg',
];

// 1) exemplo oficial da RFC 8291 (seção 5 e apêndice A): mesma entrada, mesmos bytes na saída
const asPub = 'BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8';
const jwkPar = { kty:'EC', crv:'P-256', x: b64u(deB64u(asPub).slice(1, 33)), y: b64u(deB64u(asPub).slice(33)) };
const EC = { name:'ECDH', namedCurve:'P-256' };
const par = {
  publicKey: await crypto.subtle.importKey('jwk', jwkPar, EC, true, []),
  privateKey: await crypto.subtle.importKey('jwk', { ...jwkPar, d:'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw' }, EC, true, ['deriveBits']),
};
const cifrado = await cifrar('When I grow up, I want to be a watermelon', { p256dh, auth }, { sal: deB64u('DGv6ra1nlYgDCS1FRnbzlw'), par });
assert.equal(b64u(cifrado), 'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN');
console.log('ok - cifra igual ao exemplo oficial da RFC 8291');

// 2) assinatura (VAPID): dá pra verificar com a chave pública, e o destino é o serviço certo
const chave = await gerarChave();
assert.match(chave.publica, /^[A-Za-z0-9_-]{87}$/);
const cab = await assinar('https://web.push.apple.com/abc', chave, 'https://luhpanda.online');
const [, jwt, k] = /^vapid t=([^,]+), k=(.+)$/.exec(cab);
assert.equal(k, chave.publica);
const [h, c, s] = jwt.split('.');
const pub = await crypto.subtle.importKey('raw', deB64u(k), { name:'ECDSA', namedCurve:'P-256' }, false, ['verify']);
assert.ok(await crypto.subtle.verify({ name:'ECDSA', hash:'SHA-256' }, pub, deB64u(s), new TextEncoder().encode(h + '.' + c)));
const corpo = JSON.parse(Buffer.from(c, 'base64url'));
assert.equal(corpo.aud, 'https://web.push.apple.com');
assert.ok(corpo.exp - Date.now() / 1000 < 24 * 3600, 'a Apple recusa validade acima de 24h');
assert.equal(await assinar('https://web.push.apple.com/outro', chave, 'x'), cab, 'mesma assinatura reusada no mesmo serviço');
console.log('ok - assinatura confere e é reusada por serviço');

// 3) envio: cabeçalhos obrigatórios da Apple e códigos devolvidos
const original = globalThis.fetch;
let pedido;
globalThis.fetch = async (url, o) => { pedido = { url, ...o }; return new Response(null, { status: 201 }); };
const ap = { id:'1', endpoint:'https://web.push.apple.com/abc', p256dh, auth };
assert.equal(await mandar(ap, '{}', chave, 'https://luhpanda.online', 'a'.repeat(32)), 201);
assert.equal(pedido.headers['Content-Encoding'], 'aes128gcm');
assert.ok(Number(pedido.headers.TTL) > 0 && pedido.headers.Topic.length <= 32 && pedido.headers.Urgency === 'high');
globalThis.fetch = async () => new Response('x', { status: 410 });
assert.equal(await mandar(ap, '{}', chave, 'x', 't'), 410);
globalThis.fetch = async () => { throw new Error('sem rede'); };
assert.equal(await mandar(ap, '{}', chave, 'x', 't'), 0);
globalThis.fetch = original;
console.log('ok - envio com os cabeçalhos certos, 410 e queda de rede tratados');
