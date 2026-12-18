// Run: node --experimental-strip-types test/requirement.test.ts  (Node 22+)
import { autoAction, improvementTips, priceForMargin, requirementActive, requirementEmail, requirementOf, sharedView, standingOf, underRequirement } from "../logic.ts";
import assert from "node:assert/strict";

// Price that meets the margin, in whole dollars.
assert.equal(priceForMargin(70, 30), 100);
assert.equal(priceForMargin(19.6, 30), 28);       // 19.6 / 0.7 = 28 exactly
assert.equal(priceForMargin(19.61, 30), 29);
assert.equal(priceForMargin(0, 30), 0);
assert.ok((29 - 19.61) / 29 >= 0.3);

// Requirement switches on at its date.
const req = requirementOf({ required_margin: 30, required_from: "2027-01-01" })!;
assert.deepEqual(req, { margin: 30, from: "2027-01-01" });
assert.equal(requirementActive(req, "2026-12-31"), false);
assert.equal(requirementActive(req, "2027-01-01"), true);
assert.equal(requirementOf({ required_margin: null }), null);

// Products under it, grouped by product; drafts, exempt partners, and items without cost are left alone.
const items = [
  { variant_id: "v1", product_id: "p1", partner: "Moko", title: "Leash (S)", price: 40, cost: 38, status: "ACTIVE" },   // 5%
  { variant_id: "v2", product_id: "p1", partner: "Moko", title: "Leash (L)", price: 44, cost: 30, status: "ACTIVE" },   // 31.8%: fine
  { variant_id: "v3", product_id: "p2", partner: "Fable", title: "Toy", price: 20, cost: 15, status: "ACTIVE" },        // 25%
  { variant_id: "v4", product_id: "p3", partner: "Fable", title: "Bowl", price: 20, cost: 18, status: "DRAFT" },
  { variant_id: "v5", product_id: "p4", partner: "Pruff", title: "Bed", price: 50, cost: 45, status: "ACTIVE" },
  { variant_id: "v6", product_id: "p5", partner: "Moko", title: "Tag", price: 10, cost: null, status: "ACTIVE" },
  { variant_id: "v7", product_id: "p6", partner: "Moko", title: "Clip", price: 10, cost: 7, status: "ACTIVE" },         // exactly 30%
];
const under = underRequirement(items, req, new Set(["Pruff"]));
assert.deepEqual(under.map((p) => p.product_id), ["p1", "p2"], "worst first, one row per product");
assert.equal(under[0].variants.length, 1, "only the variant under the margin is raised");
assert.equal(under[0].variants[0].new_price, 55);
assert.equal(under[0].title, "Leash");
assert.equal(under[0].max_raise_pct, 38);
assert.equal(autoAction(under[0]), "draft", "a 38% raise is too big to make on its own");
assert.equal(under[1].variants[0].new_price, 22);
assert.equal(autoAction(under[1]), "raise");

// Notice to the partner.
const before = requirementEmail("Fur Elise Pets", { contact_name: "Sam Lee", contact_email: "sam@example.com" }, under, req, "2026-12-18");
assert.equal(before.to, "sam@example.com");
assert.match(before.subject, /30% partner margin from January 1, 2027/);
assert.match(before.body, /^Hi Sam,/);
assert.match(before.body, /Starting January 1, 2027/);
assert.match(before.body, /Leash: 5% today/);
assert.ok(!before.body.includes("\u2014"), "no em dashes");
const after = requirementEmail("Fur Elise Pets", null, under, req, "2027-01-05");
assert.match(after.body, /now needs to be at least 30%/);

// Supplier side: what the retailer shares about the requirement.
const card: any = { grade: "A", score: 95, status: "active", on_time_pct: 100, avg_ship_days: 1, late_open: 0, cancel_pct: 0, refund_pct: 0, orders: 5, units: 9, margin_pct: 25, agreed_margin: 30, flags: [] };
const v = sharedView(card, [], { fast_ship_days: 3 }, { margin: 30, from: "2099-01-01", products_under: 2, exempt: false });
assert.equal(v.requirement!.products_under, 2);
assert.equal(standingOf({ grade: "A", late_open: 0 } as any, v), "watch", "under a coming requirement");
assert.equal(standingOf({ grade: "A", late_open: 0 } as any, { ...v, requirement: { ...v.requirement!, from: "2020-01-01" } }), "at_risk", "under a requirement that has started");
assert.equal(standingOf({ grade: "A", late_open: 0 } as any, { ...v, requirement: { ...v.requirement!, exempt: true } }), "strong");
const tips = improvementTips({ retailer: "Fur Elise Pets", late_open: 0, late_orders: [], fast_ship_days: 3 } as any, v);
assert.match(tips[0], /Fur Elise Pets will require from January 1 a 30% margin, and 2 of your products are under it/);

console.log("requirement tests passed");

// Per-partner margins: Valued tier and agreed margins override the requirement.
{
  const { partnerMargin } = await import("../logic.ts");
  const r = { margin: 30, from: "2027-01-01" };
  assert.equal(partnerMargin(r, { tier: "standard" }, { valued_margin: 25 }), 30);
  assert.equal(partnerMargin(r, { tier: "valued" }, { valued_margin: 25 }), 25);
  assert.equal(partnerMargin(r, { tier: "valued", margin_pct: 27 }, { valued_margin: 25 }), 27);
  assert.equal(partnerMargin(r, null, null), 30);
  const items = [
    { variant_id: "a", product_id: "A", partner: "Goldie", title: "Bowl", price: 100, cost: 74, status: "ACTIVE" },
    { variant_id: "b", product_id: "B", partner: "Fable", title: "Ball", price: 100, cost: 74, status: "ACTIVE" },
  ];
  const under = underRequirement(items, r, new Set(), { Goldie: 25 });
  assert.deepEqual(under.map((p) => [p.partner, p.required]), [["Fable", 30]]);   // Goldie at 26% meets its 25%
  const under2 = underRequirement([{ ...items[0], cost: 80 }], r, new Set(), { Goldie: 25 });
  assert.equal(under2[0].variants[0].new_price, 107);                          // 80 / 0.75 = 106.67 -> 107
  console.log("per-partner margin tests passed");
}
