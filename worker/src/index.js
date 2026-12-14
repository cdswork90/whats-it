// What's It — big-AI proxy (Cloudflare Worker, free tier).
// Phone -> this proxy -> Anthropic Claude Haiku (vision) -> answer JSON.
// The Anthropic API key lives ONLY as a Worker secret (ANTHROPIC_API_KEY).
// Never put the key in this file, in the app, in chat, or in GitHub.
//
// Abuse controls (public endpoint, strangers must not burn the card):
// - CORS locked to the What's It site (+ localhost for testing)
// - image size cap, short forced answer (max_tokens)
// - per-IP daily limit + hard global daily cap
//   Counts use the RATE_KV namespace when bound (durable). Without KV they
//   fall back to per-isolate memory (best effort) — bind KV for the hard cap.
// - Anthropic console spend limit ($10/mo) is the final backstop.

const ALLOWED_ORIGINS = new Set([
  "https://cdswork90.github.io",
  "http://localhost:8000",
  "http://127.0.0.1:8000",
]);

const MAX_IMAGE_B64 = 1_500_000; // ~1.1 MB decoded; app sends ~768px JPEG
const PER_IP_DAILY = 60;
const GLOBAL_DAILY_CAP = 2000; // ~$0.38/day at Haiku research pricing

const PROMPT = [
  "You identify the main item in this photo for a pricing app.",
  "Reply with ONLY a JSON object, no other text:",
  '{"item":"short plain name, include brand/model/year only if readable in the photo",',
  '"confidence":0.0-1.0,',
  '"private_lo":typical used private-party sale price low USD number or null,',
  '"private_hi":typical used private-party sale price high USD number or null,',
  '"new_lo":typical buy-new retail low USD number or null,',
  '"new_hi":typical buy-new retail high USD number or null,',
  '"store":"best retail store type for buying new, e.g. Home Depot",',
  '"fix":"one short sentence: first step to fix/repair it if broken, or care tip for an animal",',
  '"priceless":true only if it is a wild animal/person/landmark not for sale}',
  "Never invent a brand, model, or year you cannot read. If unsure what it is,",
  "lower confidence and name the most likely item. Prices are typical ranges,",
  "not live quotes.",
].join(" ");

function cors(origin) {
  return {
    "Access-Control-Allow-Origin": ALLOWED_ORIGINS.has(origin) ? origin : "https://cdswork90.github.io",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Vary": "Origin",
  };
}

function json(body, status, origin) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...cors(origin) },
  });
}

// In-memory fallback counters (per isolate) when KV is not bound.
const memCounts = new Map();
async function bump(env, key, limit) {
  if (env.RATE_KV) {
    const cur = parseInt((await env.RATE_KV.get(key)) || "0", 10);
    if (cur >= limit) return false;
    await env.RATE_KV.put(key, String(cur + 1), { expirationTtl: 60 * 60 * 36 });
    return true;
  }
  const cur = memCounts.get(key) || 0;
  if (cur >= limit) return false;
  memCounts.set(key, cur + 1);
  return true;
}

function cleanNumber(v) {
  if (typeof v === "number" && v < 0) return null;
  const n = typeof v === "number" ? v : parseFloat(String(v).replace(/[^0-9.]/g, ""));
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : null;
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin") || "";
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(origin) });
    if (request.method !== "POST") return json({ error: "POST only" }, 405, origin);
    if (origin && !ALLOWED_ORIGINS.has(origin)) return json({ error: "origin not allowed" }, 403, origin);
    if (!env.ANTHROPIC_API_KEY) return json({ error: "proxy not configured" }, 503, origin);

    let body;
    try { body = await request.json(); } catch { return json({ error: "bad json" }, 400, origin); }
    const image = typeof body.image === "string" ? body.image : "";
    const mediaType = ["image/jpeg", "image/png", "image/webp"].includes(body.media_type)
      ? body.media_type : "image/jpeg";
    if (!image || image.length > MAX_IMAGE_B64 || !/^[A-Za-z0-9+/=]+$/.test(image)) {
      return json({ error: "image missing or too large" }, 400, origin);
    }

    const day = new Date().toISOString().slice(0, 10);
    const ip = request.headers.get("CF-Connecting-IP") || "unknown";
    if (!(await bump(env, `ip:${day}:${ip}`, PER_IP_DAILY))) {
      return json({ error: "too many photos today from this connection" }, 429, origin);
    }
    if (!(await bump(env, `global:${day}`, GLOBAL_DAILY_CAP))) {
      return json({ error: "daily cap reached" }, 429, origin);
    }

    const model = env.ANTHROPIC_MODEL || "claude-haiku-4-5-20251001";
    let upstream;
    try {
      upstream = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": env.ANTHROPIC_API_KEY,
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify({
          model,
          max_tokens: 300,
          messages: [{
            role: "user",
            content: [
              { type: "image", source: { type: "base64", media_type: mediaType, data: image } },
              { type: "text", text: PROMPT },
            ],
          }],
        }),
      });
    } catch {
      return json({ error: "big AI unreachable" }, 502, origin);
    }
    if (!upstream.ok) return json({ error: "big AI error", status: upstream.status }, 502, origin);

    const data = await upstream.json().catch(() => null);
    const text = data && Array.isArray(data.content)
      ? data.content.filter((c) => c.type === "text").map((c) => c.text).join("")
      : "";
    let parsed = null;
    try {
      const m = text.match(/\{[\s\S]*\}/);
      if (m) parsed = JSON.parse(m[0]);
    } catch { /* fall through */ }
    if (!parsed || typeof parsed.item !== "string" || !parsed.item.trim()) {
      return json({ error: "could not read that photo" }, 422, origin);
    }

    const conf = Math.max(0, Math.min(1, parseFloat(parsed.confidence) || 0.5));
    return json({
      item: parsed.item.trim().slice(0, 80),
      confidence: conf,
      private_lo: cleanNumber(parsed.private_lo),
      private_hi: cleanNumber(parsed.private_hi),
      new_lo: cleanNumber(parsed.new_lo),
      new_hi: cleanNumber(parsed.new_hi),
      store: typeof parsed.store === "string" ? parsed.store.slice(0, 40) : null,
      fix: typeof parsed.fix === "string" ? parsed.fix.slice(0, 240) : null,
      priceless: parsed.priceless === true,
      source: "big-ai",
    }, 200, origin);
  },
};
