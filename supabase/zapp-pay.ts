// Zapp payments: Stripe Checkout for shop items, bundles and boosts + webhook that records purchases.
// Secrets: STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET (SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are built in).
import Stripe from "npm:stripe@17.4.0";
import { createClient } from "npm:@supabase/supabase-js@2.45.4";

const DECO_PRODUCT = "prod_VpMLfdVakDskVd";
const DEFAULT_PRICES: Record<string, number> = { hat: 299, plate: 299, pfx: 299, bundle: 599, boost: 249 };
const LABEL: Record<string, string> = { hat: "Avatar decoration", plate: "Nameplate", pfx: "Profile effect", bundle: "Profile bundle", boost: "Server Boost" };
const BUNDLES: Record<string, string[]> = {
  sakura: ["hat:sakura", "plate:sakura", "pfx:sakura"],
  lofi: ["hat:moonlit", "plate:starry", "pfx:fireflies"],
  winter: ["hat:frostcrown", "plate:aurora", "pfx:snow"],
  angel: ["hat:angel", "plate:gold", "pfx:stars"],
  haunt: ["hat:souls", "plate:noir", "pfx:embers"],
  noir: ["hat:noir", "plate:noir", "pfx:noir"],
};
const SITE = "https://zapp-social.com/";
const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...cors, "Content-Type": "application/json" } });

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const key = Deno.env.get("STRIPE_SECRET_KEY");
  if (!key) return json({ error: "Payments aren't set up yet (missing Stripe key)." }, 503);
  const stripe = new Stripe(key, { apiVersion: "2024-11-20.acacia", httpClient: Stripe.createFetchHttpClient() });
  const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
  const url = new URL(req.url);

  // Stripe -> us: payment finished
  if (url.searchParams.get("hook") === "1" || req.headers.get("stripe-signature")) {
    const sig = req.headers.get("stripe-signature");
    const secret = Deno.env.get("STRIPE_WEBHOOK_SECRET");
    if (!sig || !secret) return json({ error: "no signature" }, 400);
    const raw = await req.text();
    let ev: Stripe.Event;
    try {
      ev = await stripe.webhooks.constructEventAsync(raw, sig, secret, undefined, Stripe.createSubtleCryptoProvider());
    } catch (_e) {
      return json({ error: "bad signature" }, 400);
    }
    if (ev.type === "checkout.session.completed" || ev.type === "checkout.session.async_payment_succeeded") {
      const s = ev.data.object as Stripe.Checkout.Session;
      if (s.payment_status !== "paid") return json({ ok: true, pending: true });
      const uid = s.metadata?.uid, item = s.metadata?.item;
      if (!uid || !item) return json({ ok: true, skipped: true });
      const path = "purchases/" + uid;
      const { data: row } = await admin.from("docs").select("data").eq("path", path).maybeSingle();
      const cur = (row?.data ?? {}) as { items?: string[]; log?: any[]; boosts?: number };
      if ((cur.log ?? []).some((l: any) => l?.s === s.id)) return json({ ok: true, dup: true });
      let items = cur.items ?? [], boosts = +(cur.boosts ?? 0);
      const [kind, id] = item.split(":");
      if (kind === "boost") boosts += Math.max(1, Math.min(10, parseInt(id) || 1));
      else if (kind === "bundle") items = [...items, ...(BUNDLES[id] ?? [])];
      else items = [...items, item];
      const log = [...(cur.log ?? []), { s: s.id, item, amt: s.amount_total, ts: Date.now() }].slice(-200);
      const { error } = await admin.from("docs").upsert({ path, parent: "purchases", data: { ...cur, items: Array.from(new Set(items)), boosts, log }, updated_at: new Date().toISOString() });
      if (error) return json({ error: error.message }, 500);
    }
    return json({ ok: true });
  }

  // app -> us: start a checkout
  const auth = req.headers.get("Authorization")?.replace("Bearer ", "");
  const { data: u } = await admin.auth.getUser(auth ?? "");
  if (!u?.user) return json({ error: "Sign in first." }, 401);
  let body: { item?: string; name?: string } = {};
  try { body = await req.json(); } catch { /* empty */ }
  const item = String(body.item ?? "");
  const m = item.match(/^(hat|plate|pfx|bundle|boost):([a-z0-9_-]{1,40})$/);
  if (!m) return json({ error: "That item can't be bought." }, 400);
  const [, kind, id] = m;
  if (kind === "bundle" && !BUNDLES[id]) return json({ error: "That bundle doesn't exist." }, 400);
  const { data: shop } = await admin.from("docs").select("data").eq("path", "config/shop").maybeSingle();
  const cfg = (shop?.data ?? {}) as { freeIds?: string[]; prices?: Record<string, number> };
  const prices = { ...DEFAULT_PRICES, ...(cfg.prices ?? {}) };
  const free = cfg.freeIds ?? ["hat:beta"];
  if (kind !== "boost" && kind !== "bundle" && free.includes(item)) return json({ error: "That one is free." }, 400);
  const { data: mine } = await admin.from("docs").select("data").eq("path", "purchases/" + u.user.id).maybeSingle();
  const owned: string[] = (mine?.data as any)?.items ?? [];
  if (kind === "bundle" ? BUNDLES[id].every((x) => owned.includes(x)) : kind !== "boost" && owned.includes(item)) return json({ error: "You already own this." }, 400);
  const amount = Math.round(+prices[kind]);
  if (!(amount >= 50)) return json({ error: "That item isn't for sale right now." }, 400);
  const qty = kind === "boost" ? Math.max(1, Math.min(10, parseInt(id) || 1)) : 1;
  const name = String(body.name ?? LABEL[kind]).slice(0, 60);
  const testMode = key.includes("_test_");
  const price_data: Stripe.Checkout.SessionCreateParams.LineItem.PriceData = kind === "hat" && !testMode
    ? { currency: "usd", unit_amount: amount, product: DECO_PRODUCT }
    : { currency: "usd", unit_amount: amount, product_data: { name: `${LABEL[kind]}: ${name}` } };
  let session: Stripe.Checkout.Session;
  try {
  session = await stripe.checkout.sessions.create({
    mode: "payment",
    line_items: [{ quantity: qty, price_data }],
    metadata: { uid: u.user.id, item },
    payment_intent_data: { metadata: { uid: u.user.id, item, name } },
    client_reference_id: u.user.id,
    success_url: SITE + "#paid-" + encodeURIComponent(item),
    cancel_url: SITE + "#shop",
  });
  } catch (e: any) {
    const msg = String(e?.message ?? e);
    if (/payment method types/i.test(msg)) return json({ error: "The Stripe account can't take card payments yet. The account owner needs to finish Stripe's setup tasks (or use a test key)." }, 400);
    if (/No such product/i.test(msg)) return json({ error: "The decoration product isn't in this Stripe mode. Check the product ID." }, 400);
    return json({ error: "Stripe said: " + msg.slice(0, 160) }, 400);
  }
  return json({ url: session.url });
});
