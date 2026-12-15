// PassTech Pro payments through Frog Racing's PayPal business account (the one the Frog Racing
// store uses) -- see supabase/migrations/20261215000000_plans_credits.sql.
//
//   GET  /api/paypal                         -> what the page needs to show PayPal's buttons:
//        { ready, clientId, env, plans: { pro_user, fabricator_pro, club_pro } (PayPal plan ids or null),
//          creditPacks, currency } -- ready: false until the environment below is set.
//   POST /api/paypal { action: "credits", orderId }       (signed in: Authorization: Bearer <token>)
//        A credit purchase the page's PayPal button captured: checked with PayPal (completed, the
//        price right, made out to this account or body), then recorded once.
//   POST /api/paypal { action: "subscription", subscriptionId }   (signed in)
//        A subscription just approved: checked with PayPal (active, a known plan, this account's),
//        then recorded, running to its next billing date plus GRACE_DAYS.
//   POST /api/paypal  (from PayPal: a webhook event, its signature checked with PayPal)
//        Renewals paid, cancellations, suspensions and expiries keep the plan in step.
//
// The page's buttons write who it's for in custom_id: "credits:<email>:<count>" or
// "credits:body:<body id>:<count>" for an order, the account's email for a subscription.
//
// Vercel environment variables:
//   PAYPAL_CLIENT_ID, PAYPAL_SECRET   the REST app's (developer.paypal.com); never in the page
//   PAYPAL_ENV                        "live" (default) or "sandbox"
//   PAYPAL_PLAN_PRO_USER, PAYPAL_PLAN_FABRICATOR_PRO, PAYPAL_PLAN_CLUB_PRO   the yearly subscription
//                                     plans' ids (P-...): $19, $29 and $99 a year
//   PAYPAL_WEBHOOK_ID                 the webhook's id (PayPal's dashboard), for checking events
//   PAYMENT_SECRET                    the same value as app_settings.payment_secret in the database
//   GRACE_DAYS                        optional, default 3: days a plan runs past a missed renewal
const SUPABASE_URL = process.env.SUPABASE_URL || "https://opltqtjxrzlgucrgznft.supabase.co";
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY || "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Im9wbHRxdGp4cnpsZ3Vjcmd6bmZ0Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTExNjk0NTAsImV4cCI6MjEwNjc0NTQ1MH0.zp9-mI7BUpjIltkZLa707tayiQ-9SvdOomYONU36wPI";
const PAYPAL_API = process.env.PAYPAL_ENV === "sandbox" ? "https://api-m.sandbox.paypal.com" : "https://api-m.paypal.com";
const ORIGINS = ["https://passtechpro.frogracing.us", "https://scrutineering.frogracing.us", "https://logbook.frogracing.us", "https://passtech.frogracing.us",
  "https://rollcage.frogracing.us", "http://localhost:5002", "http://localhost:5003", "http://localhost:5004"];
const GRACE_DAYS = +(process.env.GRACE_DAYS || 3);
const PLANS = () => ({ pro_user: process.env.PAYPAL_PLAN_PRO_USER || null, fabricator_pro: process.env.PAYPAL_PLAN_FABRICATOR_PRO || null,
  club_pro: process.env.PAYPAL_PLAN_CLUB_PRO || null });
// Logbook credits: how many, and their price in USD.
const CREDIT_PACKS = { 1: 15, 10: 100 };
const planFor = (paypalPlanId) => Object.entries(PLANS()).find(([, id]) => id && id === paypalPlanId)?.[0] || null;
const ready = () => !!(process.env.PAYPAL_CLIENT_ID && process.env.PAYPAL_SECRET && process.env.PAYMENT_SECRET);

async function paypalToken() {
  const r = await fetch(PAYPAL_API + "/v1/oauth2/token", {
    method: "POST",
    headers: { Authorization: "Basic " + Buffer.from(process.env.PAYPAL_CLIENT_ID + ":" + process.env.PAYPAL_SECRET).toString("base64"), "Content-Type": "application/x-www-form-urlencoded" },
    body: "grant_type=client_credentials",
  });
  const out = await r.json().catch(() => ({}));
  if (!r.ok || !out.access_token) throw new Error("PayPal refused the app's credentials");
  return out.access_token;
}
async function paypal(path, init) {
  const token = await paypalToken();
  const r = await fetch(PAYPAL_API + path, Object.assign({}, init, { headers: Object.assign({ Authorization: "Bearer " + token, "Content-Type": "application/json" }, (init && init.headers) || {}) }));
  const out = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error("PayPal: " + (out.message || out.name || r.status));
  return out;
}
// A database function, as the server (public key) or as the signed-in caller (their token).
async function rpc(fn, args, auth) {
  const r = await fetch(SUPABASE_URL + "/rest/v1/rpc/" + fn, {
    method: "POST", headers: { apikey: SUPABASE_ANON_KEY, Authorization: auth || "Bearer " + SUPABASE_ANON_KEY, "Content-Type": "application/json" }, body: JSON.stringify(args || {}),
  });
  const out = await r.json().catch(() => null);
  if (!r.ok) throw new Error((out && out.message) || fn + " failed (" + r.status + ")");
  return out;
}
// The signed-in caller's email (their token checked by Supabase).
async function callerEmail(auth) {
  const r = await fetch(SUPABASE_URL + "/auth/v1/user", { headers: { apikey: SUPABASE_ANON_KEY, Authorization: auth } });
  const u = await r.json().catch(() => null);
  if (!r.ok || !u || !u.email) throw Object.assign(new Error("Sign in first"), { status: 401 });
  return u.email.toLowerCase();
}
const endsFrom = (sub) => {
  const next = sub.billing_info && sub.billing_info.next_billing_time;
  return new Date((next ? Date.parse(next) : Date.now()) + GRACE_DAYS * 864e5).toISOString();
};

async function credits(auth, orderId) {
  const email = await callerEmail(auth);
  const order = await paypal("/v2/checkout/orders/" + encodeURIComponent(orderId));
  if (order.status !== "COMPLETED") throw new Error("this payment isn't complete");
  const unit = order.purchase_units && order.purchase_units[0];
  const capture = unit && unit.payments && unit.payments.captures && unit.payments.captures[0];
  const m = /^credits:(?:body:([a-z0-9_-]+)|([^:]+@[^:]+)):(\d+)$/.exec((unit && unit.custom_id) || "");
  if (!m || !capture || capture.status !== "COMPLETED") throw new Error("this isn't a credit purchase");
  const [, body, forEmail, countText] = m;
  const count = +countText;
  if (forEmail && forEmail.toLowerCase() !== email) throw new Error("this purchase is for another account");
  if (body) await rpc("body_account", { p_body: body }, auth); // only its technical director (or Frog Racing) buys a body's
  const price = CREDIT_PACKS[count];
  const paid = +capture.amount.value;
  if (!price || capture.amount.currency_code !== "USD" || Math.abs(paid - price) > 0.005) throw new Error("the amount paid doesn't match the price");
  return rpc("record_credit_purchase", { p_secret: process.env.PAYMENT_SECRET, p: {
    ref: capture.id, email: body ? null : email, body: body || null, count, amount: paid, currency: "USD",
    details: { orderId, payer: order.payer && order.payer.email_address, by: email } } });
}

// Who a subscription is for, from its custom_id: "body:<id>" (Club Pro) or a person's email.
function subscriber(sub) {
  const id = (sub.custom_id || "").trim().toLowerCase();
  const m = /^body:([a-z0-9_-]+)$/.exec(id);
  return m ? { email: null, body: m[1] } : { email: id || null, body: null };
}

async function subscription(auth, subscriptionId) {
  const email = await callerEmail(auth);
  const sub = await paypal("/v1/billing/subscriptions/" + encodeURIComponent(subscriptionId));
  const plan = planFor(sub.plan_id);
  if (!plan) throw new Error("not a PassTech Pro plan");
  const who = subscriber(sub);
  if (plan === "club_pro" ? !who.body : who.email !== email) throw new Error("this subscription is for another account");
  if (who.body) await rpc("body_account", { p_body: who.body }, auth); // only its technical director (or Frog Racing)
  if (!["ACTIVE", "APPROVED"].includes(sub.status)) throw new Error("this subscription isn't active (" + sub.status + ")");
  return rpc("record_subscription", { p_secret: process.env.PAYMENT_SECRET, p: { subscriptionId, ...who, plan, status: "active", endsAt: endsFrom(sub) } });
}

// PayPal's notifications: checked with PayPal, then the subscription brought in step.
async function webhook(req, event) {
  if (!process.env.PAYPAL_WEBHOOK_ID) throw new Error("not set up (PAYPAL_WEBHOOK_ID)");
  const hd = (k) => req.headers[k];
  const check = await paypal("/v1/notifications/verify-webhook-signature", { method: "POST", body: JSON.stringify({
    auth_algo: hd("paypal-auth-algo"), cert_url: hd("paypal-cert-url"), transmission_id: hd("paypal-transmission-id"),
    transmission_sig: hd("paypal-transmission-sig"), transmission_time: hd("paypal-transmission-time"),
    webhook_id: process.env.PAYPAL_WEBHOOK_ID, webhook_event: event }) });
  if (check.verification_status !== "SUCCESS") throw Object.assign(new Error("not from PayPal"), { status: 400 });
  const r = event.resource || {};
  const type = event.event_type || "";
  const subId = type.startsWith("BILLING.SUBSCRIPTION.") ? r.id : type === "PAYMENT.SALE.COMPLETED" ? r.billing_agreement_id : null;
  if (!subId) return { ignored: type };
  const sub = await paypal("/v1/billing/subscriptions/" + encodeURIComponent(subId));
  const plan = planFor(sub.plan_id);
  if (!plan) return { ignored: "not a PassTech Pro plan" };
  const ended = ["CANCELLED", "SUSPENDED", "EXPIRED"].includes(sub.status);
  return rpc("record_subscription", { p_secret: process.env.PAYMENT_SECRET, p: {
    subscriptionId: subId, ...subscriber(sub), plan,
    status: ended ? "cancelled" : "active",
    // Cancelled: it runs to the end of what was paid; expired: it ends now.
    endsAt: sub.status === "EXPIRED" ? new Date().toISOString() : ended ? null : endsFrom(sub),
    payment: type === "PAYMENT.SALE.COMPLETED" ? { ref: r.id, amount: r.amount && r.amount.total, currency: r.amount && r.amount.currency } : null } });
}

module.exports = async function handler(req, res) {
  const origin = req.headers.origin;
  if (origin && ORIGINS.includes(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
  }
  if (req.method === "OPTIONS") return res.status(204).end();
  if (req.method === "GET") {
    return res.status(200).json({ ready: ready(), clientId: process.env.PAYPAL_CLIENT_ID || null, env: process.env.PAYPAL_ENV === "sandbox" ? "sandbox" : "live",
      plans: PLANS(), creditPacks: CREDIT_PACKS, currency: "USD" });
  }
  if (req.method !== "POST") return res.status(405).json({ error: "GET or POST" });
  if (!ready()) return res.status(503).json({ error: "Payments aren't set up yet" });
  const body = typeof req.body === "string" ? JSON.parse(req.body || "{}") : req.body || {};
  try {
    if (req.headers["paypal-transmission-id"]) return res.status(200).json(await webhook(req, body));
    const auth = req.headers.authorization || "";
    if (!/^Bearer\s+\S+/.test(auth)) return res.status(401).json({ error: "Sign in first" });
    if (body.action === "credits" && body.orderId) return res.status(200).json(await credits(auth, String(body.orderId)));
    if (body.action === "subscription" && body.subscriptionId) return res.status(200).json(await subscription(auth, String(body.subscriptionId)));
    return res.status(400).json({ error: "action: credits (orderId) or subscription (subscriptionId)" });
  } catch (e) {
    return res.status(e.status || 502).json({ error: e.message });
  }
};
