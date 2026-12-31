// Single-file build of index.ts + logic.ts for the Supabase dashboard editor. Regenerate after edits.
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
// ===== logic.ts (inlined for the dashboard editor) =====
// Pure logic for The Curatist: turning Collective orders into per-partner lines, and lines into scorecards.
// No network or database here, so it can be tested on its own (see test/logic.test.ts).

export type OrderLine = {
  order_id: string;
  order_name: string;
  partner: string;
  supplier_order: string | null;
  created_at: string;
  fulfilled_at: string | null;
  cancelled_at: string | null;
  units: number;
  revenue: number;               // what the customer paid for these items, after discounts
  list_price: number;            // full retail price before discounts (agreed margins are set on this)
  cost: number;
  partner_shipping: number;
  refunded: number;
  fulfillment_status: string;
  dispute_status: string | null; // worst chargeback or inquiry status on the order (NEEDS_RESPONSE, UNDER_REVIEW, LOST, ...)
  cost_recovered: number;        // partner price you get back for items returned or cancelled (Collective reverses that charge)
};

const money = (v: unknown) => {
  const n = parseFloat(String(v ?? "0").replace(/[^0-9.\-]/g, ""));
  return isFinite(n) ? n : 0;
};
const round = (n: number) => Math.round(n * 100) / 100;

// Collective writes two order attributes per supplier on the retailer's order:
//   "<Supplier> orders" = the supplier's order number
//   "<Supplier> shipping cost to this zone" = what the supplier charges you for shipping
// It also tags the order "Shopify Collective" plus the supplier's name.
export function suppliersOf(order: any): { name: string; supplierOrder: string | null; shipping: number }[] {
  const attrs: { key: string; value: string }[] = order.customAttributes ?? [];
  const out = new Map<string, { name: string; supplierOrder: string | null; shipping: number }>();
  for (const a of attrs) {
    const k = String(a.key ?? "");
    if (k.startsWith("_")) continue;
    let m = k.match(/^(.+) orders$/);
    if (m) {
      const e = out.get(m[1]) ?? { name: m[1], supplierOrder: null, shipping: 0 };
      e.supplierOrder = a.value;
      out.set(m[1], e);
      continue;
    }
    m = k.match(/^(.+) shipping cost to this zone$/);
    if (m) {
      const e = out.get(m[1]) ?? { name: m[1], supplierOrder: null, shipping: 0 };
      e.shipping = money(a.value);
      out.set(m[1], e);
    }
  }
  return [...out.values()];
}

// vendorMap: lowercased product vendor -> partner name (set by the merchant on the partner page).
// knownPartners: partner names already saved, used when an order is tagged but Collective hasn't written attributes yet.
// seenVendors (optional) collects which product vendor names each partner's items carry, for reading Collective margins.
export function parseOrder(order: any, vendorMap: Record<string, string> = {}, knownPartners: string[] = [],
  seenVendors?: Map<string, Set<string>>): OrderLine[] {
  const tags: string[] = Array.isArray(order.tags) ? order.tags : String(order.tags ?? "").split(",").map((t) => t.trim());
  if (!tags.includes("Shopify Collective")) return [];
  if (isSupplierOrder(order)) return []; // an order a retailer placed with this store: handled by parseSupplierOrder

  let sups = suppliersOf(order);
  if (!sups.length) {
    const known = new Set(knownPartners);
    sups = tags.filter((t) => known.has(t)).map((name) => ({ name, supplierOrder: null, shipping: 0 }));
  }
  if (!sups.length) return [];
  const supNames = new Set(sups.map((s) => s.name));

  // Which partner does each line item belong to?
  // 1) the fulfillment order's assigned location (Collective names it after the supplier)
  // 2) the vendor map the merchant set
  // 3) a vendor that matches the supplier name
  // 4) only one supplier on the order: every item that isn't clearly the merchant's own goes to it
  const byLocation = new Map<string, string>();
  for (const fo of order.fulfillmentOrders?.nodes ?? []) {
    const loc = fo.assignedLocation?.name;
    if (!loc || !supNames.has(loc)) continue;
    for (const li of fo.lineItems?.nodes ?? []) if (li.lineItem?.id) byLocation.set(li.lineItem.id, loc);
  }
  const ownerOf = (li: any): string | null => {
    if (byLocation.has(li.id)) return byLocation.get(li.id)!;
    const v = String(li.vendor ?? "").toLowerCase();
    if (vendorMap[v] && supNames.has(vendorMap[v])) return vendorMap[v];
    for (const n of supNames) if (n.toLowerCase() === v) return n;
    if (sups.length === 1 && byLocation.size === 0) return sups[0].name;
    return null;
  };

  const fulfilledAt = new Map<string, string>(); // line item id -> first fulfillment time
  for (const f of order.fulfillments ?? []) {
    if (f.status && !["SUCCESS", "success"].includes(f.status)) continue;
    for (const n of f.fulfillmentLineItems?.nodes ?? []) {
      const id = n.lineItem?.id;
      if (!id) continue;
      const prev = fulfilledAt.get(id);
      if (!prev || f.createdAt < prev) fulfilledAt.set(id, f.createdAt);
    }
  }
  const anyFulfillment = (order.fulfillments ?? []).filter((f: any) => !f.status || ["SUCCESS", "success"].includes(f.status))
    .map((f: any) => f.createdAt).sort()[0] ?? null;

  const refundedBy = new Map<string, number>();
  const backQty = new Map<string, number>(); // units returned or cancelled: the partner refunds their price for these
  for (const r of order.refunds ?? []) for (const n of r.refundLineItems?.nodes ?? []) {
    const id = n.lineItem?.id;
    if (!id) continue;
    refundedBy.set(id, (refundedBy.get(id) ?? 0) + money(n.subtotalSet?.shopMoney?.amount));
    if (n.restockType === "RETURN" || n.restockType === "CANCEL") backQty.set(id, (backQty.get(id) ?? 0) + Number(n.quantity ?? 0));
  }

  const lines = new Map<string, OrderLine>();
  const lineFor = (name: string) => {
    if (!lines.has(name)) {
      const s = sups.find((x) => x.name === name);
      lines.set(name, {
        order_id: order.id, order_name: order.name, partner: name, supplier_order: s?.supplierOrder ?? null,
        created_at: order.createdAt, fulfilled_at: null, cancelled_at: order.cancelledAt ?? null,
        units: 0, revenue: 0, list_price: 0, cost: 0, partner_shipping: s?.shipping ?? 0, refunded: 0,
        fulfillment_status: order.displayFulfillmentStatus ?? "", dispute_status: disputeStatus(order.disputes), cost_recovered: 0,
      });
    }
    return lines.get(name)!;
  };

  const firstFulfillByPartner = new Map<string, string>();
  for (const li of order.lineItems?.nodes ?? []) {
    const owner = ownerOf(li);
    if (!owner) continue;
    if (seenVendors && li.vendor) {
      if (!seenVendors.has(owner)) seenVendors.set(owner, new Set());
      seenVendors.get(owner)!.add(String(li.vendor));
    }
    const l = lineFor(owner);
    const qty = Number(li.quantity ?? 0);
    const disc = (li.discountAllocations ?? []).reduce((a: number, d: any) => a + money(d.allocatedAmountSet?.shopMoney?.amount), 0);
    l.units += qty;
    l.revenue += money(li.originalTotalSet?.shopMoney?.amount) - disc;
    l.list_price += money(li.originalTotalSet?.shopMoney?.amount);
    l.cost += money(li.variant?.inventoryItem?.unitCost?.amount) * qty;
    l.cost_recovered += money(li.variant?.inventoryItem?.unitCost?.amount) * Math.min(qty, backQty.get(li.id) ?? 0);
    l.refunded += refundedBy.get(li.id) ?? 0;
    const f = fulfilledAt.get(li.id);
    if (f) {
      const prev = firstFulfillByPartner.get(owner);
      if (!prev || f < prev) firstFulfillByPartner.set(owner, f);
    }
  }
  // Older API versions don't list fulfillment line items: fall back to the order's first fulfillment.
  for (const l of lines.values()) {
    l.fulfilled_at = firstFulfillByPartner.get(l.partner) ?? (fulfilledAt.size === 0 ? anyFulfillment : null);
    l.revenue = round(l.revenue);
    l.list_price = round(l.list_price);
    l.cost = round(l.cost);
    l.refunded = round(l.refunded);
    l.cost_recovered = round(l.cost_recovered);
  }
  // A supplier listed on the order with no matching items still gets a line, so shipping and timing count.
  for (const s of sups) lineFor(s.name);
  return [...lines.values()];
}

export type Card = {
  partner: string;
  tier: string;
  status: string;
  orders: number;
  units: number;
  revenue: number;
  cost: number;
  partner_shipping: number;
  refunded: number;
  return_costs: number;
  profit: number;
  margin_pct: number | null;
  agreed_margin: number | null;
  agreed_source: string | null;  // yours | collective | default
  margin_gap: number | null;     // actual minus agreed, in points
  avg_ship_days: number | null;
  on_time_pct: number | null;
  late_open: number;             // unshipped past the on-time window
  cancel_pct: number;
  refund_pct: number;
  returns: number;
  grade: string;                 // A, B, C, D, or New
  score: number | null;
  flags: string[];
};

// One formula for the grade, used for the retailer's partner scorecards and for the supplier's own view,
// so a supplier sees exactly the grade a retailer sees. Needs 3 orders.
export function gradeOf(orders: number, onTimePct: number | null, cancelPct: number, refundPct: number, lateRatePct: number) {
  if (orders < 3) return { score: null as number | null, grade: "New" };
  const ot = onTimePct ?? 100;
  const score = Math.round(ot * 0.5 + (100 - Math.min(cancelPct * 5, 100)) * 0.2 + (100 - Math.min(refundPct * 4, 100)) * 0.15 + (100 - Math.min(lateRatePct * 5, 100)) * 0.15);
  return { score: score as number | null, grade: score >= 90 ? "A" : score >= 75 ? "B" : score >= 60 ? "C" : "D" };
}

export function scorecards(lines: any[], partners: any[], returns: any[], settings: any, now: number): Card[] {
  const fast = Number(settings.fast_ship_days ?? 3);
  const tierDefault = (t: string) => (t === "valued" ? Number(settings.valued_margin ?? 25) : Number(settings.standard_margin ?? 30));
  const byName = new Map<string, any>(partners.map((p) => [p.name, p]));
  const names = new Set<string>([...partners.map((p) => p.name), ...lines.map((l) => l.partner)]);
  names.delete("Unassigned");
  const cards: Card[] = [];

  for (const name of names) {
    const p = byName.get(name) ?? { tier: "standard", status: "active" };
    const L = lines.filter((l) => l.partner === name);
    const R = returns.filter((r) => r.partner === name);
    const live = L.filter((l) => !l.cancelled_at);
    const sum = (arr: any[], k: string) => arr.reduce((a, x) => a + Number(x[k] ?? 0), 0);
    const revenue = sum(live, "revenue"), cost = sum(live, "cost") - sum(live, "cost_recovered"), ship = sum(live, "partner_shipping"), refunded = sum(live, "refunded");
    const returnCosts = R.reduce((a, r) => a + Number(r.label_cost ?? 0) - Number(r.fee ?? 0), 0);
    const profit = revenue - refunded - cost - ship - returnCosts;
    // Agreed margins are set on full retail price, so compare before your discounts (older rows fall back to revenue).
    const list = live.reduce((a, l: any) => a + Number(l.list_price ?? l.revenue ?? 0), 0);
    const grossCost = sum(live, "cost");
    const margin = list > 0 ? ((list - grossCost) / list) * 100 : null;
    // Agreed margin: one you typed for this partner, else the margin set in Collective (from its product prices and costs), else your tier default.
    const agreed = p.margin_pct != null ? Number(p.margin_pct)
      : p.collective_margin != null ? Number(p.collective_margin)
      : (p.tier === "custom" ? null : tierDefault(p.tier ?? "standard"));

    const shipped = live.filter((l) => l.fulfilled_at);
    const days = shipped.map((l) => (Date.parse(l.fulfilled_at) - Date.parse(l.created_at)) / 864e5).filter((d) => d >= 0);
    const avg = days.length ? days.reduce((a, b) => a + b, 0) / days.length : null;
    const onTime = days.length ? (days.filter((d) => d <= fast).length / days.length) * 100 : null;
    const lateOpen = live.filter((l) => !l.fulfilled_at && (now - Date.parse(l.created_at)) / 864e5 > fast).length;
    const cancelPct = L.length ? (L.filter((l) => l.cancelled_at).length / L.length) * 100 : 0;
    const refundPct = live.length ? (live.filter((l) => Number(l.refunded) > 0).length / live.length) * 100 : 0;

    const { score, grade } = gradeOf(L.length, onTime, cancelPct, refundPct, live.length ? (lateOpen / live.length) * 100 : 0);

    const flags: string[] = [];
    if (lateOpen) flags.push(`${lateOpen} order${lateOpen > 1 ? "s" : ""} not shipped after ${fast} days`);
    if (margin != null && agreed != null && margin < agreed - 1) flags.push(`Margin ${margin.toFixed(0)}% is below the agreed ${Math.round(agreed)}%`);
    if (L.length >= 5 && cancelPct >= 10) flags.push(`${cancelPct.toFixed(0)}% of orders cancelled`);
    if (live.length >= 5 && refundPct >= 10) flags.push(`${refundPct.toFixed(0)}% of orders refunded`);
    if (profit < 0 && live.length) flags.push("Losing money after shipping and returns");
    if (!p.return_address) flags.push("No return address on file");

    cards.push({
      partner: name, tier: p.tier ?? "standard", status: p.status ?? "active",
      orders: live.length, units: sum(live, "units"), revenue: round(revenue), cost: round(cost), partner_shipping: round(ship),
      refunded: round(refunded), return_costs: round(returnCosts), profit: round(profit),
      margin_pct: margin == null ? null : round(margin), agreed_margin: agreed,
      agreed_source: p.margin_pct != null ? "yours" : p.collective_margin != null ? "collective" : agreed != null ? "default" : null,
      margin_gap: margin != null && agreed != null ? round(margin - agreed) : null,
      avg_ship_days: avg == null ? null : round(avg), on_time_pct: onTime == null ? null : Math.round(onTime),
      late_open: lateOpen, cancel_pct: Math.round(cancelPct), refund_pct: Math.round(refundPct), returns: R.length,
      grade, score, flags,
    });
  }
  return cards.sort((a, b) => b.revenue - a.revenue);
}

// Margin a partner set in Collective: 1 - (their supplier price / your retail price) across their products' variants.
export function collectiveMargin(variants: { price: unknown; cost: unknown }[]): number | null {
  let price = 0, cost = 0;
  for (const v of variants) {
    const p = money(v.price), c = money(v.cost);
    if (p > 0 && c > 0) { price += p; cost += c; }
  }
  return price > 0 ? Math.round((1 - cost / price) * 100) : null;
}


// Brand names show up with different case and spacing ("Tuft + Paw", "tuft + paw", "PruffPets"); compare on this key.
export const brandKey = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

// Which Collective supplier a product belongs to. Collective tags imported products with the supplier's store name;
// prefer a tag that is already a known partner, then a lone extra tag, then the vendor. known is keyed by brandKey.
export function supplierForProduct(tags: string[], vendor: string | null, known: Map<string, string>): string | null {
  for (const t of tags) { const k = known.get(brandKey(t)); if (k) return k; }
  if (vendor) { const k = known.get(brandKey(vendor)); if (k) return k; }
  if (tags.length === 1) return tags[0].trim();
  return vendor?.trim() || null;
}

// Of several spellings of one brand, show the one that isn't all caps or all lowercase, if there is one.
export function nicerName(a: string, b: string): string {
  const plain = (x: string) => x === x.toUpperCase() || x === x.toLowerCase();
  return plain(a) && !plain(b) ? b : a;
}

// ===== Profit, margin watch, and alerts (Dec 12, 2026 rework) =====

// Disputes: the order may carry several. Show the one that matters most.
const DISPUTE_RANK = ["LOST", "ACCEPTED", "NEEDS_RESPONSE", "UNDER_REVIEW", "CHARGE_REFUNDED", "WON"];
export function disputeStatus(disputes: any): string | null {
  const list: string[] = (Array.isArray(disputes) ? disputes : []).map((d: any) => String(d?.status ?? "").toUpperCase()).filter(Boolean);
  if (!list.length) return null;
  return [...list].sort((a, b) => (DISPUTE_RANK.indexOf(a) + 99) % 99 - (DISPUTE_RANK.indexOf(b) + 99) % 99)[0];
}
export const disputeLost = (s: string | null | undefined) => s === "LOST" || s === "ACCEPTED";
export const disputeOpen = (s: string | null | undefined) => s === "NEEDS_RESPONSE" || s === "UNDER_REVIEW";

export type LedgerRow = {
  order_id: string; order_name: string; partner: string; supplier_order: string | null; created_at: string;
  status: string;            // shipped | waiting | cancelled
  sales: number;             // customer paid for this partner's items, after discounts
  refunded: number;
  supplier_charge: number;   // what Collective took from your balance for this partner: matched from payouts when we can, else estimated
  matched: boolean;          // true when supplier_charge comes from your Shopify Payments balance, not an estimate
  cost: number; partner_shipping: number;
  return_costs: number;      // label costs less return fees you kept (from returns logged before Dec 2026)
  dispute: string | null;
  dispute_loss: number;      // sales lost to a chargeback you lost or accepted
  profit: number;
  margin_pct: number | null; // profit as a share of sales
};

// One row per order and partner: what that order made you after everything Collective and the partner cost you.
// payouts (optional): order id -> net amount Collective took from your balance for the whole order (debits less reversals).
export function ledger(lines: any[], returns: any[] = [], payouts: Record<string, number> = {}): LedgerRow[] {
  // An order's charge is shared across its partners in proportion to each one's estimated charge.
  const estByOrder = new Map<string, number>();
  for (const l of lines) if (!l.cancelled_at) {
    estByOrder.set(l.order_id, (estByOrder.get(l.order_id) ?? 0) + Math.max(0, Number(l.cost ?? 0) + Number(l.partner_shipping ?? 0) - Number(l.cost_recovered ?? 0)));
  }
  const retCost = new Map<string, number>();
  for (const r of returns) {
    if (!r.order_id || !r.partner) continue;
    const k = r.order_id + "|" + r.partner;
    retCost.set(k, (retCost.get(k) ?? 0) + Number(r.label_cost ?? 0) - Number(r.fee ?? 0));
  }
  return lines.map((l) => {
    const cancelled = !!l.cancelled_at;
    const sales = cancelled ? 0 : Number(l.revenue ?? 0);
    const refunded = cancelled ? 0 : Number(l.refunded ?? 0);
    const cost = cancelled ? 0 : Number(l.cost ?? 0);
    const ship = cancelled ? 0 : Number(l.partner_shipping ?? 0);
    const recovered = cancelled ? 0 : Math.min(cost, Number(l.cost_recovered ?? 0));
    const est = Math.max(0, cost + ship - recovered);
    const paid = payouts[l.order_id];
    const matched = paid != null;
    const total = estByOrder.get(l.order_id) ?? 0;
    const share = !matched ? 0 : total > 0 ? est / total : 1 / lines.filter((x) => x.order_id === l.order_id).length;
    const charge = matched ? paid * share : est;
    const rc = retCost.get(l.order_id + "|" + l.partner) ?? 0;
    // A lost chargeback takes back what the customer paid; refunds already counted are not taken twice.
    const disputeLoss = disputeLost(l.dispute_status) ? Math.max(0, sales - refunded) : 0;
    const profit = sales - refunded - charge - rc - disputeLoss;
    return {
      order_id: l.order_id, order_name: l.order_name, partner: l.partner, supplier_order: l.supplier_order ?? null,
      created_at: l.created_at, status: cancelled ? "cancelled" : l.fulfilled_at ? "shipped" : "waiting",
      sales: round(sales), refunded: round(refunded), supplier_charge: round(charge), matched, cost: round(cost), partner_shipping: round(ship),
      return_costs: round(rc), dispute: l.dispute_status ?? null, dispute_loss: round(disputeLoss), profit: round(profit),
      margin_pct: sales > 0 ? round((profit / sales) * 100) : null,
    };
  }).sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
}

export function ledgerTotals(rows: LedgerRow[]) {
  const t = { orders: 0, sales: 0, refunded: 0, supplier_charge: 0, return_costs: 0, dispute_loss: 0, profit: 0, losing_orders: 0, matched_orders: 0 };
  const matched = new Set<string>();
  const ids = new Set<string>();
  for (const r of rows) {
    if (r.status !== "cancelled") ids.add(r.order_id);
    t.sales += r.sales; t.refunded += r.refunded; t.supplier_charge += r.supplier_charge;
    t.return_costs += r.return_costs; t.dispute_loss += r.dispute_loss; t.profit += r.profit;
    if (r.status !== "cancelled" && r.profit < 0) t.losing_orders++;
    if (r.matched && r.status !== "cancelled") matched.add(r.order_id);
  }
  t.orders = ids.size;
  t.matched_orders = matched.size;
  for (const k of ["sales", "refunded", "supplier_charge", "return_costs", "dispute_loss", "profit"] as const) t[k] = round(t[k]);
  return { ...t, margin_pct: t.sales > 0 ? round((t.profit / t.sales) * 100) : null };
}

const csvCell = (v: unknown) => {
  const s = v == null ? "" : String(v);
  // Quote anything with commas, quotes, or line breaks, and stop spreadsheet formulas from running.
  const safe = /^[=+\-@]/.test(s) && isNaN(Number(s)) ? "'" + s : s;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};
export function ledgerCsv(rows: LedgerRow[]): string {
  const head = ["Order", "Date", "Partner", "Partner order", "Status", "Sales", "Refunded", "Partner price", "Partner shipping",
    "Supplier charge", "Charge source", "Return costs", "Chargeback", "Chargeback loss", "Profit", "Margin %"];
  const body = rows.map((r) => [r.order_name, r.created_at.slice(0, 10), r.partner, r.supplier_order, r.status, r.sales, r.refunded,
    r.cost, r.partner_shipping, r.supplier_charge, r.matched ? "Shopify Payments" : "Estimated", r.return_costs, r.dispute ?? "", r.dispute_loss, r.profit, r.margin_pct ?? ""]);
  return [head, ...body].map((row) => row.map(csvCell).join(",")).join("\n");
}

// ----- Margin watch -----
export type CatalogItem = {
  variant_id: string; product_id: string; partner: string; title: string;
  price: number; cost: number | null; status: string; // ACTIVE | DRAFT | ARCHIVED | GONE
};
export type Alert = {
  key: string;               // stable id, so the same problem isn't raised twice
  kind: string;              // late | dispute | losing_order | refunds | cost_up | price_down | below_floor | ship_loss | removed
  live: boolean;             // true: clears itself once the problem is gone. false: stays until you dismiss it.
  partner: string;
  title: string;
  detail: string;
  amount: number | null;     // dollars at stake, when there is a number
  order_id?: string | null;
  order_name?: string | null;
  variant_id?: string | null;
};

const marginOf = (price: number, cost: number | null) => (price > 0 && cost != null && cost > 0 ? ((price - cost) / price) * 100 : null);
const list = (xs: string[]) => xs.length < 3 ? xs.join(" and ") : `${xs.slice(0, -1).join(", ")}, and ${xs[xs.length - 1]}`;
const $ = (n: number) => "$" + (Math.round(n * 100) / 100).toFixed(2).replace(/\.00$/, "");

// Compare the catalog Collective keeps in your store with the last copy we saw.
// floors: partner name -> lowest margin % you accept for that partner.
export function catalogAlerts(prev: CatalogItem[], next: CatalogItem[], floors: Record<string, number>, today: string): Alert[] {
  const out: Alert[] = [];
  const before = new Map(prev.map((p) => [p.variant_id, p]));
  const now = new Map(next.map((n) => [n.variant_id, n]));
  for (const n of next) {
    const p = before.get(n.variant_id);
    if (!p || n.status !== "ACTIVE") continue;
    if (p.cost != null && n.cost != null && n.cost > p.cost + 0.004) {
      const m = marginOf(n.price, n.cost);
      out.push({ key: `cost_up:${n.variant_id}:${n.cost}`, kind: "cost_up", live: false, partner: n.partner,
        title: `${n.partner} raised the price you pay`,
        detail: `${n.title}: ${$(p.cost)} to ${$(n.cost)}${m != null ? `, your margin is now ${Math.round(m)}%` : ""}.`,
        amount: round(n.cost - p.cost), variant_id: n.variant_id });
    }
    if (n.price < p.price - 0.004) {
      const m = marginOf(n.price, n.cost);
      out.push({ key: `price_down:${n.variant_id}:${n.price}`, kind: "price_down", live: false, partner: n.partner,
        title: `${n.title} now sells for less`,
        detail: `Your price went from ${$(p.price)} to ${$(n.price)}${m != null ? `, your margin is now ${Math.round(m)}%` : ""}. Collective can change it when ${n.partner} updates their price list.`,
        amount: round(p.price - n.price), variant_id: n.variant_id });
    }
  }
  // Products that were for sale last time and are now gone or no longer active: the partner may have ended the connection.
  const goneBy = new Map<string, CatalogItem[]>();
  for (const p of prev) {
    if (p.status !== "ACTIVE") continue;
    const n = now.get(p.variant_id);
    if (!n || n.status !== "ACTIVE") goneBy.set(p.partner, [...(goneBy.get(p.partner) ?? []), p]);
  }
  for (const [partner, items] of goneBy) {
    const stillActive = next.some((n) => n.partner === partner && n.status === "ACTIVE");
    const products = new Set(items.map((i) => i.product_id)).size;
    out.push({ key: `removed:${partner}:${today}`, kind: "removed", live: false, partner,
      title: stillActive ? `${products} ${partner} product${products === 1 ? " was" : "s were"} taken off sale` : `Every ${partner} product is off sale`,
      detail: stillActive ? "Removed, archived, or set to draft since the last check." :
        `${partner} may have ended your Collective connection or paused their price list. Check with them before customers notice.`,
      amount: null });
  }
  // Below your floor right now (clears once fixed). One alert per partner, so a big catalog doesn't bury the rest.
  // The count is in the key: when more products slip under, the alert comes back even if you dismissed the old one.
  const under = new Map<string, { n: CatalogItem; m: number }[]>();
  for (const n of next) {
    if (n.status !== "ACTIVE") continue;
    const m = marginOf(n.price, n.cost), floor = floors[n.partner];
    if (m != null && floor != null && m < floor - 0.5) under.set(n.partner, [...(under.get(n.partner) ?? []), { n, m }]);
  }
  for (const [partner, rows] of under) {
    rows.sort((a, b) => a.m - b.m);
    const floor = Math.round(floors[partner]), one = rows[0];
    out.push(rows.length === 1
      ? { key: `below_floor:${partner}:1`, kind: "below_floor", live: true, partner, title: `${one.n.title} is under your ${floor}% margin`,
          detail: `Sells for ${$(one.n.price)}, you pay ${$(one.n.cost!)} (${Math.round(one.m)}%).`, amount: null, variant_id: one.n.variant_id }
      : { key: `below_floor:${partner}:${rows.length}`, kind: "below_floor", live: true, partner,
          title: `${rows.length} ${partner} products are under your ${floor}% margin`,
          detail: `Lowest: ${list(rows.slice(0, 3).map((r) => `${r.n.title} (${Math.round(r.m)}%)`))}. The Margins tab lists them all.`, amount: null });
  }
  return out;
}

// Items that lose money when they are the only thing in the cart: what you keep is less than the partner's usual shipping charge.
// avgShip: partner -> average partner shipping charged per order.
export function shipLossAlerts(items: CatalogItem[], avgShip: Record<string, number>): Alert[] {
  const out: Alert[] = [];
  const by = new Map<string, { n: CatalogItem; loss: number }[]>();
  for (const n of items) {
    const ship = avgShip[n.partner];
    if (n.status !== "ACTIVE" || n.cost == null || !ship) continue;
    const keep = n.price - n.cost;
    if (keep < ship) by.set(n.partner, [...(by.get(n.partner) ?? []), { n, loss: ship - keep }]);
  }
  for (const [partner, rows] of by) {
    rows.sort((a, b) => b.loss - a.loss);
    const ship = avgShip[partner], one = rows[0];
    out.push(rows.length === 1
      ? { key: `ship_loss:${partner}:1`, kind: "ship_loss", live: true, partner, title: `${one.n.title} loses money on its own`,
          detail: `You keep ${$(one.n.price - one.n.cost!)}, but ${partner} usually charges ${$(ship)} to ship. Bundle it, raise the price, or set a free shipping minimum.`,
          amount: round(one.loss), variant_id: one.n.variant_id }
      : { key: `ship_loss:${partner}:${rows.length}`, kind: "ship_loss", live: true, partner,
          title: `${rows.length} ${partner} products lose money on their own`,
          detail: `${partner} usually charges ${$(ship)} to ship, more than you keep on ${rows.length > 3 ? `${rows.slice(0, 3).map((r) => r.n.title).join(", ")}, and ${rows.length - 3} more` : list(rows.map((r) => r.n.title))}. Bundle them, raise prices, or set a free shipping minimum.`,
          amount: null });
  }
  return out;
}

// ----- Order alerts -----
export function orderAlerts(lines: any[], settings: any, now: number, payouts: Record<string, number> = {}): Alert[] {
  const late = Number(settings.fast_ship_days ?? 3);
  const out: Alert[] = [];
  const rows = ledger(lines, [], payouts);
  for (const l of lines) {
    if (l.cancelled_at) continue;
    const age = (now - Date.parse(l.created_at)) / 864e5;
    if (!l.fulfilled_at && age > late && age < 45) {
      out.push({ key: `late:${l.order_id}:${l.partner}`, kind: "late", live: true, partner: l.partner,
        title: `${l.order_name} hasn't shipped`, detail: `Placed ${Math.floor(age)} days ago. ${l.partner} order ${l.supplier_order ?? "number not set"}.`,
        amount: Number(l.revenue ?? 0), order_id: l.order_id, order_name: l.order_name });
    }
    if (disputeOpen(l.dispute_status)) {
      out.push({ key: `dispute:${l.order_id}`, kind: "dispute", live: true, partner: l.partner,
        title: `Chargeback on ${l.order_name}`,
        detail: `${l.dispute_status === "NEEDS_RESPONSE" ? "Needs your response" : "Under review"}. Ask ${l.partner} for tracking and delivery proof.`,
        amount: Number(l.revenue ?? 0), order_id: l.order_id, order_name: l.order_name });
    }
  }
  for (const r of rows) {
    if (r.status === "cancelled" || r.profit >= 0 || (now - Date.parse(r.created_at)) / 864e5 > 30) continue;
    out.push({ key: `losing:${r.order_id}:${r.partner}`, kind: "losing_order", live: false, partner: r.partner,
      title: `${r.order_name} lost ${$(-r.profit)}`,
      detail: `Sales ${$(r.sales)}, paid to ${r.partner} ${$(r.supplier_charge)}${r.matched ? "" : " (estimated)"}${r.refunded ? `, refunded ${$(r.refunded)}` : ""}${r.dispute_loss ? `, chargeback ${$(r.dispute_loss)}` : ""}.`,
      amount: -r.profit, order_id: r.order_id, order_name: r.order_name });
  }
  // Refund rate over the last 60 days, once a partner has enough orders to mean something.
  const by = new Map<string, any[]>();
  for (const l of lines) if (!l.cancelled_at && (now - Date.parse(l.created_at)) / 864e5 <= 60) by.set(l.partner, [...(by.get(l.partner) ?? []), l]);
  for (const [partner, L] of by) {
    const refunded = L.filter((l) => Number(l.refunded) > 0).length;
    if (L.length >= 5 && refunded / L.length >= 0.15) {
      out.push({ key: `refunds:${partner}`, kind: "refunds", live: true, partner,
        title: `${partner} refunds are high`, detail: `${refunded} of their last ${L.length} orders had a refund.`,
        amount: round(L.reduce((a, l) => a + Number(l.refunded ?? 0), 0)) });
    }
  }
  return out;
}

// ----- Plans -----
// Plans count Collective orders in the last 30 days. Older plan names from before Dec 2026 still work.
export const PLANS: Record<string, { orders: number; features: boolean }> = {
  free: { orders: 25, features: false },
  plus: { orders: 300, features: true },
  pro: { orders: Infinity, features: true },
  starter: { orders: 300, features: true },
  growth: { orders: 300, features: true },
};
export function planFor(name: string | null | undefined) {
  const k = String(name ?? "free").toLowerCase();
  return PLANS[k] ? { name: k, ...PLANS[k] } : { name: "free", ...PLANS.free };
}

// Email to a partner about orders that need them, written so it's ready to send.
export function partnerEmail(store: string, partner: any, alerts: Alert[]) {
  const first = String(partner?.contact_name ?? "").trim().split(/\s+/)[0];
  const late = alerts.filter((a) => a.kind === "late");
  const disputes = alerts.filter((a) => a.kind === "dispute");
  const priced = alerts.filter((a) => a.kind === "cost_up" || a.kind === "below_floor");
  const parts: string[] = [];
  if (late.length) parts.push(`These orders haven't shipped yet:\n${late.map((a) => `- ${a.order_name}: ${a.detail}`).join("\n")}\nCould you share tracking or a ship date?`);
  if (disputes.length) parts.push(`A customer opened a chargeback on ${disputes.map((a) => a.order_name).join(", ")}. Could you send the tracking number and delivery confirmation so we can respond?`);
  if (priced.length) parts.push(`We noticed price changes that leave us below our agreed margin:\n${priced.map((a) => `- ${a.detail}`).join("\n")}\nCould we look at these together?`);
  const subject = late.length ? `Orders waiting to ship from ${store}` : disputes.length ? `Chargeback help for ${store}` : `A quick question from ${store}`;
  const body = `Hi${first ? " " + first : ""},\n\n${parts.join("\n\n") || "We wanted to check in about our Collective orders."}\n\nThank you!\n${store}`;
  return { to: partner?.contact_email ?? "", subject, body };
}

// Shopify Payments balance rows -> net Collective charge per order (debits are negative amounts, reversals positive).
export function collectiveChargesByOrder(txns: { type: string; amount: unknown; orderId: string | null }[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const t of txns) {
    if (!t.orderId) continue;
    const type = String(t.type).toUpperCase();
    if (!/^SHOPIFY_(COLLECTIVE|SOURCE)_DEBIT(_REVERSAL)?$/.test(type)) continue;
    out[t.orderId] = round((out[t.orderId] ?? 0) - money(t.amount));
  }
  return out;
}

// ===== Supplier side (Dec 18, 2026): how your retailers see you =====
// When a retailer sells your product, Collective creates an order in YOUR store tagged "Shopify Collective" plus the
// retailer's name, with the retailer's order number in the order's custom attributes, created by the Collective channel.
// A retailer's own order instead carries "<Supplier> orders" and "<Supplier> shipping cost to this zone" attributes and
// fulfillment orders assigned to a location named after the supplier.

const orderTags = (order: any): string[] =>
  Array.isArray(order.tags) ? order.tags.map(String) : String(order.tags ?? "").split(",").map((t) => t.trim()).filter(Boolean);
const attrsOf = (order: any): { key: string; value: string }[] =>
  (order.customAttributes ?? []).map((a: any) => ({ key: String(a.key ?? ""), value: String(a.value ?? "") })).filter((a: any) => !a.key.startsWith("_"));

export function isSupplierOrder(order: any): boolean {
  if (!orderTags(order).includes("Shopify Collective")) return false;
  if (/collective/i.test(String(order.app?.name ?? ""))) return true;
  if (order.app?.name) return false; // Online Store, Draft Orders, POS, another app: the retailer's own sale
  // No channel name: stay with the retailer reading (as before Dec 18) unless the order clearly isn't one. A retailer order
  // has a supplier shipping attribute, a "<Supplier> orders" attribute naming one of its tags, or a supplier-named location.
  const attrs = attrsOf(order);
  if (attrs.some((a) => / shipping cost to this zone$/.test(a.key))) return false;
  const tags = orderTags(order).filter((t) => t !== "Shopify Collective");
  if (!tags.length) return false;
  if (attrs.some((a) => tags.some((t) => a.key === `${t} orders`))) return false;
  if ((order.fulfillmentOrders?.nodes ?? []).some((fo: any) => tags.includes(String(fo.assignedLocation?.name ?? "")))) return false;
  return attrs.some((a) => /order/i.test(a.key));
}

// Which retailer an order in the supplier's store came from, and that retailer's order number.
// Real shape (Elise Galleria #2713, Dec 18 2026): the admin shows "Order ID: Fur Elise Pets - #1125" (the order's
// source identifier), the channel is "Shopify Collective (automatic payment)", and the tags are the retailer's name,
// "Shopify Collective", and sometimes other apps' tags ("Simple Bundles - Bundle Order").
export function retailerOf(order: any): { retailer: string | null; retailerOrder: string | null } {
  const tags = orderTags(order).filter((t) => t !== "Shopify Collective");
  const attrs = attrsOf(order);
  let prefix = "", number: string | null = null;
  // "<Retailer> - #1125" in the source identifier, PO number, or an attribute value.
  for (const v of [order.sourceIdentifier, order.poNumber, ...attrs.map((a) => a.value)]) {
    const m = String(v ?? "").trim().match(/^(.+?)\s+-\s+(#?[A-Za-z0-9-]+)$/);
    if (m) { prefix = m[1].trim(); number = m[2]; break; }
  }
  if (!number) {
    // "<Retailer> order" / "Retailer order number" attribute.
    const attr = attrs.find((a) => /order/i.test(a.key));
    if (attr) {
      number = attr.value.trim() || null;
      prefix = attr.key.replace(/\s*(order(s)?|order number|order no\.?|order #|order id)\s*$/i, "").trim();
    }
  }
  let retailer: string | null = null;
  if (prefix) retailer = tags.find((t) => brandKey(t) === brandKey(prefix)) ?? null;
  if (!retailer && tags.length === 1) retailer = tags[0];
  if (!retailer && prefix && !/^(retailer|shopify|collective|order)$/i.test(prefix)) retailer = prefix;
  // Other apps add their own tags ("Simple Bundles - Bundle Order"); the retailer is the tag that isn't one of those.
  if (!retailer) { const plain = tags.filter((t) => !/ - |bundle|subscription|wholesale/i.test(t)); if (plain.length === 1) retailer = plain[0]; }
  return { retailer, retailerOrder: number };
}

export type SupplierOrder = {
  order_id: string; order_name: string; retailer: string; retailer_order: string | null;
  created_at: string; fulfilled_at: string | null; cancelled_at: string | null;
  units: number; sales: number; refunded: number; fulfillment_status: string;
};

export function parseSupplierOrder(order: any): SupplierOrder | null {
  if (!isSupplierOrder(order)) return null;
  const { retailer, retailerOrder } = retailerOf(order);
  let units = 0, sales = 0, refunded = 0;
  for (const li of order.lineItems?.nodes ?? []) {
    const disc = (li.discountAllocations ?? []).reduce((a: number, d: any) => a + money(d.allocatedAmountSet?.shopMoney?.amount), 0);
    units += Number(li.quantity ?? 0);
    sales += money(li.originalTotalSet?.shopMoney?.amount) - disc;
  }
  for (const r of order.refunds ?? []) for (const n of r.refundLineItems?.nodes ?? []) refunded += money(n.subtotalSet?.shopMoney?.amount);
  const shipped = (order.fulfillments ?? []).filter((f: any) => !f.status || ["SUCCESS", "success"].includes(f.status)).map((f: any) => String(f.createdAt)).sort()[0] ?? null;
  return {
    order_id: order.id, order_name: order.name, retailer: retailer ?? "Unknown retailer", retailer_order: retailerOrder,
    created_at: order.createdAt, fulfilled_at: shipped, cancelled_at: order.cancelledAt ?? null,
    units, sales: round(sales), refunded: round(refunded), fulfillment_status: order.displayFulfillmentStatus ?? "",
  };
}

// Order numbers are written with or without "#" on either side; compare digits and letters only.
export const orderKey = (s: unknown) => String(s ?? "").replace(/[^0-9a-z]/gi, "").toLowerCase();

// Proof that a supplier store really is a retailer's partner: the retailer's line says "supplier order 2716" for
// its order #1126, and the supplier's order #2716 says "retailer order 1126", placed within 3 days of each other.
// Store names alone can be copied; these pairs can't be guessed.
export function linkMatches(mine: SupplierOrder[], theirLines: any[]): number {
  const byName = new Map(mine.map((o) => [orderKey(o.order_name), o]));
  let n = 0;
  for (const l of theirLines) {
    const o = byName.get(orderKey(l.supplier_order));
    if (!o || !o.retailer_order) continue;
    if (orderKey(o.retailer_order) !== orderKey(l.order_name)) continue;
    if (Math.abs(Date.parse(o.created_at) - Date.parse(l.created_at)) > 3 * 864e5) continue;
    n++;
  }
  return n;
}
export const linkVerified = (matches: number, theirLineCount: number) => matches >= 2 || (matches >= 1 && theirLineCount <= 1);

export type RetailerCard = {
  retailer: string;
  orders: number; units: number; sales: number;
  avg_ship_days: number | null; on_time_pct: number | null;
  late_open: number; late_orders: string[];   // your order numbers past the window, oldest first
  slow_shipped: number;                       // shipped, but after the window
  cancelled: number; cancel_pct: number; refunded_orders: number; refund_pct: number;
  grade: string; score: number | null;
  on_time_recent: number | null;              // last 30 days
  on_time_before: number | null;              // the 30 days before that
  fast_ship_days: number;
  last_order: string | null;
};

// Your own orders from each retailer, graded with the same formula and ship window the retailer's app uses.
export function retailerCards(orders: SupplierOrder[], now: number, windows: Record<string, number> = {}, fallback = 3): RetailerCard[] {
  const groups = new Map<string, SupplierOrder[]>();
  for (const o of orders) { if (!groups.has(o.retailer)) groups.set(o.retailer, []); groups.get(o.retailer)!.push(o); }
  const cards: RetailerCard[] = [];
  for (const [retailer, all] of groups) {
    const fast = windows[brandKey(retailer)] ?? fallback;
    const live = all.filter((o) => !o.cancelled_at);
    const shipDays = (o: SupplierOrder) => (Date.parse(o.fulfilled_at!) - Date.parse(o.created_at)) / 864e5;
    const shipped = live.filter((o) => o.fulfilled_at && shipDays(o) >= 0);
    const days = shipped.map(shipDays);
    const onTimeOf = (list: SupplierOrder[]) => list.length ? Math.round((list.filter((o) => shipDays(o) <= fast).length / list.length) * 100) : null;
    const late = live.filter((o) => !o.fulfilled_at && (now - Date.parse(o.created_at)) / 864e5 > fast)
      .sort((a, b) => a.created_at.localeCompare(b.created_at));
    const cancelled = all.length - live.length;
    const refundedOrders = live.filter((o) => o.refunded > 0).length;
    const cancelPct = all.length ? (cancelled / all.length) * 100 : 0;
    const refundPct = live.length ? (refundedOrders / live.length) * 100 : 0;
    const onTime = onTimeOf(shipped);
    const { score, grade } = gradeOf(all.length, onTime, cancelPct, refundPct, live.length ? (late.length / live.length) * 100 : 0);
    const age = (o: SupplierOrder) => (now - Date.parse(o.created_at)) / 864e5;
    cards.push({
      retailer, orders: live.length, units: live.reduce((a, o) => a + o.units, 0), sales: round(live.reduce((a, o) => a + o.sales, 0)),
      avg_ship_days: days.length ? round(days.reduce((a, b) => a + b, 0) / days.length) : null, on_time_pct: onTime,
      late_open: late.length, late_orders: late.map((o) => o.order_name), slow_shipped: shipped.filter((o) => shipDays(o) > fast).length,
      cancelled, cancel_pct: Math.round(cancelPct), refunded_orders: refundedOrders, refund_pct: Math.round(refundPct), grade, score,
      on_time_recent: onTimeOf(shipped.filter((o) => age(o) <= 30)), on_time_before: onTimeOf(shipped.filter((o) => age(o) > 30 && age(o) <= 60)),
      fast_ship_days: fast, last_order: all.map((o) => o.created_at).sort().pop() ?? null,
    });
  }
  return cards.sort((a, b) => b.sales - a.sales);
}

// What a retailer who chose to share lets its partner see. Their profit, tiers, notes, contacts, and customers stay private.
export type SharedView = {
  grade: string; score: number | null; status: string;
  on_time_pct: number | null; avg_ship_days: number | null; late_open: number; cancel_pct: number; refund_pct: number;
  orders: number; units: number;
  margin_pct: number | null; target_margin: number | null; fast_ship_days: number;
  flags: string[];
  alerts: { kind: string; title: string; detail: string; since: string }[];
  requirement: { margin: number; from: string | null; products_under: number; exempt: boolean } | null;
};
const SHARED_ALERTS = new Set(["late", "dispute", "refunds", "cost_up", "below_floor", "ship_loss", "removed"]);
export function sharedView(card: Card, alerts: any[], settings: any,
  requirement: { margin: number; from: string | null; products_under: number; exempt: boolean } | null = null): SharedView {
  return {
    requirement,
    grade: card.grade, score: card.score, status: card.status,
    on_time_pct: card.on_time_pct, avg_ship_days: card.avg_ship_days, late_open: card.late_open,
    cancel_pct: card.cancel_pct, refund_pct: card.refund_pct, orders: card.orders, units: card.units,
    margin_pct: card.margin_pct, target_margin: card.agreed_margin, fast_ship_days: Number(settings?.fast_ship_days ?? 3),
    flags: card.flags.filter((f) => !/losing money|return address/i.test(f)),
    alerts: alerts.filter((a) => SHARED_ALERTS.has(a.kind) && !a.resolved_at && !a.dismissed_at)
      .map((a) => ({ kind: a.kind, title: String(a.title ?? ""), detail: String(a.detail ?? ""), since: String(a.created_at ?? "") })).slice(0, 20),
  };
}

export type Standing = "strong" | "watch" | "at_risk" | "new";
export function standingOf(own: RetailerCard | null, shared: SharedView | null): Standing {
  const grade = shared?.grade && shared.grade !== "New" ? shared.grade : own?.grade ?? "New";
  const late = Math.max(own?.late_open ?? 0, shared?.late_open ?? 0);
  if (shared && shared.status !== "active") return "at_risk";
  if (grade === "C" || grade === "D" || late >= 2) return "at_risk";
  if (shared?.alerts.some((a) => a.kind === "dispute" || a.kind === "removed")) return "at_risk";
  const req = shared?.requirement;
  const today = new Date().toISOString().slice(0, 10);
  if (req && !req.exempt && req.products_under && (!req.from || today >= req.from)) return "at_risk";
  if (grade === "New") return late || (req && !req.exempt && req.products_under) ? "watch" : "new";
  if (grade === "B" || late || (shared && (shared.flags.length || shared.alerts.length || (req && !req.exempt && req.products_under)))) return "watch";
  return "strong";
}

// The few changes that would lift your standing with this retailer most, biggest first.
export function improvementTips(own: RetailerCard | null, shared: SharedView | null): string[] {
  const tips: { w: number; t: string }[] = [];
  const name = own?.retailer ?? "this retailer";
  const fast = shared?.fast_ship_days ?? own?.fast_ship_days ?? 3;
  const dd = (n: number) => `${n} day${n === 1 ? "" : "s"}`;
  if (shared && shared.status === "paused") tips.push({ w: 100, t: `${name} paused your products. Reach out to ask what would bring you back.` });
  if (shared && shared.status === "ended") tips.push({ w: 100, t: `${name} marked your partnership as ended.` });
  const rq = shared?.requirement;
  if (rq && !rq.exempt && rq.products_under) {
    const started = !rq.from || new Date().toISOString().slice(0, 10) >= rq.from;
    const when = rq.from ? new Date(rq.from + "T12:00:00Z").toLocaleDateString("en-US", { month: "long", day: "numeric", timeZone: "UTC" }) : "";
    tips.push({ w: started ? 95 : 88, t: `${name} ${started ? "requires" : `will require from ${when}`} a ${rq.margin}% margin, and ${rq.products_under} of your products ${rq.products_under === 1 ? "is" : "are"} under it. ` +
      `Add ${name} to a Collective price list with a ${rq.margin}% margin, or ${name} may raise its price or pause ${rq.products_under === 1 ? "it" : "them"}.` });
  }
  if (own?.late_open) tips.push({ w: 90, t: `Ship ${own.late_orders.slice(0, 4).join(", ")}${own.late_orders.length > 4 ? ` and ${own.late_orders.length - 4} more` : ""} now. ${own.late_open === 1 ? "It's" : "They're"} past ${name}'s ${fast}-day shipping window, and ${name} gets an alert for each one.` });
  const disputes = shared?.alerts.filter((a) => a.kind === "dispute") ?? [];
  if (disputes.length) tips.push({ w: 85, t: `A customer opened a chargeback on ${name}'s order ${disputes.map((a) => a.title.replace(/^Chargeback on\s*/i, "")).join(", ")}. Send ${name} tracking and proof of delivery so they can respond.` });
  if (own && own.on_time_pct != null && own.on_time_pct < 90 && own.slow_shipped) {
    const lift = own.score != null ? gradeOf(own.orders + own.cancelled, 100, own.cancel_pct, own.refund_pct, own.orders ? (own.late_open / own.orders) * 100 : 0) : null;
    tips.push({ w: 80, t: `${own.slow_shipped} of your shipped orders took longer than ${dd(fast)}. Shipping every order within ${dd(fast)} would ${lift && lift.grade !== own.grade ? `lift your grade from ${own.grade} to ${lift.grade}` : "raise your on-time rate, the biggest part of your grade"}.` });
  }
  const removed = shared?.alerts.filter((a) => a.kind === "removed").length ?? 0;
  if (removed) tips.push({ w: 75, t: `Some of your products went off sale at ${name}. That usually means a product was archived, ran out, or lost its Collective connection. Check your Collective product list.` });
  if (own && own.cancelled >= 2 && own.cancel_pct >= 5) tips.push({ w: 70, t: `${own.cancelled} orders from ${name} were cancelled (${own.cancel_pct}%). Cancellations lower your grade. If stock ran out, keeping counts current stops retailers selling what you don't have.` });
  if (own && own.refunded_orders >= 2 && own.refund_pct >= 10) tips.push({ w: 60, t: `${own.refund_pct}% of orders from ${name} had a refund. Clear sizing, photos, and descriptions cut returns.` });
  if (shared && shared.margin_pct != null && shared.target_margin != null && shared.margin_pct < shared.target_margin - 1) {
    tips.push({ w: 55, t: `${name} makes ${Math.round(shared.margin_pct)}% on your products against a ${Math.round(shared.target_margin)}% target. A lower wholesale price or a higher suggested retail price closes the gap.` });
  }
  const costUp = shared?.alerts.filter((a) => a.kind === "cost_up" || a.kind === "below_floor").length ?? 0;
  if (costUp) tips.push({ w: 50, t: `${name} has open alerts about your prices cutting into their margin. Give retailers notice before you raise wholesale prices.` });
  const shipLoss = shared?.alerts.filter((a) => a.kind === "ship_loss").length ?? 0;
  if (shipLoss) tips.push({ w: 45, t: `On some of your products, your shipping charge leaves ${name} losing money. A lower shipping rate or a free shipping threshold fixes it.` });
  if (own && own.on_time_recent != null && own.on_time_before != null && own.on_time_recent < own.on_time_before - 10) {
    tips.push({ w: 40, t: `Your on-time rate for ${name} slipped from ${own.on_time_before}% to ${own.on_time_recent}% this month.` });
  }
  return tips.sort((a, b) => b.w - a.w).map((x) => x.t).slice(0, 4);
}

// Typical supplier across stores that share, so a supplier can see where it stands. Only shown with 5 or more graded partners.
export function benchmark(cards: Card[]) {
  const graded = cards.filter((c) => c.score != null && c.orders >= 3);
  if (graded.length < 5) return null;
  const med = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
  const ship = graded.map((c) => c.avg_ship_days).filter((x): x is number => x != null);
  const ot = graded.map((c) => c.on_time_pct).filter((x): x is number => x != null);
  return { partners: graded.length, avg_ship_days: ship.length ? round(med(ship)) : null, on_time_pct: ot.length ? Math.round(med(ot)) : null,
    cancel_pct: Math.round(med(graded.map((c) => c.cancel_pct))), refund_pct: Math.round(med(graded.map((c) => c.refund_pct))) };
}

// ===== Margin requirement (Dec 18, 2026): enforce a partner margin from a set date =====
// Shopify Collective lets the supplier set your margin (its price list) and never lets you change the cost you pay.
// What you control as the retailer: your own retail price (price sync off, U.S., since April 2026) and whether the
// product is active. So enforcement means: tell the partner first, then raise your price to the required margin or
// hide the product.

export type Requirement = { margin: number; from: string | null }; // from = YYYY-MM-DD, null = not set
export const requirementOf = (settings: any): Requirement | null =>
  settings?.required_margin == null || settings.required_margin === "" ? null
    : { margin: Number(settings.required_margin), from: settings.required_from ? String(settings.required_from).slice(0, 10) : null };
export const requirementActive = (r: Requirement | null, today: string) => !!r && (!r.from || today >= r.from);

// Lowest price that meets the margin, rounded up to a whole dollar (Fur Elise and Elise Galleria price in whole dollars).
export function priceForMargin(cost: number, marginPct: number): number {
  if (!(cost > 0) || marginPct >= 100) return 0;
  return Math.ceil(cost / (1 - marginPct / 100) - 1e-9);
}

export type FixVariant = { variant_id: string; title: string; price: number; cost: number; margin_pct: number; new_price: number };
export type FixProduct = { product_id: string; partner: string; title: string; variants: FixVariant[]; worst_margin: number; max_raise_pct: number; required: number };

// The margin one partner must give you under the requirement: their own agreed margin if you set one,
// the Valued tier margin for Valued partners, else the requirement itself.
export function partnerMargin(req: Requirement, p: { tier?: string | null; margin_pct?: unknown } | null | undefined, st: { valued_margin?: unknown } | null | undefined): number {
  if (p?.margin_pct != null && p.margin_pct !== "" && Number.isFinite(Number(p.margin_pct))) return Number(p.margin_pct);
  if (p?.tier === "valued") return st?.valued_margin == null ? 25 : Number(st.valued_margin);
  return req.margin;
}

// Active partner products under the requirement, grouped by product (a product is hidden as a whole).
// exempt: partner names you've let off (per-partner override); their own min margin still warns as before.
export function underRequirement(items: CatalogItem[], req: Requirement, exempt: Set<string> = new Set(), margins: Record<string, number> = {}): FixProduct[] {
  const byProduct = new Map<string, FixProduct>();
  for (const it of items) {
    if (it.status !== "ACTIVE" || exempt.has(it.partner)) continue;
    const m = marginOf(it.price, it.cost);
    const target = margins[it.partner] ?? req.margin;
    if (m == null || m >= target - 0.05) continue;
    const newPrice = priceForMargin(it.cost!, target);
    const p = byProduct.get(it.product_id) ?? { product_id: it.product_id, partner: it.partner, title: it.title.replace(/ \([^)]*\)$/, ""), variants: [], worst_margin: 100, max_raise_pct: 0, required: target };
    p.variants.push({ variant_id: it.variant_id, title: it.title, price: it.price, cost: it.cost!, margin_pct: Math.round(m * 10) / 10, new_price: newPrice });
    p.worst_margin = Math.min(p.worst_margin, round(m));
    p.max_raise_pct = Math.max(p.max_raise_pct, Math.round(((newPrice - it.price) / it.price) * 100));
    byProduct.set(it.product_id, p);
  }
  return [...byProduct.values()].sort((a, b) => a.worst_margin - b.worst_margin);
}

// Automatic mode: raise the price when the raise is modest, otherwise hide the product until you or the partner fix it.
export const autoAction = (p: FixProduct, maxRaisePct = 25): "raise" | "draft" => (p.max_raise_pct <= maxRaisePct ? "raise" : "draft");

const longDate = (d: string) => new Date(d + "T12:00:00Z").toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" });

// Notice to a partner before the requirement starts (or once it has), ready for the merchant to send.
export function requirementEmail(store: string, partner: any, products: FixProduct[], req: Requirement, today: string) {
  const first = String(partner?.contact_name ?? "").trim().split(/\s+/)[0];
  const started = requirementActive(req, today);
  const when = req.from ? longDate(req.from) : "now";
  const list = products.slice(0, 15).map((p) => `- ${p.title}: ${Math.round(p.worst_margin)}% today`).join("\n");
  const more = products.length > 15 ? `\n- and ${products.length - 15} more` : "";
  const body = `Hi${first ? " " + first : ""},\n\n` +
    (started ? `Your margin with us on Shopify Collective now needs to be at least ${req.margin}%.` : `Starting ${when}, your margin with us on Shopify Collective needs to be at least ${req.margin}%.`) +
    ` These products of yours are under it:\n${list}${more}\n\n` +
    `The simplest fix is adding us to a Collective price list with a ${req.margin}% margin. ` +
    (started ? `Until then, we may raise our price on these items or pause them.` : `After ${when}, we may raise our price on any item still under it or pause it.`) +
    `\n\nThank you for working with us!\n${store}`;
  return { to: partner?.contact_email ?? "", subject: `Our ${req.margin}% partner margin${started ? "" : " from " + when}`, body };
}

// ===== Replace an edited order (Dec 30, 2026) =====
// Editing a Collective order on the retailer side leaves the partner unable to accept the new fulfillment request.
// The fix is to cancel the order and place an exact copy with the right items. These helpers find the stuck orders
// and build the copy; the server runs the Shopify calls.

const OPEN_FO = new Set(["OPEN", "IN_PROGRESS", "SCHEDULED", "ON_HOLD"]);
const STUCK_REQUEST = new Set(["UNSUBMITTED", "REJECTED", "CANCELLATION_REJECTED"]);

// Names that mark a fulfillment order as a partner's: Collective's supplier attributes, plus saved partners and vendors.
function partnerKeys(order: any, vendorMap: Record<string, string>, knownPartners: string[]): Set<string> {
  const keys = new Set<string>();
  for (const s of suppliersOf(order)) keys.add(brandKey(s.name));
  for (const p of knownPartners) keys.add(brandKey(p));
  for (const [v, p] of Object.entries(vendorMap)) { keys.add(brandKey(v)); keys.add(brandKey(p)); }
  keys.delete("");
  return keys;
}

export type StuckOrder = { id: string; name: string; created_at: string; partners: string[]; reason: "edited" | "declined" };

// An open order is stuck when a partner's fulfillment order is still open but its request was never sent,
// was declined, or a cancel was refused, and the order was edited (or the partner declined it outright).
export function stuckAfterEdit(order: any, vendorMap: Record<string, string> = {}, knownPartners: string[] = [], now = Date.now()): StuckOrder | null {
  if (!order || order.cancelledAt || order.closed) return null;
  if (now - Date.parse(order.createdAt) < 10 * 60e3) return null; // Collective needs a few minutes to send the first request
  const keys = partnerKeys(order, vendorMap, knownPartners);
  const vendorOf = new Map<string, string>();
  for (const li of order.lineItems?.nodes ?? []) vendorOf.set(li.id, String(li.vendor ?? ""));
  const partners = new Set<string>();
  let declined = false;
  for (const fo of order.fulfillmentOrders?.nodes ?? []) {
    if (!OPEN_FO.has(fo.status) || !STUCK_REQUEST.has(fo.requestStatus)) continue;
    const loc = String(fo.assignedLocation?.name ?? "");
    const vendors = (fo.lineItems?.nodes ?? []).map((n: any) => vendorOf.get(n.lineItem?.id) ?? "");
    const isPartner = keys.has(brandKey(loc)) || vendors.some((v: string) => keys.has(brandKey(v)));
    if (!isPartner) continue;
    partners.add(suppliersOf(order).find((s) => brandKey(s.name) === brandKey(loc))?.name ?? vendorMap[vendors[0]?.toLowerCase()] ?? (loc || vendors[0] || "Partner"));
    if (fo.requestStatus === "REJECTED") declined = true;
  }
  if (!partners.size) return null;
  if (!order.edited && !declined) return null;
  return { id: order.id, name: order.name, created_at: order.createdAt, partners: [...partners], reason: order.edited ? "edited" : "declined" };
}

export type ReplaceEdits = { quantities?: Record<string, number>; add?: { variant_id: string; title: string; quantity: number; price: number }[] };
export type ReplacePlan = {
  input: Record<string, unknown>;
  lines: { title: string; quantity: number; price: number; custom: boolean }[];
  shipping: number;
  subtotal: number;
  paid: number;
  currency: string;
  warnings: string[];
};

const addr = (a: any) => a ? {
  address1: a.address1 ?? undefined, address2: a.address2 ?? undefined, city: a.city ?? undefined, company: a.company ?? undefined,
  countryCode: a.countryCodeV2 ?? undefined, provinceCode: a.provinceCode ?? undefined, zip: a.zip ?? undefined,
  firstName: a.firstName ?? undefined, lastName: a.lastName ?? undefined, phone: a.phone ?? undefined,
} : undefined;

// The exact copy of an order, with the current (edited) items and prices, as a DraftOrderInput.
// Prices are each item's price after discounts, so the new total matches what the customer paid for those items.
export function replacementDraft(order: any, edits: ReplaceEdits = {}): ReplacePlan {
  const currency = order.presentmentCurrencyCode ?? order.currentTotalPriceSet?.presentmentMoney?.currencyCode ?? "USD";
  const unit = (li: any) => money(li.discountedUnitPriceAfterAllDiscountsSet?.presentmentMoney?.amount ?? li.discountedUnitPriceAfterAllDiscountsSet?.shopMoney?.amount);
  const warnings: string[] = [];
  const lineItems: any[] = [];
  const lines: ReplacePlan["lines"] = [];
  for (const li of order.lineItems?.nodes ?? []) {
    const q = edits.quantities?.[li.id] ?? li.currentQuantity ?? li.quantity;
    const quantity = Math.max(0, Math.floor(Number(q) || 0));
    if (!quantity) continue;
    const price = round(unit(li));
    const attrs = (li.customAttributes ?? []).filter((a: any) => a.key && a.value != null).map((a: any) => ({ key: a.key, value: String(a.value) }));
    const custom = !li.variant?.id;
    if (custom) {
      warnings.push(`"${li.title}" is no longer in your catalog, so it goes on the new order as a custom item. Collective can't send custom items to a partner.`);
      lineItems.push({ title: li.title, quantity, originalUnitPriceWithCurrency: { amount: price.toFixed(2), currencyCode: currency },
        requiresShipping: li.requiresShipping ?? true, taxable: li.taxable ?? true, sku: li.sku ?? undefined, customAttributes: attrs });
    } else {
      lineItems.push({ variantId: li.variant.id, quantity, priceOverride: { amount: price.toFixed(2), currencyCode: currency }, customAttributes: attrs });
    }
    lines.push({ title: li.title, quantity, price, custom });
  }
  for (const a of edits.add ?? []) {
    const quantity = Math.max(0, Math.floor(Number(a.quantity) || 0));
    if (!quantity || !a.variant_id) continue;
    const price = round(money(a.price));
    lineItems.push({ variantId: a.variant_id, quantity, priceOverride: { amount: price.toFixed(2), currencyCode: currency } });
    lines.push({ title: a.title, quantity, price, custom: false });
  }
  if (!lineItems.length) throw new Error("The new order needs at least one item.");

  const ship = (order.shippingLines?.nodes ?? []).filter((s: any) => !s.isRemoved);
  const shipping = round(ship.reduce((x: number, s: any) => x + money(s.discountedPriceSet?.presentmentMoney?.amount ?? s.discountedPriceSet?.shopMoney?.amount), 0));
  if (ship.length > 1) warnings.push("The order had more than one shipping line. The new order has one with their combined price.");

  // Collective adds its own tags and supplier attributes to the new order; copying the old ones would point at the old partner orders.
  const supplierNames = new Set(suppliersOf(order).map((s) => s.name.toLowerCase()));
  const tags = [...(order.tags ?? []).filter((t: string) => t !== "Shopify Collective" && !supplierNames.has(String(t).toLowerCase()) && t !== "Replacement"), "Replacement"];
  const customAttributes = (order.customAttributes ?? [])
    .filter((a: any) => a.key && !/ orders$/.test(a.key) && !/ shipping cost to this zone$/.test(a.key))
    .map((a: any) => ({ key: a.key, value: String(a.value ?? "") }));
  customAttributes.push({ key: "Replaces order", value: String(order.name) });

  const input: Record<string, unknown> = {
    lineItems, tags, customAttributes,
    note: [`Replaces ${order.name} (cancelled after an edit).`, order.note].filter(Boolean).join("\n\n"),
    email: order.email ?? undefined, phone: order.phone ?? undefined,
    shippingAddress: addr(order.shippingAddress), billingAddress: addr(order.billingAddress),
    taxExempt: !!order.taxExempt, presentmentCurrencyCode: currency, poNumber: order.poNumber ?? undefined,
    ...(order.customer?.id ? { purchasingEntity: { customerId: order.customer.id } } : {}),
    ...(ship.length ? { shippingLine: { title: ship[0].title ?? "Shipping", priceWithCurrency: { amount: shipping.toFixed(2), currencyCode: currency } } } : {}),
  };
  if (!order.shippingAddress && lineItems.some((l) => l.requiresShipping !== false)) warnings.push("The order has no shipping address. Add one on the new order before the partner can ship it.");

  const subtotal = round(lines.reduce((x, l) => x + l.price * l.quantity, 0));
  const paid = round(money(order.netPaymentSet?.presentmentMoney?.amount ?? order.netPaymentSet?.shopMoney?.amount));
  return { input, lines, shipping, subtotal, paid, currency, warnings };
}
// ===== end logic.ts =====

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
