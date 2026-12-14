import { areaTableNos, staffVenue } from "@/lib/server/tillArea";
import { NextResponse } from "next/server";
import { tableColor } from "@/lib/restaurant-partner/tableColors";
import { setDiscount } from "@/lib/server/billDiscount";
import { addDeposit, closeOnDeposit, removeDeposit, removePart } from "@/lib/server/splitBill";
import { cancelPaidBill, correctMethod, printCorrected, reopenPaidBill } from "@/lib/server/billCorrection";
import { cancelBillItems, setBillItemQty, setCovers, setGuestName, voidTable, cancelGuest } from "@/lib/server/billItems";
import { addGuest, renameGuest, setItemGuest } from "@/lib/server/billGuests";
import { settleTableBill } from "@/lib/server/settleBill";
import { resolveCashierRestaurant } from "../_shared";
import { bookingStatusChangeError, isBillClosed, isBillPaid, quickPaymentRecord } from "@/lib/server/tableBill";
import { isQrPending, queueBillPrint, queueFinalPrint, queuePartPrint, queueShareBillPrint } from "@/lib/server/printJobs";
import { payBillPart } from "@/lib/server/splitBill";
import { changeTable } from "@/lib/server/changeTable";
import { cancelPayRequest, createPayBills, createPayRequest, orderPayRequests } from "@/lib/server/payRequests";

const TILL_METHODS = ["CASH", "AVOIR", "ACCOUNT"];
const EXTERNAL_METHODS = ["CARD", "MAUCAS", "BANK"];
const tillAllowed = (body, method) => TILL_METHODS.includes(method) || (body?.external === true && EXTERNAL_METHODS.includes(method));

async function onPaymentStage(admin, restaurantId, orderId) {
  const { data, error } = await admin
    .from("restaurant_table_bookings")
    .select("booking_status, payments:order_details->payments")
    .eq("id", orderId)
    .eq("restaurant_id", restaurantId)
    .maybeSingle();
  if (error) throw error;
  if (!data) return true;
  return ["SERVED", "COMPLETED"].includes(String(data.booking_status || "").toUpperCase()) || (Array.isArray(data.payments) && data.payments.length > 0);
}

const isClosed = isBillClosed;

async function releaseFinished(ctx, tables, orders) {
  const active = new Set((orders || []).filter((o) => !isClosed(o)).map((o) => Number(o.table_no)));
  const byId = new Map((tables || []).map((t) => [String(t.id), t]));
  const finished = (tables || []).filter((t) => {
    if (!t.attached_to || !t.attached_auto_release) return false;
    const host = byId.get(String(t.attached_to));
    return !active.has(Number(t.table_no)) && !(host && active.has(Number(host.table_no)));
  });
  if (!finished.length) return tables;
  const ids = finished.map((t) => t.id);
  const { error } = await ctx.admin
    .from("restaurant_table_layouts")
    .update({ attached_to: null, attached_auto_release: false })
    .eq("restaurant_id", ctx.restaurantId)
    .in("id", ids);
  if (error) return tables;
  return tables.map((t) => (ids.includes(t.id) ? { ...t, attached_to: null, attached_auto_release: false } : t));
}

function clearAttachment(ctx, tableNo) {
  return ctx.admin
    .from("restaurant_table_layouts")
    .update({ attached_to: null, attached_auto_release: false })
    .eq("restaurant_id", ctx.restaurantId)
    .eq("table_no", tableNo);
}

export async function GET(request) {
  try {
    const token = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "") || "";
    if (!token) return NextResponse.json({ ok: false, error: "Missing auth token" }, { status: 401 });

    const ctx = await resolveCashierRestaurant(token);
    if (ctx.error) return NextResponse.json({ ok: false, error: ctx.error }, { status: ctx.status });

    const loadLayout = (columns) =>
      ctx.admin
        .from("restaurant_table_layouts")
        .select(columns)
        .eq("restaurant_id", ctx.restaurantId)
        .order("table_no", { ascending: true });

    const [firstLayoutRes, areasRes, ordersRes] = await Promise.all([
      loadLayout("id, table_no, label, shape, capacity, pos_x, pos_y, area_id, attached_to, attached_auto_release, rotation, color"),
      ctx.admin
        .from("restaurant_table_areas")
        .select("id, name, kind, sort_order, created_at, floor_objects, table_scale")
        .eq("restaurant_id", ctx.restaurantId)
        .order("sort_order", { ascending: true }),
      ctx.admin
        .from("restaurant_table_bookings")
        .select("id, table_no, customer_name, customer_phone, order_items, order_details, notes, total_amount, booking_status, payment_status, created_at, updated_at, source")
        .eq("restaurant_id", ctx.restaurantId)
        .order("created_at", { ascending: false }),
    ]);

    let layoutRes = firstLayoutRes;
    if (layoutRes.error?.code === "42703") layoutRes = await loadLayout("id, table_no, label, shape, capacity, pos_x, pos_y, area_id, attached_to, attached_auto_release, rotation");
    if (layoutRes.error?.code === "42703") layoutRes = await loadLayout("id, table_no, label, shape, capacity, pos_x, pos_y, area_id, attached_to, attached_auto_release");
    if (layoutRes.error?.code === "42703") layoutRes = await loadLayout("id, table_no, label, shape, capacity, pos_x, pos_y, area_id");
    if (layoutRes.error?.code === "42703") layoutRes = await loadLayout("id, table_no, label, shape, capacity, pos_x, pos_y");
    if (layoutRes.error) return NextResponse.json({ ok: false, error: layoutRes.error.message }, { status: 400 });
    if (ordersRes.error) return NextResponse.json({ ok: false, error: ordersRes.error.message }, { status: 400 });
    const venue = await staffVenue(ctx.admin, ctx);
    const scoped = venue ? await areaTableNos(ctx.admin, ctx.restaurantId, venue.area.id) : null;
    const inVenue = (no) => !scoped || scoped.has(Number(no));
    const liveOrders = (ordersRes.data || []).filter((o) => !isQrPending(o) && inVenue(o.table_no));
    const tables = await releaseFinished(ctx, layoutRes.data || [], liveOrders);

    return NextResponse.json({
      ok: true,
      restaurant_id: ctx.restaurantId,
      tables: tables.filter((t) => inVenue(t.table_no)),
      areas: (areasRes.error ? [] : areasRes.data || []).filter((a) => !venue || venue.ids.has(a.id)),
      orders: liveOrders,
    });
  } catch (error) {
    return NextResponse.json({ ok: false, error: error?.message || "Unknown error" }, { status: 500 });
  }
}

export async function PATCH(request) {
  try {
    const token = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "") || "";
    if (!token) return NextResponse.json({ ok: false, error: "Missing auth token" }, { status: 401 });

    const ctx = await resolveCashierRestaurant(token);
    if (ctx.error) return NextResponse.json({ ok: false, error: ctx.error }, { status: ctx.status });

    const body = await request.json();
    const tables = Array.isArray(body?.tables) ? body.tables : [];

    if (tables.length > 200) return NextResponse.json({ ok: false, error: "Too many tables." }, { status: 400 });

    const { data: ownRows, error: ownErr } = await ctx.admin
      .from("restaurant_table_layouts")
      .select("id")
      .eq("restaurant_id", ctx.restaurantId);
    if (ownErr) return NextResponse.json({ ok: false, error: "Failed to load tables." }, { status: 500 });
    const ownIds = new Set((ownRows || []).map((r) => String(r.id)));
    if (tables.some((t) => t?.id && !ownIds.has(String(t.id)))) {
      return NextResponse.json({ ok: false, error: "One of these tables doesn't belong to your restaurant." }, { status: 403 });
    }

    const rows = tables.map((t, idx) => ({
      ...(t?.id ? { id: String(t.id) } : {}),
      restaurant_id: ctx.restaurantId,
      table_no: Number(t.table_no || idx + 1),
      label: String(t.label || `T${idx + 1}`),
      shape: String(t.shape || "square"),
      capacity: Number(t.capacity || 4),
      pos_x: Number(t.pos_x || 10),
      pos_y: Number(t.pos_y || 10),
    }));

    const existing = rows.filter((r) => r.id);
    const added = rows.filter((r) => !r.id);
    if (existing.length) {
      const { error } = await ctx.admin.from("restaurant_table_layouts").upsert(existing, { onConflict: "id" });
      if (error) {
        console.error("[cashier-table-layout]", error);
        return NextResponse.json({ ok: false, error: "Could not save tables. Check table numbers are unique." }, { status: 400 });
      }
    }
    if (added.length) {
      const { error } = await ctx.admin.from("restaurant_table_layouts").insert(added);
      if (error) {
        console.error("[cashier-table-layout]", error);
        return NextResponse.json({ ok: false, error: "Could not save tables. Check table numbers are unique." }, { status: 400 });
      }
    }

    return NextResponse.json({ ok: true });
  } catch (error) {
    return NextResponse.json({ ok: false, error: error?.message || "Unknown error" }, { status: 500 });
  }
}

export async function POST(request) {
  try {
    const token = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "") || "";
    if (!token) return NextResponse.json({ ok: false, error: "Missing auth token" }, { status: 401 });

    const ctx = await resolveCashierRestaurant(token);
    if (ctx.error) return NextResponse.json({ ok: false, error: ctx.error }, { status: ctx.status });

    const body = await request.json();
    const action = String(body?.action || "").trim().toLowerCase();

    const money = ["pay_part", "request_pos_payment", "split_to_pos", "cancel_pos_payment", "settle", "close_on_deposit", "close_offered", "add_deposit", "remove_deposit", "remove_part", "correct_method", "reopen_paid", "cancel_paid"].includes(action) ||
      (action === "update_order_state" && ["PAID", "COMPLETED"].includes(String(body?.payment_status || "").toUpperCase()));
    if (ctx.isWaiter && money) {
      return NextResponse.json({ ok: false, error: "Payments are taken by the cashier." }, { status: 403 });
    }

    const venue = await staffVenue(ctx.admin, ctx);
    if (venue) {
      const scoped = await areaTableNos(ctx.admin, ctx.restaurantId, venue.area.id);
      const orderId = String(body?.order_id || "").trim();
      const { data: own } = orderId ? await ctx.admin.from("restaurant_table_bookings").select("table_no").eq("id", orderId).eq("restaurant_id", ctx.restaurantId).maybeSingle() : { data: null };
      const tableNos = [own?.table_no, body?.table_no, body?.to_table].filter((n) => n != null && n !== "");
      if (tableNos.some((n) => !scoped.has(Number(n)))) {
        return NextResponse.json({ ok: false, error: "This table belongs to another area." }, { status: 403 });
      }
    }

    const paysNow = ["pay_part", "request_pos_payment", "split_to_pos"].includes(action) || (action === "update_order_state" && String(body?.payment_status || "").toUpperCase() === "PAID" && !body?.booking_status);
    if (paysNow && !(await onPaymentStage(ctx.admin, ctx.restaurantId, String(body?.order_id || "")))) {
      return NextResponse.json({ ok: false, error: "Move this table to On payment first." }, { status: 409 });
    }

    if (action === "set_table_color") {
      if (ctx.isWaiter) return NextResponse.json({ ok: false, error: "Only the cashier can change table colours." }, { status: 403 });
      const raw = body?.color == null || body?.color === "" ? null : String(body.color).toUpperCase();
      const color = tableColor(raw);
      if (raw && !color) return NextResponse.json({ ok: false, error: "Pick one of the table colours." }, { status: 400 });
      const { data, error } = await ctx.admin
        .from("restaurant_table_layouts")
        .update({ color, updated_at: new Date().toISOString() })
        .eq("id", String(body?.table_id || ""))
        .eq("restaurant_id", ctx.restaurantId)
        .select("id, color");
      if (error) return NextResponse.json({ ok: false, error: error.code === "42703" ? "Table colours are not set up yet." : error.message }, { status: 400 });
      if (!data?.length) return NextResponse.json({ ok: false, error: "Table not found." }, { status: 404 });
      return NextResponse.json({ ok: true, table: data[0] });
    }

    if (action === "set_guest_name") {
      const { status, body: out } = await setGuestName(ctx.admin, ctx.restaurantId, body);
      return NextResponse.json(out, { status });
    }

    if (action === "set_guests") {
      const { status, body: out } = await setCovers(ctx.admin, ctx.restaurantId, body);
      return NextResponse.json(out, { status });
    }

    if (action === "cancel_items") {
      const { status, body: out } = await cancelBillItems(ctx.admin, ctx.restaurantId, ctx.userId, body);
      return NextResponse.json(out, { status });
    }

    if (action === "cancel_item" || action === "set_item_qty") {
      const { status, body: out } = await setBillItemQty(ctx.admin, ctx.restaurantId, ctx.userId, {
        ...body,
        qty: action === "cancel_item" ? 0 : body?.qty,
      });
      return NextResponse.json(out, { status });
    }

    if (action === "correct_method") {
      const { status, body: out } = await correctMethod(ctx.admin, ctx.restaurantId, ctx.userId, body);
      if (out.ok && body?.print !== false) {
        await printCorrected(ctx.admin, ctx.restaurantId, body?.kind, String(body?.order_id || "")).catch((e) => console.error("corrected bill print failed", e?.message));
      }
      return NextResponse.json(out, { status });
    }

    if (action === "reopen_paid") {
      const { status, body: out } = await reopenPaidBill(ctx.admin, ctx.restaurantId, ctx.userId, body);
      return NextResponse.json(out, { status });
    }

    if (action === "cancel_paid") {
      const { status, body: out } = await cancelPaidBill(ctx.admin, ctx.restaurantId, ctx.userId, body);
      return NextResponse.json(out, { status });
    }

    if (action === "close_on_deposit" || action === "close_offered") {
      const { status, body: out } = await closeOnDeposit(ctx.admin, ctx.restaurantId, ctx.userId, body);
      if (out.ok) await queueFinalPrint(ctx.admin, ctx.restaurantId, String(body?.order_id || "")).catch((e) => console.error("final bill print queue failed", e?.message));
      return NextResponse.json(out, { status });
    }

    if (action === "add_deposit" || action === "remove_deposit") {
      const { status, body: out } = action === "add_deposit"
        ? await addDeposit(ctx.admin, ctx.restaurantId, ctx.userId, body)
        : await removeDeposit(ctx.admin, ctx.restaurantId, ctx.userId, body);
      return NextResponse.json(out, { status });
    }

    if (action === "remove_part") {
      const { status, body: out } = await removePart(ctx.admin, ctx.restaurantId, ctx.userId, body);
      return NextResponse.json(out, { status });
    }

    if (action === "set_discount") {
      const { status, body: out } = await setDiscount(ctx.admin, ctx.restaurantId, ctx.userId, body);
      return NextResponse.json(out, { status });
    }

    if (action === "rename_guest") {
      const { status, body: out } = await renameGuest(ctx.admin, ctx.restaurantId, body);
      return NextResponse.json(out, { status });
    }

    if (action === "cancel_guest") {
      const { status, body: out } = await cancelGuest(ctx.admin, ctx.restaurantId, ctx.userId, body);
      return NextResponse.json(out, { status });
    }

    if (action === "add_guest") {
      const { status, body: out } = await addGuest(ctx.admin, ctx.restaurantId, ctx.userId, body);
      return NextResponse.json(out, { status });
    }

    if (action === "set_item_guest") {
      const { status, body: out } = await setItemGuest(ctx.admin, ctx.restaurantId, body);
      return NextResponse.json(out, { status });
    }

    if (action === "pay_part") {
      const tillMethod = String(body?.method || "").toUpperCase();
      if (!tillAllowed(body, tillMethod)) {
        return NextResponse.json({ ok: false, error: "Card and MauCas are taken on the POS. Send the payment to the POS." }, { status: 400 });
      }
      const { status, body: out } = await payBillPart(ctx.admin, ctx.restaurantId, ctx.userId, { ...body, method: tillMethod });
      if (out.ok) await queuePartPrint(ctx.admin, ctx.restaurantId, String(body.order_id || ""), out);
      return NextResponse.json(out, { status });
    }

    if (action === "request_pos_payment") {
      const { status, body: out } = await createPayRequest(ctx.admin, ctx.restaurantId, ctx.userId, body);
      return NextResponse.json(out, { status });
    }

    if (action === "split_to_pos") {
      const { status, body: out } = await createPayBills(ctx.admin, ctx.restaurantId, ctx.userId, body);
      const bills = Array.isArray(body?.bills) ? body.bills : [];
      for (const [i, request] of (out.requests || []).entries()) {
        if (bills[i]?.guest_id || bills[i]?.rest) {
          await queueShareBillPrint(ctx.admin, ctx.restaurantId, String(body?.order_id || ""), request).catch((e) => console.error("share bill print failed", e?.message));
        }
      }
      return NextResponse.json(out, { status });
    }

    if (action === "cancel_pos_payment") {
      const { status, body: out } = await cancelPayRequest(ctx.admin, ctx.restaurantId, ctx.userId, body, "cancelled");
      return NextResponse.json(out, { status });
    }

    if (action === "pos_payment_status") {
      const requests = await orderPayRequests(ctx.admin, ctx.restaurantId, String(body?.order_id || ""));
      return NextResponse.json({ ok: true, requests, request: requests[requests.length - 1] || null });
    }

    if (action === "settle") {
      if (!tillAllowed(body, String(body?.method || "").toUpperCase())) {
        return NextResponse.json({ ok: false, error: "Card and MauCas are taken on the POS. Send the payment to the POS." }, { status: 400 });
      }
      const { status, body: out } = await settleTableBill(ctx.admin, ctx.restaurantId, ctx.userId, { ...body, method: String(body.method).toUpperCase() });
      if (out.ok) await queueFinalPrint(ctx.admin, ctx.restaurantId, String(body?.order_id || "")).catch((e) => console.error("final bill print queue failed", e?.message));
      return NextResponse.json(out, { status });
    }

    if (action === "void_order") {
      const { status, body: out } = await voidTable(ctx.admin, ctx.restaurantId, ctx.userId, body, "Till");
      return NextResponse.json(out, { status });
    }

    if (action === "update_order_state") {
      const orderId = String(body?.order_id || "").trim();
      const nextBookingStatus = String(body?.booking_status || "").trim().toUpperCase();
      const nextPaymentStatus = String(body?.payment_status || "").trim().toUpperCase();
      const allowedBooking = new Set(["COMPLETED", "PLACED"]);
      const allowedPayment = new Set(["PENDING", "PAID", "COMPLETED"]);
      if (!orderId) return NextResponse.json({ ok: false, error: "order_id is required" }, { status: 400 });
      if (!nextBookingStatus && !nextPaymentStatus) {
        return NextResponse.json({ ok: false, error: "booking_status or payment_status is required" }, { status: 400 });
      }
      if (nextBookingStatus && !allowedBooking.has(nextBookingStatus)) {
        return NextResponse.json({ ok: false, error: "The till can only mark a table completed or move it back to in progress." }, { status: 400 });
      }
      if (nextPaymentStatus && !allowedPayment.has(nextPaymentStatus)) {
        return NextResponse.json({ ok: false, error: "Invalid payment_status" }, { status: 400 });
      }

      const patch = { updated_at: new Date().toISOString() };
      if (nextBookingStatus) patch.booking_status = nextBookingStatus;
      if (nextPaymentStatus) patch.payment_status = nextPaymentStatus;
      const { data: row, error: rowErr } = await ctx.admin
        .from("restaurant_table_bookings")
        .select("order_details, total_amount, payment_status, booking_status")
        .eq("id", orderId)
        .eq("restaurant_id", ctx.restaurantId)
        .maybeSingle();
      if (rowErr) return NextResponse.json({ ok: false, error: rowErr.message }, { status: 400 });
      if (!row) return NextResponse.json({ ok: false, error: "Order not found." }, { status: 404 });
      const blocked = bookingStatusChangeError(row, nextBookingStatus, nextPaymentStatus);
      if (blocked) return NextResponse.json({ ok: false, error: blocked }, { status: 409 });
      if (nextBookingStatus === "PLACED") {
        if (nextPaymentStatus || !["COMPLETED", "SERVED"].includes(String(row.booking_status || "").toUpperCase()) || isBillPaid(row)) {
          return NextResponse.json({ ok: false, error: "Only tables waiting for payment can go back to in progress." }, { status: 409 });
        }
        const { data: waiting } = await ctx.admin
          .from("pos_payment_requests")
          .select("id")
          .eq("restaurant_id", ctx.restaurantId)
          .eq("order_id", orderId)
          .eq("status", "pending")
          .limit(1);
        if (waiting?.length) return NextResponse.json({ ok: false, error: "This bill is waiting on the POS. Cancel that payment first." }, { status: 409 });
      }

      if (nextPaymentStatus === "PAID" || nextPaymentStatus === "COMPLETED") {
        if (Number(row.total_amount || 0) <= 0) {
          return NextResponse.json({ ok: false, error: "There is nothing to pay on this bill." }, { status: 400 });
        }
        const prevDetails = row.order_details && typeof row.order_details === "object" ? row.order_details : {};
        patch.booking_status = "COMPLETED";
        patch.payment_method = "CASH";
        if (!prevDetails.payment && !isBillPaid(row)) {
          patch.order_details = { ...prevDetails, payment: quickPaymentRecord(row, ctx.userId, patch.updated_at) };
        }
      }

      const { data: updatedRows, error: upErr } = await ctx.admin
        .from("restaurant_table_bookings")
        .update(patch)
        .eq("id", orderId)
        .eq("restaurant_id", ctx.restaurantId)
        .select("id, booking_status, payment_status");
      if (upErr) return NextResponse.json({ ok: false, error: upErr.message }, { status: 400 });
      if (!Array.isArray(updatedRows) || !updatedRows.length) {
        return NextResponse.json({ ok: false, error: "Order not found." }, { status: 404 });
      }
      if (["PAID", "COMPLETED"].includes(nextPaymentStatus) && !isBillPaid(row)) {
        await queueFinalPrint(ctx.admin, ctx.restaurantId, orderId).catch((e) => console.error("final bill print queue failed", e?.message));
      } else if (nextBookingStatus === "COMPLETED" && !isBillPaid(row)) {
        await queueBillPrint(ctx.admin, ctx.restaurantId, orderId).catch((e) => console.error("bill print queue failed", e?.message));
      }
      return NextResponse.json({ ok: true, order: updatedRows[0] });
    }

    if (action === "attach_table") {
      const fromTable = Number(body?.from_table || 0);
      const toTable = Number(body?.to_table || 0);
      if (!Number.isInteger(fromTable) || !Number.isInteger(toTable) || fromTable <= 0 || toTable <= 0 || fromTable === toTable) {
        return NextResponse.json({ ok: false, error: "Invalid table numbers" }, { status: 400 });
      }

      const { data: layout, error: layoutErr } = await ctx.admin
        .from("restaurant_table_layouts")
        .select("id, table_no, attached_to")
        .eq("restaurant_id", ctx.restaurantId);
      if (layoutErr) {
        const missing = layoutErr.code === "42703";
        return NextResponse.json({ ok: false, error: missing ? "Attaching tables isn't set up on the server yet." : layoutErr.message }, { status: missing ? 503 : 400 });
      }
      const source = (layout || []).find((t) => Number(t.table_no) === fromTable);
      const target = (layout || []).find((t) => Number(t.table_no) === toTable);
      if (!source || !target) return NextResponse.json({ ok: false, error: "Table not found." }, { status: 404 });
      if (source.attached_to) return NextResponse.json({ ok: false, error: `T${fromTable} is already attached. Detach it first.` }, { status: 409 });
      if (target.attached_to) return NextResponse.json({ ok: false, error: `T${toTable} is attached to another table. Pick that table instead.` }, { status: 409 });
      if ((layout || []).some((t) => t.attached_to === source.id)) {
        return NextResponse.json({ ok: false, error: `Other tables are attached to T${fromTable}. Detach them first.` }, { status: 409 });
      }

      const { data: rows, error: rowsErr } = await ctx.admin
        .from("restaurant_table_bookings")
        .select("id, table_no, booking_status, payment_status, created_at")
        .eq("restaurant_id", ctx.restaurantId)
        .in("table_no", [fromTable, toTable])
        .order("created_at", { ascending: true });
      if (rowsErr) return NextResponse.json({ ok: false, error: rowsErr.message }, { status: 400 });
      const sourceBill = (rows || []).find((r) => !isClosed(r) && Number(r.table_no) === fromTable);
      if (!(rows || []).some((r) => !isClosed(r))) {
        return NextResponse.json({ ok: false, error: "Tables are joined only while they share a bill. Seat the guests first." }, { status: 409 });
      }
      let combined = null;
      if (sourceBill) {
        const { status, body: out } = await changeTable(ctx.admin, ctx.restaurantId, ctx.userId, { order_id: sourceBill.id, to_table: toTable });
        if (!out.ok) return NextResponse.json(out, { status });
        combined = out;
      }

      const { data: done, error: upErr } = await ctx.admin
        .from("restaurant_table_layouts")
        .update({ attached_to: target.id, attached_auto_release: true })
        .eq("id", source.id)
        .eq("restaurant_id", ctx.restaurantId)
        .is("attached_to", null)
        .select("id");
      if (upErr) return NextResponse.json({ ok: false, error: upErr.message }, { status: 400 });
      if (!done?.length) return NextResponse.json({ ok: false, error: `T${fromTable} is already attached. Detach it first.` }, { status: 409 });
      return NextResponse.json({ ok: true, bill: combined ? combined.mode : null, total_amount: combined?.total_amount ?? null });
    }

    if (action === "detach_table") {
      const tableNo = Number(body?.table_no || 0);
      if (!Number.isInteger(tableNo) || tableNo <= 0) {
        return NextResponse.json({ ok: false, error: "Invalid table number" }, { status: 400 });
      }
      const { error: upErr } = await clearAttachment(ctx, tableNo);
      if (upErr) return NextResponse.json({ ok: false, error: upErr.message }, { status: 400 });
      return NextResponse.json({ ok: true });
    }

    if (action === "change_table") {
      const { status, body: out } = await changeTable(ctx.admin, ctx.restaurantId, ctx.userId, body);
      return NextResponse.json(out, { status });
    }

    if (action === "merge_tables" || action === "move_customers") {
      const fromTable = Number(body?.from_table || 0);
      const { data: rows, error: rowsErr } = await ctx.admin
        .from("restaurant_table_bookings")
        .select("id, booking_status, payment_status, created_at")
        .eq("restaurant_id", ctx.restaurantId)
        .eq("table_no", fromTable)
        .order("created_at", { ascending: true });
      if (rowsErr) return NextResponse.json({ ok: false, error: rowsErr.message }, { status: 400 });
      const source = (rows || []).find((r) => !isClosed(r));
      if (!source) return NextResponse.json({ ok: false, error: `No open bill on T${fromTable}.` }, { status: 400 });
      const { status, body: out } = await changeTable(ctx.admin, ctx.restaurantId, ctx.userId, { order_id: source.id, to_table: body?.to_table });
      return NextResponse.json(out.ok ? { ...out, moved_count: 1, merged_count: out.mode === "merged" ? 1 : 0 } : out, { status });
    }

    return NextResponse.json({ ok: false, error: "Invalid action" }, { status: 400 });
  } catch (error) {
    return NextResponse.json({ ok: false, error: error?.message || "Unknown error" }, { status: 500 });
  }
}
