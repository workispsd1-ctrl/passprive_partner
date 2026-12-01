import { isBillClosed } from "@/lib/server/tableBill";
import { heldPromo, PROMO_ERRORS, quotePromo, releasePromo, reservePromo } from "@/lib/server/promoCode";
import { checkCharge } from "@/lib/server/customerAccounts";

export const PAYMENT_METHODS = ["CASH", "CARD", "MAUCAS", "JUICE", "CHEQUE", "AVOIR", "ACCOUNT", "OTHER", "BANK"];

const NEEDS_REFERENCE = ["CHEQUE", "AVOIR"];

const SETTLE_ATTEMPTS = 3;
const MAX_TIP_CENTS = 100_000;

export function extractOrderItems(row) {
  if (Array.isArray(row?.order_items) && row.order_items.length) return row.order_items;
  const details = row?.order_details;
  if (details && typeof details === "object") {
    if (Array.isArray(details.items) && details.items.length) return details.items;
    if (Array.isArray(details.order_items) && details.order_items.length) return details.order_items;
    const snapshot = details.order_snapshot;
    if (snapshot && typeof snapshot === "object") {
      if (Array.isArray(snapshot.items) && snapshot.items.length) return snapshot.items;
      if (Array.isArray(snapshot.order_items) && snapshot.order_items.length) return snapshot.order_items;
    }
  }
  return [];
}

export function normalizeItems(items) {
  return (Array.isArray(items) ? items : [])
    .map((it) => {
      const qty = Number(it?.qty || 0);
      const unit = Number(it?.unit_price || 0);
      const line = Number(it?.line_total || qty * unit);
      const out = {
        item_id: String(it?.item_id || it?.id || it?.name || "").trim(),
        name: String(it?.name || "Item").trim(),
        qty: Number(qty.toFixed(3)),
        unit_price: Number(unit.toFixed(2)),
        line_total: Number(line.toFixed(2)),
      };
      if (Array.isArray(it?.modifiers) && it.modifiers.length) out.modifiers = it.modifiers;
      if (it?.note) out.note = String(it.note);
      if (it?.line_key) out.line_key = String(it.line_key);
      if (it?.variant?.id) out.variant = it.variant;
      if (it?.station) out.station = it.station === "bar" ? "bar" : "kitchen";
      if (it?.guest_id) {
        out.guest_id = String(it.guest_id);
        out.guest = String(it.guest || "");
      }
      const pct = Number(it?.discount_pct || 0);
      if (Number.isInteger(pct) && pct > 0 && pct <= 100) out.discount_pct = pct;
      const off = Number(it?.discount_amount || 0);
      if (!out.discount_pct && Number.isFinite(off) && off > 0) out.discount_amount = Number(off.toFixed(2));
      if (it?.bill_adj) out.bill_adj = true;
      if (it?.list_price != null && Number.isFinite(Number(it.list_price))) out.list_price = Number(Number(it.list_price).toFixed(2));
      if (it?.custom_price != null && Number.isFinite(Number(it.custom_price))) {
        out.custom_price = Number(Number(it.custom_price).toFixed(2));
        if (it?.menu_price != null && Number.isFinite(Number(it.menu_price))) out.menu_price = Number(Number(it.menu_price).toFixed(2));
      }
      return out;
    })
    .filter((it) => it.item_id && it.qty > 0 && it.unit_price >= 0 && it.line_total >= 0);
}

const fail = (status, error) => ({ status, body: { ok: false, error } });
const text = (value, max) => String(value || "").trim().slice(0, max) || null;

function gatewayRecord(gateway) {
  if (!gateway || typeof gateway !== "object") return null;
  return {
    merchant_ref: text(gateway.merchant_ref, 64),
    auth_code: text(gateway.auth_code, 20),
    rrn: text(gateway.rrn, 32),
    trace_no: text(gateway.trace_no, 20),
    batch_no: text(gateway.batch_no, 20),
    card_type: text(gateway.card_type, 40),
    last4: text(gateway.last4, 4),
    terminal_id: text(gateway.terminal_id, 64),
  };
}

export async function settleTableBill(admin, restaurantId, userId, body, terminalId = null) {
  const orderId = String(body?.order_id || "").trim();
  const method = String(body?.method || "").trim().toUpperCase();
  const reference = String(body?.reference || "").trim().slice(0, 60);
  const idempotencyKey = String(body?.idempotency_key || "").trim().slice(0, 64);
  if (!orderId || !idempotencyKey) return fail(400, "order_id and idempotency_key are required");
  if (!PAYMENT_METHODS.includes(method)) return fail(400, "Pick a payment method.");
  if (NEEDS_REFERENCE.includes(method) && !reference) return fail(400, "Enter the reference number.");

  for (let attempt = 0; attempt < SETTLE_ATTEMPTS; attempt += 1) {
    const { data: row, error: rowErr } = await admin
      .from("restaurant_table_bookings")
      .select("id, order_items, order_details, total_amount, payment_status, booking_status, updated_at")
      .eq("id", orderId)
      .eq("restaurant_id", restaurantId)
      .maybeSingle();
    if (rowErr) return fail(400, rowErr.message);
    if (!row?.id) return fail(404, "Order not found.");

    const prevDetails = row.order_details && typeof row.order_details === "object" ? row.order_details : {};
    if (prevDetails.payment?.idempotency_key === idempotencyKey) {
      return { status: 200, body: { ok: true, payment: prevDetails.payment } };
    }
    if (Array.isArray(prevDetails.payments) && prevDetails.payments.length) {
      return fail(409, "Part of this bill is already paid. Pay the rest with Split bill.");
    }
    if (isBillClosed(row)) return fail(409, "This bill is already closed.");

    const billCents = Math.round(Number(row.total_amount || 0) * 100);
    if (billCents <= 0 || !normalizeItems(extractOrderItems(row)).length) {
      return fail(400, "There is nothing to pay on this bill.");
    }
    const gateway = gatewayRecord(body?.gateway);
    let promo = null;
    if (body?.promo_code) {
      const held = await heldPromo(admin, restaurantId, orderId);
      if (!held) return fail(409, PROMO_ERRORS.not_applied);
      const quote = await quotePromo(admin, restaurantId, body.promo_code, billCents);
      if (quote.error && !gateway) return fail(409, PROMO_ERRORS[quote.error] || PROMO_ERRORS.not_applied);
      promo = quote.error
        ? {
            code: String(held.metadata?.coupon_code || ""),
            offer_id: held.offer_id,
            title: null,
            funded_by: held.metadata?.funded_by || "PLATFORM",
            discountCents: Math.min(Math.round(Number(held.discount_amount) * 100), billCents - 1),
          }
        : quote;
      if (!gateway) {
        const reserved = await reservePromo(admin, restaurantId, orderId, promo, billCents, terminalId);
        if (reserved.error) return fail(409, PROMO_ERRORS[reserved.error] || PROMO_ERRORS.not_applied);
      }
    }
    const discountCents = promo?.discountCents || 0;
    const dueCents = billCents - discountCents;
    const tipCents = Math.round(Number(body?.tip_amount || 0) * 100);
    if ((method === "ACCOUNT" || method === "CASH") && tipCents > 0) return fail(400, method === "CASH" ? "Tips can't be added to cash payments." : "Tips can't be put on a customer account.");
    if (!Number.isInteger(tipCents) || tipCents < 0 || tipCents > Math.max(dueCents, MAX_TIP_CENTS)) {
      return fail(400, "Invalid tip amount.");
    }
    const cashCents = Math.round(Number(body?.cash_amount || 0) * 100);
    if (!Number.isFinite(cashCents) || cashCents < 0 || cashCents >= dueCents || (cashCents > 0 && method === "CASH")) {
      return fail(400, "Invalid cash amount.");
    }
    if (body?.paid_cents !== undefined && Number(body.paid_cents) !== dueCents - cashCents + tipCents) {
      return fail(409, "amount_mismatch");
    }
    const chargeCents = dueCents + tipCents;
    const receivedCents = method === "CASH" ? Math.round(Number(body?.amount_received) * 100) : chargeCents;
    if (!Number.isFinite(receivedCents) || receivedCents < chargeCents || receivedCents > chargeCents + 10_000_000) {
      return fail(400, "Amount received is less than the total.");
    }

    let account = null;
    if (method === "ACCOUNT") {
      const check = await checkCharge(admin, restaurantId, body?.account_id, dueCents - cashCents);
      if (check.error) return fail(409, check.error);
      account = check.account;
    }

    const payment = {
      ...(account ? { account: { id: account.id, name: account.name } } : {}),
      method,
      amount_due: dueCents / 100,
      ...(tipCents ? { tip: tipCents / 100, tip_method: method, amount_charged: chargeCents / 100 } : {}),
      amount_received: receivedCents / 100,
      change: (receivedCents - chargeCents) / 100,
      reference: reference || null,
      ...(body?.external === true ? { external: true } : {}),
      by: userId,
      at: new Date().toISOString(),
      idempotency_key: idempotencyKey,
      ...(gateway ? { gateway } : {}),
      ...(promo
        ? {
            bill_amount: billCents / 100,
            promo: {
              code: promo.code,
              offer_id: promo.offer_id,
              title: promo.title,
              funded_by: promo.funded_by,
              discount: discountCents / 100,
            },
          }
        : {}),
    };
    const parts = [
      ...(cashCents > 0 ? [{ method: "CASH", amount: cashCents / 100 }] : []),
      { method, amount: (dueCents - cashCents) / 100 },
      ...(promo ? [{ method: "PROMO", amount: discountCents / 100 }] : []),
    ];
    if (parts.length > 1) payment.split = parts;

    if (promo) {
      const { data: applied, error: applyErr } = await admin
        .from("offer_redemptions")
        .update({
          offer_id: promo.offer_id,
          redemption_status: "APPLIED",
          original_amount: billCents / 100,
          discount_amount: discountCents / 100,
          final_amount: dueCents / 100,
          payment_reference: reference || idempotencyKey,
          redeemed_at: payment.at,
          updated_at: payment.at,
        })
        .eq("restaurant_id", restaurantId)
        .eq("order_reference", orderId)
        .eq("metadata->>source", "pos")
        .in("redemption_status", ["PENDING", "APPLIED"])
        .select("id");
      if (applyErr) return fail(400, applyErr.message);
      if (!applied?.length) return fail(409, PROMO_ERRORS.not_applied);
    }

    const { data: updated, error: upErr } = await admin
      .from("restaurant_table_bookings")
      .update({
        ...(account ? { account_id: account.id } : {}),
        payment_status: "PAID",
        booking_status: "COMPLETED",
        payment_method: method,
        payment_reference: reference || null,
        promo_code: promo?.code || null,
        discount_amount: discountCents / 100,
        tip_amount: tipCents / 100,
        offer_id: promo?.offer_id || null,
        order_details: { ...prevDetails, payment },
        updated_at: payment.at,
      })
      .eq("id", orderId)
      .eq("restaurant_id", restaurantId)
      .not("payment_status", "in", "(PAID,COMPLETED)")
      .neq("booking_status", "PAID")
      .eq("updated_at", row.updated_at)
      .select("id");
    if (updated?.length) {
      if (!promo) await releasePromo(admin, restaurantId, orderId);
      await admin
        .from("pos_payment_requests")
        .update({ status: "cancelled", reason: "Paid in full", updated_at: new Date().toISOString() })
        .eq("restaurant_id", restaurantId)
        .eq("order_id", orderId)
        .eq("status", "pending");
      return { status: 200, body: { ok: true, payment } };
    }
    if (promo) {
      await admin
        .from("offer_redemptions")
        .update({ redemption_status: "PENDING", updated_at: new Date().toISOString() })
        .eq("restaurant_id", restaurantId)
        .eq("order_reference", orderId)
        .eq("metadata->>source", "pos")
        .eq("redemption_status", "APPLIED");
    }
    if (upErr) return fail(400, upErr.message);
  }

  return fail(409, "This bill changed while paying. Check it and try again.");
}
