// Cliente server-side mínimo da Stripe (cartão). Sem SDK: REST com form-encoding.
// A chave secreta só existe no backend. O browser recebe só o client_secret do PaymentIntent.
// Docs: https://docs.stripe.com/api/payment_intents  ·  https://docs.stripe.com/webhooks#verify-manually

import crypto from 'node:crypto';

export const STRIPE_BASE = 'https://api.stripe.com/v1';

export class StripeError extends Error {
  /** @param {string} message @param {{ http?: number, code?: string, tipo?: string, incerto?: boolean }} [info] */
  constructor(message, info = {}) {
    super(message);
    this.name = 'StripeError';
    this.http = info.http;
    this.code = info.code;
    this.tipo = info.tipo;
    this.incerto = !!info.incerto; // rede/timeout/5xx: repetir com a MESMA Idempotency-Key
  }
}

/** {a:{b:1}, c:[x]} → a[b]=1&c[0]=x (formato que a API da Stripe espera) */
export function formEncode(obj, prefixo = '', out = new URLSearchParams()) {
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    const chave = prefixo ? `${prefixo}[${k}]` : k;
    if (typeof v === 'object') formEncode(Array.isArray(v) ? Object.fromEntries(v.map((x, i) => [i, x])) : v, chave, out);
    else out.append(chave, String(v));
  }
  return out;
}

/** @param {{ secretKey: string, fetch?: typeof fetch, baseUrl?: string, timeoutMs?: number }} cfg */
export function criarStripe(cfg) {
  const fazerFetch = cfg.fetch || globalThis.fetch;
  const base = (cfg.baseUrl || STRIPE_BASE).replace(/\/$/, '');
  const timeoutMs = cfg.timeoutMs || 20000;

  async function pedido(method, caminho, { body, idempotencyKey } = {}) {
    if (!cfg.secretKey) throw new StripeError('Chave Stripe em falta', { code: 'STRIPE_SEM_CHAVE' });
    const headers = { Authorization: 'Bearer ' + cfg.secretKey, 'Stripe-Version': '2024-06-20' };
    if (body) headers['Content-Type'] = 'application/x-www-form-urlencoded';
    if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
    let r;
    try {
      r = await fazerFetch(base + caminho, { method, headers, body: body ? formEncode(body).toString() : undefined, signal: AbortSignal.timeout(timeoutMs) });
    } catch (e) {
      const timeout = e?.name === 'TimeoutError' || e?.name === 'AbortError';
      throw new StripeError(timeout ? 'Tempo esgotado a contactar a Stripe' : 'Sem ligação à Stripe', { code: timeout ? 'TIMEOUT' : 'REDE', incerto: true });
    }
    const d = await r.json().catch(() => ({}));
    if (!r.ok) {
      const e = d.error || {};
      throw new StripeError(e.message || `Stripe respondeu ${r.status}`, { http: r.status, code: e.code || e.decline_code, tipo: e.type, incerto: r.status >= 500 || r.status === 429 });
    }
    return d;
  }

  return {
    criarPaymentIntent: (dados, idempotencyKey) => pedido('POST', '/payment_intents', { body: dados, idempotencyKey }),
    paymentIntent: id => pedido('GET', '/payment_intents/' + encodeURIComponent(id)),
    /** só para o diagnóstico do /admin: confirma que a chave funciona.
     *  Usa Payment Intents (a única permissão que uma chave restrita rk_ precisa ter: Escrever). */
    conta: () => pedido('GET', '/payment_intents?limit=1'),
  };
}

/**
 * Valida o cabeçalho Stripe-Signature: "t=<ts>,v1=<hmac>[,v1=…]".
 * v1 = HMAC-SHA256 (hex) de `${t}.${corpo bruto}` com o signing secret do endpoint (whsec_…). Tolerância 300 s.
 */
export function validarWebhookStripe({ rawBody, header, secret, agoraMs = Date.now(), toleranciaS = 300 }) {
  if (!secret) return { ok: false, motivo: 'sem_secret' };
  const partes = String(header || '').split(',').map(p => p.trim().split('='));
  const t = partes.find(([k]) => k === 't')?.[1];
  const assinaturas = partes.filter(([k]) => k === 'v1').map(([, v]) => v);
  if (!t || !assinaturas.length) return { ok: false, motivo: 'sem_cabecalhos' };
  if (!/^\d+$/.test(t) || Math.abs(agoraMs / 1000 - Number(t)) > toleranciaS) return { ok: false, motivo: 'fora_do_prazo' };
  const esperado = crypto.createHmac('sha256', secret).update(t + '.').update(rawBody).digest('hex');
  const ok = assinaturas.some(v => v.length === esperado.length && crypto.timingSafeEqual(Buffer.from(v), Buffer.from(esperado)));
  return ok ? { ok: true } : { ok: false, motivo: 'assinatura' };
}

/** Estado do PaymentIntent → estado que a página entende. */
export function mapearEstadoStripe(s) {
  switch (String(s || '')) {
    case 'succeeded': return 'approved';
    case 'canceled': return 'expired';
    // requires_payment_method depois de uma tentativa = recusado; o cliente pode tentar de novo no mesmo formulário
    default: return 'pending'; // processing, requires_action, requires_confirmation, requires_capture
  }
}
