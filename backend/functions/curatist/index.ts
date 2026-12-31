// The Collectivist (formerly The Curatist) v1 server. Supabase Edge Function "curatist" (Verify JWT: OFF, it checks Shopify's own tokens).
// Secrets: CURATIST_CLIENT_ID, CURATIST_CLIENT_SECRET (from the app in the Dev Dashboard).
// Optional: CURATIST_PRIVATE_CLIENT_ID[_2|_3] + CURATIST_PRIVATE_CLIENT_SECRET[_2|_3] for custom-distribution copies
// (Fur Elise = no suffix, Elise Galleria = _2) that can read orders before App Store review. Private installs get the Pro limit.
// SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are provided by Supabase.
//
// Three ways in:
//   1. Embedded admin page: POST {action, ...} with "Authorization: Bearer <App Bridge id token>".
//   2. Public partner page: POST {action: "page" | "apply", slug, ...} with no token.
//   3. Shopify webhooks: POST with X-Shopify-Topic + X-Shopify-Hmac-Sha256 headers.

import { createClient } from "npm:@supabase/supabase-js@2";
import { benchmark, brandKey, catalogAlerts, collectiveChargesByOrder, collectiveMargin, improvementTips, isSupplierOrder, ledger, ledgerCsv, ledgerTotals,
  autoAction, linkMatches, linkVerified, nicerName, requirementActive, requirementEmail, requirementOf, underRequirement, orderAlerts, parseOrder, parseSupplierOrder, partnerEmail, planFor, retailerCards, scorecards, sharedView,
  partnerMargin, replacementDraft, shipLossAlerts, standingOf, stuckAfterEdit, supplierForProduct, type Alert, type CatalogItem, type OrderLine, type SupplierOrder } from "./logic.ts";

const CLIENT_ID = Deno.env.get("CURATIST_CLIENT_ID")!;
const SECRET = Deno.env.get("CURATIST_CLIENT_SECRET")!;
// Each app is an ID + secret pair stored under matching names (see README "Which secret is which").
type App = { id: string; secret: string; private: boolean; idVar: string; secretVar: string };
const APPS: App[] = [{ id: CLIENT_ID, secret: SECRET, private: false, idVar: "CURATIST_CLIENT_ID", secretVar: "CURATIST_CLIENT_SECRET" }];
for (const sfx of ["", "_2", "_3"]) {
  const idVar = `CURATIST_PRIVATE_CLIENT_ID${sfx}`, secretVar = `CURATIST_PRIVATE_CLIENT_SECRET${sfx}`;
  const id = Deno.env.get(idVar), secret = Deno.env.get(secretVar);
  if (id && secret) APPS.push({ id, secret, private: true, idVar, secretVar });
  else if (id || secret) console.error(`CONFIG: ${id ? secretVar : idVar} is missing, so ${id ? idVar : secretVar} is ignored.`);
}
// Guard against pasted values landing in the wrong slot (it has happened three times).
for (const [i, a] of APPS.entries()) for (const b of APPS.slice(i + 1)) {
  if (a.secret && a.secret === b.secret) console.error(`CONFIG: ${a.secretVar} and ${b.secretVar} hold the same value. Each app needs its own secret.`);
  if (a.id === b.id) console.error(`CONFIG: ${a.idVar} and ${b.idVar} hold the same client ID.`);
}
for (const a of APPS) for (const b of APPS) if (a.secret && a.secret === b.id) console.error(`CONFIG: ${a.secretVar} holds a client ID (the value of ${b.idVar}), not a secret.`);
// When an ID and secret turn out to be mismatched, the right pairing found at runtime, so the app keeps working while the log says what to fix.
const repaired = new Map<string, App>();
const appFor = (id: string) => repaired.get(id) ?? APPS.find((a) => a.id === id);
function mismatch(app: App, holder: App) {
  console.error(`CONFIG MISMATCH: ${app.idVar} is app ${app.id}, but its secret is stored in ${holder.secretVar}, not ${app.secretVar}. ` +
    `Fix: paste that app's secret into ${app.secretVar} (and the other app's secret into ${holder.secretVar}). Working around it until then.`);
  const fixed = { ...app, secret: holder.secret };
  repaired.set(app.id, fixed);
  return fixed;
}
const API = "2026-10";
const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });

// Plans (Dec 12, 2026): Free up to 25 Collective orders a month, Plus $19 up to 300, Pro $49 unlimited. See planFor in logic.ts.
// Daily refresh: pg_cron posts {action: "cron"} with header x-cron-secret = CURATIST_CRON_SECRET.
const CRON_SECRET = Deno.env.get("CURATIST_CRON_SECRET") ?? "";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });
const fail = (msg: string, status = 400) => json({ error: msg }, status);

// ---------- crypto helpers ----------
const enc = new TextEncoder();
async function hmac(data: string | Uint8Array<ArrayBuffer>, key = SECRET) {
  const k = await crypto.subtle.importKey("raw", enc.encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, typeof data === "string" ? enc.encode(data) : data));
}
const b64 = (u: Uint8Array) => btoa(String.fromCharCode(...u));
const b64url = (u: Uint8Array) => b64(u).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
function safeEqual(a: string, b: string) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

// App Bridge session token (HS256, signed with the app secret).
async function verifySessionToken(token: string): Promise<{ shop: string; app: App }> {
  const [h, p, s] = token.split(".");
  if (!h || !p || !s) throw new Error("Bad session token");
  const claims = JSON.parse(atob(p.replace(/-/g, "+").replace(/_/g, "/")));
  let app = appFor(claims.aud);
  if (!app) throw new Error("Wrong app");
  const signedWith = async (secret: string) => !!secret && safeEqual(b64url(await hmac(`${h}.${p}`, secret)), s);
  if (!(await signedWith(app.secret))) {
    let holder: App | undefined;
    for (const x of APPS) if (x.secret !== app.secret && await signedWith(x.secret)) { holder = x; break; }
    if (!holder) throw new Error("Bad session token");
    app = mismatch(app, holder);
  }
  const now = Math.floor(Date.now() / 1000);
  if (claims.exp < now - 5 || claims.nbf > now + 5) throw new Error("Session expired, reload the page");
  const shop = new URL(claims.dest).hostname;
  if (!/^[a-z0-9-]+\.myshopify\.com$/.test(shop)) throw new Error("Bad shop");
  return { shop, app };
}

// ---------- Shopify helpers ----------
async function exchangeToken(shop: string, sessionToken: string, app: App) {
  const r = await fetch(`https://${shop}/admin/oauth/access_token`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({
      client_id: app.id,
      client_secret: app.secret,
      grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
      subject_token: sessionToken,
      subject_token_type: "urn:ietf:params:oauth:token-type:id_token",
      requested_token_type: "urn:shopify:params:oauth:token-type:offline-access-token",
      expiring: "1", // Shopify only accepts expiring offline tokens now (1 hour, refreshed with refresh_token)
    }),
  });
  if (!r.ok) throw new Error("Couldn't connect to your store. Reload to try again.");
  return await r.json() as Tokens;
}

type Tokens = { access_token: string; scope: string; expires_in?: number; refresh_token?: string; refresh_token_expires_in?: number };
const tokenColumns = (t: Tokens, appId: string) => ({
  access_token: t.access_token, scope: t.scope, refresh_token: t.refresh_token ?? null, app_client_id: appId,
  token_expires_at: t.expires_in ? new Date(Date.now() + t.expires_in * 1000).toISOString() : null,
  refresh_expires_at: t.refresh_token_expires_in ? new Date(Date.now() + t.refresh_token_expires_in * 1000).toISOString() : null,
});

// A usable access token for a stored shop, refreshing it when it is close to expiring. Null if it can't be refreshed.
async function tokenFor(s: any): Promise<string | null> {
  if (!s?.access_token || !s.refresh_token) return null;
  if (s.token_expires_at && new Date(s.token_expires_at).getTime() > Date.now() + 120_000) return s.access_token;
  let app = appFor(s.app_client_id);
  if (!app) return null;
  const refresh = (secret: string) => fetch(`https://${s.shop}/admin/oauth/access_token`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ client_id: app!.id, client_secret: secret, grant_type: "refresh_token", refresh_token: s.refresh_token }),
  });
  let r = await refresh(app.secret);
  if (!r.ok && app.private && (r.status === 400 || r.status === 401) && !repaired.has(app.id)) {
    // Maybe this app's secret sits in another slot: try the other private secrets once.
    for (const x of APPS) if (x.private && x.secret !== app.secret) {
      const r2 = await refresh(x.secret);
      if (r2.ok) { app = mismatch(app, x); r = r2; break; }
    }
  }
  if (!r.ok) { console.error("refresh failed", s.shop, r.status, (await r.text()).slice(0, 200)); return null; }
  const t = await r.json() as Tokens;
  await db.from("curatist_shops").update(tokenColumns(t, app.id)).eq("shop", s.shop);
  return t.access_token;
}

async function gql(shop: string, token: string, query: string, variables: Record<string, unknown> = {}) {
  const r = await fetch(`https://${shop}/admin/api/${API}/graphql.json`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": token },
    body: JSON.stringify({ query, variables }),
  });
  const j = await r.json();
  if (j.errors) throw new Error(typeof j.errors === "string" ? j.errors : j.errors.map((e: any) => e.message).join("; "));
  return j.data;
}

const ORDER_FIELDS = `
  id name createdAt cancelledAt tags displayFulfillmentStatus
  app { name } sourceIdentifier poNumber
  disputes { status }
  customAttributes { key value }
  lineItems(first: 50) { nodes {
    id vendor quantity
    originalTotalSet { shopMoney { amount } }
    discountAllocations { allocatedAmountSet { shopMoney { amount } } }
    variant { inventoryItem { unitCost { amount } } }
  } }
  fulfillmentOrders(first: 5) { nodes {
    assignedLocation { name }
    lineItems(first: 50) { nodes { lineItem { id } } }
  } }
  fulfillments(first: 5) { createdAt status fulfillmentLineItems(first: 50) { nodes { lineItem { id } } } }
  refunds(first: 5) { refundLineItems(first: 50) { nodes { lineItem { id } quantity restockType subtotalSet { shopMoney { amount } } } } }
`;

async function loadShop(shop: string) {
  const { data } = await db.from("curatist_shops").select("*").eq("shop", shop).maybeSingle();
  return data;
}

async function partnerVendors(shop: string) {
  const { data } = await db.from("curatist_partners").select("name,vendors").eq("shop", shop);
  const map: Record<string, string> = {};
  for (const p of data ?? []) for (const v of p.vendors ?? []) map[v.toLowerCase()] = p.name;
  return { map, names: (data ?? []).map((p: any) => p.name as string) };
}

// Every Collective brand, read from the products Collective imported into your store (tagged "Shopify Collective"
// plus the supplier's name). Adds a partner row for brands with no orders yet, and saves the margin set in Collective
// (your price vs. their supplier price) for each one.
async function readCollectiveCatalog(shop: string, token: string, seen: Map<string, Set<string>>) {
  const { data: partners } = await db.from("curatist_partners").select("name,vendors").eq("shop", shop);
  const known = new Map<string, string>();
  for (const p of partners ?? []) {
    known.set(brandKey(p.name), p.name);
    for (const v of [...(p.vendors ?? []), ...(seen.get(p.name) ?? [])]) known.set(brandKey(String(v)), p.name);
  }
  const self = String((await loadShop(shop))?.name ?? "");
  const bySupplier = new Map<string, { price: unknown; cost: unknown }[]>();
  const names = new Map<string, string>();
  const items: CatalogItem[] = [];
  let after: string | null = null, pages = 0;
  do {
    const d: any = await gql(shop, token, `query($after: String) { products(first: 50, after: $after, query: "tag:'Shopify Collective'") {
      pageInfo { hasNextPage endCursor }
      nodes { id title status vendor tags variants(first: 10) { nodes { id title price inventoryItem { unitCost { amount } } } } } } }`, { after });
    for (const pr of d.products.nodes) {
      const tags: string[] = (pr.tags ?? []).filter((t: string) => t.toLowerCase() !== "shopify collective");
      const supplier = supplierForProduct(tags, pr.vendor, known);
      if (!supplier || brandKey(supplier) === brandKey(self)) continue;
      // New brands: merge spellings that differ only in case or spacing, keeping the nicer one.
      let name = supplier;
      if (!known.has(brandKey(supplier))) {
        const prev = names.get(brandKey(supplier));
        name = prev ? nicerName(prev, supplier) : supplier;
        if (prev && prev !== name) { bySupplier.set(name, bySupplier.get(prev) ?? []); bySupplier.delete(prev); }
        names.set(brandKey(supplier), name);
      }
      const list = bySupplier.get(name) ?? [];
      for (const x of pr.variants.nodes) {
        list.push({ price: x.price, cost: x.inventoryItem?.unitCost?.amount });
        const cost = x.inventoryItem?.unitCost?.amount;
        items.push({ variant_id: x.id, product_id: pr.id, partner: name, status: String(pr.status ?? "ACTIVE"),
          title: x.title && x.title !== "Default Title" ? `${pr.title} (${x.title})` : pr.title,
          price: Number(x.price ?? 0), cost: cost == null || cost === "" ? null : Number(cost) });
      }
      bySupplier.set(name, list);
    }
    after = d.products.pageInfo.hasNextPage ? d.products.pageInfo.endCursor : null;
    pages++;
  } while (after && pages < 100);
  const fresh = [...bySupplier.keys()].filter((n) => !(partners ?? []).some((p: any) => p.name === n));
  if (fresh.length) await db.from("curatist_partners").upsert(fresh.map((name) => ({ shop, name })), { onConflict: "shop,name", ignoreDuplicates: true });
  for (const [name, variants] of bySupplier) {
    const m = collectiveMargin(variants);
    if (m != null) await db.from("curatist_partners").update({ collective_margin: m }).eq("shop", shop).eq("name", name);
  }
  // A brand renamed while merging spellings: point its items at the final name.
  for (const it of items) { const n = names.get(brandKey(it.partner)); if (n && !bySupplier.has(it.partner)) it.partner = n; }
  if (pages < 100) await watchCatalog(shop, items); // only compare full reads, so a cut-off read can't look like removed products
  return { brands: bySupplier.size, added: fresh.length };
}

// ---------- payout matching ----------
// What Collective took from your Shopify Payments balance per order (needs the read_shopify_payments_payouts scope;
// stores without it, or without Shopify Payments, fall back to estimates from partner prices and shipping).
async function matchPayouts(shop: string, token: string, days: number) {
  const since = new Date(Date.now() - (days + 14) * 864e5).toISOString().slice(0, 10);
  const txns: { type: string; amount: unknown; orderId: string | null }[] = [];
  let after: string | null = null, pages = 0;
  try {
    do {
      const d: any = await gql(shop, token, `query($after: String, $q: String) { shopifyPaymentsAccount { balanceTransactions(first: 100, after: $after, hideTransfers: true, query: $q) {
        pageInfo { hasNextPage endCursor } nodes { type amount { amount } associatedOrder { id } } } } }`, { after, q: `processed_at:>=${since}` });
      const conn = d.shopifyPaymentsAccount?.balanceTransactions;
      if (!conn) break;
      for (const n of conn.nodes) txns.push({ type: n.type, amount: n.amount?.amount, orderId: n.associatedOrder?.id ?? null });
      after = conn.pageInfo.hasNextPage ? conn.pageInfo.endCursor : null;
      pages++;
    } while (after && pages < 40);
  } catch (e) {
    const msg = String(e instanceof Error ? e.message : e);
    await db.from("curatist_shops").update({ payouts_access: false }).eq("shop", shop);
    console.log("payouts not readable", shop, msg.slice(0, 120));
    return 0;
  }
  const byOrder = collectiveChargesByOrder(txns);
  const rows = Object.entries(byOrder).map(([order_id, charged]) => ({ shop, order_id, charged, updated_at: new Date().toISOString() }));
  for (let i = 0; i < rows.length; i += 500) await db.from("curatist_payouts").upsert(rows.slice(i, i + 500), { onConflict: "shop,order_id" });
  await db.from("curatist_shops").update({ payouts_access: true }).eq("shop", shop);
  return rows.length;
}
async function payoutsFor(shop: string, orderIds: string[]): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  const ids = [...new Set(orderIds)];
  for (let i = 0; i < ids.length; i += 300) {
    const { data } = await db.from("curatist_payouts").select("order_id,charged").eq("shop", shop).in("order_id", ids.slice(i, i + 300));
    for (const r of data ?? []) out[r.order_id] = Number(r.charged);
  }
  return out;
}

// ---------- margin watch + alerts ----------
async function floors(shop: string): Promise<Record<string, number>> {
  const { data: st } = await db.from("curatist_settings").select("min_margin,required_margin,required_from,valued_margin").eq("shop", shop).maybeSingle();
  const { data: ps } = await db.from("curatist_partners").select("name,min_margin,requirement_exempt,tier,margin_pct").eq("shop", shop);
  // Once a margin requirement starts, it is the warning line for every partner you haven't let off.
  const req = requirementOf(st);
  const reqOn = requirementActive(req, new Date().toISOString().slice(0, 10));
  const warn = st?.min_margin == null ? 20 : Number(st.min_margin);
  const base = reqOn ? Math.max(warn, req!.margin) : warn;
  const out: Record<string, number> = {};
  for (const p of ps ?? []) {
    const own = p.min_margin == null ? warn : Number(p.min_margin);
    out[p.name] = reqOn && !p.requirement_exempt ? Math.max(own, partnerMargin(req!, p, st)) : own;
  }
  return new Proxy(out, { get: (t, k: string) => (k in t ? t[k] : base) });
}

// Save the new catalog copy and raise alerts for changes since the last one.
async function watchCatalog(shop: string, items: CatalogItem[]) {
  const { data: prevRows } = await db.from("curatist_catalog").select("*").eq("shop", shop).limit(20000);
  const prev: CatalogItem[] = (prevRows ?? []).map((r: any) => ({ variant_id: r.variant_id, product_id: r.product_id, partner: r.partner,
    title: r.title, price: Number(r.price), cost: r.cost == null ? null : Number(r.cost), status: r.status }));
  if (prev.length) {
    const events = catalogAlerts(prev, items, await floors(shop), new Date().toISOString().slice(0, 10)).filter((a) => !a.live);
    await saveAlerts(shop, events);
  }
  const now = new Date().toISOString();
  const seen = new Set(items.map((i) => i.variant_id));
  for (let i = 0; i < items.length; i += 500) {
    await db.from("curatist_catalog").upsert(items.slice(i, i + 500).map((it) => ({ shop, ...it, updated_at: now })), { onConflict: "shop,variant_id" });
  }
  const gone = prev.filter((p) => !seen.has(p.variant_id)).map((p) => p.variant_id);
  for (let i = 0; i < gone.length; i += 200) await db.from("curatist_catalog").delete().eq("shop", shop).in("variant_id", gone.slice(i, i + 200));
}

// Insert new alerts once (by key). Alerts already dismissed or resolved stay that way.
// ---------- margin requirement ----------
async function requirementState(shop: string) {
  const { data: st } = await db.from("curatist_settings").select("*").eq("shop", shop).maybeSingle();
  const req = requirementOf(st);
  const { data: ps } = await db.from("curatist_partners").select("name,requirement_exempt,contact_email,contact_name,tier,margin_pct").eq("shop", shop);
  const exempt = new Set((ps ?? []).filter((p: any) => p.requirement_exempt).map((p: any) => p.name as string));
  const margins: Record<string, number> = {};
  if (req) for (const p of ps ?? []) margins[p.name] = partnerMargin(req, p, st);
  const { data: cat } = await db.from("curatist_catalog").select("*").eq("shop", shop).eq("status", "ACTIVE").limit(20000);
  const items: CatalogItem[] = (cat ?? []).map((r: any) => ({ ...r, price: Number(r.price), cost: r.cost == null ? null : Number(r.cost) }));
  return { st, req, exempt, margins, partners: ps ?? [], products: req ? underRequirement(items, req, exempt, margins) : [] };
}
async function canWriteProducts(shop: string, token: string) {
  try {
    const d: any = await gql(shop, token, `{ currentAppInstallation { accessScopes { handle } } }`);
    return (d.currentAppInstallation.accessScopes ?? []).some((x: any) => x.handle === "write_products");
  } catch { return false; }
}
// Raise a product's under-margin variants to the required price, or set the product to draft. Logged for undo.
async function applyFix(shop: string, token: string, p: { product_id: string; partner: string; title: string; variants: any[] }, how: "raise" | "draft", byAuto = false) {
  if (how === "raise") {
    const d: any = await gql(shop, token, `mutation($p: ID!, $v: [ProductVariantsBulkInput!]!) { productVariantsBulkUpdate(productId: $p, variants: $v) { userErrors { message } } }`,
      { p: p.product_id, v: p.variants.map((v) => ({ id: v.variant_id, price: v.new_price.toFixed(2) })) });
    const errs = d.productVariantsBulkUpdate.userErrors ?? [];
    if (errs.length) throw new Error(errs.map((e: any) => e.message).join("; "));
    for (const v of p.variants) await db.from("curatist_catalog").update({ price: v.new_price, updated_at: new Date().toISOString() }).eq("shop", shop).eq("variant_id", v.variant_id);
  } else {
    const d: any = await gql(shop, token, `mutation($p: ProductUpdateInput!) { productUpdate(product: $p) { userErrors { message } } }`, { p: { id: p.product_id, status: "DRAFT" } });
    const errs = d.productUpdate.userErrors ?? [];
    if (errs.length) throw new Error(errs.map((e: any) => e.message).join("; "));
    await db.from("curatist_catalog").update({ status: "DRAFT", updated_at: new Date().toISOString() }).eq("shop", shop).eq("product_id", p.product_id);
  }
  await db.from("curatist_fixes").insert({ shop, product_id: p.product_id, partner: p.partner, title: p.title, action: how, by_auto: byAuto,
    prices: how === "raise" ? p.variants.map((v) => ({ variant_id: v.variant_id, old_price: v.price, new_price: v.new_price })) : null });
}
async function undoFix(shop: string, token: string, id: string) {
  const { data: f } = await db.from("curatist_fixes").select("*").eq("shop", shop).eq("id", id).is("undone_at", null).maybeSingle();
  if (!f) throw new Error("That change was already undone.");
  if (f.action === "raise") {
    const d: any = await gql(shop, token, `mutation($p: ID!, $v: [ProductVariantsBulkInput!]!) { productVariantsBulkUpdate(productId: $p, variants: $v) { userErrors { message } } }`,
      { p: f.product_id, v: (f.prices ?? []).map((x: any) => ({ id: x.variant_id, price: Number(x.old_price).toFixed(2) })) });
    if (d.productVariantsBulkUpdate.userErrors?.length) throw new Error(d.productVariantsBulkUpdate.userErrors.map((e: any) => e.message).join("; "));
    for (const x of f.prices ?? []) await db.from("curatist_catalog").update({ price: x.old_price }).eq("shop", shop).eq("variant_id", x.variant_id);
  } else {
    const d: any = await gql(shop, token, `mutation($p: ProductUpdateInput!) { productUpdate(product: $p) { userErrors { message } } }`, { p: { id: f.product_id, status: "ACTIVE" } });
    if (d.productUpdate.userErrors?.length) throw new Error(d.productUpdate.userErrors.map((e: any) => e.message).join("; "));
    await db.from("curatist_catalog").update({ status: "ACTIVE" }).eq("shop", shop).eq("product_id", f.product_id);
  }
  await db.from("curatist_fixes").update({ undone_at: new Date().toISOString() }).eq("id", id);
}
// Automatic mode, run after each daily refresh once the requirement has started.
async function autoEnforce(shop: string, token: string) {
  const { st, req, products } = await requirementState(shop);
  if (!req || st?.enforce_mode !== "auto" || !requirementActive(req, new Date().toISOString().slice(0, 10)) || !products.length) return 0;
  if (!(await canWriteProducts(shop, token))) return 0;
  // A product you put back by hand (undid a fix) stays as you left it.
  const { data: undone } = await db.from("curatist_fixes").select("product_id").eq("shop", shop).not("undone_at", "is", null);
  const skip = new Set((undone ?? []).map((r: any) => r.product_id));
  let n = 0;
  for (const p of products.slice(0, 200)) {
    if (skip.has(p.product_id)) continue;
    try { await applyFix(shop, token, p, autoAction(p), true); n++; } catch (e) { console.error("auto fix", shop, p.product_id, e); }
  }
  return n;
}

async function saveAlerts(shop: string, alerts: Alert[]) {
  if (!alerts.length) return;
  const rows = alerts.map((a) => ({ shop, key: a.key, kind: a.kind, live: a.live, partner: a.partner, title: a.title, detail: a.detail,
    amount: a.amount, order_id: a.order_id ?? null, order_name: a.order_name ?? null, variant_id: a.variant_id ?? null }));
  for (let i = 0; i < rows.length; i += 500) {
    await db.from("curatist_alerts").upsert(rows.slice(i, i + 500), { onConflict: "shop,key", ignoreDuplicates: true });
  }
}

// Recompute the alerts that clear themselves (late orders, chargebacks, items under your floor) and close the ones that are fixed.
async function refreshAlerts(shop: string) {
  const since = new Date(Date.now() - 60 * 864e5).toISOString();
  const { data: lines } = await db.from("curatist_order_lines").select("*").eq("shop", shop).gte("created_at", since).limit(10000);
  const { data: settings } = await db.from("curatist_settings").select("*").eq("shop", shop).maybeSingle();
  const { data: cat } = await db.from("curatist_catalog").select("*").eq("shop", shop).limit(20000);
  const { data: ps } = await db.from("curatist_partners").select("name,status").eq("shop", shop);
  const ended = new Set((ps ?? []).filter((p: any) => p.status === "ended").map((p: any) => p.name));
  const items: CatalogItem[] = (cat ?? []).map((r: any) => ({ ...r, price: Number(r.price), cost: r.cost == null ? null : Number(r.cost) }));
  const ship: Record<string, number> = {};
  const counts: Record<string, number> = {};
  for (const l of lines ?? []) if (!l.cancelled_at && Number(l.partner_shipping) > 0) {
    ship[l.partner] = (ship[l.partner] ?? 0) + Number(l.partner_shipping); counts[l.partner] = (counts[l.partner] ?? 0) + 1;
  }
  for (const k in ship) ship[k] = ship[k] / counts[k];
  const paid = await payoutsFor(shop, (lines ?? []).map((l: any) => l.order_id));
  const all = [
    ...orderAlerts(lines ?? [], settings ?? {}, Date.now(), paid),
    ...catalogAlerts(items, items, await floors(shop), "").filter((a) => a.live),
    ...shipLossAlerts(items, ship),
  ].filter((a) => !ended.has(a.partner));
  await saveAlerts(shop, all);
  // Live alerts that no longer apply are resolved; one that comes back later reopens.
  const liveKeys = new Set(all.filter((a) => a.live).map((a) => a.key));
  const { data: open } = await db.from("curatist_alerts").select("key,resolved_at").eq("shop", shop).eq("live", true);
  const toResolve = (open ?? []).filter((r: any) => !r.resolved_at && !liveKeys.has(r.key)).map((r: any) => r.key);
  const toReopen = (open ?? []).filter((r: any) => r.resolved_at && liveKeys.has(r.key)).map((r: any) => r.key);
  for (let i = 0; i < toResolve.length; i += 200) await db.from("curatist_alerts").update({ resolved_at: new Date().toISOString() }).eq("shop", shop).in("key", toResolve.slice(i, i + 200));
  for (let i = 0; i < toReopen.length; i += 200) await db.from("curatist_alerts").update({ resolved_at: null, dismissed_at: null }).eq("shop", shop).in("key", toReopen.slice(i, i + 200));
}

// An order a retailer placed with this store through Collective (this store is the supplier).
async function saveSupplierOrder(shop: string, order: any) {
  const o = parseSupplierOrder(order);
  if (!o) return false;
  const { error } = await db.from("curatist_supplier_orders").upsert({ shop, ...o, updated_at: new Date().toISOString() }, { onConflict: "shop,order_id" });
  if (error) throw error;
  // Before Dec 18 such an order could be read as a retailer order with the retailer as a "partner". Clear any of those.
  await db.from("curatist_order_lines").delete().eq("shop", shop).eq("order_id", o.order_id);
  return true;
}

async function saveOrder(shop: string, order: any, vend: { map: Record<string, string>; names: string[] }, seen?: Map<string, Set<string>>) {
  if (isSupplierOrder(order)) { await saveSupplierOrder(shop, order); return 0; }
  const lines: OrderLine[] = parseOrder(order, vend.map, vend.names, seen);
  if (!lines.length) return 0;
  const rows = lines.map((l) => ({ shop, ...l, updated_at: new Date().toISOString() }));
  const { error } = await db.from("curatist_order_lines").upsert(rows, { onConflict: "shop,order_id,partner" });
  if (error) throw error;
  // New partner names seen on orders get a partner row with defaults, so they show up right away.
  const known = new Set(vend.names);
  const fresh = [...new Set(lines.map((l) => l.partner))].filter((n) => n !== "Unassigned" && !known.has(n));
  if (fresh.length) {
    await db.from("curatist_partners").upsert(fresh.map((name) => ({ shop, name })), { onConflict: "shop,name", ignoreDuplicates: true });
    fresh.forEach((n) => { known.add(n); vend.names.push(n); });
  }
  return lines.length;
}

async function sync(shop: string, token: string, days = 60) {
  const since = new Date(Date.now() - days * 864e5).toISOString().slice(0, 10);
  const vend = await partnerVendors(shop);
  let after: string | null = null, pages = 0, saved = 0, orders = 0;
  const seen = new Map<string, Set<string>>();
  do {
    const d: any = await gql(shop, token, `query($after: String, $q: String) {
      orders(first: 10, after: $after, query: $q, sortKey: CREATED_AT, reverse: true) {
        pageInfo { hasNextPage endCursor } nodes { ${ORDER_FIELDS} } } }`,
      { after, q: `tag:'Shopify Collective' created_at:>=${since}` });
    for (const o of d.orders.nodes) { orders++; saved += await saveOrder(shop, o, vend, seen); }
    after = d.orders.pageInfo.hasNextPage ? d.orders.pageInfo.endCursor : null;
    pages++;
  } while (after && pages < 150);
  let matched = 0;
  try { matched = await matchPayouts(shop, token, days); } catch (e) { console.error("payouts", e); }
  let retailers = 0;
  try { retailers = await linkRetailers(shop); } catch (e) { console.error("links", e); }
  let catalog = { brands: 0, added: 0 };
  try { catalog = await readCollectiveCatalog(shop, token, seen); } catch (e) { console.error("collective catalog", e); }
  try { await refreshAlerts(shop); } catch (e) { console.error("alerts", e); }
  await db.from("curatist_shops").update({ last_sync_at: new Date().toISOString() }).eq("shop", shop);
  return { orders, lines: saved, brands: catalog.brands, added: catalog.added, matched, linked_retailers: retailers };
}

// ---------- supplier side: link to retailers that also use The Collectivist ----------
// A retailer's partner line names this store's order number, and this store's order names the retailer's order number.
// When both agree (see linkMatches), the stores are linked. Nothing is shown to the supplier unless the retailer shares.
async function linkRetailers(shop: string) {
  const since = new Date(Date.now() - 120 * 864e5).toISOString();
  const { data: mineRows } = await db.from("curatist_supplier_orders").select("*").eq("shop", shop).gte("created_at", since).limit(5000);
  const mine = (mineRows ?? []) as SupplierOrder[];
  if (!mine.length) return 0;
  const keys = [...new Set(mine.flatMap((o) => [o.order_name, o.order_name.replace(/^#/, "")]))];
  const found: any[] = [];
  for (let i = 0; i < keys.length; i += 150) {
    const { data } = await db.from("curatist_order_lines").select("shop,order_id,order_name,partner,supplier_order,created_at")
      .in("supplier_order", keys.slice(i, i + 150)).neq("shop", shop).limit(5000);
    found.push(...(data ?? []));
  }
  const groups = new Map<string, any[]>();
  for (const l of found) { const k = l.shop + "\u0000" + l.partner; if (!groups.has(k)) groups.set(k, []); groups.get(k)!.push(l); }
  const best = new Map<string, { partner: string; matches: number; lines: any[] }>();
  for (const [k, lines] of groups) {
    const [retailerShop, partner] = k.split("\u0000");
    const matches = linkMatches(mine, lines);
    if (matches > (best.get(retailerShop)?.matches ?? 0)) best.set(retailerShop, { partner, matches, lines });
  }
  let linked = 0;
  for (const [retailerShop, b] of best) {
    const { count } = await db.from("curatist_order_lines").select("order_id", { count: "exact", head: true }).eq("shop", retailerShop).eq("partner", b.partner);
    if (!linkVerified(b.matches, count ?? 0)) continue;
    // Name the retailer the way this store's own orders do, so the two views line up.
    const names = new Map<string, number>();
    const theirOrders = new Set(b.lines.map((l) => l.order_name.replace(/^#/, "")));
    for (const o of mine) if (o.retailer_order && theirOrders.has(o.retailer_order.replace(/^#/, ""))) names.set(o.retailer, (names.get(o.retailer) ?? 0) + 1);
    const retailerName = [...names.entries()].sort((x, y) => y[1] - x[1])[0]?.[0] ?? (await loadShop(retailerShop))?.name ?? retailerShop;
    await db.from("curatist_links").upsert({ supplier_shop: shop, retailer_shop: retailerShop, partner: b.partner, retailer_name: retailerName,
      matches: b.matches, verified_at: new Date().toISOString(), updated_at: new Date().toISOString() }, { onConflict: "supplier_shop,retailer_shop" });
    linked++;
  }
  return linked;
}

// The supplier's "Retailers" view: its own orders from each retailer, plus what each linked retailer that shares sees.
async function retailersView(shop: string, days: number) {
  const now = Date.now();
  const since = new Date(now - days * 864e5).toISOString();
  const { data: mineRows } = await db.from("curatist_supplier_orders").select("*").eq("shop", shop).gte("created_at", since).limit(10000);
  const mine = (mineRows ?? []).map((o: any) => ({ ...o, sales: Number(o.sales), refunded: Number(o.refunded) })) as SupplierOrder[];
  const { data: links } = await db.from("curatist_links").select("*").eq("supplier_shop", shop).not("verified_at", "is", null);
  const shared = new Map<string, any>();
  const linkedNames = new Map<string, string>();
  const windows: Record<string, number> = {};
  for (const link of links ?? []) {
    const key = brandKey(link.retailer_name ?? "");
    linkedNames.set(key, link.retailer_name);
    const { data: r } = await db.from("curatist_shops").select("name,uninstalled_at").eq("shop", link.retailer_shop).maybeSingle();
    if (!r || r.uninstalled_at) { linkedNames.delete(key); continue; }
    const { data: st } = await db.from("curatist_settings").select("*").eq("shop", link.retailer_shop).maybeSingle();
    if (!st?.share_scorecards) continue;
    windows[key] = Number(st.fast_ship_days ?? 3);
    const { data: lines } = await db.from("curatist_order_lines").select("*").eq("shop", link.retailer_shop).eq("partner", link.partner).gte("created_at", since).limit(5000);
    const { data: partner } = await db.from("curatist_partners").select("*").eq("shop", link.retailer_shop).eq("name", link.partner).maybeSingle();
    const { data: al } = await db.from("curatist_alerts").select("kind,title,detail,created_at,resolved_at,dismissed_at")
      .eq("shop", link.retailer_shop).eq("partner", link.partner).is("resolved_at", null).is("dismissed_at", null).limit(100);
    const card = scorecards(lines ?? [], partner ? [partner] : [{ name: link.partner }], [], st, now).find((c) => c.partner === link.partner);
    let reqInfo = null;
    const req = requirementOf(st);
    if (req) {
      const { data: cat } = await db.from("curatist_catalog").select("*").eq("shop", link.retailer_shop).eq("partner", link.partner).eq("status", "ACTIVE").limit(5000);
      const items = (cat ?? []).map((r: any) => ({ ...r, price: Number(r.price), cost: r.cost == null ? null : Number(r.cost) }));
      const m = partnerMargin(req, partner, st);
      reqInfo = { margin: m, from: req.from, products_under: underRequirement(items, req, new Set(), { [link.partner]: m }).length, exempt: !!partner?.requirement_exempt };
    }
    if (card) shared.set(key, sharedView(card, al ?? [], st, reqInfo));
  }
  const own = retailerCards(mine, now, windows);
  const keys = new Set([...own.map((c) => brandKey(c.retailer)), ...shared.keys()]);
  const rows = [...keys].map((key) => {
    const o = own.find((c) => brandKey(c.retailer) === key) ?? null;
    const v = shared.get(key) ?? null;
    return { retailer: o?.retailer ?? linkedNames.get(key) ?? key, own: o, shared: v,
      link: v ? "shared" : linkedNames.has(key) ? "private" : "unlinked", standing: standingOf(o, v), tips: improvementTips(o, v) };
  });
  const rank: Record<string, number> = { at_risk: 0, watch: 1, new: 2, strong: 3 };
  rows.sort((a, b) => rank[a.standing] - rank[b.standing] || (b.own?.sales ?? 0) - (a.own?.sales ?? 0));
  // Typical supplier, across retailers that share, never naming anyone.
  let bench = null;
  const { data: sharers } = await db.from("curatist_settings").select("shop,fast_ship_days").eq("share_scorecards", true).limit(200);
  if ((sharers ?? []).length) {
    const all: any[] = [];
    for (const sh of sharers ?? []) {
      const { data: l } = await db.from("curatist_order_lines").select("*").eq("shop", sh.shop).gte("created_at", since).limit(5000);
      all.push(...scorecards(l ?? [], [], [], sh, now).filter((c) => c.orders));
    }
    bench = benchmark(all);
  }
  return { days, retailers: rows, benchmark: bench, linked: (links ?? []).length };
}

// ===== Replace an edited order (Dec 30, 2026) =====
// Needs the optional scopes write_orders + write_draft_orders, asked for in the app the first time it's used.
const REPLACE_SCOPES = ["write_orders", "write_draft_orders"];
async function missingScopes(shop: string, token: string, need: string[]) {
  const d: any = await gql(shop, token, `{ currentAppInstallation { accessScopes { handle } } }`);
  const have = new Set((d.currentAppInstallation.accessScopes ?? []).map((x: any) => x.handle));
  return need.filter((x) => !have.has(x));
}
const ADDRESS = `address1 address2 city company countryCodeV2 provinceCode zip firstName lastName phone`;
const STUCK_FIELDS = `
  id name createdAt cancelledAt closed edited customAttributes { key value }
  lineItems(first: 100) { nodes { id vendor } }
  fulfillmentOrders(first: 20) { nodes { status requestStatus assignedLocation { name } lineItems(first: 100) { nodes { lineItem { id } } } } }
`;
const REPLACE_FIELDS = `
  id name createdAt cancelledAt closed edited displayFulfillmentStatus note email phone taxExempt poNumber presentmentCurrencyCode tags
  customer { id } customAttributes { key value }
  shippingAddress { ${ADDRESS} } billingAddress { ${ADDRESS} }
  shippingLines(first: 5, includeRemovals: false) { nodes { title isRemoved discountedPriceSet { shopMoney { amount } presentmentMoney { amount } } } }
  netPaymentSet { shopMoney { amount } presentmentMoney { amount } }
  lineItems(first: 100) { nodes {
    id title vendor sku quantity currentQuantity requiresShipping taxable variant { id }
    customAttributes { key value }
    discountedUnitPriceAfterAllDiscountsSet { shopMoney { amount } presentmentMoney { amount } }
  } }
  fulfillmentOrders(first: 20) { nodes { status requestStatus assignedLocation { name } lineItems(first: 100) { nodes { lineItem { id } } } } }
  fulfillments(first: 10) { status }
`;
async function stuckOrders(shop: string, token: string) {
  const vend = await partnerVendors(shop);
  const since = new Date(Date.now() - 60 * 864e5).toISOString().slice(0, 10);
  // 100 orders at once costs more than Shopify's 1,000-point query limit, so we read 40 at a time (up to 200).
  const nodes: any[] = [];
  let after: string | null = null;
  for (let page = 0; page < 5; page++) {
    const d: any = await gql(shop, token, `query($q: String, $after: String) { orders(first: 40, after: $after, sortKey: CREATED_AT, reverse: true, query: $q) { nodes { ${STUCK_FIELDS} } pageInfo { hasNextPage endCursor } } }`,
      { q: `tag:'Shopify Collective' status:open created_at:>=${since}`, after });
    nodes.push(...(d.orders.nodes ?? []));
    if (!d.orders.pageInfo?.hasNextPage) break;
    after = d.orders.pageInfo.endCursor;
  }
  return nodes.map((o: any) => stuckAfterEdit(o, vend.map, vend.names)).filter(Boolean);
}
async function replacePlan(shop: string, token: string, orderId: string, edits: any) {
  const d: any = await gql(shop, token, `query($id: ID!) { order(id: $id) { ${REPLACE_FIELDS} } }`, { id: orderId });
  const o = d.order;
  if (!o) throw new Error("We couldn't find that order.");
  if (o.cancelledAt) throw new Error(`${o.name} is already cancelled.`);
  if ((o.fulfillments ?? []).some((f: any) => f.status === "SUCCESS" || f.status === "OPEN" || f.status === "PENDING"))
    throw new Error(`Part of ${o.name} has already shipped, so it can't be swapped for a copy. Edit the items that haven't shipped instead, or ask the partner.`);
  const vend = await partnerVendors(shop);
  return { order: o, plan: replacementDraft(o, edits ?? {}), stuck: stuckAfterEdit(o, vend.map, vend.names) };
}
// Place the copy first, then cancel the old order without refunding (the customer's payment stays as it was),
// so the customer is never left without an order. Collective sends the new order to the partner on its own.
async function replaceOrder(shop: string, token: string, orderId: string, edits: any) {
  const { order: o, plan } = await replacePlan(shop, token, orderId, edits);
  const c: any = await gql(shop, token, `mutation($input: DraftOrderInput!) { draftOrderCreate(input: $input) { draftOrder { id } userErrors { field message } } }`, { input: plan.input });
  const ce = c.draftOrderCreate.userErrors ?? [];
  if (ce.length) throw new Error("Shopify didn't make the new order: " + ce.map((e: any) => e.message).join("; "));
  const draftId = c.draftOrderCreate.draftOrder.id;
  const done: any = await gql(shop, token, `mutation($id: ID!) { draftOrderComplete(id: $id) { draftOrder { order { id name } } userErrors { field message } } }`, { id: draftId });
  const de = done.draftOrderComplete.userErrors ?? [];
  if (de.length) throw new Error(`The new order is saved as a draft but wasn't placed: ${de.map((e: any) => e.message).join("; ")}. ${o.name} was not cancelled.`);
  const placed = done.draftOrderComplete.draftOrder.order;
  const x: any = await gql(shop, token, `mutation($id: ID!, $note: String) { orderCancel(orderId: $id, reason: OTHER, restock: true, notifyCustomer: false, staffNote: $note,
      refundMethod: { originalPaymentMethodsRefund: false }) { job { id } orderCancelUserErrors { field message } } }`,
    { id: o.id, note: `Replaced by ${placed.name} in The Collectivist.` });
  const xe = x.orderCancel.orderCancelUserErrors ?? [];
  await db.from("curatist_replacements").insert({ shop, old_order_id: o.id, old_order_name: o.name, new_order_id: placed.id, new_order_name: placed.name,
    lines: plan.lines, cancel_error: xe.length ? xe.map((e: any) => e.message).join("; ") : null });
  if (xe.length) return { new_order: placed, cancelled: false, error: `${placed.name} is placed, but Shopify didn't cancel ${o.name}: ${xe.map((e: any) => e.message).join("; ")}. Cancel it by hand without a refund.` };
  return { new_order: placed, cancelled: true };
}
async function currentPlan(shop: string, token: string, app: App) {
  if (app.private) return { plan: "pro", status: "ACTIVE", test: false };
  // A store in the new plan list keeps its plan name; anything unknown counts as Free.
  try {
    const d: any = await gql(shop, token, `{ currentAppInstallation { activeSubscriptions { name status test } } }`);
    const s = d.currentAppInstallation.activeSubscriptions?.[0];
    const plan = s ? String(s.name).toLowerCase() : "free";
    return { plan: planFor(plan).name, status: s?.status ?? "ACTIVE", test: !!s?.test };
  } catch { return { plan: "free", status: "ACTIVE", test: false }; }
}

function slugify(s: string) {
  return s.toLowerCase().replace(/\.myshopify\.com$/, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40);
}

// ---------- webhook registration (on first install) ----------
const HOOK_URL = `${Deno.env.get("SUPABASE_URL")}/functions/v1/curatist`;
async function registerWebhooks(shop: string, token: string) {
  for (const topic of ["ORDERS_CREATE", "ORDERS_UPDATED", "ORDERS_CANCELLED", "APP_UNINSTALLED"]) {
    try {
      await gql(shop, token, `mutation($t: WebhookSubscriptionTopic!, $u: String!) {
        webhookSubscriptionCreate(topic: $t, webhookSubscription: { uri: $u, format: JSON }) { userErrors { message } } }`,
        { t: topic, u: HOOK_URL });
    } catch (e) { console.error("webhook", topic, e); }
  }
}

// ---------- webhooks ----------
async function webhook(req: Request) {
  const raw = new Uint8Array(await req.arrayBuffer()) as Uint8Array<ArrayBuffer>;
  const given = req.headers.get("x-shopify-hmac-sha256") ?? "";
  let ok = false;
  for (const a of APPS) if (a.secret && safeEqual(b64(await hmac(raw, a.secret)), given)) ok = true;
  if (!ok) return new Response("unauthorized", { status: 401 });
  const topic = req.headers.get("x-shopify-topic") ?? "";
  const shop = req.headers.get("x-shopify-shop-domain") ?? "";
  const body = JSON.parse(new TextDecoder().decode(raw));
  const s = await loadShop(shop);

  if (topic === "app/uninstalled") {
    await db.from("curatist_shops").update({ access_token: null, uninstalled_at: new Date().toISOString() }).eq("shop", shop);
  } else if (topic === "shop/redact") {
    await db.from("curatist_shops").delete().eq("shop", shop); // cascades to every table
  } else if (topic === "customers/redact") {
    const ids = (body.orders_to_redact ?? []).map((id: number) => `gid://shopify/Order/${id}`);
    if (ids.length) await db.from("curatist_returns").update({ customer: null, items: null, notes: null }).eq("shop", shop).in("order_id", ids);
  } else if (topic === "customers/data_request") {
    // We keep only what the merchant typed on returns (customer name). Nothing to send automatically.
  } else if (topic.startsWith("orders/") && s?.access_token) {
    const tok = await tokenFor(s);
    if (!tok) return new Response("ok");
    const tags: string = Array.isArray(body.tags) ? body.tags.join(", ") : (body.tags ?? "");
    if (tags.includes("Shopify Collective")) {
      const d: any = await gql(shop, tok, `query($id: ID!) { order(id: $id) { ${ORDER_FIELDS} } }`, { id: body.admin_graphql_api_id });
      if (d.order) {
        await saveOrder(shop, d.order, await partnerVendors(shop));
        try { await refreshAlerts(shop); } catch (e) { console.error("alerts", e); }
      }
    }
  }
  return new Response("ok");
}

// ---------- main ----------
Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return fail("POST only", 405);
  if (req.headers.get("x-shopify-topic")) return await webhook(req);

  let body: any;
  try { body = await req.json(); } catch { return fail("Bad request"); }
  const action = String(body.action ?? "");

  try {
    // ----- public partner page (no sign-in) -----
    if (action === "page" || action === "apply") {
      const { data: st } = await db.from("curatist_settings").select("*").eq("slug", String(body.slug ?? "")).maybeSingle();
      if (!st) return fail("This page isn't available.", 404);
      const { data: sh } = await db.from("curatist_shops").select("name,uninstalled_at").eq("shop", st.shop).maybeSingle();
      if (!sh || sh.uninstalled_at) return fail("This page isn't available.", 404);
      if (action === "page") {
        return json({ store: sh.name, title: st.page_title, intro: st.page_intro, requirements: st.requirements,
          standard_margin: st.standard_margin, valued_margin: st.valued_margin, return_window_days: st.return_window_days });
      }
      if (body.website_url_confirm) return json({ ok: true }); // honeypot: bots fill hidden fields
      const a = body.application ?? {};
      const clip = (v: unknown, n = 300) => (v == null ? null : String(v).trim().slice(0, n) || null);
      if (!clip(a.brand) || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(a.email ?? ""))) return fail("Add your brand name and a valid email.");
      const { count } = await db.from("curatist_applications").select("id", { count: "exact", head: true })
        .eq("shop", st.shop).eq("email", String(a.email).toLowerCase()).gte("created_at", new Date(Date.now() - 864e5).toISOString());
      if ((count ?? 0) >= 3) return fail("We already have your application. We'll be in touch soon.");
      // One store can take 40 applications a day in total, so a script that changes the email each time can't flood it.
      const { count: today } = await db.from("curatist_applications").select("id", { count: "exact", head: true })
        .eq("shop", st.shop).gte("created_at", new Date(Date.now() - 864e5).toISOString());
      if ((today ?? 0) >= 40) return fail("We have a lot of applications today. Please try again tomorrow.", 429);
      await db.from("curatist_applications").insert({
        shop: st.shop, brand: clip(a.brand, 120), website: clip(a.website), instagram: clip(a.instagram, 80),
        contact_name: clip(a.contact_name, 120), email: String(a.email).toLowerCase().slice(0, 200), category: clip(a.category, 120),
        ships_from: clip(a.ships_from, 120), message: clip(a.message, 2000), agreed_terms: !!a.agreed_terms,
      });
      return json({ ok: true });
    }

    // ----- daily refresh (pg_cron, server to server) -----
    if (action === "cron") {
      const given = req.headers.get("x-cron-secret") ?? "";
      if (!CRON_SECRET || !safeEqual(given, CRON_SECRET)) return fail("unauthorized", 401);
      const { data: shops } = await db.from("curatist_shops").select("*").is("uninstalled_at", null).not("access_token", "is", null);
      const done: string[] = [];
      for (const sh of shops ?? []) {
        try { const t = await tokenFor(sh); if (t) { await sync(sh.shop, t, 30); await autoEnforce(sh.shop, t); done.push(sh.shop); } }
        catch (e) { console.error("cron", sh.shop, e); }
      }
      return json({ ok: true, shops: done.length });
    }

    // ----- embedded admin (App Bridge token) -----
    const sessionToken = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
    const { shop, app } = await verifySessionToken(sessionToken);
    let s = await loadShop(shop);
    let token = await tokenFor(s);
    if (token) { /* stored token still good */ }
    else if (s?.access_token && s.name) {
      // Installed before, but the token is old (non-expiring) or couldn't refresh: get a fresh expiring pair.
      const t = await exchangeToken(shop, sessionToken, app);
      await db.from("curatist_shops").update({ ...tokenColumns(t, app.id), uninstalled_at: null }).eq("shop", shop);
      token = t.access_token;
      s = await loadShop(shop);
    } else {
      const t = await exchangeToken(shop, sessionToken, app);
      const info: any = await gql(shop, t.access_token, `{ shop { name email } }`);
      await db.from("curatist_shops").upsert({ shop, ...tokenColumns(t, app.id), name: info.shop.name,
        email: info.shop.email, uninstalled_at: null, installed_at: new Date().toISOString() });
      await db.from("curatist_settings").upsert({ shop, slug: slugify(info.shop.name) + "-" + crypto.randomUUID().slice(0, 4),
        page_title: `Partner with ${info.shop.name}`, requirements: [
          "Your store is on Shopify with Shopify Payments, in the same country as ours",
          "You ship orders within 3 business days and add tracking",
          "You approve returns and exchanges within our return window",
          "Your products have clean photos, sizing, and descriptions",
        ] }, { onConflict: "shop", ignoreDuplicates: true });
      await registerWebhooks(shop, t.access_token);
      token = t.access_token;
      s = await loadShop(shop);
    }
    // Plan for this store, saved by "hello". Features (margin watch, every alert kind, export) need Plus or Pro.
    const plan = planFor(app.private ? "pro" : s?.plan);
    const ordersLast30 = async () => {
      const { data } = await db.from("curatist_order_lines").select("order_id").eq("shop", shop).is("cancelled_at", null)
        .gte("created_at", new Date(Date.now() - 30 * 864e5).toISOString()).limit(20000);
      return new Set((data ?? []).map((r: any) => r.order_id)).size;
    };

    switch (action) {
      case "hello": {
        const cur = await currentPlan(shop, token, app);
        await db.from("curatist_shops").update({ plan: cur.plan, plan_status: cur.status }).eq("shop", shop);
        const p = planFor(cur.plan);
        const { data: settings } = await db.from("curatist_settings").select("*").eq("shop", shop).single();
        const { count: lines } = await db.from("curatist_order_lines").select("order_id", { count: "exact", head: true }).eq("shop", shop);
        const { count: supplierOrders } = await db.from("curatist_supplier_orders").select("order_id", { count: "exact", head: true }).eq("shop", shop);
        const { count: newApps } = await db.from("curatist_applications").select("id", { count: "exact", head: true }).eq("shop", shop).eq("status", "new");
        let alertQ = db.from("curatist_alerts").select("id", { count: "exact", head: true }).eq("shop", shop).is("resolved_at", null).is("dismissed_at", null);
        if (!p.features) alertQ = alertQ.eq("kind", "late");
        const { count: openAlerts } = await alertQ;
        // Refresh in the background when the last read is over 12 hours old, so alerts are current when you open the app.
        const stale = ((lines ?? 0) > 0 || (supplierOrders ?? 0) > 0) && (!s!.last_sync_at || Date.now() - Date.parse(s!.last_sync_at) > 12 * 3600e3);
        if (stale) {
          const job = sync(shop, token, 30).catch((e) => console.error("auto sync", e));
          (globalThis as any).EdgeRuntime?.waitUntil?.(job);
        }
        return json({ shop, name: s!.name, plan: cur, private: app.private, features: p.features,
          order_cap: Number.isFinite(p.orders) ? p.orders : null, orders_30d: await ordersLast30(),
          settings, synced: s!.last_sync_at, refreshing: stale, has_orders: (lines ?? 0) > 0, supplier_orders: supplierOrders ?? 0,
          new_applications: newApps ?? 0, open_alerts: openAlerts ?? 0 });
      }
      case "sync": return json(await sync(shop, token, Math.min(Number(body.days) || 60, 60)));

      // Supplier side. Free on every plan for now (pricing for the supplier side not decided).
      case "retailers": {
        const days = Math.min(Math.max(Number(body.days) || 90, 30), 365);
        return json(await retailersView(shop, days));
      }
      case "requirement": {
        if (!plan.features) return json({ locked: true });
        const { req, exempt, products, margins } = await requirementState(shop);
        const { data: fixes } = await db.from("curatist_fixes").select("*").eq("shop", shop).order("created_at", { ascending: false }).limit(50);
        const byPartner: Record<string, number> = {};
        for (const p of products) byPartner[p.partner] = (byPartner[p.partner] ?? 0) + 1;
        return json({ requirement: req, active: requirementActive(req, new Date().toISOString().slice(0, 10)), products: products.slice(0, 500),
          partners: Object.entries(byPartner).map(([name, n]) => ({ name, products: n, margin: margins[name] ?? req?.margin })).sort((a, b) => b.products - a.products),
          margins: Object.entries(margins).filter(([, m]) => m !== req?.margin).map(([name, margin]) => ({ name, margin })),
          exempt: [...exempt], can_write: await canWriteProducts(shop, token), fixes: fixes ?? [] });
      }
      case "requirement_fix": {
        if (!plan.features) return fail("Margin enforcement is part of Plus and Pro.", 402);
        if (!(await canWriteProducts(shop, token))) return fail("Allow The Collectivist to edit products first.", 403);
        const how = body.how === "draft" ? "draft" : "raise";
        const { products } = await requirementState(shop);
        const ids = new Set((Array.isArray(body.product_ids) ? body.product_ids : [body.product_id]).map(String));
        const chosen = products.filter((p) => ids.has(p.product_id));
        if (!chosen.length) return fail("Those products already meet your margin.");
        const done: string[] = [], failed: string[] = [];
        for (const p of chosen.slice(0, 100)) {
          try { await applyFix(shop, token, p, how); done.push(p.product_id); } catch (e) { console.error("fix", p.product_id, e); failed.push(p.title); }
        }
        try { await refreshAlerts(shop); } catch (e) { console.error("alerts", e); }
        return json({ ok: true, done: done.length, failed });
      }
      case "requirement_undo": {
        await undoFix(shop, token, String(body.id ?? ""));
        try { await refreshAlerts(shop); } catch (e) { console.error("alerts", e); }
        return json({ ok: true });
      }
      case "requirement_email": {
        const { req, products, partners, margins } = await requirementState(shop);
        if (!req) return fail("Set your margin requirement first.");
        const name = String(body.partner ?? "");
        const partner = partners.find((p: any) => p.name === name) ?? null;
        return json(requirementEmail(String(s!.name ?? ""), partner, products.filter((p) => p.partner === name), { ...req, margin: margins[name] ?? req.margin }, new Date().toISOString().slice(0, 10)));
      }
      case "save_requirement": {
        const r = body.requirement ?? {};
        const margin = r.margin === "" || r.margin == null ? null : Number(r.margin);
        if (margin != null && !(margin > 0 && margin < 90)) return fail("Enter a margin between 1 and 89%.");
        const from = r.from && /^\d{4}-\d{2}-\d{2}$/.test(String(r.from)) ? String(r.from) : null;
        const mode = r.mode === "auto" ? "auto" : "tap";
        if (mode === "auto" && !(await canWriteProducts(shop, token))) return fail("Allow The Collectivist to edit products before turning on automatic fixes.", 403);
        await db.from("curatist_settings").update({ required_margin: margin, required_from: from, enforce_mode: mode, updated_at: new Date().toISOString() }).eq("shop", shop);
        if (Array.isArray(r.exempt)) {
          await db.from("curatist_partners").update({ requirement_exempt: false }).eq("shop", shop);
          const ex = r.exempt.map(String).slice(0, 500);
          if (ex.length) await db.from("curatist_partners").update({ requirement_exempt: true }).eq("shop", shop).in("name", ex);
        }
        try { await refreshAlerts(shop); } catch (e) { console.error("alerts", e); }
        return json({ ok: true });
      }
      case "share_scorecards": {
        await db.from("curatist_settings").update({ share_scorecards: !!body.value, share_decided_at: new Date().toISOString() }).eq("shop", shop);
        return json({ ok: true });
      }

      case "scorecards": {
        const days = Math.min(Math.max(Number(body.days) || 90, 7), 365);
        const since = new Date(Date.now() - days * 864e5).toISOString();
        const { data: lines } = await db.from("curatist_order_lines").select("*").eq("shop", shop).gte("created_at", since).limit(10000);
        const { data: partners } = await db.from("curatist_partners").select("*").eq("shop", shop);
        const { data: settings } = await db.from("curatist_settings").select("*").eq("shop", shop).single();
        const { data: rets } = await db.from("curatist_returns").select("partner,label_cost,fee,status").eq("shop", shop).gte("created_at", since);
        return json({ days, cards: scorecards(lines ?? [], partners ?? [], rets ?? [], settings ?? {}, Date.now()) });
      }
      case "orders": {
        const { data } = await db.from("curatist_order_lines").select("*").eq("shop", shop).eq("partner", String(body.partner))
          .order("created_at", { ascending: false }).limit(100);
        return json({ orders: data ?? [] });
      }

      case "alerts": {
        let q = db.from("curatist_alerts").select("*").eq("shop", shop).is("resolved_at", null).is("dismissed_at", null)
          .order("created_at", { ascending: false }).limit(300);
        if (!plan.features) q = q.eq("kind", "late");
        const { data } = await q;
        const { count: lockedCount } = plan.features ? { count: 0 } : await db.from("curatist_alerts").select("id", { count: "exact", head: true })
          .eq("shop", shop).is("resolved_at", null).is("dismissed_at", null).neq("kind", "late");
        return json({ alerts: data ?? [], locked: lockedCount ?? 0 });
      }
      case "dismiss_alert": {
        await db.from("curatist_alerts").update({ dismissed_at: new Date().toISOString() }).eq("shop", shop).eq("id", String(body.id));
        return json({ ok: true });
      }
      case "partner_email": {
        const name = String(body.partner ?? "");
        const { data: partner } = await db.from("curatist_partners").select("*").eq("shop", shop).eq("name", name).maybeSingle();
        let q = db.from("curatist_alerts").select("*").eq("shop", shop).eq("partner", name).is("resolved_at", null).is("dismissed_at", null);
        if (body.id) q = q.eq("id", String(body.id));
        const { data: al } = await q;
        return json(partnerEmail(String(s!.name ?? ""), partner, (al ?? []) as Alert[]));
      }
      case "ledger": case "ledger_csv": {
        const days = Math.min(Math.max(Number(body.days) || 30, 7), 365);
        const since = new Date(Date.now() - days * 864e5).toISOString();
        let q = db.from("curatist_order_lines").select("*").eq("shop", shop).gte("created_at", since).limit(10000);
        if (body.partner) q = q.eq("partner", String(body.partner));
        const { data: lines } = await q;
        const { data: rets } = await db.from("curatist_returns").select("order_id,partner,label_cost,fee").eq("shop", shop);
        const rows = ledger(lines ?? [], rets ?? [], await payoutsFor(shop, (lines ?? []).map((l: any) => l.order_id)));
        if (action === "ledger_csv") {
          if (!plan.features) return fail("Export is part of Plus and Pro.", 402);
          return json({ filename: `collective-profit-${days}d.csv`, csv: ledgerCsv(rows) });
        }
        return json({ days, totals: ledgerTotals(rows), rows: rows.slice(0, 500), more: Math.max(0, rows.length - 500), payouts_access: s!.payouts_access ?? null });
      }
      case "stuck_orders": {
        const missing = await missingScopes(shop, token, REPLACE_SCOPES);
        return json({ orders: await stuckOrders(shop, token), missing_scopes: missing });
      }
      case "replace_preview": {
        let id = String(body.order_id ?? "");
        if (!id && body.name) {
          const q = String(body.name).replace(/[^0-9A-Za-z#-]/g, "");
          const f: any = await gql(shop, token, `query($q: String) { orders(first: 1, query: $q) { nodes { id } } }`, { q: `name:${q.startsWith("#") ? q : "#" + q}` });
          id = f.orders.nodes[0]?.id ?? "";
          if (!id) return fail("No order with that number.", 404);
        }
        const { order: o, plan: p, stuck } = await replacePlan(shop, token, id, body.edits);
        const items = (o.lineItems.nodes ?? []).map((li: any) => ({ id: li.id, title: li.title, vendor: li.vendor, quantity: li.currentQuantity ?? li.quantity,
          price: Number(li.discountedUnitPriceAfterAllDiscountsSet?.presentmentMoney?.amount ?? 0) }));
        return json({ order: { id: o.id, name: o.name, created_at: o.createdAt, edited: o.edited, items }, stuck,
          lines: p.lines, subtotal: p.subtotal, shipping: p.shipping, paid: p.paid, currency: p.currency, warnings: p.warnings,
          missing_scopes: await missingScopes(shop, token, REPLACE_SCOPES) });
      }
      case "find_variant": {
        const q = String(body.q ?? "").slice(0, 80);
        const d: any = await gql(shop, token, `query($q: String) { productVariants(first: 10, query: $q) { nodes { id title price product { title vendor status } } } }`, { q });
        return json({ variants: (d.productVariants.nodes ?? []).filter((v: any) => v.product?.status === "ACTIVE")
          .map((v: any) => ({ id: v.id, title: v.title === "Default Title" ? v.product.title : `${v.product.title} (${v.title})`, vendor: v.product.vendor, price: Number(v.price) })) });
      }
      case "replace_order": {
        const missing = await missingScopes(shop, token, REPLACE_SCOPES);
        if (missing.length) return fail("Allow The Collectivist to edit orders first.", 403);
        return json(await replaceOrder(shop, token, String(body.order_id ?? ""), body.edits));
      }
      case "margins": {
        if (!plan.features) return json({ locked: true, items: [] });
        const { data: cat } = await db.from("curatist_catalog").select("*").eq("shop", shop).eq("status", "ACTIVE").limit(20000);
        const fl = await floors(shop);
        const items = (cat ?? []).map((r: any) => {
          const price = Number(r.price), cost = r.cost == null ? null : Number(r.cost);
          const m = price > 0 && cost ? Math.round(((price - cost) / price) * 1000) / 10 : null;
          return { variant_id: r.variant_id, partner: r.partner, title: r.title, price, cost, margin_pct: m, floor: fl[r.partner], updated_at: r.updated_at };
        }).sort((a: any, b: any) => (a.margin_pct ?? 999) - (b.margin_pct ?? 999));
        const { data: watch } = await db.from("curatist_alerts").select("*").eq("shop", shop).in("kind", ["cost_up", "price_down", "removed", "ship_loss"])
          .is("dismissed_at", null).is("resolved_at", null).order("created_at", { ascending: false }).limit(100);
        return json({ items, changes: watch ?? [] });
      }

      case "partners": {
        const { data } = await db.from("curatist_partners").select("*").eq("shop", shop).order("name");
        return json({ partners: data ?? [] });
      }
      case "save_partner": {
        const p = body.partner ?? {};
        const name = String(p.name ?? "").trim();
        if (!name) return fail("Partner name is required.");
        const row = { shop, name, vendors: (p.vendors ?? []).map((v: string) => String(v).trim()).filter(Boolean).slice(0, 20),
          tier: ["standard", "valued", "custom"].includes(p.tier) ? p.tier : "standard",
          margin_pct: p.margin_pct === "" || p.margin_pct == null ? null : Number(p.margin_pct),
          min_margin: p.min_margin === "" || p.min_margin == null ? null : Number(p.min_margin),
          contact_name: p.contact_name ?? null, contact_email: p.contact_email ?? null, return_address: p.return_address ?? null,
          ships_to: p.ships_to ?? null, status: ["active", "paused", "ended"].includes(p.status) ? p.status : "active",
          notes: p.notes ?? null, updated_at: new Date().toISOString() };
        const { error } = await db.from("curatist_partners").upsert(row, { onConflict: "shop,name" });
        if (error) throw error;
        return json({ ok: true });
      }

      case "returns": {
        const { data } = await db.from("curatist_returns").select("*").eq("shop", shop).order("created_at", { ascending: false }).limit(300);
        return json({ returns: data ?? [] });
      }
      case "find_order": {
        // Look up an order by its number so the returns form can fill partner and items.
        const q = String(body.name ?? "").replace(/[^0-9A-Za-z#-]/g, "");
        const d: any = await gql(shop, token, `query($q: String) { orders(first: 1, query: $q) { nodes { ${ORDER_FIELDS} } } }`, { q: `name:${q.startsWith("#") ? q : "#" + q}` });
        const o = d.orders.nodes[0];
        if (!o) return fail("No order with that number.", 404);
        const vend = await partnerVendors(shop);
        const lines = parseOrder(o, vend.map, vend.names);
        return json({ order: { id: o.id, name: o.name, created_at: o.createdAt, partners: lines.map((l) => ({ partner: l.partner, units: l.units, revenue: l.revenue })) } });
      }
      case "save_return": {
        const r = body.ret ?? {};
        const { data: settings } = await db.from("curatist_settings").select("return_fee").eq("shop", shop).single();
        const row: any = { shop, order_name: r.order_name ?? null, order_id: r.order_id ?? null, partner: r.partner ?? null,
          customer: r.customer ?? null, items: r.items ?? null, kind: r.kind === "exchange" ? "exchange" : "return", reason: r.reason ?? null,
          status: r.status ?? "requested", refund_to: r.refund_to === "store_credit" ? "store_credit" : "original",
          fee: r.fee != null && r.fee !== "" ? Number(r.fee) : (r.kind !== "exchange" && r.refund_to !== "store_credit" ? Number(settings?.return_fee ?? 0) : 0),
          label_cost: Number(r.label_cost || 0), tracking: r.tracking ?? null, notes: r.notes ?? null, updated_at: new Date().toISOString() };
        if (r.id) {
          const { error } = await db.from("curatist_returns").update(row).eq("id", r.id).eq("shop", shop);
          if (error) throw error;
        } else {
          const { error } = await db.from("curatist_returns").insert(row);
          if (error) throw error;
        }
        return json({ ok: true });
      }

      case "applications": {
        const { data } = await db.from("curatist_applications").select("*").eq("shop", shop).order("created_at", { ascending: false }).limit(200);
        return json({ applications: data ?? [] });
      }
      case "set_application": {
        const status = ["new", "reviewing", "approved", "declined"].includes(body.status) ? body.status : "reviewing";
        await db.from("curatist_applications").update({ status }).eq("id", String(body.id)).eq("shop", shop);
        return json({ ok: true });
      }

      case "save_settings": {
        const x = body.settings ?? {};
        if (x.slug != null && x.slug !== "") {
          const slug = slugify(String(x.slug));
          if (slug.length < 3) return fail("Make the link name at least 3 letters.");
          const { data: taken } = await db.from("curatist_settings").select("shop").eq("slug", slug).neq("shop", shop).maybeSingle();
          if (taken) return fail("That link name is taken. Try another.");
          await db.from("curatist_settings").update({ slug }).eq("shop", shop);
        }
        const num = (v: unknown, d: number) => (v === "" || v == null || isNaN(Number(v)) ? d : Number(v));
        await db.from("curatist_settings").update({
          return_fee: num(x.return_fee, 5), return_window_days: num(x.return_window_days, 14),
          standard_margin: num(x.standard_margin, 30), valued_margin: num(x.valued_margin, 25), fast_ship_days: num(x.fast_ship_days, 3),
          min_margin: num(x.min_margin, 20),
          page_title: x.page_title ?? null, page_intro: x.page_intro ?? null, free_ship_note: x.free_ship_note ?? null,
          requirements: Array.isArray(x.requirements) ? x.requirements.map(String).filter(Boolean).slice(0, 15) : [],
          updated_at: new Date().toISOString(),
        }).eq("shop", shop);
        return json({ ok: true });
      }
      default: return fail("Unknown action");
    }
  } catch (e) {
    console.error(e);
    return fail(e instanceof Error ? e.message : "Something went wrong");
  }
});
