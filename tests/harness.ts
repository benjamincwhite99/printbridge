// Runtime harness for create-subscription-checkout.
//
// Imports the REAL function module (no copy of its logic) and drives it over
// HTTP. Every outbound call it makes — supabase-js and Stripe alike — goes
// through globalThis.fetch, so one stub can stand in for both. The stub records
// every request so each scenario can assert on what Stripe was actually asked.

const realFetch = globalThis.fetch;

const SB = "http://sb.local";
const USER = "11111111-2222-3333-4444-555555555555";

Deno.env.set("SUPABASE_URL", SB);
Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "service-role-key");
Deno.env.set("STRIPE_SECRET_KEY", "sk_test_harness");
Deno.env.set("STRIPE_PRICE_HOBBY", "price_hobby");
Deno.env.set("STRIPE_PRICE_SHOP", "price_shop");
Deno.env.set("STRIPE_PRICE_STUDIO", "price_studio");

type Call = { method: string; url: string; body: string; idem: string | null };

export const state = {
  calls: [] as Call[],
  // supabase
  mirrorRow: null as Record<string, unknown> | null,
  // stripe
  searchResults: [] as Array<{ id: string; created: number }>,
  searchFails: false,
  createdCustomerId: "cus_new",
  subscriptions: [] as Array<{ id: string; status: string }>,
  subsListFails: false,
  sessions: [] as Array<
    { id: string; status: string; mode: string; url: string | null; metadata: Record<string, string> }
  >,
  expireFails: false,
  newSessionId: "cs_new",
  newSessionUrl: "https://checkout.stripe.com/c/pay/cs_new",
};

export function reset() {
  state.calls = [];
  state.mirrorRow = null;
  state.searchResults = [];
  state.searchFails = false;
  state.createdCustomerId = "cus_new";
  state.subscriptions = [];
  state.subsListFails = false;
  state.sessions = [];
  state.expireFails = false;
  state.newSessionId = "cs_new";
  state.newSessionUrl = "https://checkout.stripe.com/c/pay/cs_new";
}

function jsonRes(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function stripeErr(message: string, status = 400) {
  return jsonRes({ error: { type: "invalid_request_error", message } }, status);
}

function customer(id: string, created = 1_700_000_000) {
  return { id, object: "customer", created, metadata: { userId: USER } };
}

// deno-lint-ignore no-explicit-any
globalThis.fetch = async (input: any, init?: any): Promise<Response> => {
  const url = typeof input === "string" ? input : (input.url ?? String(input));
  const method = (init?.method ?? (typeof input === "object" ? input.method : "GET") ?? "GET")
    .toUpperCase();

  // Anything not Supabase/Stripe (i.e. the harness talking to the handler) is real.
  if (!url.startsWith(SB) && !url.startsWith("https://api.stripe.com")) {
    return realFetch(input, init);
  }

  let body = "";
  if (init?.body) body = typeof init.body === "string" ? init.body : String(init.body);
  const hdrs = new Headers(init?.headers ?? {});
  state.calls.push({ method, url, body, idem: hdrs.get("Idempotency-Key") });

  // ── Supabase ──────────────────────────────────────────────────────────────
  if (url.startsWith(`${SB}/auth/v1/user`)) {
    return jsonRes({ id: USER, aud: "authenticated", email: "maker@example.com" });
  }
  if (url.startsWith(`${SB}/rest/v1/request_log`)) {
    return new Response(null, { status: 201 });
  }
  if (url.startsWith(`${SB}/rest/v1/maker_subscriptions`)) {
    const wantsObject = (hdrs.get("Accept") ?? "").includes("pgrst.object");
    if (state.mirrorRow) {
      return jsonRes(wantsObject ? state.mirrorRow : [state.mirrorRow]);
    }
    if (wantsObject) {
      return jsonRes(
        { code: "PGRST116", details: "Results contain 0 rows", message: "JSON object requested" },
        406,
      );
    }
    return jsonRes([]);
  }

  // ── Stripe ────────────────────────────────────────────────────────────────
  const u = new URL(url);
  const path = u.pathname;

  if (path === "/v1/customers/search") {
    if (state.searchFails) return stripeErr("search unavailable", 500);
    return jsonRes({
      object: "search_result",
      data: state.searchResults.map((c) => customer(c.id, c.created)),
      has_more: false,
    });
  }

  if (path === "/v1/customers" && method === "POST") {
    return jsonRes(customer(state.createdCustomerId));
  }

  if (path === "/v1/subscriptions" && method === "GET") {
    if (state.subsListFails) return stripeErr("No such customer: 'cus_wrongmode'", 404);
    return jsonRes({
      object: "list",
      data: state.subscriptions.map((s) => ({ id: s.id, object: "subscription", status: s.status })),
      has_more: false,
    });
  }

  if (path === "/v1/checkout/sessions" && method === "GET") {
    return jsonRes({
      object: "list",
      data: state.sessions.map((s) => ({ ...s, object: "checkout.session" })),
      has_more: false,
    });
  }

  const expireMatch = path.match(/^\/v1\/checkout\/sessions\/([^/]+)\/expire$/);
  if (expireMatch) {
    if (state.expireFails) return stripeErr("session cannot be expired", 400);
    return jsonRes({ id: expireMatch[1], object: "checkout.session", status: "expired" });
  }

  if (path === "/v1/checkout/sessions" && method === "POST") {
    return jsonRes({ id: state.newSessionId, object: "checkout.session", url: state.newSessionUrl });
  }

  return stripeErr(`harness has no route for ${method} ${path}`, 404);
};

// Import AFTER the env and the fetch stub are in place: the module constructs
// its Stripe client at import time from STRIPE_SECRET_KEY.
await import(
  Deno.env.get("FN_PATH") ??
    new URL("../supabase/functions/create-subscription-checkout/index.ts", import.meta.url).pathname
);

export async function subscribe(plan: string) {
  const res = await realFetch("http://localhost:8000/", {
    method: "POST",
    headers: { Authorization: "Bearer fake-jwt", "Content-Type": "application/json" },
    body: JSON.stringify({ plan }),
  });
  const text = await res.text();
  let parsed: Record<string, string> = {};
  try {
    parsed = JSON.parse(text);
  } catch { /* leave empty */ }
  return { status: res.status, body: parsed };
}

export const SENTINEL = "legacy:no-stripe-customer";
export const USER_ID = USER;

export function stripeCalls() {
  return state.calls.filter((c) => c.url.startsWith("https://api.stripe.com"));
}
