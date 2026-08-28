// create-subscription-checkout — offline regression suite.
//
// Drives the REAL module (imported, not copied) over a stubbed `fetch`, with a
// mock Stripe that records every outbound request. No network, no Stripe key,
// no Supabase project. Requires Deno, which is the edge runtime anyway:
//
//   deno run -A tests/scenarios.ts
//
// THE CONTROL RUN IS THE POINT. A suite that cannot fail on the broken code
// proves nothing, so this one is pinned to the defect it was written for —
// the duplicate-subscription window fixed on 2026-08-14. Point it at the
// pre-fix file and 19 checks must FAIL, including "minted NO second session":
// (reproduced 2026-08-18 on deno 2.9.5 — the count read 20 until then, but had
// never actually been run on this machine; the canary check does fail.)
//
//   git show 2d0bb47:supabase/functions/create-subscription-checkout/index.ts > /tmp/prefix.ts
//   FN_PATH=/tmp/prefix.ts deno run -A tests/scenarios.ts
//
// Scenario 10's checks pass against BOTH versions on purpose: they are the
// preserved-behaviour half (prototype-chain plan names, unset price env), and
// they are what shows the fix did not break what already worked.

import {
  reset,
  SENTINEL,
  state,
  stripeCalls,
  subscribe,
  USER_ID,
} from "./harness.ts";

let failures = 0;
function check(name: string, cond: boolean, detail = "") {
  if (cond) {
    console.log(`  PASS  ${name}`);
  } else {
    failures++;
    console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ""}`);
  }
}
function head(n: string) {
  console.log(`\n=== ${n} ===`);
}
function posted(pathEnd: string) {
  return stripeCalls().filter((c) => c.method === "POST" && c.url.endsWith(pathEnd));
}

// Give the module's Deno.serve a moment to bind.
await new Promise((r) => setTimeout(r, 400));

// ── 1. First-time subscriber ────────────────────────────────────────────────
head("1. first-time subscriber: one customer, one session, customer always passed");
reset();
state.createdCustomerId = "cus_A";
let r = await subscribe("hobby");
check("200", r.status === 200, `got ${r.status} ${JSON.stringify(r.body)}`);
const creates = posted("/v1/customers");
check("created exactly one customer", creates.length === 1, `${creates.length}`);
check(
  "customer create carried an idempotency key derived from the user id",
  creates[0]?.idem === `sub-customer:${USER_ID}`,
  `${creates[0]?.idem}`,
);
const sess1 = posted("/v1/checkout/sessions")[0];
check("session passed customer=cus_A", !!sess1 && sess1.body.includes("customer=cus_A"));
check("session did NOT pass customer_email", !!sess1 && !sess1.body.includes("customer_email"));
check(
  "session metadata copy present (checkout.session.completed reads this)",
  !!sess1 && sess1.body.includes("metadata[kind]=subscription") &&
    sess1.body.includes("metadata[plan]=hobby") &&
    sess1.body.includes(`metadata[userId]=${USER_ID}`),
  sess1?.body,
);
check(
  "subscription_data metadata copy present (every renewal reads this)",
  !!sess1 && sess1.body.includes("subscription_data[metadata][kind]=subscription") &&
    sess1.body.includes("subscription_data[metadata][plan]=hobby") &&
    sess1.body.includes(`subscription_data[metadata][userId]=${USER_ID}`),
  sess1?.body,
);

// ── 2. THE BUG: hesitant maker clicks again 60s later ───────────────────────
head("2. double click, first session still open and unpaid (the reported defect)");
reset();
state.createdCustomerId = "cus_A"; // idempotent replay returns the same customer
state.searchResults = []; // search index still lagging — deliberately no help
state.sessions = [{
  id: "cs_first",
  status: "open",
  mode: "subscription",
  url: "https://checkout.stripe.com/c/pay/cs_first",
  metadata: { kind: "subscription", userId: USER_ID, plan: "hobby" },
}];
r = await subscribe("hobby");
check("200", r.status === 200, `got ${r.status}`);
check(
  "returned the FIRST session's url, not a rival",
  r.body.url === "https://checkout.stripe.com/c/pay/cs_first",
  `${r.body.url}`,
);
check("minted NO second session", posted("/v1/checkout/sessions").length === 0);
check("expired nothing (same plan, same intent)", posted("/expire").length === 0);
check(
  "resolved the same customer (create was idempotent, not a second customer)",
  posted("/v1/customers").length === 1 &&
    posted("/v1/customers")[0].idem === `sub-customer:${USER_ID}`,
);

// ── 3. Already paying ───────────────────────────────────────────────────────
head("3. live subscription in Stripe -> 409");
reset();
state.mirrorRow = {
  stripe_customer_id: "cus_A",
  stripe_subscription_id: "sub_1",
  status: "active",
  current_period_end: new Date(Date.now() + 86_400_000).toISOString(),
  plan: "hobby",
};
state.subscriptions = [{ id: "sub_1", status: "active" }];
r = await subscribe("shop");
check("409", r.status === 409, `got ${r.status}`);
check("no session minted", posted("/v1/checkout/sessions").length === 0);
check("no customer minted", posted("/v1/customers").length === 0);

// ── 4. The secondary defect: stale mirror, lapsed period, Stripe says active ─
head("4. mirror says lapsed but Stripe says active -> 409 (was: waved through)");
reset();
state.mirrorRow = {
  stripe_customer_id: "cus_A",
  stripe_subscription_id: "sub_1",
  status: "active",
  current_period_end: new Date(Date.now() - 86_400_000).toISOString(), // in the past
  plan: "hobby",
};
state.subscriptions = [{ id: "sub_1", status: "active" }];
r = await subscribe("hobby");
check("409 (the missed-webhook guess no longer decides)", r.status === 409, `got ${r.status}`);
check("no second subscription checkout minted", posted("/v1/checkout/sessions").length === 0);

// ── 4b. past_due is still 'live' — one notion of live, not two ──────────────
head("4b. past_due -> 409 (LIVE_SUB_STATUSES reused, not redefined)");
reset();
state.mirrorRow = {
  stripe_customer_id: "cus_A",
  stripe_subscription_id: "sub_1",
  status: "past_due",
  current_period_end: null,
  plan: "hobby",
};
state.subscriptions = [{ id: "sub_1", status: "past_due" }];
r = await subscribe("hobby");
check("409", r.status === 409, `got ${r.status}`);

// ── 4c. canceled is not live — resubscribe must work ────────────────────────
head("4c. canceled subscription -> new checkout allowed");
reset();
state.mirrorRow = {
  stripe_customer_id: "cus_A",
  stripe_subscription_id: "sub_old",
  status: "canceled",
  current_period_end: new Date(Date.now() - 86_400_000).toISOString(),
  plan: "hobby",
};
state.subscriptions = [{ id: "sub_old", status: "canceled" }];
r = await subscribe("hobby");
check("200", r.status === 200, `got ${r.status}`);
check("reused the existing customer, minted none", posted("/v1/customers").length === 0);
check(
  "session passed the mirrored customer",
  posted("/v1/checkout/sessions")[0]?.body.includes("customer=cus_A") === true,
);

// ── 5. Legacy upgrade ───────────────────────────────────────────────────────
head("5. grandfathered plan=legacy maker upgrading");
reset();
state.createdCustomerId = "cus_LEGACYUPGRADE";
state.mirrorRow = {
  stripe_customer_id: SENTINEL,
  stripe_subscription_id: null,
  status: "active",
  current_period_end: null,
  plan: "legacy",
};
r = await subscribe("shop");
check("200 — not refused by the new subscriptions.list check", r.status === 200, `got ${r.status}`);
check(
  "the SENTINEL never reached Stripe in any call",
  !stripeCalls().some((c) => c.url.includes("legacy") || c.body.includes("legacy%3A") ||
    c.body.includes(SENTINEL)),
);
check("a real customer was created for them", posted("/v1/customers").length === 1);
check(
  "session passed the newly created customer",
  posted("/v1/checkout/sessions")[0]?.body.includes("customer=cus_LEGACYUPGRADE") === true,
);

// ── 6. Plan switch: rival open session is expired, not left payable ─────────
head("6. open session for a different plan -> expired, then fresh session");
reset();
state.mirrorRow = {
  stripe_customer_id: "cus_A",
  stripe_subscription_id: null,
  status: "incomplete",
  current_period_end: null,
  plan: "hobby",
};
state.sessions = [{
  id: "cs_hobby",
  status: "open",
  mode: "subscription",
  url: "https://checkout.stripe.com/c/pay/cs_hobby",
  metadata: { kind: "subscription", userId: USER_ID, plan: "hobby" },
}];
r = await subscribe("studio");
check("200", r.status === 200, `got ${r.status}`);
check("expired the rival hobby session", posted("/expire").length === 1);
check("minted the studio session", posted("/v1/checkout/sessions").length === 1);
check(
  "studio price, not hobby",
  posted("/v1/checkout/sessions")[0]?.body.includes("price_studio") === true,
);

// ── 6b. An expire that fails must not mint a rival ──────────────────────────
head("6b. expire fails -> refuse rather than leave two payable sessions");
reset();
state.expireFails = true;
state.sessions = [{
  id: "cs_hobby",
  status: "open",
  mode: "subscription",
  url: "https://checkout.stripe.com/c/pay/cs_hobby",
  metadata: { kind: "subscription", userId: USER_ID, plan: "hobby" },
}];
r = await subscribe("studio");
check("500", r.status === 500, `got ${r.status}`);
check("generic error text only", r.body.error === "Could not start checkout", `${r.body.error}`);
check("no session minted", posted("/v1/checkout/sessions").length === 0);

// ── 7. A Stripe read failure must not fall through to minting ───────────────
head("7. subscriptions.list fails -> 500, nothing minted");
reset();
state.subsListFails = true;
r = await subscribe("hobby");
check("500", r.status === 500, `got ${r.status}`);
check("generic error text only", r.body.error === "Could not start checkout");
check(
  "no Stripe error detail leaked to the caller",
  !JSON.stringify(r.body).includes("No such customer"),
);
check("no session minted", posted("/v1/checkout/sessions").length === 0);

// ── 8. Search failure is survivable (the one non-fatal read) ────────────────
head("8. customer search fails -> still resolves via idempotent create");
reset();
state.searchFails = true;
state.createdCustomerId = "cus_A";
r = await subscribe("hobby");
check("200", r.status === 200, `got ${r.status}`);
check("fell back to the idempotent create", posted("/v1/customers").length === 1);

// ── 9. Search hit wins over minting a second customer ──────────────────────
head("9. abandoned customer from a previous visit is found by search, not duplicated");
reset();
state.searchResults = [{ id: "cus_NEWER", created: 200 }, { id: "cus_OLDEST", created: 100 }];
r = await subscribe("hobby");
check("200", r.status === 200, `got ${r.status}`);
check("no new customer minted", posted("/v1/customers").length === 0);
check(
  "used the OLDEST customer",
  posted("/v1/checkout/sessions")[0]?.body.includes("customer=cus_OLDEST") === true,
);

// ── 10. Unchanged guards still hold ────────────────────────────────────────
head("10. preserved behaviour");
reset();
r = await subscribe("constructor");
check("prototype-chain plan name -> 400", r.status === 400, `got ${r.status}`);
check("no Stripe call at all", stripeCalls().length === 0);

reset();
Deno.env.delete("STRIPE_PRICE_SHOP");
r = await subscribe("shop");
check("unset price env -> 503", r.status === 503, `got ${r.status}`);
check("no Stripe call at all", stripeCalls().length === 0);
Deno.env.set("STRIPE_PRICE_SHOP", "price_shop");

console.log(`\n${failures === 0 ? "ALL SCENARIOS PASSED" : `${failures} FAILING CHECK(S)`}`);
Deno.exit(failures === 0 ? 0 : 1);
