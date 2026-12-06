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
  for (const r of order.refunds ?? []) for (const n of r.refundLineItems?.nodes ?? []) {
    const id = n.lineItem?.id;
    if (id) refundedBy.set(id, (refundedBy.get(id) ?? 0) + money(n.subtotalSet?.shopMoney?.amount));
  }

  const lines = new Map<string, OrderLine>();
  const lineFor = (name: string) => {
    if (!lines.has(name)) {
      const s = sups.find((x) => x.name === name);
      lines.set(name, {
        order_id: order.id, order_name: order.name, partner: name, supplier_order: s?.supplierOrder ?? null,
        created_at: order.createdAt, fulfilled_at: null, cancelled_at: order.cancelledAt ?? null,
        units: 0, revenue: 0, list_price: 0, cost: 0, partner_shipping: s?.shipping ?? 0, refunded: 0,
        fulfillment_status: order.displayFulfillmentStatus ?? "",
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
    const revenue = sum(live, "revenue"), cost = sum(live, "cost"), ship = sum(live, "partner_shipping"), refunded = sum(live, "refunded");
    const returnCosts = R.reduce((a, r) => a + Number(r.label_cost ?? 0) - Number(r.fee ?? 0), 0);
    const profit = revenue - refunded - cost - ship - returnCosts;
    // Agreed margins are set on full retail price, so compare before your discounts (older rows fall back to revenue).
    const list = live.reduce((a, l: any) => a + Number(l.list_price ?? l.revenue ?? 0), 0);
    const margin = list > 0 ? ((list - cost) / list) * 100 : null;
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

    let score: number | null = null, grade = "New";
    if (L.length >= 3) {
      const ot = onTime ?? 100;
      const lateRate = live.length ? (lateOpen / live.length) * 100 : 0;
      score = Math.round(ot * 0.5 + (100 - Math.min(cancelPct * 5, 100)) * 0.2 + (100 - Math.min(refundPct * 4, 100)) * 0.15 + (100 - Math.min(lateRate * 5, 100)) * 0.15);
      grade = score >= 90 ? "A" : score >= 75 ? "B" : score >= 60 ? "C" : "D";
    }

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
