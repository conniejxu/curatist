// Run: node --experimental-strip-types test/profit.test.ts  (Node 22+)
import { catalogAlerts, collectiveChargesByOrder, disputeStatus, ledger, ledgerCsv, ledgerTotals, orderAlerts, parseOrder, partnerEmail, planFor, shipLossAlerts } from "../logic.ts";
import assert from "node:assert/strict";

const now = Date.parse("2026-12-12T12:00:00Z");
const ago = (d: number) => new Date(now - d * 864e5).toISOString();
const line = (o: any) => ({ order_id: "O" + o.n, order_name: "#" + o.n, partner: o.partner ?? "Moko", supplier_order: "S" + o.n, created_at: ago(o.age ?? 2),
  fulfilled_at: o.shipped ? ago((o.age ?? 2) - 1) : null, cancelled_at: o.cancelled ? ago(1) : null, units: 1, revenue: o.rev ?? 40, list_price: o.rev ?? 40,
  cost: o.cost ?? 28, partner_shipping: o.ship ?? 6, refunded: o.refunded ?? 0, fulfillment_status: "", dispute_status: o.dispute ?? null, cost_recovered: o.recovered ?? 0 });

// Disputes: the worst status wins.
assert.equal(disputeStatus([{ status: "WON" }, { status: "NEEDS_RESPONSE" }]), "NEEDS_RESPONSE");
assert.equal(disputeStatus([{ status: "UNDER_REVIEW" }, { status: "LOST" }]), "LOST");
assert.equal(disputeStatus([]), null);
assert.equal(disputeStatus(undefined), null);

// parseOrder carries the dispute status.
const order = { id: "gid://shopify/Order/9", name: "#9", createdAt: ago(3), cancelledAt: null, tags: ["Shopify Collective"], displayFulfillmentStatus: "UNFULFILLED",
  disputes: [{ status: "UNDER_REVIEW" }], customAttributes: [{ key: "Moko orders", value: "12" }, { key: "Moko shipping cost to this zone", value: "$6.00" }],
  lineItems: { nodes: [{ id: "L1", vendor: "Moko", quantity: 1, originalTotalSet: { shopMoney: { amount: "40" } }, discountAllocations: [], variant: { inventoryItem: { unitCost: { amount: "28" } } } }] },
  fulfillmentOrders: { nodes: [] }, fulfillments: [], refunds: [] };
assert.equal(parseOrder(order)[0].dispute_status, "UNDER_REVIEW");

// Ledger math.
const L = [
  line({ n: 1, shipped: true }),                                   // 40 - 28 - 6 = 6
  line({ n: 2, shipped: true, refunded: 40 }),                     // 40 - 40 - 28 - 6 = -34
  line({ n: 3, cancelled: true }),                                 // cancelled: 0
  line({ n: 4, shipped: true, dispute: "LOST" }),                  // 40 - 28 - 6 - 40 = -34
  line({ n: 5, shipped: true, refunded: 10, dispute: "LOST" }),    // 40 - 10 - 28 - 6 - 30 = -34
];
const rets = [{ order_id: "O1", partner: "Moko", label_cost: 8, fee: 5 }];
const rows = ledger(L, rets);
const by = (n: number) => rows.find((r) => r.order_name === "#" + n)!;
assert.equal(by(1).profit, 3, "return label 8 less fee 5");
assert.equal(by(1).supplier_charge, 34);
assert.equal(by(2).profit, -34);
assert.equal(by(3).profit, 0);
assert.equal(by(3).status, "cancelled");
assert.equal(by(4).dispute_loss, 40);
assert.equal(by(4).profit, -34);
assert.equal(by(5).dispute_loss, 30, "refund not taken twice");
const t = ledgerTotals(rows);
assert.equal(t.orders, 4);
assert.equal(t.losing_orders, 3);
assert.equal(t.profit, 3 - 34 - 34 - 34);

// CSV: header, quoting, formula guard.
const csv = ledgerCsv(ledger([line({ n: 7, partner: "=HYPERLINK(\"x\")", shipped: true }), line({ n: 8, partner: "Tuft, Paw", shipped: true })]));
assert.ok(csv.startsWith("Order,Date,Partner"));
assert.ok(csv.includes(`"'=HYPERLINK(""x"")"`), "formula neutralized and quoted");
assert.ok(csv.includes(`"Tuft, Paw"`));
assert.equal(csv.split("\n").length, 3);

// Order alerts.
const oa = orderAlerts([
  line({ n: 10, age: 5 }),                                  // late
  line({ n: 11, age: 2 }),                                  // not late yet
  line({ n: 12, age: 60 }),                                 // too old to nag
  line({ n: 13, age: 5, cancelled: true }),                 // cancelled
  line({ n: 14, age: 4, shipped: true, dispute: "NEEDS_RESPONSE" }),
  line({ n: 15, age: 4, shipped: true, refunded: 40 }),     // losing order
], { fast_ship_days: 3 }, now);
const kinds = (k: string) => oa.filter((a) => a.kind === k).map((a) => a.order_name);
assert.deepEqual(kinds("late"), ["#10"]);
assert.deepEqual(kinds("dispute"), ["#14"]);
assert.deepEqual(kinds("losing_order"), ["#15"]);
assert.ok(oa.find((a) => a.kind === "late")!.live);
assert.equal(new Set(oa.map((a) => a.key)).size, oa.length, "keys unique");

// Refund rate alert needs 5 orders and 15%.
const many = [1, 2, 3, 4, 5, 6].map((n) => line({ n: 100 + n, partner: "Pruff", shipped: true, refunded: n <= 1 ? 5 : 0 }));
assert.equal(orderAlerts(many, {}, now).filter((a) => a.kind === "refunds").length, 1, "1 of 6 is 16%");
assert.equal(orderAlerts(many.slice(0, 4), {}, now).filter((a) => a.kind === "refunds").length, 0, "too few orders");

// Catalog alerts.
const item = (v: string, o: any = {}) => ({ variant_id: v, product_id: "P" + (o.p ?? v), partner: o.partner ?? "Moko", title: "Item " + v,
  price: o.price ?? 40, cost: o.cost === undefined ? 28 : o.cost, status: o.status ?? "ACTIVE" });
const prev = [item("1"), item("2"), item("3"), item("4", { partner: "Pruff" }), item("5", { partner: "Pruff", p: "4" })];
const next = [item("1", { cost: 31 }), item("2", { price: 36 }), item("3", { status: "ARCHIVED" })];
const ca = catalogAlerts(prev, next, { Moko: 20, Pruff: 20 }, "2026-12-12");
const k = (x: string) => ca.filter((a) => a.kind === x);
assert.equal(k("cost_up").length, 1);
assert.match(k("cost_up")[0].detail, /\$28 to \$31, your margin is now 23%/);
assert.equal(k("price_down").length, 1);
assert.equal(k("removed").length, 2, "one per partner");
assert.match(k("removed").find((a) => a.partner === "Moko")!.title, /^1 Moko product was taken off sale/);
assert.match(k("removed").find((a) => a.partner === "Pruff")!.title, /^Every Pruff product is off sale/);
assert.equal(k("below_floor").length, 0, "23% and 22% are above 20%");
const bf = catalogAlerts(prev, next, { Moko: 25, Pruff: 25 }, "x").filter((a) => a.kind === "below_floor");
assert.equal(bf.length, 1, "grouped per partner");
assert.equal(bf[0].title, "2 Moko products are under your 25% margin");
assert.equal(bf[0].key, "below_floor:Moko:2");
assert.match(bf[0].detail, /^Lowest: Item 2 \(22%\) and Item 1 \(23%\)\./);
// Same price twice: no alerts. Cost unknown: no margin claims.
assert.equal(catalogAlerts(prev, prev, { Moko: 20, Pruff: 20 }, "x").length, 0);
assert.equal(catalogAlerts([item("9", { cost: null })], [item("9", { cost: null, price: 30 })], {}, "x").filter((a) => a.kind === "below_floor").length, 0);

// Shipping loss: keep $4 on a $14 item with $10 cost, partner ships at $6.
const sl = shipLossAlerts([item("a", { price: 14, cost: 10 }), item("b"), item("c", { price: 14, cost: null })], { Moko: 6 });
assert.equal(sl.length, 1);
assert.equal(sl[0].amount, 2);
const sl2 = shipLossAlerts(["a", "b", "c", "d"].map((v) => item(v, { price: 14, cost: 10 })), { Moko: 6 });
assert.equal(sl2.length, 1);
assert.equal(sl2[0].title, "4 Moko products lose money on their own");
assert.match(sl2[0].detail, /more than you keep on Item a, Item b, Item c, and 1 more\./);

// Plans.
assert.equal(planFor("free").orders, 25);
assert.equal(planFor("Plus").features, true);
assert.equal(planFor("pro").orders, Infinity);
assert.equal(planFor("starter").name, "starter", "old plan names keep working");
assert.equal(planFor("nonsense").name, "free");
assert.equal(planFor(null).features, false);

// Partner email.
const em = partnerEmail("Elise Galleria", { contact_name: "Ana Ruiz", contact_email: "ana@moko.test" },
  oa.filter((a) => a.kind === "late" || a.kind === "dispute"));
assert.equal(em.to, "ana@moko.test");
assert.match(em.subject, /Orders waiting to ship/);
assert.match(em.body, /^Hi Ana,/);
assert.match(em.body, /#10/);
assert.match(em.body, /chargeback on #14/);
assert.match(em.body, /Elise Galleria$/);

// Returned items: the partner refunds their price, so only their shipping is lost.
const back = ledger([line({ n: 20, shipped: true, refunded: 40, recovered: 28 })])[0];
assert.equal(back.supplier_charge, 6);
assert.equal(back.profit, -6);
assert.equal(back.matched, false);

// parseOrder: RETURN and CANCEL refunds recover partner cost; NO_RESTOCK doesn't.
const ret = JSON.parse(JSON.stringify(order));
ret.lineItems.nodes[0].quantity = 2;
ret.refunds = [{ refundLineItems: { nodes: [
  { lineItem: { id: "L1" }, quantity: 1, restockType: "RETURN", subtotalSet: { shopMoney: { amount: "20" } } },
  { lineItem: { id: "L1" }, quantity: 1, restockType: "NO_RESTOCK", subtotalSet: { shopMoney: { amount: "20" } } },
] } }];
const pr = parseOrder(ret)[0];
assert.equal(pr.cost_recovered, 28);
assert.equal(pr.refunded, 40);

// Payout matching: debits negative, reversals positive, other types ignored.
const pay = collectiveChargesByOrder([
  { type: "SHOPIFY_COLLECTIVE_DEBIT", amount: "-34.00", orderId: "O30" },
  { type: "SHOPIFY_COLLECTIVE_DEBIT_REVERSAL", amount: "28.00", orderId: "O30" },
  { type: "CHARGE", amount: "40.00", orderId: "O30" },
  { type: "SHOPIFY_COLLECTIVE_DEBIT", amount: "-50", orderId: "O31" },
  { type: "SHOPIFY_COLLECTIVE_DEBIT", amount: "-9", orderId: null },
]);
assert.deepEqual(pay, { O30: 6, O31: 50 });
// Matched charge replaces the estimate, and is shared across partners on one order by their estimates.
const two = [line({ n: 31, shipped: true, cost: 20, ship: 5 }), { ...line({ n: 31, partner: "Pruff", shipped: true, cost: 15, ship: 10 }), order_id: "O31" }];
const m = ledger(two, [], pay);
assert.ok(m.every((r) => r.matched));
assert.equal(m.find((r) => r.partner === "Moko")!.supplier_charge, 25);
assert.equal(m.find((r) => r.partner === "Pruff")!.supplier_charge, 25);
assert.equal(ledgerTotals(m).matched_orders, 1);
assert.ok(ledgerCsv(m).includes("Shopify Payments"));

console.log("profit tests passed");
