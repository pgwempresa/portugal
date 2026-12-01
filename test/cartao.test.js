// Cartão pela Stripe: servidor real com a Stripe simulada (sem rede nem cobrança).
// Fluxo: a página chama /pagamento/cartao → o servidor cria o PaymentIntent com o valor calculado
// por ele → a página confirma com a Stripe → o pedido só fica pago quando a Stripe confirma.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// ── Stripe falsa ──
const st = { pis: new Map(), criados: [], chaves: new Map() };
const realFetch = globalThis.fetch;
const json = (s, o) => new Response(JSON.stringify(o), { status: s, headers: { 'content-type': 'application/json' } });
globalThis.fetch = async (url, opt = {}) => {
  url = String(url);
  if (url.startsWith('https://api.zenithworld.com.br')) return json(200, { items: [{ code: 'bank-transfer', category: 'bank_transfer' }] });
  if (!url.startsWith('https://api.stripe.com')) return realFetch(url, opt);
  assert.equal(opt.headers.Authorization, 'Bearer sk_test_x');
  if (url.endsWith('/v1/payment_intents') && opt.method === 'POST') {
    const chave = opt.headers['Idempotency-Key'];
    if (st.chaves.has(chave)) return json(200, st.pis.get(st.chaves.get(chave)));
    const b = Object.fromEntries(new URLSearchParams(opt.body));
    const id = 'pi_' + crypto.randomBytes(4).toString('hex');
    const pi = { id, object: 'payment_intent', amount: Number(b.amount), currency: b.currency, status: 'requires_payment_method', client_secret: id + '_secret_x', metadata: { reference: b['metadata[reference]'] } };
    st.pis.set(id, pi); st.chaves.set(chave, id); st.criados.push({ ...b, chave });
    return json(200, pi);
  }
  const m = /\/v1\/payment_intents\/([^/?]+)$/.exec(url);
  if (m) return st.pis.has(m[1]) ? json(200, st.pis.get(m[1])) : json(404, { error: { message: 'No such payment_intent', code: 'resource_missing' } });
  if (url.includes('/v1/payment_intents?limit=1')) return json(200, { data: [] });
  return json(404, {});
};

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sh-cartao-'));
Object.keys(process.env).filter(k => /KV_REST_API|UPSTASH/.test(k)).forEach(k => delete process.env[k]);
Object.assign(process.env, {
  SEM_LISTEN: '1', DATA_FILE: path.join(dir, 'pedidos.json'), ZENITH_PUBLIC_KEY: 'zp_pub_teste', ZENITH_SECRET_KEY: 'zp_sec_teste',
  STRIPE_SECRET_KEY: 'sk_test_x', STRIPE_PUBLISHABLE_KEY: 'pk_test_x', STRIPE_WEBHOOK_SECRET: 'whsec_stripe', ADMIN_SENHA: 'segredo', META_TOKEN: '',
});
const { default: app } = await import('../server.js');
const srv = app.listen(0); await new Promise(r => srv.once('listening', r));
const B = 'http://127.0.0.1:' + srv.address().port;
test.after(() => { srv.close(); fs.rmSync(dir, { recursive: true, force: true }); });

const post = (rota, corpo) => realFetch(B + rota, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(corpo) });
const cartao = (extra = {}) => post('/pagamento/cartao', { intentId: 'intent_' + crypto.randomUUID(), email: 'florencia.diaz@gmail.com', nome: 'Florencia Díaz', quizData: { child_name_full: 'Valentina', has_discount: 'Sim' }, obCartinha: true, ...extra });
const status = async ref => (await (await realFetch(B + '/status/' + ref)).json()).status;
const db = () => JSON.parse(fs.readFileSync(process.env.DATA_FILE, 'utf8'));
const webhook = (tipo, obj, { secret = 'whsec_stripe', ts = Math.floor(Date.now() / 1000), id = 'evt_' + crypto.randomUUID() } = {}) => {
  const corpo = JSON.stringify({ id, type: tipo, data: { object: obj } });
  const v1 = crypto.createHmac('sha256', secret).update(`${ts}.${corpo}`).digest('hex');
  return realFetch(B + '/webhooks/stripe', { method: 'POST', headers: { 'content-type': 'application/json', 'Stripe-Signature': `t=${ts},v1=${v1}` }, body: corpo });
};

test('config: a página recebe só a publishable key', async () => {
  const c = await (await realFetch(B + '/config')).json();
  assert.deepEqual(c.stripe, { pk: 'pk_test_x' });
  assert.ok(!JSON.stringify(c).includes('sk_test_x'));
});

test('cartão: PaymentIntent com o valor do servidor (centavos ARS) e retry sem duplicar', async () => {
  const intentId = 'intent_' + crypto.randomUUID();
  const r1 = await cartao({ intentId, total: 1 });
  const d = await r1.json();
  assert.equal(r1.status, 200);
  assert.equal(d.total, 18800); // 29.900 − 15.000 + 3.900 (carta)
  assert.match(d.clientSecret, /^pi_.+_secret_/);
  const c = st.criados.at(-1);
  assert.equal(c.amount, '1880000'); assert.equal(c.currency, 'ars'); assert.equal(c['payment_method_types[0]'], 'card');
  assert.equal(c.chave, 'pi-' + d.reference); assert.equal(c['metadata[reference]'], d.reference);
  const n = st.criados.length;
  const d2 = await (await cartao({ intentId })).json(); // mesmo clique repetido
  assert.equal(d2.clientSecret, d.clientSecret); assert.equal(st.criados.length, n);
  const p = db().pedidos[d.reference];
  assert.equal(p.metodo, 'cartao'); assert.equal(p.currency, 'ARS'); assert.equal(p.amount, 1880000);
});

test('cartão: só fica pago quando a Stripe diz succeeded (consulta)', async () => {
  const d = await (await cartao()).json();
  assert.equal(await status(d.reference), 'pending');
  st.pis.get(db().pedidos[d.reference].stripePi).status = 'succeeded';
  await new Promise(r => setTimeout(r, 4100)); // cache curto do status pendente
  assert.equal(await status(d.reference), 'approved');
  assert.equal(db().pedidos[d.reference].status, 'pago');
});

test('cartão: webhook assinado confirma; valor diferente não libera; assinatura errada → 400', async () => {
  const d = await (await cartao()).json();
  const pi = st.pis.get(db().pedidos[d.reference].stripePi);
  assert.equal((await webhook('payment_intent.succeeded', { ...pi, status: 'succeeded', amount: 100 })).status, 200);
  assert.notEqual(db().pedidos[d.reference].status, 'pago');
  assert.equal((await webhook('payment_intent.succeeded', { ...pi, status: 'succeeded' }, { secret: 'errado' })).status, 400);
  assert.notEqual(db().pedidos[d.reference].status, 'pago');
  assert.equal((await webhook('payment_intent.succeeded', { ...pi, status: 'succeeded' })).status, 200);
  assert.equal(db().pedidos[d.reference].status, 'pago');
});

test('cartão: recusa guarda o motivo e o pedido continua aberto para outra tentativa', async () => {
  const d = await (await cartao()).json();
  const pi = st.pis.get(db().pedidos[d.reference].stripePi);
  const recusado = { ...pi, status: 'requires_payment_method', last_payment_error: { code: 'card_declined', decline_code: 'insufficient_funds', message: 'Tu tarjeta no tiene fondos suficientes.' } };
  assert.equal((await webhook('payment_intent.payment_failed', recusado)).status, 200);
  const p = db().pedidos[d.reference];
  assert.equal(p.status, 'pendente');
  assert.deepEqual(p.motivoFalha, { codigo: 'insufficient_funds', mensagem: 'Tu tarjeta no tiene fondos suficientes.' });
});

test('cartão: nome inválido não cria cobrança', async () => {
  const n = st.criados.length;
  const r = await cartao({ nome: 'Flor' });
  assert.equal(r.status, 400); assert.equal((await r.json()).code, 'NOME_INVALIDO');
  assert.equal(st.criados.length, n);
});
