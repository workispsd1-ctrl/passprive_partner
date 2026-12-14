import { isBillClosed } from "@/lib/server/tableBill";
import { extractOrderItems, normalizeItems } from "@/lib/server/settleBill";
import { lineKey } from "@/lib/server/menuPricing";
import { heldPromo } from "@/lib/server/promoCode";
import { checkCharge } from "@/lib/server/customerAccounts";

const METHODS = ["CASH", "CARD", "MAUCAS", "JUICE", "CHEQUE", "AVOIR", "ACCOUNT", "BANK"];
const NEEDS_REFERENCE = ["CHEQUE", "AVOIR"];
const ATTEMPTS = 3;
const MAX_TIP_CENTS = 100_000;
const MAX_PARTS = 30;

const fail = (status, error) => ({ status, body: { ok: false, error } });
const cents = (n) => Math.round(Number(n || 0) * 100);
const text = (v, max) => String(v || "").trim().slice(0, max) || null;
const details = (row) => (row?.order_details && typeof row.order_details === "object" ? row.order_details : {});

export function partPayments(row) {
  const list = details(row).payments;
  return Array.isArray(list) ? list : [];
}

export function guestsOf(row) {
  const list = details(row).guests;
  return Array.isArray(list) ? list.filter((g) => g && g.id) : [];
}

export function openLinesFor(state, guestId, everyone = false) {
  return state.lines
    .filter((l) => l.open_qty > 0 && (everyone || (l.guest_id || null) === (guestId || null)))
    .map((l) => ({ line_key: l.line_key, qty: l.open_qty }));
}

export function guestOfItems(items, lines, guests) {
  const ids = new Set(items.map((it) => lines.find((l) => l.line_key === it.line_key)?.guest_id || null));
  if (ids.size !== 1) return null;
  const [id] = [...ids];
  return id ? guests.find((g) => g.id === id) || null : null;
}

export function hasPartPayments(row) {
  return partPayments(row).length > 0;
}

export const isDeposit = (p) => String(p?.method || "").toUpperCase() === "DEPOSIT";

export const isToward = (p) => Boolean(p?.guest_id) && !(Array.isArray(p?.items) && p.items.length);

export function splitKind(all) {
  const payments = all.filter((p) => !isDeposit(p));
  if (!payments.length) return null;
  return payments.some((p) => (Array.isArray(p.items) && p.items.length) || isToward(p)) ? "items" : "amount";
}

export function guestCredits(payments) {
  const m = new Map();
  for (const p of payments) {
    if (isToward(p)) m.set(p.guest_id, (m.get(p.guest_id) || 0) + cents(p.amount));
    const used = p?.credit_used && typeof p.credit_used === "object" ? p.credit_used : {};
    for (const [g, c] of Object.entries(used)) m.set(g, (m.get(g) || 0) - cents(c));
  }
  return m;
}

export function guestDue(state, guestId) {
  const open = state.lines
    .filter((l) => (l.guest_id || null) === guestId)
    .reduce((n, l) => n + cents(l.unit_price) * l.open_qty, 0);
  return Math.max(0, open - Math.max(0, guestCredits(state.payments).get(guestId) || 0));
}

export const looseDeposit = (payments) => payments.some((p) => isDeposit(p) && !p.guest_id);

export function applyCredit(picked, lines, payments, remainingCents, fixedOff = false) {
  const credits = guestCredits(payments);
  const byGuest = new Map();
  for (const it of picked.items) {
    const g = lines.find((l) => l.line_key === it.line_key)?.guest_id || null;
    if (g) byGuest.set(g, (byGuest.get(g) || 0) + cents(it.amount));
  }
  const used = {};
  let off = 0;
  for (const [g, c] of byGuest) {
    const u = Math.min(Math.max(0, credits.get(g) || 0), c);
    if (u > 0) {
      used[g] = u / 100;
      off += u;
    }
  }
  let amountCents = picked.amountCents - off;
  if (amountCents > remainingCents) {
    if (!fixedOff && !looseDeposit(payments)) return { error: "These items cost more than what is left to pay." };
    amountCents = remainingCents;
  }
  return { amountCents, used: off ? used : null };
}

export function splitState(row) {
  const payments = partPayments(row);
  const paidQty = new Map();
  for (const p of payments) {
    for (const it of Array.isArray(p.items) ? p.items : []) {
      paidQty.set(it.line_key, (paidQty.get(it.line_key) || 0) + Number(it.qty || 0));
    }
  }
  const lines = normalizeItems(extractOrderItems(row)).map((it) => {
    const key = it.line_key || lineKey(it);
    return { ...it, line_key: key, open_qty: Math.max(0, it.qty - (paidQty.get(key) || 0)) };
  });
  const billCents = cents(row.total_amount);
  const paidCents = payments.reduce((sum, p) => sum + cents(p.amount), 0);
  const off = details(row).bill_discount;
  const fixedOff = Boolean(off?.on_total && Number(off?.amount) > 0);
  return { billCents, paidCents, remainingCents: Math.max(0, billCents - paidCents), lines, payments, fixedOff };
}

function gatewayRecord(gateway, terminalId) {
  if (!gateway || typeof gateway !== "object") return null;
  return {
    merchant_ref: text(gateway.merchant_ref, 64),
    auth_code: text(gateway.auth_code, 20),
    rrn: text(gateway.rrn, 32),
    trace_no: text(gateway.trace_no, 20),
    batch_no: text(gateway.batch_no, 20),
    card_type: text(gateway.card_type, 30),
    last4: text(gateway.last4, 4),
    ...(Number.isInteger(gateway.terminal_amount_cents) ? { terminal_amount_cents: gateway.terminal_amount_cents } : {}),
    ...(gateway.staff_confirmed === true ? { staff_confirmed: true } : {}),
    terminal_id: terminalId || null,
  };
}

export function pickItems(rawItems, lines) {
  const chosen = new Map();
  for (const raw of rawItems) {
    const key = String(raw?.line_key || "");
    const qty = Number(raw?.qty);
    if (!key || !Number.isInteger(qty) || qty < 1) return { error: "Pick the items to pay for." };
    chosen.set(key, (chosen.get(key) || 0) + qty);
  }
  const items = [];
  let amountCents = 0;
  for (const [key, qty] of chosen) {
    const line = lines.find((l) => l.line_key === key) || lines.find((l) => l.item_id === key && l.line_key.startsWith(`${key}|`));
    if (!line) return { error: "An item on this bill changed. Refresh and try again." };
    if (qty > line.open_qty) return { error: `${line.name} is already paid.` };
    const lineCents = cents(line.unit_price) * qty;
    amountCents += lineCents;
    items.push({ line_key: key, name: line.name, qty, unit_price: line.unit_price, amount: lineCents / 100 });
  }
  return { items, amountCents };
}

async function loadRequest(admin, restaurantId, requestId) {
  const { data, error } = await admin
    .from("pos_payment_requests")
    .select("id, order_id, method, amount, tip, items, status")
    .eq("id", requestId)
    .eq("restaurant_id", restaurantId)
    .maybeSingle();
  if (error) throw error;
  return data;
}

export function planFit(state, pending) {
  let left = state.remainingCents;
  const open = new Map(state.lines.map((l) => [l.line_key, l.open_qty]));
  const keep = [];
  const shrink = [];
  const drop = [];
  for (const r of pending) {
    const c = cents(r.amount);
    const items = Array.isArray(r.items) ? r.items : [];
    const itemsFit = items.every((it) => (open.get(it.line_key) ?? 0) >= Number(it.qty || 0));
    if (itemsFit && c <= left) {
      left -= c;
      for (const it of items) open.set(it.line_key, open.get(it.line_key) - Number(it.qty || 0));
      keep.push(r.id);
    } else if (!items.length && left > 0) {
      shrink.push({ id: r.id, amount: left / 100 });
      left = 0;
    } else {
      drop.push(r.id);
    }
  }
  return { keep, shrink, drop };
}

export async function fitRequests(admin, restaurantId, orderId, state) {
  const { data: pending, error } = await admin
    .from("pos_payment_requests")
    .select("id, amount, items, created_at")
    .eq("restaurant_id", restaurantId)
    .eq("order_id", orderId)
    .eq("status", "pending")
    .order("created_at", { ascending: true });
  if (error || !pending?.length) return;
  const { shrink, drop } = planFit(state, pending);
  const now = new Date().toISOString();
  for (const s of shrink) {
    await admin.from("pos_payment_requests").update({ amount: s.amount, updated_at: now }).eq("id", s.id).eq("status", "pending");
  }
  if (drop.length) {
    await admin
      .from("pos_payment_requests")
      .update({ status: "cancelled", reason: "Bill changed", updated_at: now })
      .in("id", drop)
      .eq("status", "pending");
  }
}

export async function withoutHeld(admin, restaurantId, orderId, state, activeRequest) {
  const { data, error } = await admin
    .from("pos_payment_requests")
    .select("id, amount, items")
    .eq("restaurant_id", restaurantId)
    .eq("order_id", orderId)
    .eq("status", "pending");
  if (error) throw error;
  const held = new Map();
  let heldCents = 0;
  for (const r of data || []) {
    if (r.id === activeRequest) continue;
    heldCents += cents(r.amount);
    for (const it of Array.isArray(r.items) ? r.items : []) held.set(it.line_key, (held.get(it.line_key) || 0) + Number(it.qty || 0));
  }
  return {
    ...state,
    remainingCents: Math.max(0, state.remainingCents - heldCents),
    lines: state.lines.map((l) => ({ ...l, open_qty: Math.max(0, l.open_qty - (held.get(l.line_key) || 0)) })),
  };
}

export function closingPayment(payments, billCents, totalTipCents, userId, at, idempotencyKey) {
  const methods = [...new Set(payments.map((p) => p.method))];
  const tipSplit = Object.entries(
    payments.reduce((acc, p) => (cents(p.tip) ? { ...acc, [p.method]: (acc[p.method] || 0) + cents(p.tip) } : acc), {})
  ).map(([m, c]) => ({ method: m, amount: c / 100 }));
  return {
    method: methods.length === 1 ? methods[0] : "SPLIT",
    amount_due: billCents / 100,
    amount_received: payments.reduce((s, p) => s + cents(p.received ?? p.amount), 0) / 100,
    change: payments.reduce((s, p) => s + cents(p.change), 0) / 100,
    split: payments.map((p) => ({ method: p.method, amount: p.amount, ...(p.manual ? { manual: true } : {}) })),
    parts: payments.length,
    ...(totalTipCents ? { tip: totalTipCents / 100, tip_split: tipSplit } : {}),
    by: userId,
    at,
    idempotency_key: idempotencyKey,
  };
}

export async function closeOnDeposit(admin, restaurantId, userId, body) {
  const orderId = String(body?.order_id || "").trim();
  if (!orderId) return fail(400, "order_id is required");
  const { data: row, error } = await admin
    .from("restaurant_table_bookings")
    .select("id, order_items, order_details, total_amount, tip_amount, payment_status, booking_status, updated_at")
    .eq("id", orderId)
    .eq("restaurant_id", restaurantId)
    .maybeSingle();
  if (error) return fail(400, error.message);
  if (!row?.id) return fail(404, "Order not found.");
  if (isBillClosed(row)) return fail(409, "This bill is already closed.");
  const state = splitState(row);
  const offered = state.billCents === 0 && state.lines.length > 0 && !state.payments.length;
  if (!offered && !state.payments.some(isDeposit)) return fail(409, "This bill has no deposit.");
  if (!offered && state.remainingCents > 0) return fail(409, "The deposit does not cover this bill yet.");
  const { data: waiting } = await admin
    .from("pos_payment_requests")
    .select("id")
    .eq("restaurant_id", restaurantId)
    .eq("order_id", orderId)
    .eq("status", "pending")
    .limit(1);
  if (waiting?.length) return fail(409, "Cancel the payment waiting on the POS first.");
  const at = new Date().toISOString();
  const payment = offered
    ? { method: "OFFERED", amount_due: 0, amount_received: 0, change: 0, by: userId, at, idempotency_key: `offered-close:${orderId}` }
    : closingPayment(state.payments, state.billCents, cents(row.tip_amount), userId, at, `deposit-close:${orderId}`);
  const depositCents = state.payments.filter(isDeposit).reduce((n, p) => n + cents(p.amount), 0);
  if (!offered) payment.deposit_left = Math.max(0, depositCents - state.billCents) / 100;
  const { data: saved, error: upErr } = await admin
    .from("restaurant_table_bookings")
    .update({
      payment_status: "PAID",
      booking_status: "COMPLETED",
      payment_method: payment.method,
      order_details: { ...details(row), payment },
      updated_at: at,
    })
    .eq("id", orderId)
    .eq("restaurant_id", restaurantId)
    .eq("updated_at", row.updated_at)
    .not("payment_status", "in", "(PAID,COMPLETED)")
    .select("id");
  if (upErr) return fail(400, upErr.message);
  if (!saved?.length) return fail(409, "This bill was just updated. Please try again.");
  return { status: 200, body: { ok: true, closed: true, ...(offered ? { offered: true } : { deposit_left: payment.deposit_left }) } };
}

const DEPOSIT_METHODS = ["CASH", "CARD", "MAUCAS", "JUICE", "BANK", "CHEQUE"];

async function openRow(admin, restaurantId, orderId) {
  const { data: row, error } = await admin
    .from("restaurant_table_bookings")
    .select("id, order_items, order_details, total_amount, tip_amount, payment_status, booking_status, updated_at, account_id")
    .eq("id", orderId)
    .eq("restaurant_id", restaurantId)
    .maybeSingle();
  if (error) return { error: fail(400, error.message) };
  if (!row?.id) return { error: fail(404, "Order not found.") };
  if (isBillClosed(row)) return { error: fail(409, "This bill is already closed.") };
  return { row };
}

async function savePayments(admin, restaurantId, row, payments) {
  const { data: saved, error } = await admin
    .from("restaurant_table_bookings")
    .update({ order_details: { ...details(row), payments }, updated_at: new Date().toISOString() })
    .eq("id", row.id)
    .eq("restaurant_id", restaurantId)
    .eq("updated_at", row.updated_at)
    .not("payment_status", "in", "(PAID,COMPLETED)")
    .select("id");
  if (error) return fail(400, error.message);
  if (!saved?.length) return fail(409, "This bill was just updated. Please try again.");
  const state = splitState({ ...row, order_details: { ...details(row), payments } });
  return { status: 200, body: { ok: true, payments, remaining: state.remainingCents / 100 } };
}

export async function addDeposit(admin, restaurantId, userId, body) {
  const orderId = String(body?.order_id || "").trim();
  const key = String(body?.idempotency_key || "").trim().slice(0, 64);
  const amountCents = cents(body?.amount);
  const paidBy = String(body?.deposit_method || "").trim().toUpperCase();
  const note = text(body?.note, 80);
  if (!orderId || !key) return fail(400, "order_id and idempotency_key are required");
  if (!Number.isInteger(amountCents) || amountCents < 1) return fail(400, "Enter the deposit amount.");
  if (paidBy && !DEPOSIT_METHODS.includes(paidBy)) return fail(400, "Pick how the deposit was paid.");
  const { row, error } = await openRow(admin, restaurantId, orderId);
  if (error) return error;
  const state = splitState(row);
  if (state.payments.some((p) => p.id === `deposit-manual:${key}`)) return { status: 200, body: { ok: true, payments: state.payments, remaining: state.remainingCents / 100 } };
  if (state.payments.length >= MAX_PARTS) return fail(400, "Too many payments on this bill.");
  if (await heldPromo(admin, restaurantId, orderId)) return fail(409, "Remove the promo code first.");
  const guestId = body?.guest_id ? String(body.guest_id) : "";
  const guest = guestId ? guestsOf(row).find((g) => g.id === guestId) : null;
  if (guestId && !guest) return fail(404, "This guest is no longer on the bill.");
  const free = await withoutHeld(admin, restaurantId, orderId, state, "");
  if (guest) {
    if (splitKind(state.payments) === "amount") return fail(409, "This bill is being split by amount. Take the deposit off the whole bill.");
    if (free.lines.some((l, i) => (l.guest_id || null) === guestId && l.open_qty !== state.lines[i].open_qty)) {
      return fail(409, `${guest.name}'s bill is waiting on the POS. Cancel it first, then take off the deposit.`);
    }
    const due = guestDue(free, guestId);
    if (amountCents > due) return fail(400, `The deposit is more than what ${guest.name} owes (${(due / 100).toFixed(2)}).`);
  } else {
    if (free.remainingCents !== state.remainingCents) return fail(409, "Cancel the bills waiting on the POS first, then take off the deposit.");
    if (amountCents > state.remainingCents) return fail(400, `The deposit is more than what is left to pay (${(state.remainingCents / 100).toFixed(2)}).`);
  }
  const part = {
    id: `deposit-manual:${key}`,
    no: state.payments.length + 1,
    method: "DEPOSIT",
    deposit_method: paidBy || null,
    manual: true,
    amount: amountCents / 100,
    tip: 0,
    received: amountCents / 100,
    change: 0,
    reference: note,
    ...(guest ? { guest_id: guest.id, guest: guest.name } : {}),
    by: userId,
    at: new Date().toISOString(),
  };
  return savePayments(admin, restaurantId, row, [...state.payments, part]);
}

export async function removeDeposit(admin, restaurantId, userId, body) {
  const orderId = String(body?.order_id || "").trim();
  const id = String(body?.deposit_id || "");
  const { row, error } = await openRow(admin, restaurantId, orderId);
  if (error) return error;
  const state = splitState(row);
  const dep = state.payments.find((p) => p.id === id && isDeposit(p) && p.manual);
  if (!dep) return fail(404, "This deposit is no longer on the bill.");
  if (dep.guest_id) {
    if ((guestCredits(state.payments).get(dep.guest_id) || 0) < cents(dep.amount)) return fail(409, `${dep.guest || "This guest"} already paid using this deposit.`);
  } else if (state.payments.some((p) => !isDeposit(p))) {
    return fail(409, "Part of this bill is already paid. The deposit can't be removed now.");
  }
  const payments = state.payments.filter((p) => p !== dep).map((p, i) => ({ ...p, no: i + 1 }));
  return savePayments(admin, restaurantId, row, payments);
}

export async function removePart(admin, restaurantId, userId, body) {
  const orderId = String(body?.order_id || "").trim();
  const id = String(body?.part_id || "");
  const reason = text(body?.reason, 120);
  if (!orderId || !id) return fail(400, "order_id and part_id are required");
  if (!reason || reason.length < 2) return fail(400, "A reason is required.");
  const { row, error } = await openRow(admin, restaurantId, orderId);
  if (error) return error;
  const state = splitState(row);
  const part = state.payments.find((p) => p.id === id && !isDeposit(p));
  if (!part) return fail(404, "This payment is no longer on the bill.");
  const method = String(part.method || "").toUpperCase();
  if (part.gateway || (["CARD", "MAUCAS"].includes(method) && !part.external)) {
    return fail(409, "This payment went through the payment terminal. Refund it on the terminal instead.");
  }
  if (isToward(part) && (guestCredits(state.payments).get(part.guest_id) || 0) < cents(part.amount)) {
    return fail(409, `${part.guest || "This guest"} already used this payment for their items. Remove that payment first.`);
  }
  const at = new Date().toISOString();
  const payments = state.payments.filter((p) => p !== part).map((p, i) => ({ ...p, no: i + 1 }));
  const d = details(row);
  const removed = [...(Array.isArray(d.removed_payments) ? d.removed_payments : []), { ...part, removed_reason: reason, removed_by: userId, removed_at: at }].slice(-20);
  const dropAccount = method === "ACCOUNT" && row.account_id && !payments.some((p) => String(p.method || "").toUpperCase() === "ACCOUNT");
  const { data: saved, error: upErr } = await admin
    .from("restaurant_table_bookings")
    .update({
      order_details: { ...d, payments, removed_payments: removed },
      tip_amount: Math.max(0, cents(row.tip_amount) - cents(part.tip)) / 100,
      ...(dropAccount ? { account_id: null } : {}),
      updated_at: at,
    })
    .eq("id", row.id)
    .eq("restaurant_id", restaurantId)
    .eq("updated_at", row.updated_at)
    .not("payment_status", "in", "(PAID,COMPLETED)")
    .select("id");
  if (upErr) return fail(400, upErr.message);
  if (!saved?.length) return fail(409, "This bill was just updated. Please try again.");
  const next = splitState({ ...row, order_details: { ...d, payments } });
  return { status: 200, body: { ok: true, payments, removed: part, remaining: next.remainingCents / 100 } };
}

async function markRequestPaid(admin, restaurantId, requestId, userId, partNo) {
  await admin
    .from("pos_payment_requests")
    .update({ status: "paid", handled_by: userId, part_no: partNo, updated_at: new Date().toISOString() })
    .eq("id", requestId)
    .eq("restaurant_id", restaurantId)
    .eq("status", "pending");
}

export async function payBillPart(admin, restaurantId, userId, rawBody, terminalId = null) {
  let body = rawBody;
  let partialOf = 0;
  const requestId = String(rawBody?.request_id || "").trim();
  if (requestId) {
    const request = await loadRequest(admin, restaurantId, requestId);
    if (!request || request.order_id !== String(rawBody?.order_id || "")) return fail(404, "This payment request no longer exists.");
    const { items, amount, tip, method } = request;
    const asks = cents(rawBody?.amount);
    const hasItems = Array.isArray(items) && items.length > 0;
    let towardGuest = "";
    if (asks > 0 && asks < cents(amount)) {
      if (!hasItems) partialOf = cents(amount);
      else {
        const { data: own } = await admin.from("restaurant_table_bookings").select("order_items, order_details").eq("id", request.order_id).eq("restaurant_id", restaurantId).maybeSingle();
        const lines = own ? splitState({ ...own, total_amount: 0 }).lines : [];
        const ids = new Set(items.map((it) => lines.find((l) => l.line_key === it.line_key)?.guest_id || ""));
        const [only] = [...ids];
        if (ids.size !== 1 || !only) return fail(409, "Only one guest's bill can be paid in parts. Pay the whole amount.");
        towardGuest = only;
        partialOf = cents(amount);
      }
    }
    const asked = String(rawBody?.method || "").toUpperCase();
    if (method && asked && asked !== method) return fail(409, "This bill is set to be paid by card on the POS.");
    body = {
      ...rawBody,
      method: method || rawBody?.method,
      tip_amount: Number(tip || 0) > 0 ? Number(tip) : Number(rawBody?.tip_amount || 0),
      ...(towardGuest
        ? { guest_id: towardGuest, amount: asks / 100, items: undefined, toward: true }
        : hasItems
        ? { items, amount: undefined }
        : { amount: partialOf ? asks / 100 : Number(amount), items: undefined }),
    };
    if (request.status !== "pending") {
      const row = await admin.from("restaurant_table_bookings").select("order_details").eq("id", request.order_id).maybeSingle();
      const done = partPayments(row.data).find((p) => p.id === String(rawBody?.idempotency_key || ""));
      if (!done) body = { ...body, request_id: undefined };
    }
  }
  const activeRequest = body?.request_id ? requestId : "";
  const orderId = String(body?.order_id || "").trim();
  const method = String(body?.method || "").trim().toUpperCase();
  const idempotencyKey = String(body?.idempotency_key || "").trim().slice(0, 64);
  const reference = text(body?.reference, 60);
  if (!orderId || !idempotencyKey) return fail(400, "order_id and idempotency_key are required");
  if (!METHODS.includes(method)) return fail(400, "Pick a payment method.");
  if (NEEDS_REFERENCE.includes(method) && !reference) return fail(400, "Enter the reference number.");

  for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
    const { data: row, error: rowErr } = await admin
      .from("restaurant_table_bookings")
      .select("id, order_items, order_details, total_amount, tip_amount, payment_status, booking_status, updated_at, account_id")
      .eq("id", orderId)
      .eq("restaurant_id", restaurantId)
      .maybeSingle();
    if (rowErr) return fail(400, rowErr.message);
    if (!row?.id) return fail(404, "Order not found.");

    const state = splitState(row);
    const existing = state.payments.find((p) => p.id === idempotencyKey);
    if (existing) {
      if (requestId) await markRequestPaid(admin, restaurantId, requestId, userId, existing.no);
      return { status: 200, body: { ok: true, part: existing, remaining: state.remainingCents / 100, closed: isBillClosed(row), payments: state.payments } };
    }
    if (isBillClosed(row)) return fail(409, "This bill is already closed.");
    if (state.remainingCents <= 0 || !state.lines.length) return fail(400, "There is nothing left to pay on this bill.");
    if (state.payments.length >= MAX_PARTS) return fail(400, "Too many split payments on this bill.");
    if (await heldPromo(admin, restaurantId, orderId)) return fail(409, "Remove the promo code before splitting the bill.");

    let pay = body;
    const kind = splitKind(state.payments);
    const guestId = body?.guest_id ? String(body.guest_id) : "";
    let toward = false;
    if (guestId && (body?.toward === true || (body?.amount != null && body?.amount !== ""))) {
      const guest = guestsOf(row).find((g) => g.id === guestId);
      if (!guest) return fail(404, "This guest is no longer on the bill.");
      if (kind === "amount") return fail(409, "This bill is being split by amount. Continue by amount.");
      const free = await withoutHeld(admin, restaurantId, orderId, state, activeRequest);
      const heldForGuest = free.lines.some((l, i) => (l.guest_id || null) === guestId && l.open_qty !== state.lines[i].open_qty);
      if (heldForGuest) return fail(409, `${guest.name}'s bill is waiting on the POS. Take the payment from that bill, or cancel it first.`);
      const due = guestDue(free, guestId);
      const want = cents(body.amount);
      if (!Number.isInteger(want) || want < 1 || want > due) return fail(400, due > 0 ? `Enter an amount up to ${(due / 100).toFixed(2)} for ${guest.name}.` : `Nothing is left to pay for ${guest.name}.`);
      if (want === due) pay = { ...body, items: openLinesFor(free, guestId), amount: undefined };
      else {
        toward = true;
        pay = { ...body, items: undefined, amount: want / 100 };
      }
    } else if (guestId || body?.rest === true) {
      const guest = guestId ? guestsOf(row).find((g) => g.id === guestId) : null;
      if (guestId && !guest) return fail(404, "This guest is no longer on the bill.");
      const free = await withoutHeld(admin, restaurantId, orderId, state, activeRequest);
      if (!guestId && kind === "amount") {
        if (free.remainingCents <= 0) return fail(409, "Everything left on this bill is waiting on the POS.");
        pay = { ...body, items: undefined, amount: free.remainingCents / 100 };
      } else {
        const lines = openLinesFor(free, guestId || null, !guestId);
        if (!lines.length) return fail(400, guest ? `Nothing is left to pay for ${guest.name}.` : "There is nothing left to pay on this bill.");
        pay = { ...body, items: lines, amount: undefined };
      }
    }
    const byItems = Array.isArray(pay?.items) && pay.items.length > 0;
    if (kind === "amount" && byItems) return fail(409, "This bill is being split by amount. Continue by amount.");
    if (kind === "items" && !byItems && !toward) return fail(409, "This bill is being split by items. Continue by items.");

    let items = null;
    let amountCents;
    let creditUsed = null;
    if (byItems) {
      const picked = pickItems(pay.items, state.lines);
      if (picked.error) return fail(400, picked.error);
      const net = applyCredit(picked, state.lines, state.payments, state.remainingCents, state.fixedOff);
      if (net.error) return fail(400, net.error);
      items = picked.items;
      amountCents = net.amountCents;
      creditUsed = net.used;
    } else {
      amountCents = cents(pay?.amount);
      if (!Number.isInteger(amountCents) || amountCents < 1 || amountCents > state.remainingCents) {
        return fail(400, "Enter an amount up to what is left to pay.");
      }
    }

    const tipCents = cents(body?.tip_amount);
    if ((method === "ACCOUNT" || method === "CASH") && tipCents > 0) return fail(400, method === "CASH" ? "Tips can't be added to cash payments." : "Tips can't be put on a customer account.");
    let account = null;
    if (method === "ACCOUNT") {
      if (row.account_id && row.account_id !== String(body?.account_id || "")) return fail(409, "This bill is already on another customer's account.");
      const check = await checkCharge(admin, restaurantId, body?.account_id, amountCents);
      if (check.error) return fail(409, check.error);
      account = check.account;
    }
    if (!Number.isInteger(tipCents) || tipCents < 0 || tipCents > Math.max(amountCents, MAX_TIP_CENTS)) {
      return fail(400, "Invalid tip amount.");
    }
    const chargeCents = amountCents + tipCents;
    if (body?.paid_cents !== undefined && Number(body.paid_cents) !== chargeCents) return fail(409, "amount_mismatch");
    const receivedCents = method === "CASH" ? cents(body?.amount_received ?? chargeCents / 100) : chargeCents;
    if (!Number.isFinite(receivedCents) || receivedCents < chargeCents || receivedCents > chargeCents + 10_000_000) {
      return fail(400, "Amount received is less than this payment.");
    }

    const at = new Date().toISOString();
    const paidFor = items ? guestOfItems(items, state.lines, guestsOf(row)) : toward ? guestsOf(row).find((g) => g.id === guestId) || null : null;
    const gateway = gatewayRecord(body?.gateway, terminalId);
    // One person's share of an amount split can be paid in pieces, each with its
    // own method (half cash, half card). The POS tags each piece with the share
    // it belongs to so it can tell "person 2, still owes 250" from "person 3".
    // Bookkeeping only: the amount checks above already apply to every piece.
    const shareNo = Number(body?.share);
    const shareTotalCents = cents(body?.share_total);
    const share =
      !items && !toward && Number.isInteger(shareNo) && shareNo >= 1 && shareNo <= MAX_PARTS &&
      Number.isInteger(shareTotalCents) && shareTotalCents >= amountCents && shareTotalCents <= state.billCents
        ? { share: shareNo, share_total: shareTotalCents / 100 }
        : null;
    const part = {
      ...(account ? { account_id: account.id, account_name: account.name } : {}),
      id: idempotencyKey,
      no: state.payments.length + 1,
      method,
      amount: amountCents / 100,
      tip: tipCents / 100,
      received: receivedCents / 100,
      change: (receivedCents - chargeCents) / 100,
      ...(items ? { items } : {}),
      ...(creditUsed ? { credit_used: creditUsed } : {}),
      ...(paidFor ? { guest_id: paidFor.id, guest: paidFor.name } : {}),
      ...(activeRequest ? { request_id: activeRequest } : {}),
      ...(share || {}),
      reference: reference || gateway?.rrn || gateway?.auth_code || null,
      ...(gateway ? { gateway } : {}),
      ...(rawBody?.external === true || body?.external === true ? { external: true } : {}),
      by: userId,
      at,
    };
    const payments = [...state.payments, part];
    const remainingCents = state.remainingCents - amountCents;
    const closed = remainingCents === 0;
    const prevDetails = details(row);
    const totalTipCents = cents(row.tip_amount) + tipCents;
    const patch = {
      ...(account ? { account_id: account.id } : {}),
      order_details: { ...prevDetails, payments },
      tip_amount: totalTipCents / 100,
      updated_at: at,
    };
    if (closed) {
      const summary = closingPayment(payments, state.billCents, totalTipCents, userId, at, idempotencyKey);
      patch.payment_status = "PAID";
      patch.booking_status = "COMPLETED";
      patch.payment_method = summary.method;
      patch.payment_reference = payments.map((p) => p.reference).filter(Boolean).join(", ").slice(0, 200) || null;
      patch.order_details.payment = summary;
    }

    const { data: updated, error: upErr } = await admin
      .from("restaurant_table_bookings")
      .update(patch)
      .eq("id", orderId)
      .eq("restaurant_id", restaurantId)
      .eq("updated_at", row.updated_at)
      .not("payment_status", "in", "(PAID,COMPLETED)")
      .select("id");
    if (upErr) return fail(400, upErr.message);
    if (updated?.length) {
      if (activeRequest && partialOf) {
        await admin
          .from("pos_payment_requests")
          .update({ amount: (partialOf - amountCents) / 100, updated_at: at })
          .eq("id", activeRequest)
          .eq("restaurant_id", restaurantId)
          .eq("status", "pending");
      } else if (activeRequest) {
        await markRequestPaid(admin, restaurantId, activeRequest, userId, part.no);
      }
      await fitRequests(admin, restaurantId, orderId, splitState({ ...row, order_details: patch.order_details }));
      return { status: 200, body: { ok: true, part, remaining: remainingCents / 100, closed, payments } };
    }
  }
  return fail(409, "This bill changed while paying. Check it and try again.");
}
