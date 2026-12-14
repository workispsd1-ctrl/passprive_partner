import { test } from "node:test";
import assert from "node:assert/strict";
import { tableSale, tillStats, vatSplit } from "./tillStats.js";

test("VAT: inclusive 15% carved out, legacy stored VAT kept", () => {
  assert.deepEqual(vatSplit(115000, 0), { tax: 15000, included: true });
  assert.deepEqual(vatSplit(49000, 0), { tax: 6391, included: true });
  assert.deepEqual(vatSplit(115000, 15000), { tax: 15000, included: false });
});

test("stats: tips separate from sales, items excl VAT", () => {
  const paid = (total, tip, items, tax = 0, method = "CARD") =>
    tableSale({
      total_amount: total,
      tax_amount: tax,
      tip_amount: tip,
      source: "cashier",
      order_items: items,
      order_details: { payment: { method, at: "2026-11-18T10:00:00Z", ...(tip ? { tip, tip_method: method } : {}) } },
    });
  const s = tillStats([
    paid(1150, 100, [{ item_id: "p", name: "Pasta", qty: 2, line_total: 1150 }]),
    paid(690, 0, [{ item_id: "p", name: "Pasta", qty: 1, line_total: 690 }], 0, "CASH"),
    paid(115, 0, [{ item_id: "c", name: "Cola", qty: 1, line_total: 100 }], 15, "CASH"),
  ]);
  assert.equal(s.journal.total, 1955);
  assert.equal(s.journal.vat, 150 + 90 + 15);
  assert.equal(s.journal.excl_vat, 1955 - 255);
  assert.equal(s.journal.tips, 100);
  assert.equal(s.journal.tipped_bills, 1);
  assert.equal(s.journal.collected, 2055);
  assert.deepEqual(s.tip_methods, [{ key: "CARD", amount: 100, share: 100 }]);
  const pasta = s.top_items.find((i) => i.name === "Pasta");
  assert.equal(pasta.amount, 1840);
  assert.equal(pasta.excl_vat, 1000 + 600);
  assert.equal(s.top_items.find((i) => i.name === "Cola").excl_vat, 100);
});

test("items: every item with category and share, unsold menu items listed, report builds", async () => {
  const { statsMenu, statsReport, previousPeriod, compareTotals } = await import("./tillStats.js");
  const menu = statsMenu({
    sections: [
      { name: "Mains", items: [{ id: "p", name: "Pasta" }, { id: "s", name: "Steak" }, { id: "x", name: "Gone", is_available: false }] },
      { name: "Drinks", group: "Bar", items: [{ id: "c", name: "Cola" }] },
    ],
  });
  const sale = tableSale({
    total_amount: 980,
    source: "cashier",
    order_items: [
      { item_id: "p", name: "Pasta", qty: 2, line_total: 780 },
      { item_id: "c", name: "Cola", qty: 2, line_total: 200 },
    ],
    order_details: { payment: { method: "CASH", at: "2026-11-18T10:00:00Z" } },
  });
  const s = tillStats([sale], [], menu);
  assert.deepEqual(s.items.map((i) => [i.name, i.category, i.kind, i.share]), [["Pasta", "Mains", "Kitchen", 79.6], ["Cola", "Drinks", "Bar", 20.4]]);
  assert.deepEqual(s.categories.map((c) => [c.name, c.qty, c.amount]), [["Mains", 2, 780], ["Drinks", 2, 200]]);
  assert.deepEqual(s.not_sold.map((i) => i.name), ["Steak"]);
  assert.deepEqual(previousPeriod("2026-11-15", "2026-11-21"), { from: "2026-11-08", to: "2026-11-14", days: 7 });
  assert.equal(compareTotals(s.journal, { total: 490 }).change_pct, 100);
  const report = statsReport({ ...s, compare: null }, { period: "2026-11-18", withItems: true });
  assert.equal(report.sections.find((x) => x.title === "BEST SELLERS").rows[0].label, "1. 2 x Pasta");
  assert.ok(report.sections.some((x) => x.title === "MAINS"));
  assert.deepEqual(
    report.sections[0].rows.map((r) => [r.label, r.value]),
    [["Items sold", "4"], ["Bills", "1"], ["Total paid on bills", "980.00"], ["- Tips", "0.00"], ["- VAT 15%", "127.83"], ["= Amount excl. tips & VAT", "852.17"]],
  );
  const bills = statsReport({ ...s, compare: null }, { period: "2026-11-18", sales: [sale] });
  const every = bills.sections.find((x) => x.title === "EVERY BILL (1)");
  assert.equal(every.rows[0].label, "14:00 Dine-in Cash");
  assert.equal(every.rows[0].value, "980.00");
});

test("discounts given are totalled from list prices", () => {
  const sale = { at: "2026-11-22T10:00:00Z", amount: 108000, tax: 0, guests: 2, method: "CASH", channel: "dine_in", items: [
    { item_id: "p", name: "Pasta", qty: 2, unit_price: 405, list_price: 450, line_total: 810 },
    { item_id: "b", name: "Beer", qty: 1, unit_price: 270, line_total: 270 },
  ] };
  const j = tillStats([sale, { ...sale, items: [] }]).journal;
  assert.deepEqual([j.discounts, j.discounted_bills, j.before_discounts], [90, 1, 2160 + 90]);
});

test("a deposit already counted with the booking is not counted again on the table bill", () => {
  const row = {
    total_amount: 1500,
    tax_amount: 0,
    payment_status: "PAID",
    source: "cashier",
    order_items: [],
    order_details: {
      payments: [{ method: "DEPOSIT", amount: 1000 }, { method: "CASH", amount: 500 }],
      payment: { method: "SPLIT", split: [{ method: "DEPOSIT", amount: 1000 }, { method: "CASH", amount: 500 }] },
    },
  };
  const sale = tableSale(row);
  assert.equal(sale.amount, 50000);
  assert.deepEqual(sale.split, [{ method: "CASH", amount: 500 }]);
});

test("a deposit taken at the till for money paid on an earlier day is not counted today", () => {
  const row = {
    total_amount: 1500,
    tax_amount: 0,
    payment_status: "PAID",
    source: "cashier",
    order_items: [],
    order_details: {
      payments: [{ method: "DEPOSIT", manual: true, deposit_method: "CASH", amount: 1000 }, { method: "CARD", amount: 500 }],
      payment: { method: "SPLIT", split: [{ method: "DEPOSIT", amount: 1000, manual: true }, { method: "CARD", amount: 500 }] },
    },
  };
  const sale = tableSale(row);
  assert.equal(sale.amount, 50000);
  assert.equal(sale.deposit, 100000);
  assert.deepEqual(sale.tenders.map((t) => [t.method, t.cents]), [["CARD", 50000]]);
  assert.deepEqual(sale.split, [{ method: "CARD", amount: 500 }]);
});

test("a bill closed fully on a deposit adds nothing to today", () => {
  const row = {
    total_amount: 1000,
    tax_amount: 0,
    payment_status: "PAID",
    source: "cashier",
    order_items: [],
    order_details: {
      payments: [{ method: "DEPOSIT", manual: true, amount: 1200 }],
      payment: { method: "DEPOSIT", amount_due: 1000, split: [{ method: "DEPOSIT", amount: 1200, manual: true }] },
    },
  };
  const sale = tableSale(row);
  assert.equal(sale.amount, 0);
  assert.equal(sale.tax, 0);
  assert.deepEqual(sale.tenders, []);
});

test("a fixed discount on the total counts as a discount, and dishes keep their price", () => {
  const row = {
    total_amount: 900,
    tax_amount: 0,
    payment_status: "PAID",
    source: "cashier",
    order_items: [{ name: "Beef", qty: 1, unit_price: 600 }, { name: "Cola", qty: 1, unit_price: 400 }],
    updated_at: "2026-12-14T10:00:00Z",
    order_details: { bill_discount: { amount: 100, on_total: true }, payment: { method: "CASH", at: "2026-12-14T10:00:00Z" } },
  };
  const sale = tableSale(row);
  assert.equal(sale.amount, 90000);
  assert.equal(sale.totalOff, 10000);
  const stats = tillStats([sale]);
  assert.equal(stats.journal.discounts, 100);
  assert.equal(stats.journal.before_discounts, 1000);
});
