const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

export function blockInput(raw) {
  if (!raw || typeof raw !== "object" || !raw.mode || raw.mode === "none") return { block: null };
  if (raw.mode === "day") return { block: { start_time: null, end_time: null } };
  if (raw.mode !== "hours") return { error: "Pick how to block other bookings." };
  const from = String(raw.from || "").slice(0, 5);
  const to = String(raw.to || "").slice(0, 5);
  if (!TIME_RE.test(from) || !TIME_RE.test(to)) return { error: "Enter the hours to block, like 18:00 to 23:00." };
  if (from >= to) return { error: "The end of the blocked hours must be after the start." };
  return { block: { start_time: from, end_time: to } };
}

export function blockLabel(b) {
  if (!b) return "";
  return b.all_day || !b.start_time ? "the whole day" : `${String(b.start_time).slice(0, 5)}–${String(b.end_time).slice(0, 5)}`;
}

export async function slotBlocked(admin, restaurantId, date, time, excludeBookingId = null) {
  const { data, error } = await admin.rpc("booking_slot_blocked", {
    p_restaurant_id: restaurantId,
    p_date: String(date).slice(0, 10),
    p_time: String(time).slice(0, 5),
    p_exclude_booking: excludeBookingId,
  });
  if (error) throw error;
  return Array.isArray(data) && data.length ? data[0] : null;
}

export async function listBlocks(admin, restaurantId, from, to) {
  let query = admin
    .from("restaurant_booking_blocks")
    .select("id, block_date, start_time, end_time, reason, booking_id, created_at")
    .eq("restaurant_id", restaurantId)
    .order("block_date", { ascending: true })
    .order("start_time", { ascending: true, nullsFirst: true })
    .limit(200);
  if (from) query = query.gte("block_date", from);
  if (to) query = query.lte("block_date", to);
  const { data, error } = await query;
  if (error) throw error;
  return data || [];
}

export async function removeBlock(admin, restaurantId, id) {
  const { error } = await admin.from("restaurant_booking_blocks").delete().eq("id", String(id || "")).eq("restaurant_id", restaurantId);
  if (error) throw error;
}
