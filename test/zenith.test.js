// Testes do cliente Zenith (sem rede: fetch injetado)
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { criarZenith, validarWebhook, mapearEstado, ZenithError, nextActionPublica } from '../zenith.js';

const resposta = (status, corpo) => new Response(JSON.stringify(corpo), { status, headers: { 'content-type': 'application/json' } });

test('envia as credenciais nos cabeçalhos (só no backend)', async () => {
  let visto;
  const z = criarZenith({ publicKey: 'pub', secretKey: 'sec', fetch: async (url, opt) => { visto = { url, opt }; return resposta(200, { checkout: { id: 'checkout_1' } }); } });
  const r = await z.checkout('checkout_1');
  assert.equal(r.checkout.id, 'checkout_1');
  assert.equal(visto.url, 'https://api.zenithworld.com.br/integrations/checkouts/checkout_1');
  assert.equal(visto.opt.headers['X-API-Key'], 'pub');
  assert.equal(visto.opt.headers['X-API-Secret'], 'sec');
});

test('catálogo consulta país, moeda e ambiente', async () => {
  let url;
  const z = criarZenith({ publicKey: 'p', secretKey: 's', fetch: async u => { url = u; return resposta(200, { items: [{ code: 'card' }] }); } });
  await z.metodos({ country: 'AR', currency: 'ARS', environment: 'production' });
  assert.match(url, /\/integrations\/payment-methods\?country=AR&currency=ARS&environment=production$/);
});

test('4xx vira ZenithError com código e não é incerto', async () => {
  const z = criarZenith({ publicKey: 'p', secretKey: 's', fetch: async () => resposta(400, { code: 'CUSTOMER_NAME_INVALID', message: 'nome' }) });
  await assert.rejects(z.criarCheckout({}, 'chave-123456'), e => e instanceof ZenithError && e.code === 'CUSTOMER_NAME_INVALID' && e.http === 400 && !e.incerto);
});

test('5xx e timeout são resultado incerto', async () => {
  const z5 = criarZenith({ publicKey: 'p', secretKey: 's', fetch: async () => resposta(503, {}) });
  await assert.rejects(z5.criarCheckout({}, 'chave-123456'), e => e.incerto && e.http === 503);
  const zt = criarZenith({ publicKey: 'p', secretKey: 's', timeoutMs: 30, fetch: (u, o) => new Promise((_, rej) => o.signal.addEventListener('abort', () => rej(o.signal.reason))) });
  await assert.rejects(zt.criarCheckout({}, 'chave-123456'), e => e.incerto && e.code === 'TIMEOUT');
});

test('sem credenciais não chama a rede', async () => {
  const z = criarZenith({ publicKey: '', secretKey: '', fetch: async () => { throw new Error('não devia chamar'); } });
  await assert.rejects(z.checkout('x'), e => e.code === 'ZENITH_SEM_CREDENCIAIS');
});

const assinar = (ts, corpo, secret) => crypto.createHmac('sha256', secret).update(ts + '.').update(corpo).digest('hex');

test('webhook: assinatura válida, inválida e fora do prazo', () => {
  const corpo = '{"id":"evt_1"}', secret = 'whsec_teste', agoraMs = 1_800_000_000_000, ts = String(agoraMs / 1000);
  const sig = assinar(ts, corpo, secret);
  assert.deepEqual(validarWebhook({ rawBody: corpo, timestamp: ts, signature: sig, secret, agoraMs }), { ok: true });
  assert.deepEqual(validarWebhook({ rawBody: corpo, timestamp: ts, signature: 'sha256=' + sig, secret, agoraMs }), { ok: true });
  assert.equal(validarWebhook({ rawBody: corpo + ' ', timestamp: ts, signature: sig, secret, agoraMs }).motivo, 'assinatura');
  assert.equal(validarWebhook({ rawBody: corpo, timestamp: ts, signature: sig, secret: 'outro', agoraMs }).motivo, 'assinatura');
  assert.equal(validarWebhook({ rawBody: corpo, timestamp: ts, signature: sig, secret, agoraMs: agoraMs + 301_000 }).motivo, 'fora_do_prazo');
  assert.equal(validarWebhook({ rawBody: corpo, timestamp: '', signature: sig, secret, agoraMs }).motivo, 'sem_cabecalhos');
  assert.equal(validarWebhook({ rawBody: corpo, timestamp: ts, signature: sig, secret: '', agoraMs }).motivo, 'sem_secret');
});

test('estados públicos da Zenith', () => {
  assert.equal(mapearEstado('succeeded'), 'approved');
  assert.equal(mapearEstado('authorized'), 'pending');
  assert.equal(mapearEstado('failed'), 'rejected');
  assert.equal(mapearEstado('canceled'), 'expired');
});

test('checkout: POST com Idempotency-Key; chave inválida nem chama a rede', async () => {
  let visto;
  const z = criarZenith({ publicKey: 'p', secretKey: 's', fetch: async (url, opt) => { visto = { url, opt }; return resposta(200, { checkout: { id: 'checkout_1' } }); } });
  await z.criarCheckout({ referenceId: 'r1', amount: 100 }, 'b6f1c7a2-0000-4000-8000-000000000001');
  assert.equal(visto.url, 'https://api.zenithworld.com.br/integrations/checkouts');
  assert.equal(visto.opt.method, 'POST');
  assert.equal(visto.opt.headers['Idempotency-Key'], 'b6f1c7a2-0000-4000-8000-000000000001');
  assert.deepEqual(JSON.parse(visto.opt.body), { referenceId: 'r1', amount: 100 });
  visto = null;
  await assert.rejects(z.criarCheckout({}, 'curta'), e => e.code === 'IDEMPOTENCY_KEY_INVALID');
  assert.equal(visto, null);
});

test('429 é incerto (repetir com a mesma chave)', async () => {
  const z = criarZenith({ publicKey: 'p', secretKey: 's', fetch: async () => resposta(429, { code: 'API_RATE_LIMIT_EXCEEDED' }) });
  await assert.rejects(z.criarCheckout({}, 'chave-123456'), e => e.incerto && e.code === 'API_RATE_LIMIT_EXCEEDED');
});

test('refresh e confirm-transfer usam as rotas do checkout', async () => {
  const urls = [];
  const z = criarZenith({ publicKey: 'p', secretKey: 's', fetch: async (url, opt) => { urls.push(opt.method + ' ' + url); return resposta(200, {}); } });
  await z.refresh('checkout_1'); await z.confirmarTransferencia('checkout_1');
  assert.deepEqual(urls, ['POST https://api.zenithworld.com.br/integrations/checkouts/checkout_1/refresh', 'POST https://api.zenithworld.com.br/integrations/checkouts/checkout_1/confirm-transfer']);
});

test('nextAction: só campos públicos de cada tipo, sem URLs inseguras', () => {
  const bt = nextActionPublica({ type: 'bank_transfer', details: { accountNumber: '0000003100012345678901', bankName: 'Banco X', reference: 'sh-ar-1', segredo: { x: 1 } }, instructions: { locale: 'es-419', title: 'Cómo pagar', steps: ['a', 2, 'b'] } });
  assert.deepEqual(bt, { type: 'bank_transfer', details: { accountNumber: '0000003100012345678901', bankName: 'Banco X', reference: 'sh-ar-1' }, instructions: { title: 'Cómo pagar', steps: ['a', 'b'] } });
  assert.equal(nextActionPublica({ type: 'redirect', url: 'http://inseguro' }).url, undefined);
  assert.equal(nextActionPublica({ type: 'redirect', url: 'https://pagar.x/1', presentation: { expiresAt: '2026-12-02T00:00:00Z' } }).expiresAt, '2026-12-02T00:00:00Z');
  assert.deepEqual(nextActionPublica({ type: 'qr_code', code: '000201', extra: 'x' }), { type: 'qr_code', code: '000201', reference: undefined });
  assert.equal(nextActionPublica(null), null);
});
