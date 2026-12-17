// Supabase Edge Function named: zapp-ai
// AI bot builder, AI bot replies, and Discord bot import for Zapp.
// Needs one secret: GEMINI_API_KEY (free key from https://aistudio.google.com/apikey)
const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (b: unknown, s = 200) =>
  new Response(JSON.stringify(b), { status: s, headers: { ...cors, "Content-Type": "application/json" } });

const hits = new Map<string, number[]>();
function tooMany(req: Request) {
  let id = "anon";
  try {
    const p = (req.headers.get("authorization") || "").split(".")[1];
    id = JSON.parse(atob(p.replace(/-/g, "+").replace(/_/g, "/"))).sub || "anon";
  } catch { /* ignore */ }
  const now = Date.now();
  const list = (hits.get(id) || []).filter((t) => now - t < 60000);
  list.push(now);
  hits.set(id, list);
  return list.length > 15;
}

async function gemini(prompt: string, asJson: boolean, max: number) {
  const key = Deno.env.get("GEMINI_API_KEY");
  if (!key) throw new Error("no_key");
  let last = "";
  for (const m of ["gemini-flash-latest", "gemini-2.5-flash", "gemini-2.0-flash"]) {
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": key },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: prompt }] }],
        generationConfig: { maxOutputTokens: max, temperature: 0.9, ...(asJson ? { responseMimeType: "application/json" } : {}) },
      }),
    });
    const t = await r.text();
    if (r.status === 404 || r.status === 400) { last = t; continue; }
    if (r.status === 429) throw new Error("busy");
    if (!r.ok) throw new Error("ai_error " + r.status);
    const j = JSON.parse(t);
    return (j.candidates?.[0]?.content?.parts || []).map((p: { text?: string }) => p.text || "").join("");
  }
  throw new Error("ai_error " + last.slice(0, 120));
}

const RULES = `Replies can use **bold**, *italic* and these variables: {user} (the person), {server}, {channel}, {members} (member count), {args} (text typed after the command), {roll} (1-6), {coin}, {8ball}, {number:1-100}, {random:option one|option two|option three}. Use {random:...} with 5 or more options for jokes, facts, quotes or compliments so answers vary. Keep everything friendly and fine for all ages.`;
const SHAPE = `Return ONLY JSON shaped like {"name":"short name, max 24 chars","emoji":"one emoji","color":"#hex","desc":"one sentence, max 100 chars","cmds":[{"n":"lowercase name: letters, numbers, _ or -","d":"short description","r":"reply text","ai":false}],"keys":[{"k":"keyword","r":"reply","exact":false}],"wel":{"on":false,"t":"welcome text"},"persona":""}. Set "ai": true only on commands that must answer free text (like /ask or /advice); for those, "r" holds short instructions for how to answer. If the bot should chat when someone @mentions it, set "persona" to a one-sentence personality, otherwise "".`;

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "POST only" }, 405);
  if (tooMany(req)) return json({ error: "busy" }, 429);
  let body: Record<string, any> = {};
  try { body = await req.json(); } catch { return json({ error: "bad_request" }, 400); }
  try {
    if (body.action === "bot") {
      const want = String(body.prompt || "").slice(0, 600);
      const base = body.base ? `\nIt is an existing Discord bot. Keep its name, description and exactly these command names, and write a good reply for each:\n${JSON.stringify(body.base).slice(0, 3000)}` : "";
      const out = await gemini(`You design bots for Zapp, a chat app like Discord. Bot request: "${want}".${base}\nMake 2 to 8 commands unless the request says otherwise. ${RULES}\n${SHAPE}`, true, 2048);
      const m = out.match(/\{[\s\S]*\}/);
      if (!m) throw new Error("ai_error bad_json");
      return json({ bot: JSON.parse(m[0]) });
    }
    if (body.action === "reply") {
      const out = await gemini(`You are ${String(body.bot || "a bot").slice(0, 40)}, a bot in the chat app Zapp. Your instructions: ${String(body.persona || "Be helpful and friendly.").slice(0, 600)}\n${String(body.user || "Someone").slice(0, 40)} wrote: "${String(body.input || "").slice(0, 800)}"\nReply in under 90 words. No preamble. Keep it friendly and fine for all ages.`, false, 1024);
      return json({ text: out.trim().slice(0, 1500) });
    }
    if (body.action === "discord") {
      const tok = String(body.token || "").trim(), appId = String(body.appId || "").trim();
      if (tok) {
        const h = { Authorization: "Bot " + tok };
        const ar = await fetch("https://discord.com/api/v10/applications/@me", { headers: h });
        if (!ar.ok) return json({ error: "bad_token" }, 400);
        const a = await ar.json();
        const cr = await fetch(`https://discord.com/api/v10/applications/${a.id}/commands`, { headers: h });
        let cmds: any[] = cr.ok ? await cr.json() : [];
        // Many bots register commands per server, so read those too.
        const gr = await fetch("https://discord.com/api/v10/users/@me/guilds?limit=50", { headers: h });
        const guilds: any[] = gr.ok ? await gr.json() : [];
        const seen = new Set(cmds.map((c: any) => c.name));
        for (const g of guilds.slice(0, 25)) {
          const r2 = await fetch(`https://discord.com/api/v10/applications/${a.id}/guilds/${g.id}/commands`, { headers: h });
          if (!r2.ok) continue;
          for (const c of await r2.json()) if (!seen.has(c.name)) { seen.add(c.name); cmds.push(c); }
        }
        const bu = a.bot || {};
        return json({
          name: bu.username || a.name, desc: a.description || "",
          img: bu.avatar ? `https://cdn.discordapp.com/avatars/${bu.id}/${bu.avatar}.png?size=256` : a.icon ? `https://cdn.discordapp.com/app-icons/${a.id}/${a.icon}.png?size=256` : "",
          cmds: (Array.isArray(cmds) ? cmds : []).filter((c: any) => (c.type || 1) === 1).slice(0, 50)
            .map((c: any) => ({ n: c.name, d: c.description || "", opts: (c.options || []).map((o: any) => o.name) })),
        });
      }
      if (/^\d{15,22}$/.test(appId)) {
        const r = await fetch(`https://discord.com/api/v10/applications/${appId}/rpc`);
        if (!r.ok) return json({ error: "not_found" }, 404);
        const a = await r.json();
        return json({ name: a.name, desc: a.description || "", img: a.icon ? `https://cdn.discordapp.com/app-icons/${a.id}/${a.icon}.png?size=256` : "", cmds: [] });
      }
      return json({ error: "bad_request" }, 400);
    }
    return json({ error: "unknown action" }, 400);
  } catch (e) {
    const m = String((e as Error).message || e);
    return json({ error: m === "no_key" ? "no_key" : m === "busy" ? "busy" : "ai_error" }, m === "no_key" ? 503 : m === "busy" ? 429 : 502);
  }
});
