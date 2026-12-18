// Run: node --experimental-strip-types test/supplier-view.test.ts  (Node 22+)
import { benchmark, improvementTips, isSupplierOrder, linkMatches, linkVerified, parseOrder, parseSupplierOrder, retailerCards,
  retailerOf, scorecards, sharedView, standingOf } from "../logic.ts";
import assert from "node:assert/strict";

const NOW = Date.parse("2026-12-18T18:00:00Z");
const daysAgo = (d: number) => new Date(NOW - d * 864e5).toISOString();
const li = (qty: number, amt: string, id = "L1") => ({ id, vendor: "Elise Galleria", quantity: qty, originalTotalSet: { shopMoney: { amount: amt } }, discountAllocations: [], variant: { inventoryItem: { unitCost: { amount: "10" } } } });

// 1) Telling the two kinds of Collective order apart.
// Retailer side, as Fur Elise Pets sees it (real shape, Dec 18 2026: order #1126).
const retailerOrder = { id: "gid://shopify/Order/R1126", name: "#1126", createdAt: daysAgo(1), cancelledAt: null,
  tags: ["Elise Galleria", "Shopify Collective"], app: { name: "Online Store" }, displayFulfillmentStatus: "UNFULFILLED",
  customAttributes: [{ key: "Elise Galleria orders", value: "2716" }, { key: "Elise Galleria shipping cost to this zone", value: "$15.00" }],
  lineItems: { nodes: [li(2, "68")] }, fulfillmentOrders: { nodes: [] }, fulfillments: [], refunds: [] };
assert.equal(isSupplierOrder(retailerOrder), false);
assert.equal(parseOrder(retailerOrder).length, 1, "retailer orders still parse as before");
// Draft orders and gifts placed by the retailer are still the retailer's own sales.
assert.equal(isSupplierOrder({ ...retailerOrder, app: { name: "Draft Orders" } }), false);
assert.equal(isSupplierOrder({ ...retailerOrder, app: { name: "The Collabist" } }), false);

// Supplier side, as Elise Galleria sees the same sale: its order #2716 from the Collective channel.
const supplierOrder = { id: "gid://shopify/Order/S2716", name: "#2716", createdAt: daysAgo(1), cancelledAt: null,
  tags: ["Fur Elise Pets", "Shopify Collective"], app: { name: "Shopify Collective" }, displayFulfillmentStatus: "UNFULFILLED",
  customAttributes: [{ key: "Fur Elise Pets order", value: "#1126" }],
  lineItems: { nodes: [li(2, "40")] }, fulfillmentOrders: { nodes: [{ assignedLocation: { name: "Chicago" }, lineItems: { nodes: [] } }] }, fulfillments: [], refunds: [] };
assert.equal(isSupplierOrder(supplierOrder), true);
assert.deepEqual(parseOrder(supplierOrder), [], "never counted as a partner on the retailer side");
const so = parseSupplierOrder(supplierOrder)!;
assert.equal(so.retailer, "Fur Elise Pets");
assert.equal(so.retailer_order, "#1126");
assert.equal(so.sales, 40);
assert.equal(so.units, 2);
assert.equal(parseSupplierOrder(retailerOrder), null);

// Without a channel name, the shape decides: no shipping attribute and no supplier-named location.
assert.equal(isSupplierOrder({ ...supplierOrder, app: null }), true);
assert.equal(isSupplierOrder({ ...retailerOrder, app: null }), false);
assert.equal(isSupplierOrder({ ...retailerOrder, app: null, customAttributes: [] }), false, "attributes not written yet");

// The real shape from Elise Galleria #2713 (Dec 18, 2026): number in the source identifier, extra app tag.
const real2713 = { id: "gid://shopify/Order/S2713", name: "2713", createdAt: daysAgo(2), cancelledAt: null,
  tags: ["Fur Elise Pets", "Shopify Collective", "Simple Bundles - Bundle Order"], app: { name: "Shopify Collective (automatic payment)" },
  sourceIdentifier: "Fur Elise Pets - #1125", customAttributes: [], lineItems: { nodes: [li(1, "22.40")] }, fulfillments: [], refunds: [] };
assert.equal(isSupplierOrder(real2713), true);
assert.deepEqual(retailerOf(real2713), { retailer: "Fur Elise Pets", retailerOrder: "#1125" });
assert.deepEqual(retailerOf({ ...real2713, sourceIdentifier: null }), { retailer: "Fur Elise Pets", retailerOrder: null }, "app tags are skipped");
assert.equal(linkMatches([parseSupplierOrder(real2713)!], [{ order_name: "#1125", supplier_order: "2713", created_at: daysAgo(2) }]), 1);

// Other ways the retailer number might be labeled.
assert.deepEqual(retailerOf({ tags: ["Shopify Collective", "Hollis & Fern"], customAttributes: [{ key: "Retailer order number", value: "88" }] }),
  { retailer: "Hollis & Fern", retailerOrder: "88" });
assert.deepEqual(retailerOf({ tags: ["Shopify Collective", "Hollis & Fern", "wholesale"], customAttributes: [{ key: "hollis & fern orders", value: "#9" }] }),
  { retailer: "Hollis & Fern", retailerOrder: "#9" });

// 2) Proving the link between stores.
const theirLine = parseOrder(retailerOrder)[0];
assert.equal(linkMatches([so], [theirLine]), 1);
assert.ok(linkVerified(1, 1), "one order, one match is enough when that is all there is");
assert.ok(!linkVerified(1, 6), "with more orders, need two matches");
assert.equal(linkMatches([{ ...so, retailer_order: "#1125" }], [theirLine]), 0, "both numbers must agree");
assert.equal(linkMatches([{ ...so, created_at: daysAgo(30) }], [theirLine]), 0, "and the dates must be close");
assert.equal(linkMatches([so], [{ ...theirLine, supplier_order: "#2716" }]), 1, "# or not");

// 3) Your own grade with each retailer.
const mk = (n: string, created: number, shipped: number | null, extra: any = {}) => ({ order_id: n, order_name: "#" + n, retailer: "Fur Elise Pets",
  retailer_order: null, created_at: daysAgo(created), fulfilled_at: shipped == null ? null : daysAgo(shipped), cancelled_at: null,
  units: 1, sales: 20, refunded: 0, fulfillment_status: "", ...extra });
const orders = [
  mk("1", 40, 39), mk("2", 35, 34), mk("3", 20, 19.5), mk("4", 12, 5), // #4 shipped after 7 days
  mk("5", 6, null), mk("6", 1, null),                                     // #5 is late, #6 is still in time
  mk("7", 10, null, { cancelled_at: daysAgo(9) }),
  { ...mk("8", 3, 2), retailer: "Hollis & Fern" },
];
const cards = retailerCards(orders as any, NOW, { furelisepets: 3 });
const fe = cards.find((c) => c.retailer === "Fur Elise Pets")!;
assert.equal(fe.orders, 6);
assert.equal(fe.cancelled, 1);
assert.equal(fe.late_open, 1);
assert.deepEqual(fe.late_orders, ["#5"]);
assert.equal(fe.slow_shipped, 1);
assert.equal(fe.on_time_pct, 75);
assert.ok(["B", "C", "D"].includes(fe.grade), "late and slow orders cost grade");
assert.equal(cards.find((c) => c.retailer === "Hollis & Fern")!.grade, "New", "needs 3 orders");

// Same formula as the retailer's scorecard: the retailer's lines for the same orders give the same grade.
const asLines = orders.filter((o) => o.retailer === "Fur Elise Pets").map((o) => ({ ...o, partner: "Elise Galleria", revenue: 20, cost: 10, partner_shipping: 0 }));
const theirCard = scorecards(asLines, [{ name: "Elise Galleria", tier: "standard", status: "active", return_address: "x" }], [], { fast_ship_days: 3 }, NOW)[0];
assert.equal(theirCard.grade, fe.grade);
assert.equal(theirCard.score, fe.score);

// 4) What a sharing retailer shows: no profit, notes, or contact.
const alerts = [
  { kind: "late", title: "#1120 hasn't shipped", detail: "Placed 6 days ago.", created_at: daysAgo(1) },
  { kind: "losing_order", title: "#1119 lost $12", detail: "", created_at: daysAgo(1) },
  { kind: "removed", title: "2 Elise Galleria products were taken off sale", detail: "", created_at: daysAgo(2) },
  { kind: "late", title: "old", detail: "", created_at: daysAgo(9), resolved_at: daysAgo(8) },
];
const view = sharedView({ ...theirCard, flags: [...theirCard.flags, "Losing money after shipping and returns"] }, alerts, { fast_ship_days: 3 });
assert.equal(view.alerts.length, 2, "profit alerts and resolved alerts are not shared");
assert.ok(!view.flags.some((f) => /losing money/i.test(f)));
assert.ok(!("profit" in view) && !("revenue" in view) && !("tier" in view));

// 5) Standing and tips.
assert.equal(standingOf(fe, view), "at_risk", "products going off sale is serious");
assert.equal(standingOf({ ...fe, grade: "A", late_open: 0 }, null), "strong");
assert.equal(standingOf({ ...fe, grade: "A", late_open: 0 }, { ...view, status: "paused", alerts: [] }), "at_risk");
const tips = improvementTips(fe, view);
assert.ok(tips[0].startsWith("Ship #5 now"), tips[0]);
assert.ok(tips.some((t) => /off sale/.test(t)));
assert.ok(tips.length <= 4);
assert.ok(tips.every((t) => !t.includes("\u2014")), "no em dashes in copy");
assert.deepEqual(improvementTips({ ...fe, late_open: 0, late_orders: [], slow_shipped: 0, on_time_pct: 100, on_time_recent: 100, cancelled: 0, cancel_pct: 0 }, null), []);

// 6) Benchmarks only with enough partners.
assert.equal(benchmark([theirCard, theirCard]), null);
assert.equal(benchmark([theirCard, theirCard, theirCard, theirCard, theirCard])!.partners, 5);

console.log("supplier view tests passed");
