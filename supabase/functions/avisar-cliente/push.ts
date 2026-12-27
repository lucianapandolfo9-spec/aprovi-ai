// Web Push sem biblioteca: só WebCrypto, que existe igual no Deno, no navegador e no Node.
// RFC 8291 (cifra da mensagem, aes128gcm) e RFC 8292 (VAPID, a assinatura do remetente).
// Conferido contra o exemplo oficial da RFC 8291 em supabase/verificacao/19_push.test.mjs.

export type Aparelho = { id: string; endpoint: string; p256dh: string; auth: string };
export type Chave = { publica: string; privada: JsonWebKey };

const txt = new TextEncoder();
const EC = { name: "ECDH", namedCurve: "P-256" };
const ES = { name: "ECDSA", namedCurve: "P-256" };

export function b64u(b: Uint8Array): string {
  return btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
export function deB64u(s: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
}
function junta(...ps: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const r = new Uint8Array(ps.reduce((n, p) => n + p.length, 0));
  let i = 0;
  for (const p of ps) { r.set(p, i); i += p.length; }
  return r;
}
async function hkdf(sal: Uint8Array<ArrayBuffer>, ikm: Uint8Array<ArrayBuffer>, info: Uint8Array<ArrayBuffer>, n: number) {
  const k = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: sal, info }, k, n * 8));
}

export async function gerarChave(): Promise<Chave> {
  const par = await crypto.subtle.generateKey(ES, true, ["sign", "verify"]) as CryptoKeyPair;
  return {
    publica: b64u(new Uint8Array(await crypto.subtle.exportKey("raw", par.publicKey))),
    privada: await crypto.subtle.exportKey("jwk", par.privateKey),
  };
}

// `fixo` só existe pro teste repetir o exemplo da RFC; em produção sal e par são novos a cada envio.
export async function cifrar(
  mensagem: string, ap: Pick<Aparelho, "p256dh" | "auth">,
  fixo?: { sal: Uint8Array<ArrayBuffer>; par: CryptoKeyPair },
): Promise<Uint8Array<ArrayBuffer>> {
  const uaPub = deB64u(ap.p256dh);
  const par = fixo?.par ?? await crypto.subtle.generateKey(EC, true, ["deriveBits"]) as CryptoKeyPair;
  const sal = fixo?.sal ?? crypto.getRandomValues(new Uint8Array(16));
  const asPub = new Uint8Array(await crypto.subtle.exportKey("raw", par.publicKey));
  const segredo = new Uint8Array(await crypto.subtle.deriveBits(
    { name: "ECDH", public: await crypto.subtle.importKey("raw", uaPub, EC, false, []) }, par.privateKey, 256));
  const ikm = await hkdf(deB64u(ap.auth), segredo, junta(txt.encode("WebPush: info\0"), uaPub, asPub), 32);
  const cek = await hkdf(sal, ikm, txt.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(sal, ikm, txt.encode("Content-Encoding: nonce\0"), 12);
  const k = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const corpo = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, k, junta(txt.encode(mensagem), new Uint8Array([2]))));
  // cabeçalho: sal (16) + tamanho do registro (4096) + tamanho da chave (65) + chave pública do envio
  return junta(sal, new Uint8Array([0, 0, 16, 0, asPub.length]), asPub, corpo);
}

// A Apple pede pra não trocar de assinatura mais de uma vez por hora: reusa por serviço enquanto a função vive.
const assinaturas = new Map<string, { valor: string; ate: number }>();

export async function assinar(endpoint: string, chave: Chave, contato: string): Promise<string> {
  const aud = new URL(endpoint).origin;
  const guardada = assinaturas.get(aud + chave.publica);
  if (guardada && guardada.ate > Date.now()) return guardada.valor;
  const parte = (o: unknown) => b64u(txt.encode(JSON.stringify(o)));
  const jwt = parte({ typ: "JWT", alg: "ES256" }) + "." +
    parte({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: contato });
  const k = await crypto.subtle.importKey("jwk", { ...chave.privada, key_ops: ["sign"] }, ES, false, ["sign"]);
  const ass = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, k, txt.encode(jwt)));
  const valor = `vapid t=${jwt}.${b64u(ass)}, k=${chave.publica}`;
  assinaturas.set(aud + chave.publica, { valor, ate: Date.now() + 6 * 3600_000 });
  return valor;
}

/** Manda uma notificação. Devolve o código HTTP do serviço (201 = aceito; 404/410 = aparelho não existe mais; 0 = sem rede). */
export async function mandar(ap: Aparelho, mensagem: string, chave: Chave, contato: string, topico: string): Promise<number> {
  try {
    const r = await fetch(ap.endpoint, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
      headers: {
        "Authorization": await assinar(ap.endpoint, chave, contato),
        "Content-Type": "application/octet-stream",
        "Content-Encoding": "aes128gcm",
        "TTL": "259200",        // celular desligado: o serviço guarda por 3 dias
        "Urgency": "high",
        "Topic": topico,        // aviso novo da mesma marca substitui o que ainda não chegou
      },
      body: await cifrar(mensagem, ap),
    });
    await r.body?.cancel();
    return r.status;
  } catch (e) {
    console.error("aviso: envio falhou:", e instanceof Error ? e.message : e);
    return 0;
  }
}
