// Testes do fluxo completo do servidor com a Zenith simulada (sem rede nem cobrança).
// Pagamento: a página escolhe um método do catálogo → o servidor cria o checkout na Payments API
// (Idempotency-Key por intenção) → a página mostra a CVU → o pedido só fica pago pelo webhook
// assinado (ou pela consulta autenticada, quando não há secret).
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// ── Zenith falsa ──
const zen = {
  metodos: ['bank-transfer'], checkouts: new Map(), porChave: new Map(), criacoes: [], chamadasCriar: 0,
  modo: 'ok', semAcao: false, refreshs: 0, confirmacoes: 0, confirmationRequired: false,
};
const realFetch = globalThis.fetch;
const json = (s, o) => new Response(JSON.stringify(o), { status: s, headers: { 'content-type': 'application/json' } });
const acaoCvu = ref => ({ type: 'bank_transfer', details: { accountNumber: '0000003100099887766554', bankName: 'Banco de Prueba', reference: ref }, instructions: { locale: 'es-419', title: 'Cómo pagar por transferencia', steps: ['Abrí tu banco.', 'Transferí el monto exacto.'] } });
globalThis.fetch = async (url, opt = {}) => {
  url = String(url);
  if (!url.startsWith('https://api.zenithworld.com.br')) return realFetch(url, opt);
  assert.ok(opt.headers['X-API-Key'] && opt.headers['X-API-Secret'], 'credenciais em falta');
  if (url.includes('/integrations/payment-methods')) {
    return json(200, { country: 'AR', currency: 'ARS', items: zen.metodos.map(code => ({ code, category: 'bank', amountLimits: { minimumAmount: 1, maximumAmount: 2000000000 } })), conflicts: [] });
  }
  if (url.endsWith('/integrations/checkouts') && opt.method === 'POST') {
    zen.chamadasCriar++;
    const chave = opt.headers['Idempotency-Key'];
    const b = JSON.parse(opt.body);
    if (zen.modo === 'timeout-uma-vez') { zen.modo = 'ok'; throw Object.assign(new Error('timeout'), { name: 'TimeoutError' }); }
    if (zen.modo === 'sempre-timeout') throw Object.assign(new Error('timeout'), { name: 'TimeoutError' });
    if (zen.modo === 'nome-recusado') return json(400, { code: 'CUSTOMER_NAME_INVALID', message: 'customerName inválido' });
    const ja = zen.porChave.get(chave);
    if (ja) return ja.corpo === opt.body ? json(201, zen.checkouts.get(ja.id)) : json(409, { code: 'IDEMPOTENCY_KEY_CONFLICT' });
    const id = 'checkout_' + crypto.randomBytes(4).toString('hex');
    const r = { checkout: { id, referenceId: b.referenceId, amount: b.amount, currency: b.currency, status: 'pending' }, payment: { status: 'pending' }, method: { code: b.paymentMethod },
      nextAction: zen.semAcao ? null : acaoCvu(b.referenceId), ...(zen.confirmationRequired ? { confirmationRequired: true } : {}) };
    zen.checkouts.set(id, r); zen.porChave.set(chave, { id, corpo: opt.body }); zen.criacoes.push({ chave, body: b });
    return json(201, r);
  }
  const ref = /\/integrations\/checkouts\/([^/?]+)\/refresh$/.exec(url);
  if (ref) { zen.refreshs++; const r = zen.checkouts.get(ref[1]); r.nextAction = acaoCvu(r.checkout.referenceId); return json(200, r); }
  const conf = /\/integrations\/checkouts\/([^/?]+)\/confirm-transfer$/.exec(url);
  if (conf) { zen.confirmacoes++; return json(200, { ok: true }); }
  const m = /\/integrations\/checkouts\/([^/?]+)$/.exec(url);
  if (m) { const r = zen.checkouts.get(m[1]); return r ? json(200, r) : json(404, {}); }
  return json(404, {});
};

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sh-teste-'));
Object.keys(process.env).filter(k => /KV_REST_API|UPSTASH|STRIPE_/.test(k)).forEach(k => delete process.env[k]);
Object.assign(process.env, {
  SEM_LISTEN: '1', DATA_FILE: path.join(dir, 'pedidos.json'), ZENITH_PUBLIC_KEY: 'zp_pub_teste', ZENITH_SECRET_KEY: 'zp_sec_teste',
  ZENITH_WEBHOOK_SECRET: 'whsec_teste', ADMIN_SENHA: 'segredo', META_TOKEN: '', SITE_URL: 'https://loja.teste',
});
const { default: app, calcularTotalGr } = await import('../server.js');
const srv = app.listen(0); await new Promise(r => srv.once('listening', r));
const B = 'http://127.0.0.1:' + srv.address().port;
test.after(() => { srv.close(); fs.rmSync(dir, { recursive: true, force: true }); });

const post = (rota, corpo) => realFetch(B + rota, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(corpo) });
const pagar = (extra = {}) => post('/pagamento/zenith', { intentId: 'intent_' + crypto.randomUUID(), metodo: 'bank-transfer', email: 'maria.garcia@gmail.com', nome: 'María García', quizData: { child_name_full: 'Lucía', has_discount: 'Sim' }, obCartinha: true, ...extra });
const status = async ref => (await (await realFetch(B + '/status/' + ref)).json());
const db = () => JSON.parse(fs.readFileSync(process.env.DATA_FILE, 'utf8'));
const webhook = (tipo, data, { secret = 'whsec_teste', ts = String(Math.floor(Date.now() / 1000)), id = 'evt_' + crypto.randomUUID(), rota = '/webhooks/zenith' } = {}) => {
  const corpo = JSON.stringify({ id, type: tipo, createdAt: new Date().toISOString(), data });
  const sig = crypto.createHmac('sha256', secret).update(ts + '.').update(corpo).digest('hex');
  return realFetch(B + rota, { method: 'POST', headers: { 'content-type': 'application/json', 'X-Zenith-Event-Id': id, 'X-Zenith-Event-Type': tipo, 'X-Zenith-Timestamp': ts, 'X-Zenith-Signature': sig }, body: corpo });
};
const logs = tipo => db().logs.filter(l => l.tipo === tipo);

test('config: a página recebe só os códigos liberados (sem cartão da Zenith), nada de chaves', async () => {
  zen.metodos = ['bank-transfer', 'card'];
  const c = await (await realFetch(B + '/config')).json();
  zen.metodos = ['bank-transfer'];
  assert.deepEqual(c.metodos, ['bank-transfer']);
  assert.equal(c.pais, 'AR'); assert.equal(c.moeda, 'ARS');
  assert.ok(!JSON.stringify(c).includes('zp_sec'));
});

test('sucesso: checkout com o valor do servidor, AR/ARS, UUID de idempotência e só a CVU pública na resposta', async () => {
  const r = await pagar({ total: 1 });
  const d = await r.json();
  assert.equal(r.status, 200);
  assert.equal(d.total, 18800); // 29.900 − 15.000 + 3.900 (carta)
  assert.equal(d.metodo, 'bank-transfer');
  assert.deepEqual(d.nextAction.details, { accountNumber: '0000003100099887766554', bankName: 'Banco de Prueba', reference: d.reference });
  assert.deepEqual(d.nextAction.instructions.steps, ['Abrí tu banco.', 'Transferí el monto exacto.']);
  const c = zen.criacoes.at(-1);
  assert.match(c.chave, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.deepEqual(
    { amount: c.body.amount, currency: c.body.currency, country: c.body.country, environment: c.body.environment, paymentMethod: c.body.paymentMethod, referenceId: c.body.referenceId, customerName: c.body.customerName, customerEmail: c.body.customerEmail },
    { amount: 1880000, currency: 'ARS', country: 'AR', environment: 'production', paymentMethod: 'bank-transfer', referenceId: d.reference, customerName: 'María García', customerEmail: 'maria.garcia@gmail.com' });
  assert.equal(c.body.returnUrl, `https://loja.teste/?retorno=pagamento&ref=${d.reference}`);
  assert.equal(c.body.cancelUrl, 'https://loja.teste/?cancelado=1');
  const p = db().pedidos[d.reference];
  assert.equal(p.metodo, 'zenith'); assert.equal(p.status, 'pendente'); assert.ok(p.checkoutId.startsWith('checkout_'));
  assert.equal((await status(d.reference)).status, 'pending');
});

test('retry idempotente: o mesmo clique repetido não cria outro checkout; dados diferentes → nova intenção', async () => {
  const intentId = 'intent_' + crypto.randomUUID();
  const d1 = await (await pagar({ intentId })).json();
  const n = zen.chamadasCriar;
  const d2 = await (await pagar({ intentId })).json();
  assert.equal(d2.reference, d1.reference);
  assert.deepEqual(d2.nextAction, d1.nextAction);
  assert.equal(zen.chamadasCriar, n);
  const r3 = await pagar({ intentId, obExtras: true });
  assert.equal(r3.status, 409); assert.equal((await r3.json()).code, 'INTENCAO_ALTERADA');
});

test('timeout: repete uma vez com a MESMA chave e o MESMO payload → um checkout só', async () => {
  zen.modo = 'timeout-uma-vez';
  const n = zen.criacoes.length;
  const r = await pagar();
  assert.equal(r.status, 200);
  assert.equal(zen.criacoes.length, n + 1);
});

test('timeout persistente: INCERTO; o retry da página reaproveita a chave e não duplica', async () => {
  zen.modo = 'sempre-timeout';
  const intentId = 'intent_' + crypto.randomUUID();
  const r1 = await pagar({ intentId });
  assert.equal(r1.status, 502); assert.equal((await r1.json()).code, 'INCERTO');
  zen.modo = 'ok';
  const n = zen.criacoes.length;
  const d = await (await pagar({ intentId })).json();
  assert.equal(zen.criacoes.length, n + 1);
  const ultima = zen.criacoes.at(-1);
  assert.equal(ultima.body.referenceId, d.reference);
  // a mesma intenção outra vez: mesma chave → a Zenith devolve o mesmo checkout
  const d2 = await (await pagar({ intentId })).json();
  assert.equal(d2.reference, d.reference); assert.equal(zen.criacoes.length, n + 1);
});

test('falha: nome recusado pela Zenith volta como NOME_INVALIDO; nome de uma palavra nem chega à Zenith', async () => {
  zen.modo = 'nome-recusado';
  const r = await pagar();
  zen.modo = 'ok';
  assert.equal(r.status, 400); assert.equal((await r.json()).code, 'NOME_INVALIDO');
  const n = zen.chamadasCriar;
  const r2 = await pagar({ nome: 'María' });
  assert.equal(r2.status, 400); assert.equal(zen.chamadasCriar, n);
});

test('método fora do catálogo da conta: 422 sem criar checkout', async () => {
  const n = zen.chamadasCriar;
  const r = await pagar({ metodo: 'mercado-pago' });
  assert.equal(r.status, 422); assert.equal(zen.chamadasCriar, n);
  assert.equal((await pagar({ metodo: 'card' })).status, 400); // cartão não passa pela Zenith
});

test('AR: CVU ainda não veio na criação → o status faz refresh e devolve a CVU', async () => {
  zen.semAcao = true;
  const d = await (await pagar()).json();
  zen.semAcao = false;
  assert.equal(d.nextAction, null);
  const s = await status(d.reference);
  assert.equal(s.status, 'pending');
  assert.equal(s.nextAction.details.accountNumber, '0000003100099887766554');
  assert.ok(zen.refreshs >= 1);
});

test('webhook: assinatura inválida ou antiga → 401 e não marca pago', async () => {
  const d = await (await pagar()).json();
  const ck = db().pedidos[d.reference].checkoutId;
  const dados = { checkoutId: ck, referenceId: d.reference, amount: 1880000, currency: 'ARS', status: 'captured' };
  assert.equal((await webhook('payment.captured', dados, { secret: 'errado' })).status, 401);
  assert.equal((await webhook('payment.captured', dados, { ts: String(Math.floor(Date.now() / 1000) - 400) })).status, 401);
  assert.equal(db().pedidos[d.reference].status, 'pendente');
});

test('webhook válido marca pago; o mesmo X-Zenith-Event-Id repetido não é processado de novo', async () => {
  const d = await (await pagar()).json();
  const ck = db().pedidos[d.reference].checkoutId;
  const dados = { checkoutId: ck, referenceId: d.reference, amount: 1880000, currency: 'ARS', status: 'captured' };
  const id = 'evt_' + crypto.randomUUID();
  assert.equal((await webhook('payment.captured', dados, { id })).status, 200);
  assert.equal(db().pedidos[d.reference].status, 'pago');
  const antes = logs('webhook').length;
  assert.equal((await webhook('payment.captured', dados, { id })).status, 200);
  assert.equal(logs('webhook').length, antes);
  assert.equal((await status(d.reference)).status, 'approved');
});

test('webhook com valor, moeda ou referência diferente do pedido é ignorado', async () => {
  const d = await (await pagar()).json();
  const ck = db().pedidos[d.reference].checkoutId;
  await webhook('payment.captured', { checkoutId: ck, referenceId: d.reference, amount: 1, currency: 'ARS', status: 'captured' });
  await webhook('payment.captured', { checkoutId: ck, referenceId: d.reference, amount: 1880000, currency: 'USD', status: 'captured' });
  assert.equal(db().pedidos[d.reference].status, 'pendente');
});

test('payment.failed → pedido recusado (não pago)', async () => {
  const d = await (await pagar()).json();
  const ck = db().pedidos[d.reference].checkoutId;
  await webhook('payment.failed', { checkoutId: ck, referenceId: d.reference, amount: 1880000, currency: 'ARS', status: 'failed' });
  assert.equal(db().pedidos[d.reference].status, 'rejected');
});

test('sem secret: webhook "pago" só vale quando a Zenith, consultada, confirma', async () => {
  const d = await (await pagar()).json();
  const ck = db().pedidos[d.reference].checkoutId;
  delete process.env.ZENITH_WEBHOOK_SECRET;
  try {
    await post('/webhooks/zenith', { type: 'payment.captured', data: { checkoutId: ck, referenceId: d.reference, status: 'captured' } });
    assert.equal(db().pedidos[d.reference].status, 'pendente'); // a Zenith ainda diz pending
    zen.checkouts.get(ck).payment.status = 'succeeded';
    await new Promise(r => setTimeout(r, 3100)); // no máximo uma consulta por checkout a cada 3 s
    await post('/webhooks/zenith', { type: 'payment.captured', data: { checkoutId: ck, referenceId: d.reference } });
    assert.equal(db().pedidos[d.reference].status, 'pago');
  } finally { process.env.ZENITH_WEBHOOK_SECRET = 'whsec_teste'; }
});

test('"ya transferí" só quando a Zenith pede confirmação; não marca pago', async () => {
  const d = await (await pagar()).json();
  assert.equal((await post('/pagamento/zenith/confirmar', { reference: d.reference })).status, 404);
  zen.confirmationRequired = true;
  const d2 = await (await pagar()).json();
  zen.confirmationRequired = false;
  assert.equal(d2.confirmacao, true);
  assert.equal((await post('/pagamento/zenith/confirmar', { reference: d2.reference })).status, 200);
  assert.equal(zen.confirmacoes, 1);
  assert.equal(db().pedidos[d2.reference].status, 'pendente');
});

test('total calculado no servidor (o valor do browser é ignorado)', () => {
  assert.equal(calcularTotalGr({ quizData: { has_discount: 'Sim' }, obExtras: true, obCartinha: true, addon_colorir: true, addon_expressa: true }), 3250000);
  assert.equal(calcularTotalGr({ quizData: {} }), 2990000);
});

test('/registrar-falha ignora campos fora da lista; rotas antigas do Elements já não existem', async () => {
  await post('/registrar-falha', { tipo: 'pagamento_falhou', numeroCartao: '4242424242424242', cvc: '123', email: 'a@b.com' });
  const t = JSON.stringify(db());
  assert.ok(!t.includes('4242424242424242') && !t.includes('"cvc"'));
  assert.equal((await post('/criar-sessao-pagamento', {})).status, 404);
  assert.equal((await post('/pagamento/vincular', {})).status, 404);
});
