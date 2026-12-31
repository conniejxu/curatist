// Run: node --experimental-strip-types test/replace.test.ts  (Node 22+)
import { replacementDraft, stuckAfterEdit } from "../logic.ts";
import assert from "node:assert/strict";

const now = Date.parse("2026-12-30T18:00:00Z");
const base = {
  id: "gid://shopify/Order/1", name: "#3001", createdAt: "2026-12-29T15:00:00Z", cancelledAt: null, closed: false, edited: true,
  tags: ["Shopify Collective", "Moko", "VIP"], note: "Gift wrap please", email: "a@example.com", phone: null, taxExempt: false,
  presentmentCurrencyCode: "USD", poNumber: null, customer: { id: "gid://shopify/Customer/9" },
  customAttributes: [{ key: "Moko orders", value: "#1044" }, { key: "Moko shipping cost to this zone", value: "6.00" }, { key: "gift", value: "yes" }],
  shippingAddress: { address1: "1 Main St", address2: null, city: "Chicago", company: null, countryCodeV2: "US", provinceCode: "IL", zip: "60601", firstName: "Ana", lastName: "Lee", phone: null },
  billingAddress: null,
  shippingLines: { nodes: [{ title: "Standard", isRemoved: false, discountedPriceSet: { presentmentMoney: { amount: "5.00" } } }] },
  netPaymentSet: { presentmentMoney: { amount: "79.00" } },
  lineItems: { nodes: [
    { id: "L1", title: "Leash", vendor: "Moko", quantity: 1, currentQuantity: 1, variant: { id: "V1" }, customAttributes: [],
      discountedUnitPriceAfterAllDiscountsSet: { presentmentMoney: { amount: "30.00" } } },
    { id: "L2", title: "Collar (S)", vendor: "Moko", quantity: 1, currentQuantity: 0, variant: { id: "V2" }, customAttributes: [],
      discountedUnitPriceAfterAllDiscountsSet: { presentmentMoney: { amount: "24.00" } } },
    { id: "L3", title: "Collar (M)", vendor: "Moko", quantity: 1, currentQuantity: 1, variant: { id: "V3" }, customAttributes: [{ key: "Name", value: "Rex" }],
      discountedUnitPriceAfterAllDiscountsSet: { presentmentMoney: { amount: "21.60" } } },
    { id: "L4", title: "Our bandana", vendor: "Fur Elise", quantity: 1, currentQuantity: 1, variant: { id: "V4" }, customAttributes: [],
      discountedUnitPriceAfterAllDiscountsSet: { presentmentMoney: { amount: "12.40" } } },
  ] },
  fulfillmentOrders: { nodes: [
    { status: "CLOSED", requestStatus: "CANCELLATION_ACCEPTED", assignedLocation: { name: "Moko" }, lineItems: { nodes: [{ lineItem: { id: "L2" } }] } },
    { status: "OPEN", requestStatus: "UNSUBMITTED", assignedLocation: { name: "Moko" }, lineItems: { nodes: [{ lineItem: { id: "L1" } }, { lineItem: { id: "L3" } }] } },
    { status: "OPEN", requestStatus: "UNSUBMITTED", assignedLocation: { name: "Shop location" }, lineItems: { nodes: [{ lineItem: { id: "L4" } }] } },
  ] },
};

// Edited order with a partner request never sent: stuck, named by the partner.
const s = stuckAfterEdit(base, {}, [], now)!;
assert.deepEqual(s.partners, ["Moko"]);
assert.equal(s.reason, "edited");

// Our own location's unsubmitted order alone is normal.
assert.equal(stuckAfterEdit({ ...base, fulfillmentOrders: { nodes: [base.fulfillmentOrders.nodes[2]] } }, {}, [], now), null);
// Accepted partner request: not stuck. Cancelled order: not stuck. Brand new order: not stuck yet.
assert.equal(stuckAfterEdit({ ...base, fulfillmentOrders: { nodes: [{ ...base.fulfillmentOrders.nodes[1], requestStatus: "ACCEPTED" }] } }, {}, [], now), null);
assert.equal(stuckAfterEdit({ ...base, cancelledAt: "2026-12-30T00:00:00Z" }, {}, [], now), null);
assert.equal(stuckAfterEdit({ ...base, createdAt: "2026-12-30T17:55:00Z" }, {}, [], now), null);
// Not edited but declined by the partner: stuck too. Not edited and only unsubmitted: leave it (Collective may still send it).
const declined = { ...base, edited: false, fulfillmentOrders: { nodes: [{ ...base.fulfillmentOrders.nodes[1], requestStatus: "REJECTED" }] } };
assert.equal(stuckAfterEdit(declined, {}, [], now)!.reason, "declined");
assert.equal(stuckAfterEdit({ ...base, edited: false }, {}, [], now), null);
// Partner found by product vendor when the location name differs.
const byVendor = { ...base, customAttributes: [], fulfillmentOrders: { nodes: [{ ...base.fulfillmentOrders.nodes[1], assignedLocation: { name: "Moko Warehouse" } }] } };
assert.deepEqual(stuckAfterEdit(byVendor, { moko: "Moko" }, ["Moko"], now)!.partners, ["Moko"]);

// The copy: current items at their paid prices, removed items left off, shipping kept.
const p = replacementDraft(base);
assert.deepEqual(p.lines.map((l) => [l.title, l.quantity, l.price]), [["Leash", 1, 30], ["Collar (M)", 1, 21.6], ["Our bandana", 1, 12.4]]);
assert.equal(p.subtotal, 64);
assert.equal(p.shipping, 5);
assert.equal(p.paid, 79);
const inp: any = p.input;
assert.deepEqual(inp.lineItems[1], { variantId: "V3", quantity: 1, priceOverride: { amount: "21.60", currencyCode: "USD" }, customAttributes: [{ key: "Name", value: "Rex" }] });
assert.deepEqual(inp.shippingLine, { title: "Standard", priceWithCurrency: { amount: "5.00", currencyCode: "USD" } });
assert.deepEqual(inp.purchasingEntity, { customerId: "gid://shopify/Customer/9" });
assert.equal(inp.shippingAddress.city, "Chicago");
assert.equal(inp.shippingAddress.countryCode, "US");
// Collective's tags and supplier attributes are not copied; ours are, plus a pointer to the old order.
assert.deepEqual(inp.tags, ["VIP", "Replacement"]);
assert.deepEqual(inp.customAttributes, [{ key: "gift", value: "yes" }, { key: "Replaces order", value: "#3001" }]);
assert.match(inp.note, /^Replaces #3001/);
assert.match(inp.note, /Gift wrap please/);
assert.equal(p.warnings.length, 0);

// Changes on the way: quantities and an added item.
const q = replacementDraft(base, { quantities: { L1: 2, L4: 0 }, add: [{ variant_id: "V9", title: "Tag", quantity: 1, price: 8 }] });
assert.deepEqual(q.lines.map((l) => [l.title, l.quantity]), [["Leash", 2], ["Collar (M)", 1], ["Tag", 1]]);
assert.equal(q.subtotal, 89.6);

// A deleted product goes on as a custom item, with a warning.
const gone = replacementDraft({ ...base, lineItems: { nodes: [{ ...base.lineItems.nodes[0], variant: null, sku: "LS-1", requiresShipping: true, taxable: true }] } });
assert.equal(gone.lines[0].custom, true);
assert.equal((gone.input as any).lineItems[0].originalUnitPriceWithCurrency.amount, "30.00");
assert.equal(gone.warnings.length, 1);

// Nothing left: refuse.
assert.throws(() => replacementDraft(base, { quantities: { L1: 0, L3: 0, L4: 0 } }), /at least one item/);

console.log("replace tests passed");
