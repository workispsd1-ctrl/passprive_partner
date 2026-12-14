import { registerHooks } from "node:module";
import { test } from "node:test";
import assert from "node:assert/strict";

const root = new URL("../../", import.meta.url);
registerHooks({
  resolve(spec, ctx, next) {
    return spec.startsWith("@/") ? next(new URL(`${spec.slice(2)}.js`, root).href, ctx) : next(spec, ctx);
  },
});
const { payBillPart, guestDue, splitState } = await import("./splitBill.js");

function fakeDb(row, requests = []) {
  const db = { row: structuredClone(row), requests: structuredClone(requests) };
  db.from = (table) => {
    const q = { filters: {}, patch: null };
    const chain = {
      select: () => chain,
      eq: (k, v) => ((q.filters[k] = v), chain),
      in: () => chain,
      order: () => chain,
      not: () => chain,
      limit: () => chain,
      update: (patch) => ((q.patch = patch), chain),
      maybeSingle: async () => {
        if (table === "pos_payment_requests") return { data: db.requests.find((r) => r.id === q.filters.id) || null, error: null };
        return { data: table === "offer_redemptions" ? null : structuredClone(db.row), error: null };
      },
      then: (resolve) => {
        if (table === "pos_payment_requests") {
          if (q.patch) {
            const r = db.requests.find((x) => x.id === q.filters.id);
            if (r && r.status === "pending") Object.assign(r, q.patch);
            return resolve({ data: [], error: null });
          }
          return resolve({ data: db.requests.filter((r) => r.status === "pending"), error: null });
        }
        if (q.patch && q.filters.updated_at === db.row.updated_at) {
          db.row = { ...db.row, ...structuredClone(q.patch), updated_at: `${db.row.updated_at}+` };
          return resolve({ data: [{ id: db.row.id }], error: null });
        }
        return resolve({ data: [], error: null });
      },
    };
    return chain;
  };
  return db;
}

const order = {
  id: "o1",
  total_amount: 6000,
  tip_amount: 0,
  payment_status: "PENDING",
  booking_status: "COMPLETED",
  updated_at: "t0",
  order_details: { guests: [{ id: "g1", name: "Romain" }, { id: "g2", name: "Brice" }] },
  order_items: [
    { item_id: "a", name: "Beef", qty: 1, unit_price: 5350, line_total: 5350, guest_id: "g1", line_key: "a|||@g1" },
    { item_id: "b", name: "Cola", qty: 1, unit_price: 650, line_total: 650, guest_id: "g2", line_key: "b|||@g2" },
  ],
};

test("one guest pays their share in cash then card; the other guest closes the bill", async () => {
  const db = fakeDb(order);
  const pay = (body) => payBillPart(db, "r1", "u1", { order_id: "o1", ...body });

  let r = await pay({ idempotency_key: "k1", method: "CASH", guest_id: "g1", amount: 3500 });
  assert.equal(r.body.ok, true, r.body.error);
  assert.equal(r.body.part.guest, "Romain");
  assert.equal(r.body.remaining, 2500);
  assert.equal(guestDue(splitState(db.row), "g1"), 185000);

  r = await pay({ idempotency_key: "k2", method: "CASH", guest_id: "g1", amount: 1900 });
  assert.equal(r.body.ok, false);

  r = await pay({ idempotency_key: "k3", method: "CARD", guest_id: "g1", paid_cents: 185000 });
  assert.equal(r.body.ok, true, r.body.error);
  assert.equal(r.body.part.amount, 1850);
  assert.deepEqual(r.body.part.credit_used, { g1: 3500 });
  assert.equal(r.body.remaining, 650);
  assert.equal(guestDue(splitState(db.row), "g1"), 0);

  r = await pay({ idempotency_key: "k4", method: "CASH", guest_id: "g2" });
  assert.equal(r.body.ok, true, r.body.error);
  assert.equal(r.body.closed, true);
  assert.deepEqual(db.row.order_details.payment.split.map((p) => [p.method, p.amount]), [["CASH", 3500], ["CARD", 1850], ["CASH", 650]]);
});

test("cash on a guest's POS bill takes part; the POS bill keeps the rest for the card", async () => {
  const req = { id: "q1", order_id: "o1", method: null, amount: 5350, tip: 0, items: [{ line_key: "a|||@g1", qty: 1, name: "Beef" }], status: "pending" };
  const db = fakeDb(order, [req]);
  const pay = (body) => payBillPart(db, "r1", "u1", { order_id: "o1", ...body }, "t1");

  let r = await pay({ idempotency_key: "c1", method: "CASH", request_id: "q1", amount: 3500, amount_received: 3500, paid_cents: 350000 });
  assert.equal(r.body.ok, true, r.body.error);
  assert.equal(r.body.part.guest_id, "g1");
  assert.equal(db.requests[0].amount, 1850);
  assert.equal(db.requests[0].status, "pending");

  r = await pay({ idempotency_key: "c2", method: "CARD", request_id: "q1", paid_cents: 185000 });
  assert.equal(r.body.ok, true, r.body.error);
  assert.equal(r.body.part.amount, 1850);
  assert.equal(r.body.remaining, 650);
});

test("a guest can't pay part while their bill waits on the POS", async () => {
  const req = { id: "q1", order_id: "o1", method: null, amount: 5350, tip: 0, items: [{ line_key: "a|||@g1", qty: 1, name: "Beef" }], status: "pending" };
  const db = fakeDb(order, [req]);
  const r = await payBillPart(db, "r1", "u1", { order_id: "o1", idempotency_key: "x", method: "CASH", guest_id: "g1", amount: 1000 });
  assert.equal(r.body.ok, false);
  assert.match(r.body.error, /waiting on the POS/);
});

const { setDiscount, guestDiscount } = await import("./billDiscount.js");

test("a guest gets their own discount after another guest paid part", async () => {
  const db = fakeDb(order);
  let r = await payBillPart(db, "r1", "u1", { order_id: "o1", idempotency_key: "k1", method: "CASH", guest_id: "g1", amount: 3500 });
  assert.equal(r.body.ok, true, r.body.error);

  r = await setDiscount(db, "r1", "u1", { order_id: "o1", scope: "guest", guest_id: "g2", amount: 150, reason: "Regular" });
  assert.equal(r.status, 200, r.body.error);
  assert.equal(r.body.total_amount, 5850);
  assert.equal(guestDue(splitState(db.row), "g2"), 50000);

  r = await setDiscount(db, "r1", "u1", { order_id: "o1", scope: "guest", guest_id: "g1", pct: 50, reason: "Too much" });
  assert.equal(r.status, 409);

  r = await setDiscount(db, "r1", "u1", { order_id: "o1", scope: "bill", pct: 10, reason: "Nope" });
  assert.equal(r.status, 409);

  r = await payBillPart(db, "r1", "u1", { order_id: "o1", idempotency_key: "k2", method: "CASH", guest_id: "g2" });
  assert.equal(r.body.part.amount, 500);
  r = await payBillPart(db, "r1", "u1", { order_id: "o1", idempotency_key: "k3", method: "CASH", guest_id: "g1" });
  assert.equal(r.body.part.amount, 1850);
  assert.equal(r.body.closed, true);
});

test("a guest amount discount lands exactly, splitting one unit if needed", () => {
  const items = [
    { name: "A", qty: 3, unit_price: 100, guest_id: "g" },
    { name: "B", qty: 1, unit_price: 50, guest_id: "g" },
    { name: "C", qty: 1, unit_price: 80, guest_id: "h" },
  ];
  const out = guestDiscount(items, "g", 0, 101);
  const off = out.filter((l) => l.guest_id === "g").reduce((n, l) => n + Math.round(l.discount_amount * 100) * l.qty, 0);
  assert.equal(off, 10100);
  assert.equal(out.find((l) => l.name === "C").discount_amount, undefined);
  assert.equal(out.filter((l) => l.guest_id === "g").reduce((n, l) => n + l.qty, 0), 4);
});

const { addDeposit, removeDeposit } = await import("./splitBill.js");
const { tableSale } = await import("./tillStats.js");

test("a deposit comes off one guest, then off the whole bill, and is not counted again as today's sale", async () => {
  const db = fakeDb(order);
  let r = await addDeposit(db, "r1", "u1", { order_id: "o1", idempotency_key: "d1", amount: 1000, guest_id: "g1", deposit_method: "BANK", note: "Booking" });
  assert.equal(r.body.ok, true, r.body.error);
  assert.equal(r.body.remaining, 5000);
  assert.equal(guestDue(splitState(db.row), "g1"), 435000);

  r = await addDeposit(db, "r1", "u1", { order_id: "o1", idempotency_key: "d2", amount: 9000, guest_id: "g2", deposit_method: "CASH" });
  assert.equal(r.body.ok, false);

  r = await payBillPart(db, "r1", "u1", { order_id: "o1", idempotency_key: "k1", method: "CASH", guest_id: "g1" });
  assert.equal(r.body.part.amount, 4350);

  r = await removeDeposit(db, "r1", "u1", { order_id: "o1", deposit_id: "deposit-manual:d1" });
  assert.equal(r.body.ok, false);

  r = await payBillPart(db, "r1", "u1", { order_id: "o1", idempotency_key: "k2", method: "CARD", guest_id: "g2" });
  assert.equal(r.body.closed, true);
  const sale = tableSale(db.row);
  assert.equal(sale.amount, 500000);
  assert.deepEqual(sale.tenders.map((t) => [t.method, t.cents]), [["CASH", 435000], ["CARD", 65000]]);
});

test("a whole-bill deposit is taken off the last guest to pay", async () => {
  const db = fakeDb(order);
  let r = await addDeposit(db, "r1", "u1", { order_id: "o1", idempotency_key: "d1", amount: 500, deposit_method: "CASH" });
  assert.equal(r.body.ok, true, r.body.error);
  r = await payBillPart(db, "r1", "u1", { order_id: "o1", idempotency_key: "k1", method: "CASH", guest_id: "g1" });
  assert.equal(r.body.part.amount, 5350);
  r = await payBillPart(db, "r1", "u1", { order_id: "o1", idempotency_key: "k2", method: "CASH", guest_id: "g2" });
  assert.equal(r.body.part.amount, 150);
  assert.equal(r.body.closed, true);
});

test("a whole-bill deposit can be removed before anything is paid", async () => {
  const db = fakeDb(order);
  await addDeposit(db, "r1", "u1", { order_id: "o1", idempotency_key: "d1", amount: 500 });
  assert.equal(db.row.order_details.payments[0].deposit_method, null);
  const r = await removeDeposit(db, "r1", "u1", { order_id: "o1", deposit_id: "deposit-manual:d1" });
  assert.equal(r.body.ok, true, r.body.error);
  assert.equal(r.body.remaining, 6000);
});
