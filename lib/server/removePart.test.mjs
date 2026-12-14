import { registerHooks } from "node:module";
import { test } from "node:test";
import assert from "node:assert/strict";

const root = new URL("../../", import.meta.url);
registerHooks({
  resolve(spec, ctx, next) {
    return spec.startsWith("@/") ? next(new URL(`${spec.slice(2)}.js`, root).href, ctx) : next(spec, ctx);
  },
});
const { payBillPart, removePart } = await import("./splitBill.js");

function fakeDb(row) {
  const db = { row: structuredClone(row) };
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
      maybeSingle: async () => ({ data: table === "restaurant_table_bookings" ? structuredClone(db.row) : null, error: null }),
      then: (resolve) => {
        if (table === "restaurant_table_bookings" && q.patch && q.filters.updated_at === db.row.updated_at) {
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
  total_amount: 1000,
  tip_amount: 0,
  payment_status: "PENDING",
  booking_status: "COMPLETED",
  updated_at: "t0",
  order_details: { guests: [{ id: "g1", name: "Romain" }, { id: "g2", name: "Brice" }] },
  order_items: [
    { item_id: "a", name: "Beef", qty: 1, unit_price: 600, line_total: 600, guest_id: "g1", line_key: "a|||@g1" },
    { item_id: "b", name: "Cola", qty: 1, unit_price: 400, line_total: 400, guest_id: "g2", line_key: "b|||@g2" },
  ],
};
const amountOrder = { ...order, order_details: {}, order_items: order.order_items.map((it) => ({ ...it, guest_id: null, line_key: it.item_id })) };

test("a cash part taken by mistake is removed and its amount goes back on the bill", async () => {
  const db = fakeDb(amountOrder);
  let r = await payBillPart(db, "r1", "u1", { order_id: "o1", idempotency_key: "k1", method: "CASH", amount: 300 });
  assert.equal(r.body.remaining, 700);
  r = await payBillPart(db, "r1", "u1", { order_id: "o1", idempotency_key: "k2", method: "JUICE", amount: 200, tip_amount: 20 });
  assert.equal(r.body.remaining, 500);

  r = await removePart(db, "r1", "u1", { order_id: "o1", part_id: "k1" });
  assert.equal(r.body.ok, false);

  r = await removePart(db, "r1", "u1", { order_id: "o1", part_id: "k1", reason: "Wrong amount" });
  assert.equal(r.body.ok, true, r.body.error);
  assert.equal(r.body.remaining, 800);
  assert.deepEqual(db.row.order_details.payments.map((p) => [p.no, p.id]), [[1, "k2"]]);
  assert.equal(db.row.order_details.removed_payments[0].removed_reason, "Wrong amount");
  assert.equal(db.row.tip_amount, 20);

  r = await removePart(db, "r1", "u1", { order_id: "o1", part_id: "k2", reason: "Entered by mistake" });
  assert.equal(r.body.remaining, 1000);
  assert.equal(db.row.tip_amount, 0);
  assert.equal(db.row.order_details.payments.length, 0);

  r = await payBillPart(db, "r1", "u1", { order_id: "o1", idempotency_key: "k3", method: "CASH", amount: 1000 });
  assert.equal(r.body.closed, true);
});

test("payments taken on the card terminal are refused", async () => {
  const db = fakeDb(amountOrder);
  await payBillPart(db, "r1", "u1", { order_id: "o1", idempotency_key: "k1", method: "CARD", amount: 300 });
  await payBillPart(db, "r1", "u1", { order_id: "o1", idempotency_key: "k2", method: "CARD", external: true, amount: 300 });
  let r = await removePart(db, "r1", "u1", { order_id: "o1", part_id: "k1", reason: "Wrong amount" });
  assert.equal(r.body.ok, false);
  assert.match(r.body.error, /terminal/);
  r = await removePart(db, "r1", "u1", { order_id: "o1", part_id: "k2", reason: "Wrong amount" });
  assert.equal(r.body.ok, true, r.body.error);
});

test("removing a guest's items payment reopens their items; used credit blocks removal", async () => {
  const db = fakeDb(order);
  const pay = (body) => payBillPart(db, "r1", "u1", { order_id: "o1", ...body });
  await pay({ idempotency_key: "k2", method: "CASH", guest_id: "g1", amount: 200 });
  await pay({ idempotency_key: "k3", method: "JUICE", guest_id: "g1" });
  let used = await removePart(db, "r1", "u1", { order_id: "o1", part_id: "k2", reason: "Wrong amount" });
  assert.equal(used.body.ok, false);
  assert.match(used.body.error, /already used/);

  const open = fakeDb(order);
  const p2 = (body) => payBillPart(open, "r1", "u1", { order_id: "o1", ...body });
  await p2({ idempotency_key: "k1", method: "CASH", guest_id: "g2" });
  await p2({ idempotency_key: "k2", method: "CASH", guest_id: "g1", amount: 200 });
  let r = await removePart(open, "r1", "u1", { order_id: "o1", part_id: "k1", reason: "Wrong payment method" });
  assert.equal(r.body.ok, true, r.body.error);
  assert.equal(r.body.remaining, 800);
  r = await p2({ idempotency_key: "k4", method: "JUICE", guest_id: "g2" });
  assert.equal(r.body.ok, true, r.body.error);
  assert.equal(r.body.remaining, 400);
});

test("a closed bill can't lose a part", async () => {
  const db = fakeDb(amountOrder);
  await payBillPart(db, "r1", "u1", { order_id: "o1", idempotency_key: "k1", method: "CASH", amount: 1000 });
  const r = await removePart(db, "r1", "u1", { order_id: "o1", part_id: "k1", reason: "Wrong amount" });
  assert.equal(r.body.ok, false);
});

test("a fixed discount on the total comes off the last items paid; dish prices stay", async () => {
  const db = fakeDb({ ...order, total_amount: 900, order_details: { ...order.order_details, bill_discount: { amount: 100, on_total: true } } });
  let r = await payBillPart(db, "r1", "u1", { order_id: "o1", idempotency_key: "k1", method: "CASH", guest_id: "g2" });
  assert.equal(r.body.ok, true, r.body.error);
  assert.equal(r.body.part.amount, 400);
  r = await payBillPart(db, "r1", "u1", { order_id: "o1", idempotency_key: "k2", method: "CASH", guest_id: "g1" });
  assert.equal(r.body.ok, true, r.body.error);
  assert.equal(r.body.part.amount, 500);
  assert.equal(r.body.closed, true);
  assert.deepEqual(db.row.order_items.map((l) => l.unit_price), [600, 400]);
});
