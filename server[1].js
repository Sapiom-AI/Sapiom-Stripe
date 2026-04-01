/**
 * SAPIOM AI — Stripe Webhook Server
 * ─────────────────────────────────
 * Receives Stripe payment events and broadcasts
 * them live to the Sapiom dashboard via SSE.
 *
 * Deploy options:
 *   A) Railway.app  (free tier, recommended)
 *   B) Render.com   (free tier)
 *   C) Your own VPS (Hetzner / DigitalOcean)
 *
 * Setup:
 *   1. npm install
 *   2. Set environment variables (see .env.example)
 *   3. node server.js
 */

const express     = require('express');
const stripe      = require('stripe')(process.env.STRIPE_SECRET_KEY);
const cors        = require('cors');
const bodyParser  = require('body-parser');

const app  = express();
const PORT = process.env.PORT || 3001;

// ── CORS: allow your Netlify dashboard origin ──────────────
app.use(cors({
  origin: process.env.DASHBOARD_ORIGIN || '*',
  methods: ['GET', 'POST'],
}));

// ── SSE client registry ────────────────────────────────────
// Each connected dashboard tab is a client.
const clients = new Set();

function broadcast(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  clients.forEach(res => {
    try { res.write(payload); } catch (_) { clients.delete(res); }
  });
}

// ── SSE endpoint — dashboard connects here ─────────────────
app.get('/events', (req, res) => {
  res.setHeader('Content-Type',                'text/event-stream');
  res.setHeader('Cache-Control',               'no-cache');
  res.setHeader('Connection',                  'keep-alive');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.flushHeaders();

  // Send a heartbeat every 25s to keep the connection alive
  const heartbeat = setInterval(() => {
    try { res.write(':heartbeat\n\n'); } catch (_) { clearInterval(heartbeat); }
  }, 25000);

  // Send current totals immediately on connect
  res.write(`event: connected\ndata: ${JSON.stringify({ message: 'Sapiom live revenue connected', totals: getStoredTotals() })}\n\n`);

  clients.add(res);
  console.log(`[SSE] Client connected. Total: ${clients.size}`);

  req.on('close', () => {
    clearInterval(heartbeat);
    clients.delete(res);
    console.log(`[SSE] Client disconnected. Total: ${clients.size}`);
  });
});

// ── In-memory revenue store (resets on restart) ───────────
// For persistence, swap this with a Supabase / SQLite write.
const revenueStore = {
  todayTotal:   0,
  monthTotal:   0,
  transactions: [],
};

function getStoredTotals() {
  return {
    todayTotal:   revenueStore.todayTotal,
    monthTotal:   revenueStore.monthTotal,
    transactions: revenueStore.transactions.slice(-20), // last 20
  };
}

function recordTransaction(tx) {
  revenueStore.todayTotal   += tx.amount;
  revenueStore.monthTotal   += tx.amount;
  revenueStore.transactions.unshift(tx);
  if (revenueStore.transactions.length > 200) revenueStore.transactions.pop();
}

// ── Stripe webhook endpoint ────────────────────────────────
// Stripe requires the raw body for signature verification.
app.post(
  '/webhook',
  bodyParser.raw({ type: 'application/json' }),
  (req, res) => {
    const sig    = req.headers['stripe-signature'];
    const secret = process.env.STRIPE_WEBHOOK_SECRET;

    let event;
    try {
      event = stripe.webhooks.constructEvent(req.body, sig, secret);
    } catch (err) {
      console.error('[Webhook] Signature verification failed:', err.message);
      return res.status(400).send(`Webhook Error: ${err.message}`);
    }

    console.log(`[Webhook] Event received: ${event.type}`);

    // ── Handle payment events ──────────────────────────────
    switch (event.type) {

      case 'payment_intent.succeeded': {
        const pi     = event.data.object;
        const amount = pi.amount / 100; // Stripe stores cents
        const currency = pi.currency.toUpperCase();
        const tx = {
          id:          pi.id,
          type:        'payment_intent.succeeded',
          amount,
          currency,
          description: pi.description || 'Payment',
          customer:    pi.customer    || null,
          timestamp:   new Date().toISOString(),
          source:      'Stripe',
        };
        recordTransaction(tx);
        broadcast('revenue', { ...tx, totals: getStoredTotals() });
        console.log(`[Revenue] +${currency} ${amount} — ${tx.description}`);
        break;
      }

      case 'checkout.session.completed': {
        const session = event.data.object;
        const amount  = (session.amount_total || 0) / 100;
        const currency = (session.currency || 'usd').toUpperCase();
        const tx = {
          id:          session.id,
          type:        'checkout.session.completed',
          amount,
          currency,
          description: session.metadata?.product || 'Checkout',
          customer:    session.customer_details?.email || null,
          timestamp:   new Date().toISOString(),
          source:      'Stripe Checkout',
        };
        recordTransaction(tx);
        broadcast('revenue', { ...tx, totals: getStoredTotals() });
        console.log(`[Revenue] +${currency} ${amount} — ${tx.description}`);
        break;
      }

      case 'invoice.payment_succeeded': {
        const invoice  = event.data.object;
        const amount   = invoice.amount_paid / 100;
        const currency = invoice.currency.toUpperCase();
        const tx = {
          id:          invoice.id,
          type:        'invoice.payment_succeeded',
          amount,
          currency,
          description: invoice.description || `Invoice ${invoice.number}`,
          customer:    invoice.customer_email || null,
          timestamp:   new Date().toISOString(),
          source:      'Stripe Invoice',
        };
        recordTransaction(tx);
        broadcast('revenue', { ...tx, totals: getStoredTotals() });
        console.log(`[Revenue] +${currency} ${amount} — ${tx.description} (retainer/subscription)`);
        break;
      }

      case 'customer.subscription.created': {
        const sub = event.data.object;
        broadcast('subscription', {
          id:        sub.id,
          status:    sub.status,
          plan:      sub.items?.data?.[0]?.price?.nickname || 'Subscription',
          amount:    (sub.items?.data?.[0]?.price?.unit_amount || 0) / 100,
          currency:  (sub.currency || 'usd').toUpperCase(),
          timestamp: new Date().toISOString(),
        });
        console.log(`[Subscription] New subscription created: ${sub.id}`);
        break;
      }

      case 'payment_intent.payment_failed': {
        const pi = event.data.object;
        broadcast('failed', {
          id:          pi.id,
          description: pi.description || 'Payment',
          reason:      pi.last_payment_error?.message || 'Unknown',
          timestamp:   new Date().toISOString(),
        });
        break;
      }

      default:
        console.log(`[Webhook] Unhandled event type: ${event.type}`);
    }

    res.json({ received: true });
  }
);

// ── Health check ───────────────────────────────────────────
app.get('/health', (req, res) => {
  res.json({
    status:      'ok',
    clients:     clients.size,
    todayTotal:  revenueStore.todayTotal,
    monthTotal:  revenueStore.monthTotal,
    uptime:      Math.round(process.uptime()) + 's',
  });
});

// ── Start ──────────────────────────────────────────────────
app.listen(PORT, () => {
  console.log(`\n🚀 Sapiom Stripe Webhook Server`);
  console.log(`   Listening on port ${PORT}`);
  console.log(`   SSE endpoint: GET /events`);
  console.log(`   Webhook endpoint: POST /webhook`);
  console.log(`   Health: GET /health\n`);
});
