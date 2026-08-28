// FotosCraft — Supabase Edge Function: buy generation credits
// Deploy: supabase functions deploy create-credit-checkout
//
// One credit buys one video-to-printable-model reconstruction. This is separate
// from the maker/manufacturing side entirely: paying for a model does not
// commit you to a print, and paying a maker does not include the model.
//
// Prices live here and nowhere else. The client sends a pack name, never an
// amount — same rule as create-checkout-session, where the bid price is read
// from the database rather than accepted from the browser.

import Stripe from "npm:stripe@16";
import { createClient } from "npm:@supabase/supabase-js@2";
import { DEFAULT_ORIGIN, originFor, withCors } from "../_shared/cors.ts";

const stripe = new Stripe(Deno.env.get("STRIPE_SECRET_KEY") ?? "", {
  // @ts-ignore — Stripe types lag behind Deno fetch
  httpClient: Stripe.createFetchHttpClient(),
});

const CORS = {
  // Fallback only — withCors() stamps the caller's own allowed origin
  // on the way out. See ../_shared/cors.ts.
  "Access-Control-Allow-Origin": DEFAULT_ORIGIN,
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};

// Derived from the request origin — but ONLY through originFor(), whose
// allowlist is a closed set of two hostnames we own. It can return nothing else.
//
// The note that stood here said "never derive a redirect from the Origin
// header". That guarded against an open redirect, back when the alternative
// was echoing the raw header. Choosing between two of our own hostnames is not
// that risk. Hardcoding one of them is its own bug: Supabase sessions live in
// localStorage, localStorage is per-origin, so returning a user who checked out
// on www to the apex shows them a signed-out page the moment they finish paying.
// Send them back to the host they started on.
const successUrl = (req: Request) => `${originFor(req)}/create.html`;

// A run costs us roughly $1.20 of Modal compute and Stripe takes ~$0.53 of the
// single, so the single is ~$6.20 gross. The packs trade margin for the thing
// that actually matters early: a second attempt costs the customer nothing to
// decide on, and first reconstructions of a real object often want one.
const PACKS = {
  single: { quantity: 1, cents: 800, label: "1 model" },
  three: { quantity: 3, cents: 2100, label: "3 models" },
  ten: { quantity: 10, cents: 6000, label: "10 models" },
} as const;

type PackName = keyof typeof PACKS;

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, "Content-Type": "application/json" },
  });
}

// Each call creates a real Stripe session; cap it per user per minute.
// deno-lint-ignore no-explicit-any
async function underRateLimit(supa: any, userId: string): Promise<boolean> {
  const minute = new Date(Math.floor(Date.now() / 60000) * 60000).toISOString();
  const { error } = await supa
    .from("request_log")
    .insert({ user_id: userId, action: "create-credit-checkout", minute });
  if (!error) return true;
  if (error.code === "23505") return false;
  console.error("[create-credit-checkout] rate limit check failed:", error.message);
  return true; // fail open — never block a real purchase on a logging outage
}

const handler = async (req: Request): Promise<Response> => {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
  if (req.method !== "POST") {
    return new Response("Method not allowed", { status: 405, headers: CORS });
  }

  const token = req.headers.get("authorization")?.replace("Bearer ", "").trim();
  if (!token) return json(401, { error: "Unauthorized" });

  const supa = createClient(
    Deno.env.get("SUPABASE_URL") ?? "",
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? ""
  );

  const { data: { user }, error: authErr } = await supa.auth.getUser(token);
  if (authErr || !user) return json(401, { error: "Unauthorized" });

  if (!(await underRateLimit(supa, user.id))) {
    return json(429, { error: "Too many requests" });
  }

  let body: { pack?: string };
  try {
    body = await req.json();
  } catch {
    return json(400, { error: "Invalid JSON" });
  }

  // Indexing PACKS with an unvalidated string is how `pack: "constructor"`
  // becomes a truthy object with no `.cents`, so check membership explicitly
  // rather than relying on the lookup being undefined.
  const name = body.pack ?? "single";
  if (!Object.prototype.hasOwnProperty.call(PACKS, name)) {
    return json(400, { error: "Unknown pack" });
  }
  const pack = PACKS[name as PackName];

  try {
    const session = await stripe.checkout.sessions.create({
      payment_method_types: ["card"],
      // No shipping address: nothing is posted. A model is a file.
      line_items: [{
        price_data: {
          currency: "usd",
          product_data: {
            name: `FotosCraft — ${pack.label}`,
            description:
              "Turn a walk-around video into a print-ready 3D model. " +
              "Refunded automatically if a reconstruction fails or does not " +
              "meet our quality bar.",
          },
          unit_amount: pack.cents,
        },
        quantity: 1,
      }],
      mode: "payment",
      success_url: `${successUrl(req)}?credits=success`,
      cancel_url: successUrl(req),
      // The webhook reads all three. `userId` is written here, server-side,
      // from a verified token — it is never accepted from the browser, because
      // it is the only thing deciding whose balance goes up.
      metadata: {
        kind: "credits",
        userId: user.id,
        quantity: String(pack.quantity),
      },
    });

    console.log(
      `[create-credit-checkout] session=${session.id} user=${user.id} ` +
      `pack=${name} qty=${pack.quantity} cents=${pack.cents}`
    );
    return json(200, { url: session.url });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    // Stripe's own exception text goes to the log, never to the buyer — the
    // same rule create-checkout-session's catch block was rewritten to follow,
    // and for the same reason. That text carries request ids, account-level
    // constraint wording, and on an auth failure the partially-redacted key
    // ("Invalid API Key provided: sk_test_51****"), which discloses the key's
    // mode and last four to anyone who can provoke an error here. Provoking one
    // is cheap: an unset or rotated STRIPE_SECRET_KEY does it on every call.
    //
    // This file was the last of the three checkout functions still echoing the
    // raw message back.
    console.error("[create-credit-checkout] stripe failed:", msg);
    return json(500, { error: "Could not start checkout" });
  }
};

// Every response leaves through withCors so the allow-origin matches the
// caller instead of one hardcoded hostname. Wrapping here rather than at each
// `return` keeps it impossible to add a new early-return that forgets it.
Deno.serve((req: Request) => handler(req).then((res) => withCors(res, req)));
