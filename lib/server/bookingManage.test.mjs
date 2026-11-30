import { registerHooks } from "node:module";
import { test } from "node:test";
import assert from "node:assert/strict";

const root = new URL("../../", import.meta.url);
registerHooks({
  resolve(spec, ctx, next) {
    return spec.startsWith("@/") ? next(new URL(`${spec.slice(2)}.js`, root).href, ctx) : next(spec, ctx);
  },
});
const { bookingTableNo, coverPatch, findClash } = await import("./bookingManage.js");

test("table number comes from the column first, then the old note", () => {
  assert.equal(bookingTableNo({ table_no: 4, notes_internal: "[table_no:2]" }), 4);
  assert.equal(bookingTableNo({ table_no: null, notes_internal: "VIP [table_no:2]" }), 2);
  assert.equal(bookingTableNo({}), null);
});

test("a table clashes only with an active booking on the same day that overlaps in time", () => {
  const me = { id: "a", booking_date: "2026-11-22", booking_time: "19:00", duration_minutes: 90 };
  const others = [
    { id: "b", booking_date: "2026-11-22", booking_time: "20:00", status: "confirmed", table_no: 4, customer_name: "Raj" },
    { id: "c", booking_date: "2026-11-22", booking_time: "20:00", status: "cancelled", table_no: 5 },
    { id: "d", booking_date: "2026-11-22", booking_time: "21:00", status: "confirmed", table_no: 6 },
    { id: "e", booking_date: "2026-11-23", booking_time: "19:00", status: "confirmed", table_no: 7 },
  ];
  assert.equal(findClash(me, others, 4)?.customer_name, "Raj");
  assert.equal(findClash(me, others, 5), null);
  assert.equal(findClash(me, others, 6), null);
  assert.equal(findClash(me, others, 7), null);
});

test("cover charge: paid needs a method; unpaid keeps the amount but records no payment", () => {
  assert.deepEqual(coverPatch({ amount: 500, paid: true, method: "cash", reference: " R1 " }).patch, {
    cover_charge_amount: 500,
    payment_status: "paid",
    payment_amount: 500,
    payment_method: "CASH",
    payment_reference: "R1",
  });
  assert.equal(coverPatch({ amount: 500, paid: false }).patch.payment_amount, 0);
  assert.equal(coverPatch({ amount: 500, paid: false }).patch.cover_charge_amount, 500);
  assert.match(coverPatch({ amount: 500, paid: true }).error, /how the cover charge was paid/);
  assert.match(coverPatch({ amount: -1 }).error, /between 0/);
});

test("only a paid deposit on a manual booking, never used twice, goes onto the table bill", async () => {
  const { depositPart } = await import("./bookingManage.js");
  const row = { id: "b1", source: "phone", payment_status: "paid", payment_amount: 1000, payment_method: "juice", payment_reference: "J12" };
  const part = depositPart(row, "u1");
  assert.deepEqual([part.method, part.amount, part.deposit_method, part.reference, part.id], ["DEPOSIT", 1000, "JUICE", "J12", "deposit:b1"]);
  assert.equal(depositPart({ ...row, seated_order_id: "o1" }, "u1"), null);
  assert.equal(depositPart({ ...row, source: "app" }, "u1"), null);
  assert.equal(depositPart({ ...row, payment_status: "pending" }, "u1"), null);
});

test("staff can change a phone booking's details but not a closed or app booking", async () => {
  const { detailsPatch } = await import("./bookingManage.js");
  const now = Date.parse("2026-11-30T08:00:00Z");
  const row = { status: "confirmed", booking_date: "2026-12-01", booking_time: "19:30", seated_order_id: null };
  const ok = detailsPatch(row, { customer_name: " Ann ", party_size: 6, booking_date: "2026-12-02", booking_time: "20:00", special_request: "Window seat" }, { manual: true, now });
  assert.deepEqual(ok.patch, { customer_name: "Ann", party_size: 6, booking_date: "2026-12-02", booking_time: "20:00", special_request: "Window seat" });
  assert.equal(detailsPatch(row, { booking_time: "20:15" }, { manual: true, now }).patch.booking_date, "2026-12-01");
  assert.equal(detailsPatch(row, { booking_date: "2026-11-29" }, { manual: true, now }).status, 400);
  assert.equal(detailsPatch(row, { party_size: 0 }, { manual: true, now }).status, 400);
  assert.equal(detailsPatch(row, { customer_name: "  " }, { manual: true, now }).status, 400);
  assert.equal(detailsPatch({ ...row, status: "cancelled" }, { party_size: 2 }, { manual: true, now }).status, 409);
  assert.equal(detailsPatch({ ...row, seated_order_id: "x" }, { party_size: 2 }, { manual: true, now }).status, 409);
  assert.equal(detailsPatch(row, { party_size: 2 }, { manual: false, now }).status, 403);
  const old = { status: "confirmed", booking_date: "2026-11-30", booking_time: "10:00" };
  assert.equal(detailsPatch(old, { special_request: "late" }, { manual: true, now: Date.parse("2026-11-30T08:00:00Z") }).error, undefined);
});

test("block choices: none, whole day or valid hours only", async () => {
  const { blockInput, blockLabel } = await import("./bookingBlocks.js");
  assert.deepEqual(blockInput(null), { block: null });
  assert.deepEqual(blockInput({ mode: "none" }), { block: null });
  assert.deepEqual(blockInput({ mode: "day" }), { block: { start_time: null, end_time: null } });
  assert.deepEqual(blockInput({ mode: "hours", from: "18:00", to: "23:00" }), { block: { start_time: "18:00", end_time: "23:00" } });
  assert.ok(blockInput({ mode: "hours", from: "23:00", to: "18:00" }).error);
  assert.ok(blockInput({ mode: "hours", from: "7pm", to: "23:00" }).error);
  assert.equal(blockLabel({ all_day: true }), "the whole day");
  assert.equal(blockLabel({ all_day: false, start_time: "18:00:00", end_time: "23:00:00" }), "18:00–23:00");
});
