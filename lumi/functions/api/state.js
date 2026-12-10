// Cloudflare Pages Function — GET/POST /api/state
//
// Storage: one JSON blob under the KV key "state", in the KV namespace bound
// to this Pages project as LUMI_KV (Cloudflare dashboard → your Pages
// project → Settings → Functions → KV namespace bindings).
//
// Auth: every request must carry header "x-lumi-pin" matching the secret
// environment variable LUMI_PIN (Settings → Environment variables → add
// LUMI_PIN, mark it "Encrypt"). There is no per-user account system here —
// this app is built for one person, and the PIN is what keeps the public
// URL from being an open door to your numbers. Repeated wrong guesses from
// the same IP are throttled (see checkRateLimit) so the passcode isn't
// brute-forceable just because it's short.
//
// Concurrency: the stored document carries a "_v" version counter. Every
// write must include the "_v" it was read with; a write based on a stale
// version is rejected (409) with the current document, instead of silently
// clobbering a change made from another device. This matters here
// specifically because the app is meant to be opened from more than one
// device with the same passcode.

const JSON_HEADERS = { "content-type": "application/json; charset=utf-8" };
const RATE_LIMIT_MAX = 8;
const RATE_LIMIT_WINDOW_SECONDS = 900; // 15 minutes

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
}

function clientIp(request) {
  return request.headers.get("cf-connecting-ip") || "unknown";
}

async function isRateLimited(env, request) {
  if (!env.LUMI_KV) return false;
  const raw = await env.LUMI_KV.get("fail:" + clientIp(request));
  const count = raw ? parseInt(raw, 10) || 0 : 0;
  return count >= RATE_LIMIT_MAX;
}

async function recordFailure(env, request) {
  if (!env.LUMI_KV) return;
  const key = "fail:" + clientIp(request);
  const raw = await env.LUMI_KV.get(key);
  const count = raw ? parseInt(raw, 10) || 0 : 0;
  await env.LUMI_KV.put(key, String(count + 1), { expirationTtl: RATE_LIMIT_WINDOW_SECONDS });
}

async function clearFailures(env, request) {
  if (!env.LUMI_KV) return;
  await env.LUMI_KV.delete("fail:" + clientIp(request));
}

function checkPin(request, env) {
  if (!env.LUMI_PIN) return { ok: false, setupNeeded: true };
  const header = request.headers.get("x-lumi-pin") || "";
  return { ok: header === env.LUMI_PIN, setupNeeded: false };
}

// Shared gate for both handlers: configuration checks, rate limiting, then
// the passcode itself. Returns a Response to send immediately, or null to
// continue.
async function gate(request, env) {
  const auth = checkPin(request, env);
  if (auth.setupNeeded) {
    return json({ error: "LUMI_PIN is not configured for this deployment yet. Add it under Settings → Environment variables on the Pages project, then redeploy." }, 500);
  }
  if (!env.LUMI_KV) {
    return json({ error: "LUMI_KV is not bound to this Pages project yet. Add a KV namespace binding named LUMI_KV under Settings → Functions." }, 500);
  }
  if (await isRateLimited(env, request)) {
    return json({ error: "Too many incorrect passcode attempts. Try again in a few minutes." }, 429);
  }
  if (!auth.ok) {
    await recordFailure(env, request);
    return json({ error: "Incorrect passcode." }, 401);
  }
  await clearFailures(env, request);
  return null;
}

function defaultState() {
  const today = new Date();
  const y = today.getFullYear();
  const m = today.getMonth();
  const iso = (d) => new Date(y, m, d).toISOString().slice(0, 10);
  return {
    _v: 1,
    seeded: true,
    profile: {
      name: "Sylvia",
      accountName: "Everyday account",
      cashOnHand: 5240,
      cashAsOf: iso(today.getDate()),
      incomeAmount: 7800,
      incomeDay: 15,
    },
    bills: [
      { id: "b1", name: "DBS Credit Card", amount: 1200, day: 17 },
      { id: "b2", name: "Insurance", amount: 280, day: 21 },
      { id: "b3", name: "School Fees", amount: 650, day: 30 },
    ],
    goals: [
      { id: "g1", emoji: "🇯🇵", name: "Japan Family Trip", target: 10000, current: 7820, monthlyContribution: 400 },
      { id: "g2", emoji: "🐷", name: "Emergency Fund", target: 20000, current: 12000, monthlyContribution: 300 },
      { id: "g3", emoji: "🚗", name: "New Car", target: 80000, current: 8500, monthlyContribution: 200 },
    ],
    transactions: [
      { id: "t1", merchant: "Grab", amount: 18.5, category: "Dining Out", date: iso(Math.max(1, today.getDate() - 1)) },
      { id: "t2", merchant: "NTUC FairPrice", amount: 64.2, category: "Groceries", date: iso(Math.max(1, today.getDate() - 3)) },
      { id: "t3", merchant: "Starbucks", amount: 7.4, category: "Dining Out", date: iso(Math.max(1, today.getDate() - 4)) },
      { id: "t4", merchant: "Grab", amount: 22.9, category: "Dining Out", date: iso(Math.max(1, today.getDate() - 6)) },
      { id: "t5", merchant: "Shopee", amount: 39.9, category: "Shopping", date: iso(Math.max(1, today.getDate() - 8)) },
    ],
  };
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// Minimal shape validation for a POSTed document. Rejects anything that
// would otherwise get written as the new state and then break every future
// load (the front end assumes these shapes with no further checking).
function validateState(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return "Body must be a JSON object.";
  }
  if (!body.profile || typeof body.profile !== "object") {
    return "profile is required.";
  }
  if (!Array.isArray(body.bills)) return "bills must be an array.";
  if (!Array.isArray(body.goals)) return "goals must be an array.";
  if (!Array.isArray(body.transactions)) return "transactions must be an array.";

  for (const b of body.bills) {
    if (!b || typeof b.id !== "string" || typeof b.name !== "string" || typeof b.amount !== "number" || typeof b.day !== "number") {
      return "Each bill needs id, name, amount, day.";
    }
  }
  for (const g of body.goals) {
    if (!g || typeof g.id !== "string" || typeof g.name !== "string" || typeof g.target !== "number" || typeof g.current !== "number" || typeof g.monthlyContribution !== "number") {
      return "Each goal needs id, name, target, current, monthlyContribution.";
    }
  }
  for (const t of body.transactions) {
    if (!t || typeof t.id !== "string" || typeof t.merchant !== "string" || typeof t.amount !== "number" || typeof t.category !== "string" || typeof t.date !== "string" || !DATE_RE.test(t.date)) {
      return "Each transaction needs id, merchant, amount, category, and a date in YYYY-MM-DD form.";
    }
  }
  return null;
}

export async function onRequestGet(context) {
  const { request, env } = context;
  const blocked = await gate(request, env);
  if (blocked) return blocked;

  const raw = await env.LUMI_KV.get("state");
  if (!raw) {
    const seeded = defaultState();
    await env.LUMI_KV.put("state", JSON.stringify(seeded));
    return json(seeded);
  }
  return json(JSON.parse(raw));
}

export async function onRequestPost(context) {
  const { request, env } = context;
  const blocked = await gate(request, env);
  if (blocked) return blocked;

  let body;
  try {
    body = await request.json();
  } catch (e) {
    return json({ error: "Invalid JSON body." }, 400);
  }

  const problem = validateState(body);
  if (problem) return json({ error: problem }, 400);

  const raw = await env.LUMI_KV.get("state");
  const current = raw ? JSON.parse(raw) : null;
  const currentV = current && typeof current._v === "number" ? current._v : 0;
  const incomingV = typeof body._v === "number" ? body._v : 0;

  if (current && incomingV !== currentV) {
    return json(
      { error: "conflict", message: "Your data changed elsewhere since this device last loaded it.", state: current },
      409
    );
  }

  body._v = currentV + 1;
  await env.LUMI_KV.put("state", JSON.stringify(body));
  return json({ ok: true, _v: body._v });
}
