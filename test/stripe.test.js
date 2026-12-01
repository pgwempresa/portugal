// Testes unitários do cliente Stripe (sem rede).
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { criarStripe, validarWebhookStripe, mapearEstadoStripe, formEncode } from '../stripe.js';

const resp = (s, o) => new Response(JSON.stringify(o), { status: s, headers: { 'content-type': 'application/json' } });

test('Stripe: form-encoding com objetos e listas; Bearer + Idempotency-Key', async () => {
  assert.equal(formEncode({ a: 1, b: { c: 'x' }, d: ['card'], e: undefined }).toString(), 'a=1&b%5Bc%5D=x&d%5B0%5D=card');
  let visto;
  const s = criarStripe({ secretKey: 'sk_test_1', fetch: async (u, o) => { visto = o; return resp(402, { error: { message: 'declined', code: 'card_declined', type: 'card_error' } }); } });
  await assert.rejects(s.criarPaymentIntent({ amount: 100 }, 'idem-1'), e => e.code === 'card_declined' && !e.incerto);
  assert.equal(visto.headers.Authorization, 'Bearer sk_test_1'); assert.equal(visto.headers['Idempotency-Key'], 'idem-1');
});

test('Stripe: assinatura do webhook (t + v1), prazo de 5 min', () => {
  const raw = '{"id":"evt_1"}', t = Math.floor(Date.now() / 1000);
  const v1 = crypto.createHmac('sha256', 'whsec_x').update(`${t}.${raw}`).digest('hex');
  assert.deepEqual(validarWebhookStripe({ rawBody: raw, header: `t=${t},v1=${v1}`, secret: 'whsec_x' }), { ok: true });
  assert.equal(validarWebhookStripe({ rawBody: raw, header: `t=${t},v1=${'0'.repeat(64)}`, secret: 'whsec_x' }).motivo, 'assinatura');
  assert.equal(validarWebhookStripe({ rawBody: raw, header: `t=${t - 600},v1=${v1}`, secret: 'whsec_x' }).motivo, 'fora_do_prazo');
  assert.equal(mapearEstadoStripe('succeeded'), 'approved');
  assert.equal(mapearEstadoStripe('requires_payment_method'), 'pending');
});
