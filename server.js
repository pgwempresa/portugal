// Tu Historia (AR) — servidor do funil (Express)
// Roda local (npm start) e na Vercel (export default app).
//   GET  /config            preços, pixels e métodos liberados
//   POST /pagamento/zenith         cria o checkout na Zenith Payments API (transferência CVU e o que a conta liberar)
//   POST /pagamento/zenith/confirmar  "ya transferí" (só quando a Zenith pede confirmação manual)
//   POST /pagamento/cartao        cartão pela Stripe: cria o PaymentIntent (valor calculado aqui)
//   GET  /status/:id        estado do pedido (approved | pending | expired | rejected)
//   POST /webhooks/zenith   avisos da Zenith (assinados, ou confirmados por consulta se não houver secret)
//   POST /webhooks/stripe   avisos da Stripe (Stripe-Signature, ou confirmados por consulta se não houver secret)
//   POST /registrar-falha   falhas detetadas na página (lista fechada de campos)
//   GET  /admin/            painel (public/admin) + /api/admin/* com sessão
// Os arquivos de /public são servidos pelo express.static localmente e pela CDN da Vercel.

import 'dotenv/config';
import express from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { criarZenith, validarWebhook, mapearEstado, ZenithError, nextActionPublica } from './zenith.js';
import { criarStripe, validarWebhookStripe, mapearEstadoStripe } from './stripe.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const env = process.env;

// ─────────────────────────── Configuração ───────────────────────────
const PORT          = Number(env.PORT || 3000);
const PAIS          = 'AR';
const MOEDA         = 'ARS';
const ZENITH_ENV    = env.ZENITH_ENV === 'sandbox' ? 'sandbox' : 'production';
// Opcional. Com secret: valida a assinatura HMAC. Sem secret: o webhook só serve de aviso e o estado
// é sempre confirmado por consulta autenticada à Zenith (o corpo recebido não é confiável).
const webhookSecret = () => env.ZENITH_WEBHOOK_SECRET || '';
const PIXEL_ID      = '1136623139157824';        // Meta
const TIKTOK_PIXEL  = 'DC26VD3C77U8S1HK5NHG';    // TikTok
// chaves coladas na Vercel às vezes vêm com espaço, aspas ou outra linha do .env grudada: usa só o 1º pedaço
const chave = v => String(v || '').trim().split(/\s+/)[0].replace(/^["']|["']$/g, '');
const META_TOKEN    = chave(env.META_TOKEN);      // token da API de Conversões (opcional)
const ADMIN_SENHA   = env.ADMIN_SENHA || '';     // senha do /admin
// Upstash ligado pela Vercel: KV_REST_API_URL/TOKEN, com ou sem prefixo (ex.: STORAGE_KV_REST_API_URL)
const KV_PREFIXO    = Object.keys(env).find(k => k.endsWith('KV_REST_API_URL') && env[k])?.slice(0, -'KV_REST_API_URL'.length);
const REDIS_URL     = (KV_PREFIXO != null ? env[KV_PREFIXO + 'KV_REST_API_URL'] : env.UPSTASH_REDIS_REST_URL) || '';
const REDIS_TOKEN   = (KV_PREFIXO != null ? env[KV_PREFIXO + 'KV_REST_API_TOKEN'] : env.UPSTASH_REDIS_REST_TOKEN) || '';

// Credenciais só do ambiente, nunca no código nem nos logs
const zenith = criarZenith({ publicKey: chave(env.ZENITH_PUBLIC_KEY), secretKey: chave(env.ZENITH_SECRET_KEY), timeoutMs: 20000 });
const TEM_ZENITH = !!(chave(env.ZENITH_PUBLIC_KEY) && chave(env.ZENITH_SECRET_KEY));
// Endereço público do site (returnUrl / cancelUrl da Zenith). Fixo: nunca vem do pedido do browser.
const SITE_URL = (env.SITE_URL || 'https://tulibritooficial.vercel.app').replace(/\/$/, '');

// Stripe (cartão). Chaves só do ambiente; o browser recebe a publishable key e o client_secret.
const STRIPE_SK      = chave(env.STRIPE_SECRET_KEY);
const STRIPE_PK      = chave(env.STRIPE_PUBLISHABLE_KEY);
const stripeWhSecret = () => chave(env.STRIPE_WEBHOOK_SECRET);
const TEM_STRIPE     = !!(STRIPE_SK && /^pk_/.test(STRIPE_PK));
const STRIPE_MODO    = /^(sk|rk)_live_/.test(STRIPE_SK) ? 'live' : 'test';
const stripe = criarStripe({ secretKey: STRIPE_SK, timeoutMs: 20000 });
// Texto na fatura do cartão (máx. 22 caracteres; a Stripe junta ao prefixo da conta)
const STRIPE_DESCRITOR = (env.STRIPE_DESCRITOR || '').replace(/[^A-Za-z0-9 .-]/g, '').slice(0, 22) || undefined;

const PRODUTO = {
  nome: 'Tu Historia',
  imagem: '/img/og.jpg',
};
// Preços em centavos de peso (1 $ = 100) — inteiros, sem erro de arredondamento
const GR = {
  base: 2990000, discount: 1500000, colorir: 390000, colorirOriginal: 790000, expressa: 290000, expressaOriginal: 590000,
  extras: 690000, extrasOriginal: 1390000, cartinha: 390000,
};
const emEuros = c => c / 100;
const PRECOS = {
  base: emEuros(GR.base), discount: emEuros(GR.discount), colorir: emEuros(GR.colorir), colorirOriginal: emEuros(GR.colorirOriginal),
  expressa: emEuros(GR.expressa), expressaOriginal: emEuros(GR.expressaOriginal),
};
const ORDER_BUMP = { id: 'historinhas-extras', titulo: '+2 cuentos extra, 100 % personalizados', preco: emEuros(GR.extras), precoOriginal: emEuros(GR.extrasOriginal) };
const ORDER_BUMP_CARTINHA = { id: 'carta-papa-noel', titulo: 'Carta de Papá Noel', preco: emEuros(GR.cartinha), ativo: true };

// ─────────────────────────── Utilitários ───────────────────────────
const isEmail = v => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(v || ''));
const sha256  = v => crypto.createHash('sha256').update(String(v)).digest('hex');
const log     = (...a) => console.log(new Date().toISOString(), ...a);
const comTimeout = (p, ms) => Promise.race([p, new Promise(r => setTimeout(r, ms))]);
const espera  = ms => new Promise(r => setTimeout(r, ms));
const corta   = (v, n = 160) => v == null ? undefined : String(v).slice(0, n);

// Nome e apelido reais (a Zenith recusa nomes de uma palavra, números ou iniciais soltas)
function normalizarNome(v) {
  const n = String(v || '').normalize('NFC').replace(/\s+/g, ' ').trim();
  const partes = n.split(' ');
  const ok = partes.length >= 2 && partes.every(p => /^[\p{L}][\p{L}'’-]+$/u.test(p)) && n.length <= 140;
  return ok ? n : null;
}

// O total é sempre recalculado aqui (em cêntimos): o valor enviado pelo browser é ignorado
export function calcularTotalGr({ quizData = {}, obExtras, obCartinha, addon_colorir, addon_expressa }) {
  let t = GR.base;
  if (quizData.has_discount === 'Sim') t -= GR.discount;
  if (addon_colorir)  t += GR.colorir;
  if (addon_expressa) t += GR.expressa;
  if (obExtras)       t += GR.extras;
  if (obCartinha && ORDER_BUMP_CARTINHA.ativo) t += GR.cartinha;
  return t;
}

function clientIp(req) {
  return String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
}

// ─────────────────────────── Armazenamento ───────────────────────────
// Na Vercel: Upstash Redis. Local sem Redis: arquivo data/pedidos.json.
//   pedido:<id>   JSON do pedido (id = checkout.id da Zenith)
//   intent:<id>   tentativa de pagamento: Idempotency-Key, payload e resposta (24 h)
//   evt:<id>      eventos de webhook já processados (30 dias)
//   gerados / pagos / pendentes   zsets por data
//   falhas / logs                 listas para o /admin
const store = REDIS_URL ? redisStore() : arquivoStore();

function redisStore() {
  async function cmd(...cmds) {
    const r = await fetch(REDIS_URL.replace(/\/$/, '') + '/pipeline', {
      method: 'POST', headers: { Authorization: 'Bearer ' + REDIS_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify(cmds), signal: AbortSignal.timeout(8000),
    });
    const d = await r.json();
    if (!Array.isArray(d)) throw new Error('Redis: ' + JSON.stringify(d).slice(0, 200));
    return d.map(x => { if (x.error) throw new Error('Redis: ' + x.error); return x.result; });
  }
  const pares = a => { const o = []; for (let i = 0; i < a.length; i += 2) o.push({ id: a[i], criado: Number(a[i + 1]) }); return o; };
  return {
    async salvar(p) {
      const agora = String(Date.now());
      await cmd(['SET', 'pedido:' + p.id, JSON.stringify(p)], ['ZADD', 'gerados', agora, p.id], ['ZADD', 'pendentes', agora, p.id]);
    },
    async get(id) { const [v] = await cmd(['GET', 'pedido:' + id]); return v ? JSON.parse(v) : null; },
    async marcarPago(id) {
      const p = await this.get(id);
      if (!p || p.status === 'pago') return null;
      Object.assign(p, { status: 'pago', pagoEm: new Date().toISOString() });
      await cmd(['SET', 'pedido:' + id, JSON.stringify(p)], ['ZADD', 'pagos', String(Date.now()), id], ['ZREM', 'pendentes', id]);
      return p;
    },
    async encerrar(id, status) { // devolve o pedido se o estado mudou
      const p = await this.get(id);
      const mudou = p && p.status !== 'pago' && p.status !== status;
      if (mudou) { p.status = status; p.encerradoEm = new Date().toISOString(); await cmd(['SET', 'pedido:' + id, JSON.stringify(p)]); }
      await cmd(['ZREM', 'pendentes', id]);
      return mudou ? p : null;
    },
    async atualizar(p) { await cmd(['SET', 'pedido:' + p.id, JSON.stringify(p)]); },
    async pendentes() { const [ids] = await cmd(['ZRANGE', 'pendentes', '0', '99', 'WITHSCORES']); return pares(ids); },
    async intent(id) { const [v] = await cmd(['GET', 'intent:' + id]); return v ? JSON.parse(v) : null; },
    async salvarIntent(id, i) { await cmd(['SET', 'intent:' + id, JSON.stringify(i), 'EX', String(86400)]); },
    async eventoVisto(id) { const [v] = await cmd(['EXISTS', 'evt:' + id]); return v === 1; },
    async marcarEvento(id) { await cmd(['SET', 'evt:' + id, '1', 'EX', String(30 * 86400)]); },
    async ligarPi(pi, ref) { await cmd(['SET', 'pi:' + pi, ref, 'EX', String(30 * 86400)]); },
    async porPi(pi) { const [v] = await cmd(['GET', 'pi:' + pi]); return v || null; },
    async falha(f) { await cmd(['LPUSH', 'falhas', JSON.stringify(f)], ['LTRIM', 'falhas', '0', '999']); },
    async falhas() { const [l] = await cmd(['LRANGE', 'falhas', '0', '999']); return l.map(v => JSON.parse(v)); },
    async log(e) { await cmd(['LPUSH', 'logs', JSON.stringify(e)], ['LTRIM', 'logs', '0', '1999']); },
    async logs() { const [l] = await cmd(['LRANGE', 'logs', '0', '1999']); return l.map(v => JSON.parse(v)); },
    async listar(lista) {
      const [ids] = await cmd(['ZREVRANGE', lista, '0', '999']);
      if (!ids.length) return [];
      const [vals] = await cmd(['MGET', ...ids.map(i => 'pedido:' + i)]);
      return vals.filter(Boolean).map(v => JSON.parse(v));
    },
  };
}

function arquivoStore() {
  const FILE = env.DATA_FILE || path.join(__dirname, 'data', 'pedidos.json');
  let db = {};
  try { db = JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch { /* primeiro arranque */ }
  for (const k of ['pedidos', 'gerados', 'pagos', 'pendentes', 'intents', 'eventos', 'pis']) db[k] ||= {};
  for (const k of ['falhas', 'logs']) db[k] ||= [];
  const gravar = () => { fs.mkdirSync(path.dirname(FILE), { recursive: true }); fs.writeFileSync(FILE, JSON.stringify(db, null, 1)); };
  return {
    async salvar(p) { db.pedidos[p.id] = p; db.gerados[p.id] = db.pendentes[p.id] = Date.now(); gravar(); },
    async get(id) { return db.pedidos[id] || null; },
    async marcarPago(id) {
      const p = db.pedidos[id];
      if (!p || p.status === 'pago') return null;
      Object.assign(p, { status: 'pago', pagoEm: new Date().toISOString() });
      db.pagos[id] = Date.now(); delete db.pendentes[id]; gravar();
      return p;
    },
    async encerrar(id, status) {
      const p = db.pedidos[id];
      const mudou = p && p.status !== 'pago' && p.status !== status;
      if (mudou) { p.status = status; p.encerradoEm = new Date().toISOString(); }
      delete db.pendentes[id]; gravar();
      return mudou ? p : null;
    },
    async atualizar(p) { db.pedidos[p.id] = p; gravar(); },
    async pendentes() { return Object.entries(db.pendentes).map(([id, criado]) => ({ id, criado })); },
    async intent(id) { return db.intents[id] || null; },
    async salvarIntent(id, i) { db.intents[id] = i; gravar(); },
    async eventoVisto(id) { return !!db.eventos[id]; },
    async marcarEvento(id) { db.eventos[id] = Date.now(); gravar(); },
    async ligarPi(pi, ref) { db.pis[pi] = ref; gravar(); },
    async porPi(pi) { return db.pis[pi] || null; },
    async falha(f) { db.falhas.unshift(f); db.falhas = db.falhas.slice(0, 1000); gravar(); },
    async falhas() { return db.falhas; },
    async log(e) { db.logs.unshift(e); db.logs = db.logs.slice(0, 2000); gravar(); },
    async logs() { return db.logs; },
    async listar(lista) { return Object.entries(db[lista]).sort((a, b) => b[1] - a[1]).map(([id]) => db.pedidos[id]).filter(Boolean); },
  };
}

// ─────────────────────────── Logs ───────────────────────────
// nivel: erro | aviso | sucesso | info
async function registrarLog(nivel, tipo, dados = {}) {
  const e = { em: new Date().toISOString(), pais: PAIS, nivel, tipo, ...dados };
  for (const k of Object.keys(e)) if (e[k] === undefined || e[k] === '') delete e[k];
  await comTimeout(store.log(e).catch(err => log('[logs] erro ao guardar', err.message)), 3000);
}
const resumoPedido = p => p ? {
  pedido: p.id, reference: p.reference, email: p.email, cliente: p.nome, total: p.total,
  crianca: p.quizData?.child_name_full,
} : {};
// Evita repetir o mesmo aviso — no máximo 1 por chave por minuto
const ultimoAviso = new Map();
function avisoUmaVez(chave) {
  const agora = Date.now();
  if ((ultimoAviso.get(chave) || 0) > agora - 60e3) return false;
  ultimoAviso.set(chave, agora);
  if (ultimoAviso.size > 5000) ultimoAviso.clear();
  return true;
}
async function registrarFalha(req, tipo, dados = {}) {
  const f = { em: new Date().toISOString(), pais: PAIS, tipo, ip: clientIp(req), ...dados };
  log('[falha]', tipo, JSON.stringify(dados));
  await Promise.all([
    comTimeout(store.falha(f).catch(e => log('[falhas] erro ao guardar', e.message)), 3000),
    registrarLog('erro', tipo, { ...dados, ip: f.ip }),
  ]);
}

// ─────────────────────────── Zenith: catálogo e estado ───────────────────────────
// Métodos liberados para a conta (AR/ARS/ambiente), consultados em runtime com cache de 10 min.
let catalogoCache = { ate: 0, dados: null };
async function catalogo() {
  if (catalogoCache.dados && catalogoCache.ate > Date.now()) return catalogoCache.dados;
  try {
    const d = await zenith.metodos({ country: PAIS, currency: MOEDA, environment: ZENITH_ENV });
    catalogoCache = { ate: Date.now() + 10 * 60e3, dados: d };
    return d;
  } catch (e) {
    if (avisoUmaVez('catalogo')) await registrarLog('aviso', 'zenith_catalogo', { http: e.http, codigo: e.code, mensagem: e.message });
    if (catalogoCache.dados) return catalogoCache.dados; // usa o último conhecido
    throw e;
  }
}
const metodosLiberados = cat => (Array.isArray(cat?.items) ? cat.items : []).map(i => i.code).filter(Boolean);

// O checkout devolvido tem de bater com o pedido guardado antes de liberar qualquer coisa
function confere(pedido, dados) {
  if (!pedido || !dados) return 'sem_dados';
  if (dados.referenceId != null && dados.referenceId !== pedido.reference) return 'referenceId';
  if (dados.amount != null && Number(dados.amount) !== pedido.amount) return 'amount';
  if (dados.currency != null && String(dados.currency).toUpperCase() !== pedido.currency) return 'currency';
  if (pedido.subMerchantId && dados.subMerchantId !== pedido.subMerchantId) return 'subMerchantId';
  return null;
}

async function registrarStatus(pedido, status, origem) {
  try {
    if (status === 'approved') {
      const p = await store.marcarPago(pedido.id);
      if (p) {
        log('[pago]', p.id);
        await registrarLog('sucesso', 'pagamento_confirmado', { ...resumoPedido(p), metodo: p.metodoPago, origem });
        if (ehStripe(p)) await marcarGerado(p, null, origem); // cartão: a compra conta quando a Stripe aprova
      }
    } else if (status === 'expired' || status === 'rejected') {
      const p = await store.encerrar(pedido.id, status);
      if (p) await registrarLog('aviso', status === 'expired' ? 'pagamento_expirado' : 'pagamento_recusado', { ...resumoPedido(p), origem, codigo: p.motivoFalha?.codigo, mensagem: p.motivoFalha?.mensagem });
    } else if (status === 'refunded') {
      if (avisoUmaVez('estorno:' + pedido.id)) await registrarLog('aviso', 'pagamento_estornado', { ...resumoPedido(pedido), origem });
    }
  } catch (e) { log('[pedidos] erro ao atualizar', pedido.id, e.message); }
}

// Consulta autenticada GET /integrations/checkouts/:id (servidor → Zenith)
const ehZenith = p => p?.metodo === 'zenith' || p?.metodo === 'elements' || p?.metodo === 'card';
const ehStripe = p => p?.metodo === 'cartao';
const ehDesteSite = p => ehZenith(p) || ehStripe(p);

// O PaymentIntent tem de bater com o pedido guardado antes de liberar qualquer coisa
function confereStripe(pedido, pi) {
  if (!pedido || !pi) return 'sem_dados';
  if (pi.id !== pedido.stripePi) return 'payment_intent';
  if (pi.metadata?.reference != null && pi.metadata.reference !== pedido.reference) return 'reference';
  if (Number(pi.amount) !== pedido.amount) return 'amount';
  if (String(pi.currency || '').toUpperCase() !== pedido.currency) return 'currency';
  return null;
}
// Consulta autenticada GET /v1/payment_intents/:id (servidor → Stripe)
async function consultarStripe(pedido) {
  if (!pedido.stripePi) return 'pending';
  const pi = await stripe.paymentIntent(pedido.stripePi);
  let status = mapearEstadoStripe(pi.status);
  const erro = pi.last_payment_error;
  if (erro && !pedido.motivoFalha?.codigo) {
    pedido.motivoFalha = { codigo: corta(erro.decline_code || erro.code, 80), mensagem: corta(erro.message, 300) };
    await store.atualizar(pedido).catch(() => {});
  }
  if (status === 'approved') {
    const div = confereStripe(pedido, pi);
    if (div) {
      if (avisoUmaVez('div:' + pedido.id)) await registrarLog('erro', 'pagamento_divergente', { ...resumoPedido(pedido), campo: div, mensagem: 'Pagamento com cartão não confere com o pedido — não foi liberado' });
      status = 'pending';
    }
  }
  return status;
}

async function consultarCheckout(pedido) {
  if (ehStripe(pedido)) return consultarStripe(pedido);
  const cid = pedido.checkoutId;
  if (!cid) return 'pending'; // pedido antigo do Elements sem checkout ligado
  const r = await zenith.checkout(cid);
  const estadoBruto = r.payment?.status || r.checkout?.status;
  let status = mapearEstado(estadoBruto);
  // motivo da recusa (ex.: PIN errado, BLIK expirado, banco recusou) para o painel
  const codigo = r.payment?.failureCode || r.checkout?.failureCode, mensagem = r.payment?.failureMessage || r.checkout?.failureMessage;
  if ((status === 'rejected' || status === 'expired') && (codigo || mensagem) && !pedido.motivoFalha) {
    pedido.motivoFalha = { codigo: corta(codigo, 80), mensagem: corta(mensagem, 300) };
    await store.atualizar(pedido).catch(() => {});
  }
  if (status === 'approved') {
    const div = confere(pedido, r.checkout);
    if (div) {
      if (avisoUmaVez('div:' + pedido.id)) await registrarLog('erro', 'checkout_divergente', { ...resumoPedido(pedido), campo: div, mensagem: 'Checkout pago não confere com o pedido — não foi liberado' });
      status = 'pending';
    }
  }
  return status;
}

// Cache curto do status por pedido: vários polls seguidos geram uma só consulta
const statusCache = new Map(); // id -> { status, ate }
function cacheStatus(id, status, ms) {
  statusCache.set(id, { status, ate: Date.now() + ms });
  if (statusCache.size > 5000) for (const [k, v] of statusCache) if (v.ate < Date.now()) statusCache.delete(k);
}

// ─────────────────────────── Meta (API de Conversões) ───────────────────────────
// Pagamento gerado = compra no Facebook. Mesmo eventID do Pixel no browser → conta uma vez só.
async function metaPurchase(p, req) {
  if (!META_TOKEN) return;
  const ip = (req && clientIp(req)) || p.ip, ua = (req && req.get('user-agent')) || p.ua, pagina = (req && req.get('referer')) || p.pagina;
  const [fn, ...resto] = p.nome.toLowerCase().split(' ');
  const user_data = {
    em: [sha256(p.email.trim().toLowerCase())],
    fn: [sha256(fn)], ln: resto.length ? [sha256(resto.join(' '))] : undefined,
    country: [sha256('ar')],
    client_ip_address: ip || undefined,
    client_user_agent: ua || undefined,
    fbp: p.fbp || undefined, fbc: p.fbc || undefined,
  };
  const body = {
    data: [{
      event_name: 'Purchase', event_time: Math.floor(Date.now() / 1000), event_id: 'purchase_' + p.id,
      action_source: 'website', event_source_url: pagina || undefined, user_data,
      custom_data: { value: p.total, currency: MOEDA, content_name: PRODUTO.nome, order_id: p.id },
    }],
  };
  try {
    const r = await fetch(`https://graph.facebook.com/v21.0/${PIXEL_ID}/events?access_token=${encodeURIComponent(META_TOKEN)}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(5000),
    });
    if (!r.ok) {
      const txt = (await r.text()).slice(0, 300);
      log('[meta] Purchase', r.status, txt);
      if (avisoUmaVez('meta:' + r.status)) await registrarLog('aviso', 'meta_capi', { pedido: p.id, http: r.status, mensagem: txt });
    }
  } catch (e) {
    log('[meta] erro', e.message);
    if (avisoUmaVez('meta:rede')) await registrarLog('aviso', 'meta_capi', { pedido: p.id, mensagem: 'Sem resposta da Meta: ' + e.message });
  }
}

// Pagamento gerado (BLIK enviado / cartão confirmado): log + compra na Meta, uma vez por pedido.
// Vem do browser (/pagamento/vincular) ou do webhook — no BLIK o cliente sai do site para o banco
// e pode não voltar, então o webhook também conta.
async function marcarGerado(pedido, req, origem) {
  if (!pedido || pedido.metaEnviado) return;
  // relê o pedido para não apagar um "pago" gravado ao mesmo tempo pelo webhook
  const p = (await store.get(pedido.id).catch(() => null)) || pedido;
  if (p.metaEnviado) return;
  Object.assign(p, { checkoutId: p.checkoutId || pedido.checkoutId, metodoPago: p.metodoPago || pedido.metodoPago, metaEnviado: true });
  pedido.metaEnviado = true;
  await comTimeout(Promise.all([metaPurchase(p, req), store.atualizar(p)]), 5000);
  await registrarLog('info', 'pagamento_gerado', { ...resumoPedido(p), metodo: p.metodoPago, origem, ip: req ? clientIp(req) : undefined });
}

// ─────────────────────────── App ───────────────────────────
const app = express();
app.disable('x-powered-by');
app.set('trust proxy', true);

// Webhook: corpo bruto para o HMAC — registado antes do express.json()
const EVENTOS_PAGO = new Set(['payment.captured', 'checkout.succeeded']);
const EVENTOS_FALHOU = { 'payment.failed': 'rejected', 'checkout.canceled': 'expired' };
const EVENTOS_ESTORNO = new Set(['payment.refunded', 'payment.chargeback']);

// Sem secret: no máximo uma consulta por checkout a cada 3 s, por mais webhooks que cheguem
const ultimaConsultaWh = new Map();

async function webhookZenith(req, res) {
  const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from('');
  const secret = webhookSecret();
  if (secret) {
    const v = validarWebhook({ rawBody: raw, timestamp: req.get('x-zenith-timestamp') || '', signature: req.get('x-zenith-signature') || '', secret });
    if (!v.ok) {
      log('[webhook] recusado:', v.motivo);
      if (avisoUmaVez('webhook:' + clientIp(req))) await registrarLog('erro', 'webhook_invalido', { ip: clientIp(req), mensagem: v.motivo === 'fora_do_prazo' ? 'Timestamp fora do prazo de 5 min' : 'Assinatura não confere' });
      return res.sendStatus(401);
    }
  }

  let ev; try { ev = JSON.parse(raw.toString('utf8')); } catch { return res.sendStatus(400); }
  const eventId = req.get('x-zenith-event-id') || ev.id;
  const tipo = req.get('x-zenith-event-type') || ev.type;
  const d = ev.data || {};

  try {
    if (!secret) {
      // Modo sem assinatura: do corpo só se usa o checkoutId; o estado vem da Zenith.
      const checkoutId = String(d.checkoutId || '');
      if (!/^[A-Za-z0-9_-]{6,120}$/.test(checkoutId)) return res.sendStatus(200);
      const ref = /^[A-Za-z0-9_-]{6,120}$/.test(String(d.referenceId || '')) ? d.referenceId : null;
      const pedido = (await store.get(checkoutId)) || (ref ? await store.get(ref) : null);
      if (!pedido) {
        if (avisoUmaVez('wh-desconhecido:' + clientIp(req))) await registrarLog('aviso', 'webhook_desconhecido', { evento: tipo, pedido: checkoutId, ip: clientIp(req) });
        return res.sendStatus(200);
      }
      if (pedido.status === 'pago') return res.sendStatus(200);
      if (pedido.checkoutId !== checkoutId) return res.sendStatus(200); // só o checkout deste pedido
      await marcarGerado(pedido, null, 'webhook');
      if ((ultimaConsultaWh.get(checkoutId) || 0) > Date.now() - 3000) return res.sendStatus(200);
      ultimaConsultaWh.set(checkoutId, Date.now());
      if (ultimaConsultaWh.size > 5000) ultimaConsultaWh.clear();
      const status = await consultarCheckout(pedido);
      await registrarLog('info', 'webhook', { evento: tipo, pedido: pedido.id, status, eventId, codigo: corta(d.failureCode, 80), mensagem: 'Sem assinatura — estado confirmado por consulta à Zenith' + (d.failureMessage ? ' · aviso: ' + corta(d.failureMessage, 200) : '') });
      if (status !== 'pending') { cacheStatus(pedido.id, status, 10 * 60e3); await registrarStatus(pedido, status, 'webhook'); }
      return res.sendStatus(200);
    }

    // Modo assinado: o corpo é confiável, mas ainda tem de bater com o pedido guardado
    if (!eventId) return res.sendStatus(400);
    if (await store.eventoVisto(eventId)) return res.sendStatus(200); // repetido: já processado
    const pedido = (d.checkoutId ? await store.get(d.checkoutId) : null) || (d.referenceId ? await store.get(String(d.referenceId)) : null);
    if (!pedido) {
      await registrarLog('aviso', 'webhook_desconhecido', { evento: tipo, pedido: d.checkoutId, eventId });
    } else {
      const div = confere(pedido, d);
      if (div) {
        await registrarLog('erro', 'webhook_divergente', { ...resumoPedido(pedido), evento: tipo, campo: div, eventId, mensagem: 'Evento não confere com o pedido — ignorado' });
      } else {
        await registrarLog('info', 'webhook', { evento: tipo, pedido: pedido.id, status: d.status, eventId, codigo: d.failureCode, mensagem: d.failureMessage });
        if (ehZenith(pedido)) await marcarGerado(pedido, null, 'webhook');
        let status = null;
        if (EVENTOS_PAGO.has(tipo)) status = 'approved';
        else if (EVENTOS_FALHOU[tipo]) status = EVENTOS_FALHOU[tipo];
        else if (EVENTOS_ESTORNO.has(tipo)) status = 'refunded';
        if (status) { cacheStatus(pedido.id, status, 10 * 60e3); await registrarStatus(pedido, status, 'webhook'); }
      }
    }
    await store.marcarEvento(eventId); // só depois de processado: se algo falhar acima, a Zenith reenvia
    res.sendStatus(200);
  } catch (e) {
    log('[webhook] erro ao processar', e.message);
    res.sendStatus(500);
  }
}
// Aceita as duas grafias da URL (a cadastrada na Zenith é /webhooks/zenith)
app.post(['/webhooks/zenith', '/webhook/zenith'], express.raw({ type: '*/*', limit: '1mb' }), webhookZenith);

// ── Webhook Stripe ──
// Com STRIPE_WEBHOOK_SECRET: valida a assinatura. Sem secret: do corpo só se usa o id do PaymentIntent
// e o estado vem da Stripe por consulta.
const EVENTOS_STRIPE = new Set(['payment_intent.succeeded', 'payment_intent.payment_failed', 'payment_intent.canceled', 'payment_intent.processing', 'charge.refunded', 'charge.dispute.created']);
async function webhookStripe(req, res) {
  const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from('');
  const secret = stripeWhSecret();
  if (secret) {
    const v = validarWebhookStripe({ rawBody: raw, header: req.get('stripe-signature') || '', secret });
    if (!v.ok) {
      if (avisoUmaVez('wh-stripe:' + clientIp(req))) await registrarLog('erro', 'webhook_invalido', { provedor: 'stripe', ip: clientIp(req), mensagem: v.motivo === 'fora_do_prazo' ? 'Timestamp fora do prazo de 5 min' : 'Assinatura não confere' });
      return res.sendStatus(400);
    }
  }
  let ev; try { ev = JSON.parse(raw.toString('utf8')); } catch { return res.sendStatus(400); }
  if (!EVENTOS_STRIPE.has(ev.type)) return res.sendStatus(200);
  const obj = ev.data?.object || {};
  const piId = String(obj.object === 'payment_intent' ? obj.id : (obj.payment_intent || ''));
  try {
    if (secret && ev.id && await store.eventoVisto('stripe:' + ev.id)) return res.sendStatus(200);
    const ref = /^pi_[A-Za-z0-9]+$/.test(piId) ? await store.porPi(piId) : null;
    const pedido = ref ? await store.get(ref) : null;
    if (!pedido || !ehStripe(pedido) || pedido.stripePi !== piId) {
      if (avisoUmaVez('wh-desconhecido:stripe')) await registrarLog('aviso', 'webhook_desconhecido', { provedor: 'stripe', evento: ev.type, pedido: corta(piId, 100) });
      return res.sendStatus(200);
    }
    let status;
    if (ev.type.startsWith('charge.')) status = 'refunded';
    else if (secret) {
      const div = confereStripe(pedido, obj);
      if (div) { await registrarLog('erro', 'webhook_divergente', { ...resumoPedido(pedido), provedor: 'stripe', campo: div, mensagem: 'Evento não confere com o pedido — ignorado' }); return res.sendStatus(200); }
      status = mapearEstadoStripe(obj.status);
      const erro = obj.last_payment_error;
      if (erro) { pedido.motivoFalha = { codigo: corta(erro.decline_code || erro.code, 80), mensagem: corta(erro.message, 300) }; await store.atualizar(pedido); }
    } else {
      status = await consultarStripe(pedido);
    }
    const falhou = ev.type === 'payment_intent.payment_failed';
    await registrarLog(falhou ? 'aviso' : 'info', falhou ? 'cartao_recusado' : 'webhook', { ...resumoPedido(pedido), provedor: 'stripe', evento: ev.type, status,
      codigo: falhou ? pedido.motivoFalha?.codigo : undefined, mensagem: falhou ? pedido.motivoFalha?.mensagem : secret ? undefined : 'Sem secret — estado confirmado por consulta à Stripe' });
    // cartão recusado: o cliente pode tentar de novo no mesmo formulário (o PaymentIntent continua aberto)
    if (status !== 'pending') { cacheStatus(pedido.id, status, 10 * 60e3); await registrarStatus(pedido, status, 'webhook'); }
    if (secret && ev.id) await store.marcarEvento('stripe:' + ev.id);
    res.sendStatus(200);
  } catch (e) {
    log('[webhook stripe] erro', e.message);
    res.sendStatus(500);
  }
}
app.post(['/webhooks/stripe', '/webhook/stripe'], express.raw({ type: '*/*', limit: '1mb' }), webhookStripe);

app.use(express.json({ limit: '200kb' }));

app.get('/config', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  let metodos = [];
  if (TEM_ZENITH) { try { metodos = metodosLiberados(await catalogo()); } catch { /* registado em catalogo() */ } }
  res.json({
    produto: PRODUTO, moeda: MOEDA, pais: PAIS,
    precos: PRECOS, orderBump: ORDER_BUMP, orderBumpCartinha: ORDER_BUMP_CARTINHA,
    pixelId: PIXEL_ID, tiktokPixelId: TIKTOK_PIXEL,
    metodos: metodos.filter(codigoOk),
    stripe: TEM_STRIPE ? { pk: STRIPE_PK } : null,
  });
});

const MSG = {
  email: 'Ingresá un correo válido.',
  nome: 'Ingresá tu nombre y apellido (p. ej. María García).',
  rede: 'No se pudo conectar con el sistema de pago. Intentalo de nuevo: no te vamos a cobrar dos veces.',
  geral: 'No se pudo crear el pago. Intentalo de nuevo.',
  indisponivelPg: 'El pago no está disponible en este momento. Intentalo de nuevo en unos minutos.',
};

// ─────────────────────────── Pagamento Zenith (Payments API, server-to-server) ───────────────────────────
// A página escolhe um código que o catálogo da conta devolveu (ex.: bank-transfer). O servidor calcula o valor,
// cria o checkout com uma Idempotency-Key (UUID) guardada por intenção e devolve ao browser só a ação pública
// (CVU, QR, link…). Retry da mesma intenção = mesma chave + mesmo payload → a Zenith devolve o mesmo checkout.
// O pedido só fica pago pelo webhook assinado (ou consulta autenticada); nunca pelo browser.
const codigoOk = c => typeof c === 'string' && /^[a-z0-9-]{2,40}$/.test(c) && c !== 'card';
function respostaZenith(pedido) {
  return { reference: pedido.reference, total: pedido.total, metodo: pedido.metodoPago, nextAction: pedido.nextAction || null, confirmacao: !!pedido.confirmacao };
}
app.post('/pagamento/zenith', async (req, res) => {
  const t0 = Date.now();
  const b = req.body || {};
  const codigo = codigoOk(b.metodo) ? b.metodo : null;
  const quizData = typeof b.quizData === 'object' && b.quizData ? b.quizData : {};
  const flags = { obExtras: !!b.obExtras, obCartinha: !!b.obCartinha, addon_colorir: !!b.addon_colorir, addon_expressa: !!b.addon_expressa };
  const amount = calcularTotalGr({ quizData, ...flags });
  const total = emEuros(amount);
  const email = String(b.email || '').trim().toLowerCase();
  const nome = normalizarNome(b.nome);
  const intentId = String(b.intentId || '');
  const ctx = { metodo: codigo, email: corta(email), cliente: corta(b.nome), crianca: corta(quizData.child_name_full), total };

  if (!codigo || !/^[A-Za-z0-9_-]{8,80}$/.test(intentId)) return res.status(400).json({ erro: MSG.geral });
  if (!isEmail(email)) { await registrarFalha(req, 'email_invalido', { ...ctx, mensagem: 'E-mail inválido (servidor)' }); return res.status(400).json({ code: 'EMAIL_INVALIDO', erro: MSG.email }); }
  if (!nome) { await registrarFalha(req, 'nome_invalido', { ...ctx, mensagem: 'Nome e apelido inválidos (servidor)' }); return res.status(400).json({ code: 'NOME_INVALIDO', erro: MSG.nome }); }
  if (!TEM_ZENITH) { await registrarFalha(req, 'sem_chave', { ...ctx, mensagem: 'ZENITH_PUBLIC_KEY / ZENITH_SECRET_KEY não configuradas' }); return res.status(503).json({ erro: MSG.indisponivelPg }); }

  // Disponibilidade em runtime: só um código devolvido para AR/ARS/ambiente, dentro dos limites publicados
  const [catR, intentR] = await Promise.allSettled([catalogo(), store.intent(intentId)]);
  if (catR.status === 'rejected') { await registrarFalha(req, 'zenith_sem_resposta', { ...ctx, mensagem: 'Catálogo indisponível: ' + catR.reason?.message }); return res.status(503).json({ erro: MSG.indisponivelPg }); }
  const item = (catR.value?.items || []).find(i => i.code === codigo);
  if (!item) { await registrarFalha(req, 'metodo_indisponivel', { ...ctx, mensagem: `${codigo} não está liberado para ${PAIS}/${MOEDA}/${ZENITH_ENV}` }); return res.status(422).json({ erro: MSG.indisponivelPg }); }
  const lim = item.amountLimits || {};
  if ((lim.minimumAmount && amount < lim.minimumAmount) || (lim.maximumAmount && amount > lim.maximumAmount)) {
    await registrarFalha(req, 'metodo_indisponivel', { ...ctx, mensagem: `Valor fora da faixa do método (${lim.minimumAmountFormatted || lim.minimumAmount} – ${lim.maximumAmountFormatted || lim.maximumAmount})` });
    return res.status(422).json({ erro: MSG.indisponivelPg });
  }

  // Uma intenção = uma chave + um payload, guardados antes de chamar a Zenith (retry nunca duplica)
  const assinatura = sha256(JSON.stringify([codigo, amount, email, nome]));
  let intent = intentR.status === 'fulfilled' ? intentR.value : null;
  if (intent && intent.hash !== assinatura) return res.status(409).json({ code: 'INTENCAO_ALTERADA', erro: MSG.geral });
  if (intent?.resposta) {
    const p = await store.get(intent.resposta.reference).catch(() => null);
    return res.json(p ? respostaZenith(p) : intent.resposta);
  }
  if (!intent) {
    const reference = 'sh-ar-' + Date.now().toString(36) + '-' + crypto.randomBytes(3).toString('hex');
    intent = {
      hash: assinatura, reference, chave: crypto.randomUUID(), criadoEm: new Date().toISOString(),
      payload: {
        amount, currency: MOEDA, country: PAIS, environment: ZENITH_ENV, paymentMethod: codigo, referenceId: reference,
        customerName: nome, customerEmail: email,
        returnUrl: `${SITE_URL}/?retorno=pagamento&ref=${reference}`, cancelUrl: `${SITE_URL}/?cancelado=1`,
        metadata: { customerName: nome, customerEmail: email },
      },
    };
    await store.salvarIntent(intentId, intent);
  }
  const { reference, payload, chave } = intent;

  let r; const tZ = Date.now();
  for (let tentativa = 1; ; tentativa++) {
    try { r = await zenith.criarCheckout(payload, chave); break; }
    catch (e) {
      if (e instanceof ZenithError && e.incerto && tentativa < 2) { await espera(800); continue; } // mesma chave e mesmo payload
      const code = e.code;
      await registrarFalha(req, e.incerto ? 'zenith_sem_resposta' : 'zenith_recusou', { ...ctx, reference, http: e.http, codigo: corta(code, 60),
        mensagem: corta(e.message, 300) + (Array.isArray(e.details) && e.details.length ? ' · campos: ' + e.details.join(', ') : '') });
      // resultado incerto: a intenção fica guardada; o retry da página usa a mesma chave e não duplica
      if (e.incerto) return res.status(502).json({ code: 'INCERTO', erro: MSG.rede });
      if (code === 'CUSTOMER_EMAIL_INVALID') return res.status(400).json({ code: 'EMAIL_INVALIDO', erro: MSG.email });
      if (code === 'CUSTOMER_NAME_INVALID' || code === 'CUSTOMER_NAME_REQUIRED') return res.status(400).json({ code: 'NOME_INVALIDO', erro: MSG.nome });
      if (code === 'IDEMPOTENCY_KEY_CONFLICT') { await store.salvarIntent(intentId, { hash: 'descartada' }).catch(() => {}); return res.status(409).json({ code: 'INTENCAO_ALTERADA', erro: MSG.geral }); }
      return res.status(502).json({ erro: MSG.indisponivelPg });
    }
  }

  const ck = r.checkout || {};
  const div = !ck.id ? 'checkout.id' : ck.referenceId !== reference ? 'referenceId' : confere({ reference, amount, currency: MOEDA }, ck);
  if (div) {
    await registrarFalha(req, 'zenith_recusou', { ...ctx, reference, mensagem: `Checkout devolvido não confere com o pedido (${div})` });
    return res.status(502).json({ erro: MSG.indisponivelPg });
  }
  const pedido = {
    id: reference, reference, metodo: 'zenith', metodoPago: codigo, status: 'pendente', amount, currency: MOEDA, total, email, nome,
    checkoutId: String(ck.id), nextAction: nextActionPublica(r.nextAction), confirmacao: !!(r.confirmationRequired || r.nextAction?.confirmationRequired),
    ...flags, quizData, utms: b.utms || {}, fbp: b.fbp || null, fbc: b.fbc || null, criadoEm: new Date().toISOString(),
    ip: clientIp(req) || null, ua: corta(req.get('user-agent'), 300) || null, pagina: corta(req.get('referer'), 300) || null,
  };
  const resposta = respostaZenith(pedido);
  const extras = [flags.addon_colorir && 'Colorir', flags.addon_expressa && 'Expressa', flags.obExtras && '+2 Histórias', flags.obCartinha && 'Cartinha'].filter(Boolean).join(', ');
  await comTimeout(Promise.all([
    store.salvar(pedido).catch(e => log('[pedidos] ERRO ao guardar:', e.message, pedido.id)),
    store.salvarIntent(intentId, { ...intent, resposta: { reference } }).catch(e => log('[intent] erro', e.message)),
    registrarLog('info', 'checkout_criado', { ...resumoPedido(pedido), metodo: codigo, extras, origem_utm: b.utms?.utm_source, ip: clientIp(req),
      mensagem: `Servidor ${Date.now() - t0} ms (Zenith ${Date.now() - tZ} ms)${pedido.nextAction ? '' : ' · dados da transferência ainda a caminho'}` }),
  ]), 5000);
  res.json(resposta);
  // regra do dono: pagamento gerado = compra no Facebook (uma vez por pedido)
  marcarGerado(pedido, req, 'gerado').catch(e => log('[gerado] erro', e.message));
});

// "Ya transferí": só quando a Zenith pediu confirmação manual (confirmationRequired). Não marca como pago.
app.post('/pagamento/zenith/confirmar', async (req, res) => {
  const ref = String(req.body?.reference || '');
  if (!/^[A-Za-z0-9_-]{6,120}$/.test(ref)) return res.status(400).json({});
  const pedido = await store.get(ref).catch(() => null);
  if (!pedido || pedido.metodo !== 'zenith' || !pedido.checkoutId || !pedido.confirmacao) return res.status(404).json({});
  try {
    await zenith.confirmarTransferencia(pedido.checkoutId);
    await registrarLog('info', 'transferencia_informada', { ...resumoPedido(pedido), mensagem: 'Cliente informou que transferiu (confirm-transfer)' });
    res.json({ ok: true });
  } catch (e) {
    await registrarFalha(req, 'zenith_recusou', { ...resumoPedido(pedido), http: e.http, codigo: corta(e.code, 60), mensagem: 'confirm-transfer: ' + corta(e.message, 200) });
    res.status(502).json({ erro: MSG.rede });
  }
});

// ─────────────────────────── Cartão (Stripe Payment Element) ───────────────────────────
// O formulário do cartão abre já no browser (deferred intent); ao clicar em Pagar a página chama esta rota,
// que cria o PaymentIntent com o valor calculado aqui. O mesmo intentId (retry, duplo clique) devolve o mesmo
// PaymentIntent (Idempotency-Key = 'pi-' + reference): nunca cobra duas vezes. Recusa → o cliente tenta de
// novo no mesmo formulário, com o mesmo PaymentIntent.
app.post('/pagamento/cartao', async (req, res) => {
  const t0 = Date.now();
  const b = req.body || {};
  const quizData = typeof b.quizData === 'object' && b.quizData ? b.quizData : {};
  const flags = { obExtras: !!b.obExtras, obCartinha: !!b.obCartinha, addon_colorir: !!b.addon_colorir, addon_expressa: !!b.addon_expressa };
  const amount = calcularTotalGr({ quizData, ...flags });
  const total = emEuros(amount);
  const email = String(b.email || '').trim().toLowerCase();
  const nome = normalizarNome(b.nome);
  const intentId = String(b.intentId || '');
  const ctx = { metodo: 'cartao', email: corta(email), cliente: corta(b.nome), crianca: corta(quizData.child_name_full), total };

  if (!/^[A-Za-z0-9_-]{8,80}$/.test(intentId)) return res.status(400).json({ erro: MSG.geral });
  if (!isEmail(email)) { await registrarFalha(req, 'email_invalido', { ...ctx, mensagem: 'E-mail inválido (servidor)' }); return res.status(400).json({ code: 'EMAIL_INVALIDO', erro: MSG.email }); }
  if (!nome) { await registrarFalha(req, 'nome_invalido', { ...ctx, mensagem: 'Nome e apelido inválidos (servidor)' }); return res.status(400).json({ code: 'NOME_INVALIDO', erro: MSG.nome }); }
  if (!TEM_STRIPE) { await registrarFalha(req, 'sem_chave', { ...ctx, mensagem: 'STRIPE_SECRET_KEY / STRIPE_PUBLISHABLE_KEY não configuradas' }); return res.status(503).json({ erro: MSG.indisponivelPg }); }

  const assinatura = sha256(JSON.stringify(['cartao', amount, email, nome]));
  let intent = await store.intent(intentId).catch(() => null);
  if (intent && intent.hash !== assinatura) return res.status(409).json({ code: 'INTENCAO_ALTERADA', erro: MSG.geral });
  if (intent?.cartao) return res.json(intent.cartao);
  const reference = intent?.reference || ('sh-ar-' + Date.now().toString(36) + '-' + crypto.randomBytes(3).toString('hex'));
  intent = { hash: assinatura, reference, criadoEm: new Date().toISOString() };
  await store.salvarIntent(intentId, intent).catch(e => log('[intent] erro ao guardar', e.message));

  let pi; const tS = Date.now();
  for (let tentativa = 1; ; tentativa++) {
    try {
      pi = await stripe.criarPaymentIntent({
        amount, currency: MOEDA.toLowerCase(), payment_method_types: ['card'],
        description: `${PRODUTO.nome} — pedido ${reference}`, receipt_email: email, statement_descriptor_suffix: STRIPE_DESCRITOR,
        metadata: { reference, site: 'tu-historia-ar' },
      }, 'pi-' + reference);
      break;
    } catch (e) {
      if (e.incerto && tentativa < 2) { await espera(800); continue; } // mesma Idempotency-Key: não duplica
      await registrarFalha(req, e.incerto ? 'stripe_sem_resposta' : 'cobranca_falhou', { ...ctx, provedor: 'stripe', reference, http: e.http, codigo: corta(e.code, 60), mensagem: corta(e.message, 300) });
      if (e.incerto) return res.status(502).json({ code: 'INCERTO', erro: MSG.rede });
      return res.status(502).json({ erro: MSG.indisponivelPg });
    }
  }

  const resposta = { reference, total, clientSecret: pi.client_secret };
  const pedido = {
    id: reference, reference, metodo: 'cartao', metodoPago: 'cartao', status: 'pendente', amount, currency: MOEDA, total, email, nome,
    stripePi: pi.id, ...flags, quizData, utms: b.utms || {}, fbp: b.fbp || null, fbc: b.fbc || null, criadoEm: new Date().toISOString(),
    ip: clientIp(req) || null, ua: corta(req.get('user-agent'), 300) || null, pagina: corta(req.get('referer'), 300) || null,
  };
  const extras = [flags.addon_colorir && 'Colorir', flags.addon_expressa && 'Expressa', flags.obExtras && '+2 Histórias', flags.obCartinha && 'Cartinha'].filter(Boolean).join(', ');
  await comTimeout(Promise.all([
    store.salvar(pedido).catch(e => log('[pedidos] ERRO ao guardar:', e.message, pedido.id)),
    store.ligarPi(pi.id, reference).catch(() => {}),
    store.salvarIntent(intentId, { ...intent, cartao: resposta }).catch(e => log('[intent] erro', e.message)),
    registrarLog('info', 'cartao_aberto', { ...resumoPedido(pedido), metodo: 'cartao', extras, origem_utm: b.utms?.utm_source, ip: clientIp(req),
      mensagem: `Servidor ${Date.now() - t0} ms (Stripe ${Date.now() - tS} ms)` }),
  ]), 5000);
  res.json(resposta);
});

// Falhas detetadas na própria página. Lista fechada de campos.
const limiteFalhas = new Map(); // ip -> { n, ate }
app.post('/registrar-falha', express.text({ type: '*/*', limit: '4kb' }), async (req, res) => {
  res.sendStatus(204);
  const ip = clientIp(req), agora = Date.now();
  const l = limiteFalhas.get(ip);
  if (l && l.ate > agora && l.n >= 20) return;
  limiteFalhas.set(ip, l && l.ate > agora ? { n: l.n + 1, ate: l.ate } : { n: 1, ate: agora + 10 * 60e3 });
  if (limiteFalhas.size > 5000) limiteFalhas.clear();
  let d = {}; try { d = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {}); } catch { return; }
  const tipos = {
    email_invalido: 'E-mail recusado pela página', nome_invalido: 'Nome e apelido recusados pela página',
    pagamento_falhou: 'Pagamento não concluído no formulário', sessao_origin: 'Página fora da origin autorizada',
    stripe_js: 'Formulário do cartão (Stripe) não carregou',
  };
  if (!tipos[d.tipo]) return;
  await registrarFalha(req, d.tipo, {
    email: corta(d.email), cliente: corta(d.nome), total: Number(d.total) || undefined, pedido: corta(d.checkout, 100),
    codigo: corta(d.erroCodigo, 80), mensagem: tipos[d.tipo] + (d.erroMensagem ? ': ' + corta(d.erroMensagem, 200) : ''),
  });
});

app.get('/status/:id', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const id = req.params.id;
  if (!/^[A-Za-z0-9_-]{6,120}$/.test(id)) return res.status(404).json({ status: 'not_found' });

  const c = statusCache.get(id);
  if (c && c.ate > Date.now()) return res.json({ status: c.status });

  try {
    const pedido = await store.get(id);
    if (!pedido) return res.status(404).json({ status: 'not_found' });
    if (pedido.status === 'pago') { cacheStatus(id, 'approved', 10 * 60e3); return res.json({ status: 'approved' }); }
    const status = await consultarCheckout(pedido);
    // AR: a CVU pode chegar depois da criação — com o pedido pendente e sem dados, pede o refresh à Zenith
    if (status === 'pending' && pedido.metodo === 'zenith' && !pedido.nextAction && pedido.checkoutId) {
      try {
        const r = await zenith.refresh(pedido.checkoutId);
        const na = nextActionPublica(r.nextAction);
        if (na) { pedido.nextAction = na; await store.atualizar(pedido); }
      } catch (e) { if (avisoUmaVez('refresh:' + id)) await registrarLog('aviso', 'zenith_consulta', { pedido: id, http: e.http, codigo: e.code, mensagem: 'refresh: ' + e.message }); }
    }
    if (!(status === 'pending' && pedido.metodo === 'zenith' && !pedido.nextAction)) cacheStatus(id, status, status === 'pending' ? 4000 : 10 * 60e3);
    await registrarStatus(pedido, status, 'consulta');
    res.json({ status: status === 'refunded' ? 'rejected' : status, ...(pedido.metodo === 'zenith' && status === 'pending' ? { nextAction: pedido.nextAction || null } : {}) });
  } catch (e) {
    log('[zenith] erro ao consultar', id, e.message);
    if (avisoUmaVez('consulta:' + id)) await registrarLog('aviso', 'zenith_consulta', { pedido: id, http: e.http, codigo: e.code, mensagem: e.message });
    res.json({ status: 'pending' });
  }
});

// ─────────────────────────── /admin ───────────────────────────
// A página fica em public/admin/ (sem dados). Os dados vêm de /api/admin/*, que exige
// sessão: um cookie assinado com a ADMIN_SENHA (trocar a senha encerra todas as sessões).
const COOKIE = 'sh_admin';
const SESSAO_MS = 30 * 86400 * 1000;
const tokenSessao = exp => exp + '.' + crypto.createHmac('sha256', ADMIN_SENHA).update('sessao:' + exp).digest('hex');

function sessaoOk(req) {
  if (!ADMIN_SENHA) return false;
  const m = new RegExp('(?:^|;\\s*)' + COOKIE + '=([^;]+)').exec(req.get('cookie') || '');
  if (!m) return false;
  const exp = m[1].split('.')[0];
  if (!/^\d{13}$/.test(exp) || Number(exp) < Date.now()) return false;
  const esperado = tokenSessao(exp);
  return esperado.length === m[1].length && crypto.timingSafeEqual(Buffer.from(esperado), Buffer.from(m[1]));
}
function exigeSessao(req, res, next) {
  res.set('Cache-Control', 'no-store');
  if (!ADMIN_SENHA) return res.status(503).json({ erro: 'Defina a variável ADMIN_SENHA na Vercel para ativar o painel.' });
  if (!sessaoOk(req)) return res.status(401).json({ erro: 'Sessão expirada.' });
  next();
}

const tentativas = new Map(); // ip -> { n, ate }
app.post('/api/admin/login', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!ADMIN_SENHA) return res.status(503).json({ erro: 'Defina a variável ADMIN_SENHA na Vercel para ativar o painel.' });
  const ip = clientIp(req), agora = Date.now();
  let t = tentativas.get(ip);
  if (!t || t.ate < agora) t = { n: 0, ate: agora + 15 * 60e3 };
  if (t.n >= 10) {
    if (avisoUmaVez('bloq:' + ip)) await registrarLog('erro', 'admin_bloqueado', { ip, mensagem: '10 senhas erradas — login bloqueado por 15 min' });
    return res.status(429).json({ erro: 'Muitas tentativas. Aguarde 15 minutos.' });
  }
  const senha = String(req.body?.senha || '');
  if (!crypto.timingSafeEqual(Buffer.from(sha256(senha)), Buffer.from(sha256(ADMIN_SENHA)))) {
    t.n++; tentativas.set(ip, t);
    await registrarLog('aviso', 'admin_senha_errada', { ip, tentativa: t.n, navegador: corta(req.get('user-agent'), 120) });
    await espera(600);
    return res.status(401).json({ erro: 'Senha incorreta.' });
  }
  tentativas.delete(ip);
  await registrarLog('info', 'admin_login', { ip, navegador: corta(req.get('user-agent'), 120) });
  res.cookie(COOKIE, tokenSessao(agora + SESSAO_MS), { httpOnly: true, secure: req.secure, sameSite: 'strict', path: '/', maxAge: SESSAO_MS });
  res.sendStatus(204);
});
app.post('/api/admin/logout', (req, res) => { res.clearCookie(COOKIE, { path: '/' }); res.sendStatus(204); });
app.get('/api/admin/sessao', exigeSessao, (req, res) => res.sendStatus(204));

// Pedidos que ficaram sem resposta (cliente fechou a página): confere na Zenith
async function conferirPendentes() {
  const lista = (await store.pendentes()).filter(p => Date.now() - p.criado > 60 * 1000).slice(0, 25);
  await Promise.all(lista.map(async ({ id, criado }) => {
    try {
      const pedido = await store.get(id);
      // pedidos de outra moeda (dados antigos no banco) não são consultados na Zenith
      if (!pedido || pedido.currency !== MOEDA || !ehDesteSite(pedido)) return store.encerrar(id, 'expired');
      if (ehZenith(pedido) && !pedido.checkoutId && Date.now() - criado > 3600e3) return store.encerrar(id, 'expired');
      const s = await consultarCheckout(pedido);
      // cartão aberto e não pago (ou recusado e abandonado) há mais de 1 h: encerra
      if (ehStripe(pedido) && s === 'pending' && Date.now() - criado > 3600e3) return registrarStatus(pedido, pedido.motivoFalha ? 'rejected' : 'expired', 'admin');
      if (s === 'pending' && Date.now() - criado > 2 * 86400 * 1000) return store.encerrar(id, 'expired');
      await registrarStatus(pedido, s, 'admin');
    } catch (e) { log('[admin] erro ao conferir', id, e.message); }
  }));
}

app.get('/api/admin/pedidos', exigeSessao, async (req, res) => {
  if (env.VERCEL && !REDIS_URL) {
    return res.status(503).json({ erro: 'Banco de pedidos não ligado. Na Vercel: Storage → Upstash (Redis) → Connect ao projeto, e faça redeploy.' });
  }
  try {
    if (TEM_ZENITH) await comTimeout(conferirPendentes(), 8000);
    // Diagnóstico da Zenith para o topo do painel (consulta o catálogo agora, sem cache)
    const zen = { chaves: TEM_ZENITH, ambiente: ZENITH_ENV, pais: PAIS, moeda: MOEDA, metodos: [], erro: null, webhookAssinado: !!webhookSecret() };
    if (TEM_ZENITH) {
      try {
        const d = await zenith.metodos({ country: PAIS, currency: MOEDA, environment: ZENITH_ENV });
        catalogoCache = { ate: Date.now() + 10 * 60e3, dados: d };
        zen.metodos = metodosLiberados(d);
        zen.conflitos = Array.isArray(d.conflicts) ? d.conflicts.map(c => c.code || c).slice(0, 10) : [];
      } catch (e) { zen.erro = [e.http && 'HTTP ' + e.http, e.code, e.message].filter(Boolean).join(' · '); }
    }
    const [gerados, falhas, logs] = await Promise.all([store.listar('gerados'), store.falhas(), store.logs()]);
    // só os registos deste site (AR / ARS, pela Zenith); pedidos antigos de Portugal, Polónia e
    // Espanha ficam no banco, fora do painel
    const pedidos = gerados.filter(p => p.currency === MOEDA && ehDesteSite(p) && String(p.id).startsWith('sh-ar-')).map(({ fbp, fbc, ip, ua, pagina, ...p }) => p);
    // Diagnóstico da Stripe (cartão): confirma que a chave funciona
    const st = { chaves: TEM_STRIPE, modo: STRIPE_MODO, webhookAssinado: !!stripeWhSecret(), erro: null };
    if (TEM_STRIPE) { try { await stripe.conta(); } catch (e) { st.erro = [e.http && 'HTTP ' + e.http, e.code, e.message].filter(Boolean).join(' · '); } }
    res.json({ pedidos, falhas: falhas.filter(f => f.pais === PAIS).map(({ ip, ...f }) => f), logs: logs.filter(l => l.pais === PAIS), moeda: MOEDA, zenith: zen, stripe: st });
  } catch (e) {
    log('[admin] erro', e.message);
    res.status(500).json({ erro: 'Erro ao carregar os pedidos: ' + e.message });
  }
});

// /admin → /admin/ (o Express trata os dois como a mesma rota, então confere a barra)
app.get('/admin', (req, res, next) => req.originalUrl.split('?')[0] === '/admin' ? res.redirect(302, '/admin/') : next());

app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'], maxAge: '1h', setHeaders(res, f) {
  // navegador sempre revalida; a CDN da Vercel guarda a página perto do cliente (cada deploy limpa esse cache)
  if (f.endsWith('.html')) res.setHeader('Cache-Control', 'public, max-age=0, s-maxage=300, stale-while-revalidate=86400');
} }));
app.use((req, res) => res.status(404).send('Página no encontrada'));

export default app;

// Local: sobe o servidor. Na Vercel (ou nos testes) quem chama o app é a plataforma.
if (!env.VERCEL && !env.SEM_LISTEN) {
  app.listen(PORT, () => {
    log(`Tu Historia (AR) em http://localhost:${PORT}`);
    log(`Zenith ${ZENITH_ENV}${TEM_ZENITH ? '' : ' — FALTA ZENITH_PUBLIC_KEY / ZENITH_SECRET_KEY'}`);
    log(`Pedidos: ${REDIS_URL ? 'Upstash Redis' : 'arquivo local ' + (env.DATA_FILE || 'data/pedidos.json')}`);
    log(webhookSecret() ? 'Webhook: assinatura HMAC validada' : 'Webhook: sem secret — cada aviso é confirmado por consulta à Zenith');
    if (!META_TOKEN) log('Aviso: META_TOKEN vazio — Purchase só pelo Pixel do browser');
    if (!ADMIN_SENHA) log('Aviso: ADMIN_SENHA vazio — /admin desativado');
  });
}
