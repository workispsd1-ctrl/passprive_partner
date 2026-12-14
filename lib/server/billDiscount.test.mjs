import { registerHooks } from "node:module";
import { test } from "node:test";
import assert from "node:assert/strict";

const root = new URL("../../", import.meta.url);
registerHooks({
  resolve(spec, ctx, next) {
    return spec.startsWith("@/") ? next(new URL(`${spec.slice(2)}.js`, root).href, ctx) : next(spec, ctx);
  },
});
const { priceLine, repriceAll, totalsOf, billPct, billOff, splitDiscount, setLinePrice } = await import("./billDiscount.js");
const { mergeLines } = await import("./menuPricing.js");

const pasta = { item_id: "p", name: "Pasta", qty: 2, unit_price: 450, line_total: 900, line_key: "p||" };
const beer = { item_id: "b", name: "Beer", qty: 1, unit_price: 175, line_total: 175, line_key: "b||" };

test("dish discount lowers that line, keeps the list price and gets its own key", () => {
  const off = priceLine({ ...pasta, discount_pct: 10 }, 0);
  assert.deepEqual([off.unit_price, off.line_total, off.list_price, off.line_key], [405, 810, 450, "p|||%10"]);
  const back = priceLine({ ...off, discount_pct: 0 }, 0);
  assert.deepEqual([back.unit_price, back.line_total, back.list_price, back.line_key], [450, 900, undefined, "p||"]);
});

test("bill discount stacks on dish discounts and survives later additions", () => {
  const items = repriceAll([{ ...pasta, discount_pct: 10 }, beer], 20);
  assert.equal(totalsOf(items).total_amount, 324 * 2 + 140);
  const more = mergeLines(items, [priceLine({ ...beer }, 20)]);
  assert.equal(more.find((l) => l.item_id === "b").qty, 2);
  assert.equal(totalsOf(more).total_amount, 648 + 280);
  const removed = repriceAll(more, 0);
  assert.equal(totalsOf(removed).total_amount, 810 + 350);
  assert.equal(billPct({ bill_discount: { pct: 15 } }), 15);
  assert.equal(billPct({ bill_discount: { pct: 100 } }), 100);
  assert.equal(billPct({ bill_discount: { pct: 101 } }), 0);
});

test("100% on the whole bill offers everything and keeps the list prices", () => {
  const items = repriceAll([{ ...pasta, discount_pct: 10 }, beer], 100);
  assert.equal(totalsOf(items).total_amount, 0);
  assert.deepEqual(items.map((l) => l.list_price), [450, 175]);
});

test("a discount on 1 of 3 identical dishes splits the line, and removing it merges them back", () => {
  const three = { ...beer, qty: 3, line_total: 525 };
  const split = repriceAll(splitDiscount([pasta, three], three, 1, 100), 0);
  const beers = split.filter((l) => l.item_id === "b");
  assert.deepEqual(beers.map((l) => [l.qty, l.unit_price, l.discount_pct ?? 0]), [[2, 175, 0], [1, 0, 100]]);
  assert.equal(totalsOf(split).total_amount, 900 + 350);
  const offered = beers.find((l) => l.discount_pct === 100);
  const back = repriceAll(splitDiscount(split, split.find((l) => l.line_key === offered.line_key), 1, 0), 0);
  assert.deepEqual(back.filter((l) => l.item_id === "b").map((l) => [l.qty, l.unit_price]), [[3, 175]]);
  const all = repriceAll(splitDiscount([three], three, 3, 10), 0);
  assert.deepEqual(all.map((l) => [l.qty, l.unit_price]), [[3, 157.5]]);
});

test("an order-only price stays the base for bill discounts and keeps its own line", () => {
  const custom = { item_id: "b", name: "Beer", qty: 1, unit_price: 120, line_total: 120, custom_price: 120, menu_price: 175 };
  const off = priceLine(custom, 50);
  assert.deepEqual([off.unit_price, off.list_price, off.line_key], [60, 120, "b|||$120"]);
  const back = repriceAll([off, beer], 0);
  assert.equal(totalsOf(back).total_amount, 120 + 175);
  assert.equal(back.length, 2);
});

test("changing a dish price on the bill: one unit or all, keeps dish and bill discounts, back to menu price clears it", () => {
  const two = priceLine({ ...pasta }, 0);
  const one = repriceAll(setLinePrice([two], two, 1, 400), 0);
  assert.deepEqual(one.map((l) => [l.qty, l.unit_price, l.custom_price, l.menu_price]), [[1, 450, undefined, undefined], [1, 400, 400, 450]]);
  const halfOff = priceLine({ ...pasta, discount_pct: 50 }, 0);
  const changed = repriceAll(setLinePrice([halfOff], halfOff, 2, 300), 10);
  assert.deepEqual([changed[0].unit_price, changed[0].list_price, changed[0].discount_pct], [135, 300, 50]);
  const custom = one[1];
  const reset = repriceAll(setLinePrice(one, custom, 1, 450), 0);
  assert.deepEqual(reset.map((l) => [l.qty, l.unit_price, l.custom_price]), [[2, 450, undefined]]);
});

test("a fixed amount off a dish comes off each unit and shows its own key", () => {
  const off = priceLine({ ...pasta, discount_amount: 50 }, 0);
  assert.deepEqual([off.unit_price, off.line_total, off.list_price, off.discount_amount, off.line_key], [400, 800, 450, 50, "p|||-50"]);
  const capped = priceLine({ ...beer, discount_amount: 999 }, 0);
  assert.deepEqual([capped.unit_price, capped.discount_amount], [0, 175]);
  const swapped = repriceAll(splitDiscount([pasta], pasta, 1, 10, 0), 0);
  assert.equal(totalsOf(repriceAll(splitDiscount(swapped, swapped[1], 1, 0, 30), 0)).total_amount, 450 + 420);
});

test("a fixed amount off the whole bill comes off the total, not the dish prices", () => {
  const three = { item_id: "c", name: "Coke", qty: 3, unit_price: 33.33, line_total: 99.99, line_key: "c||" };
  const fixed = (amount) => ({ bill_discount: { amount, on_total: true } });
  for (const amount of [100, 33.33, 0.01, 77.77, 1074.99]) {
    const items = repriceAll([pasta, beer, three], 0);
    assert.deepEqual(items.map((l) => l.unit_price), [450, 175, 33.33], String(amount));
    assert.ok(items.every((l) => l.list_price === undefined && !l.bill_adj));
    const t = totalsOf(items, fixed(amount));
    assert.equal(t.subtotal_amount, 1174.99);
    assert.equal(Math.round((1174.99 - t.total_amount) * 100), Math.round(amount * 100), String(amount));
  }
  assert.equal(totalsOf([beer], fixed(500)).total_amount, 0);
  assert.equal(totalsOf([beer], { bill_discount: { amount: 100 } }).total_amount, 175);
  assert.equal(billOff({ bill_discount: { amount: 100 } }), 100);
  assert.equal(billOff({ bill_discount: { pct: 10 } }), 0);
});

test("an old bill with the amount spread over its dishes is put back to menu prices", () => {
  const spread = [{ ...beer, unit_price: 150, list_price: 175, line_key: "b||~", bill_adj: true }];
  const items = repriceAll(spread, 0);
  assert.deepEqual([items[0].unit_price, items[0].list_price, items[0].bill_adj], [175, undefined, undefined]);
});

test("a fixed bill amount stacks on dish discounts", () => {
  const items = repriceAll([{ ...pasta, discount_pct: 10 }, beer], 0);
  assert.deepEqual(items.map((l) => l.unit_price), [405, 175]);
  assert.equal(totalsOf(items, { bill_discount: { amount: 85, on_total: true } }).total_amount, 810 + 175 - 85);
});
