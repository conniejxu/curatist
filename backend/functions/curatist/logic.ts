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
