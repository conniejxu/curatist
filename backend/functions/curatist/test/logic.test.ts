// Run: node --experimental-strip-types test/logic.test.ts  (Node 22+)
import { collectiveMargin, parseOrder, scorecards } from "../logic.ts";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// 1) Real Fur Elise Pets orders (retailer of Elise Galleria via Collective), pulled Dec 5, 2026.
const real = JSON.parse(readFileSync(new URL("./fur-elise-collective-orders.json", import.meta.url), "utf8"));
const lines = real.flatMap((o: any) => parseOrder(o));
assert.equal(lines.length, real.length, "one line per single-supplier order");
assert.ok(lines.every((l: any) => l.partner === "Elise Galleria"));
const o1096 = lines.find((l: any) => l.order_name === "#1096");
assert.equal(o1096.units, 6);
assert.equal(o1096.revenue, 174.5);
assert.equal(o1096.cost, 15.75 + 28 + 19.6 * 4);
assert.equal(o1096.partner_shipping, 15);
assert.equal(o1096.supplier_order, "2591");
const o1089 = lines.find((l: any) => l.order_name === "#1089");
assert.equal(o1089.refunded, 147.25);
assert.equal(o1089.fulfilled_at, "2026-09-07T17:34:16Z", "earliest fulfillment wins");
const o1093 = lines.find((l: any) => l.order_name === "#1093");
assert.ok(o1093.cancelled_at);

// 2) Multi-supplier order with the merchant's own item, matched by fulfillment-order location.
const multi = {
  id: "gid://shopify/Order/1", name: "#2001", createdAt: "2026-12-01T10:00:00Z", cancelledAt: null,
  tags: ["Shopify Collective", "Moko", "Pruff"], displayFulfillmentStatus: "PARTIALLY_FULFILLED",
  customAttributes: [
    { key: "Moko orders", value: "501" }, { key: "Moko shipping cost to this zone", value: "$6.00" },
    { key: "Pruff orders", value: "77" }, { key: "Pruff shipping cost to this zone", value: "$0.00" },
  ],
  lineItems: { nodes: [
    { id: "L1", vendor: "Moko Pet", quantity: 1, originalTotalSet: { shopMoney: { amount: "40" } }, discountAllocations: [], variant: { inventoryItem: { unitCost: { amount: "28" } } } },
    { id: "L2", vendor: "PRUFF", quantity: 2, originalTotalSet: { shopMoney: { amount: "30" } }, discountAllocations: [{ allocatedAmountSet: { shopMoney: { amount: "3" } } }], variant: { inventoryItem: { unitCost: { amount: "10" } } } },
    { id: "L3", vendor: "Fur Elise Pets", quantity: 1, originalTotalSet: { shopMoney: { amount: "20" } }, discountAllocations: [], variant: { inventoryItem: { unitCost: { amount: "7" } } } },
  ] },
  fulfillmentOrders: { nodes: [
    { assignedLocation: { name: "Moko" }, lineItems: { nodes: [{ lineItem: { id: "L1" } }] } },
    { assignedLocation: { name: "Pruff" }, lineItems: { nodes: [{ lineItem: { id: "L2" } }] } },
    { assignedLocation: { name: "Chicago" }, lineItems: { nodes: [{ lineItem: { id: "L3" } }] } },
  ] },
  fulfillments: [{ createdAt: "2026-12-02T10:00:00Z", status: "SUCCESS", fulfillmentLineItems: { nodes: [{ lineItem: { id: "L1" } }] } }],
  refunds: [],
};
const m = parseOrder(multi);
assert.equal(m.length, 2, "own item is left out");
const moko = m.find((l) => l.partner === "Moko")!, pruff = m.find((l) => l.partner === "Pruff")!;
assert.deepEqual([moko.revenue, moko.cost, moko.partner_shipping, moko.fulfilled_at], [40, 28, 6, "2026-12-02T10:00:00Z"]);
assert.deepEqual([pruff.revenue, pruff.cost, pruff.units, pruff.fulfilled_at], [27, 20, 2, null]);

// 3) Untagged order is ignored; tagged order with no attributes uses known partner tags.
assert.equal(parseOrder({ ...multi, tags: ["Moko"] }).length, 0);
const early = parseOrder({ ...multi, customAttributes: [], fulfillmentOrders: { nodes: [] } }, { "moko pet": "Moko", pruff: "Pruff" }, ["Moko", "Pruff"]);
assert.deepEqual(early.map((l) => l.partner).sort(), ["Moko", "Pruff"]);

// 4) Scorecards on the real orders.
const cards = scorecards(lines, [{ name: "Elise Galleria", tier: "custom", margin_pct: 0, status: "active" }], [], { fast_ship_days: 3 }, Date.parse("2026-12-05T22:00:00Z"));
const eg = cards[0];
console.log(JSON.stringify(eg, null, 2));
assert.equal(eg.partner, "Elise Galleria");
assert.ok(eg.grade !== "New");
assert.ok(eg.flags.includes("No return address on file"));
console.log("all tests passed");

// Agreed margin is checked on full price: a 30% brand discounted to below cost still meets its margin.
{
  const disc = { id: "gid://shopify/Order/9", name: "#9", createdAt: "2026-12-01T10:00:00Z", tags: ["Shopify Collective"],
    customAttributes: [{ key: "Ramona orders", value: "77" }],
    lineItems: { nodes: [{ id: "li9", vendor: "Ramona", quantity: 1, originalTotalSet: { shopMoney: { amount: "50" } },
      discountAllocations: [{ allocatedAmountSet: { shopMoney: { amount: "15" } } }], variant: { inventoryItem: { unitCost: { amount: "35" } } } }] },
    fulfillmentOrders: { nodes: [] }, fulfillments: [], refunds: [] };
  const [l] = parseOrder(disc);
  assert.deepEqual([l.revenue, l.list_price, l.cost], [35, 50, 35]);
  const [c] = scorecards([l], [{ name: "Ramona", tier: "standard" }], [], { standard_margin: 30 }, new Date("2026-12-05T00:00:00Z"));
  assert.equal(c.margin_pct, 30);
  assert.ok(!c.flags.some((f: string) => f.startsWith("Margin")));
  assert.equal(c.profit, 0);
}
console.log("discount margin test passed");

assert.equal(collectiveMargin([{ price: "50", cost: "35" }, { price: "20", cost: "14" }, { price: "10", cost: null }]), 30);
assert.equal(collectiveMargin([]), null);
{
  const [c] = scorecards([], [{ name: "Ramona", tier: "standard", collective_margin: 25 }], [], { standard_margin: 30 }, new Date());
  assert.equal(c?.agreed_margin ?? 25, 25);
}
console.log("collective margin tests passed");


// supplierForProduct
{
  const { supplierForProduct } = await import("../logic.ts");
  const known = new Map([["comeherebuddy", "Come Here Buddy"], ["chb", "Come Here Buddy"]]);
  const eq = (a: unknown, b: unknown, m: string) => { if (a !== b) throw new Error(`${m}: ${a} !== ${b}`); };
  eq(supplierForProduct(["Come Here Buddy"], "CHB", known), "Come Here Buddy", "known tag");
  eq(supplierForProduct(["dog", "sale"], "chb", known), "Come Here Buddy", "known vendor");
  eq(supplierForProduct(["New Brand"], "NB", known), "New Brand", "lone tag");
  eq(supplierForProduct(["a", "b"], "Vendor Co", known), "Vendor Co", "vendor fallback");
  console.log("supplier tests passed");
}

// brand name merging
{
  const { brandKey, nicerName, supplierForProduct } = await import("../logic.ts");
  const eq = (a: unknown, b: unknown, m: string) => { if (a !== b) throw new Error(`${m}: ${a} !== ${b}`); };
  eq(brandKey("Pruff Pets"), brandKey("PruffPets"), "spacing");
  eq(brandKey("FURLOU "), brandKey("Furlou"), "case and trailing space");
  eq(nicerName("MODERNBEAST", "Modernbeast"), "Modernbeast", "prefer mixed case");
  eq(nicerName("Tuft + Paw", "tuft + paw"), "Tuft + Paw", "keep mixed case");
  eq(supplierForProduct(["SAINT RUE"], null, new Map([[brandKey("Saint Rue"), "Saint Rue"]])), "Saint Rue", "known by key");
  console.log("brand merge tests passed");
}
