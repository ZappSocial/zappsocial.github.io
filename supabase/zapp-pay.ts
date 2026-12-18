// Zapp payments: Stripe Checkout for shop items + webhook that records purchases.
// Secrets needed: STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET (SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are built in).
import Stripe from "npm:stripe@17.4.0";
import { createClient } from "npm:@supabase/supabase-js@2.45.4";

const PRODUCTS: Record<string, { product: string; amount: number; label: string }> = {
  hat: { product: "prod_VpMLfdVakDskVd", amount: 299, label: "Avatar decoration" },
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
      const cur = (row?.data ?? {}) as { items?: string[]; log?: unknown[] };
      if ((cur.log ?? []).some((l: any) => l?.s === s.id)) return json({ ok: true, dup: true });
      const items = Array.from(new Set([...(cur.items ?? []), item]));
      const log = [...(cur.log ?? []), { s: s.id, item, amt: s.amount_total, ts: Date.now() }].slice(-200);
      const { error } = await admin.from("docs").upsert({ path, parent: "purchases", data: { items, log }, updated_at: new Date().toISOString() });
      if (error) return json({ error: error.message }, 500);
    }
    return json({ ok: true });
  }

  // app -> us: start a checkout
  const auth = req.headers.get("Authorization")?.replace("Bearer ", "");
  const { data: u } = await admin.auth.getUser(auth ?? "");
  if (!u?.user) return json({ error: "Sign in first." }, 401);
  let body: { item?: string } = {};
  try { body = await req.json(); } catch { /* empty */ }
  const item = String(body.item ?? "");
  const m = item.match(/^(hat):([a-z0-9_-]{1,40})$/);
  if (!m) return json({ error: "That item can't be bought." }, 400);
  const { data: shop } = await admin.from("docs").select("data").eq("path", "config/shop").maybeSingle();
  const free: string[] = (shop?.data as any)?.free ?? ["beta"];
  if (free.includes(m[2])) return json({ error: "That one is free." }, 400);
  const { data: mine } = await admin.from("docs").select("data").eq("path", "purchases/" + u.user.id).maybeSingle();
  if (((mine?.data as any)?.items ?? []).includes(item)) return json({ error: "You already own this." }, 400);
  const p = PRODUCTS[m[1]];
  const name = String((body as any).name ?? p.label).slice(0, 60);
  const session = await stripe.checkout.sessions.create({
    mode: "payment",
    line_items: [{ quantity: 1, price_data: { currency: "usd", unit_amount: p.amount, product: p.product } }],
    metadata: { uid: u.user.id, item },
    payment_intent_data: { metadata: { uid: u.user.id, item, name } },
    client_reference_id: u.user.id,
    success_url: SITE + "#paid-" + encodeURIComponent(item),
    cancel_url: SITE + "#shop",
  });
  return json({ url: session.url });
});
