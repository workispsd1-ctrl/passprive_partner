import { NextResponse } from "next/server";
import { currentDay } from "@/lib/server/businessDay";
import { mauritiusDayRange } from "@/lib/server/billHistory";
import { loadSales, statsMenu } from "@/lib/server/tillStats";
import { areaTableNos, tillArea } from "@/lib/server/tillArea";
import { isQrPending } from "@/lib/server/printJobs";
import { isBillClosed } from "@/lib/server/tableBill";
import { requireTerminal, serverError } from "../_terminal";

const NO_ACCESS = /waiter|bearer|kitchen/;
const cents = (n) => Math.round(Number(n || 0) * 100);

function bucket() {
  return { total: 0, drinks: 0, food: 0 };
}

function addItems(into, items, menu) {
  for (const item of Array.isArray(items) ? items : []) {
    const line = cents(item?.line_total);
    const station = item?.station || (menu.get(String(item?.item_id || ""))?.kind === "Bar" ? "bar" : "kitchen");
    if (station === "bar") into.drinks += line;
    else into.food += line;
  }
}

const major = (b) => ({ total: b.total / 100, drinks: b.drinks / 100, food: b.food / 100 });

export async function POST(request) {
  try {
    const ctx = await requireTerminal(request);
    if (ctx.error) return ctx.error;
    if (NO_ACCESS.test(ctx.staffRole || "")) {
      return NextResponse.json({ ok: false, error: "forbidden" }, { status: 403 });
    }
    const { admin, restaurantId } = ctx;
    const day = mauritiusDayRange(new Date(Date.now() + 4 * 60 * 60 * 1000).toISOString().slice(0, 10));
    const [openDay, tableNos, { data: restaurant }] = await Promise.all([
      currentDay(admin, restaurantId).catch(() => null),
      tillArea(admin, ctx).then((area) => (area ? areaTableNos(admin, restaurantId, area.id) : null)),
      admin.from("restaurants").select("menu_json").eq("id", restaurantId).maybeSingle(),
    ]);
    const from = openDay?.opened_at || day.start;
    const [{ data: rows, error }, { sales }] = await Promise.all([
      admin
        .from("restaurant_table_bookings")
        .select("table_no,guest_count,total_amount,order_items,order_details,booking_status,payment_status")
        .eq("restaurant_id", restaurantId)
        .not("booking_status", "in", "(CANCELLED,PAID)")
        .not("payment_status", "in", "(PAID,COMPLETED)")
        .gt("table_no", 0)
        .limit(500),
      loadSales(admin, restaurantId, from, day.end, tableNos),
    ]);
    if (error) return serverError(error);

    const menu = statsMenu(restaurant?.menu_json);
    const open = (rows || []).filter((r) => !isBillClosed(r) && !isQrPending(r) && (!tableNos || tableNos.has(Number(r.table_no))));
    const inProgress = bucket();
    for (const r of open) {
      inProgress.total += cents(r.total_amount);
      addItems(inProgress, r.order_items, menu);
    }
    const sold = bucket();
    for (const s of sales) {
      const promo = (s.split || []).filter((p) => p.method === "PROMO").reduce((n, p) => n + cents(p.amount), 0);
      sold.total += s.amount - promo;
      addItems(sold, s.items, menu);
    }
    const total = { total: sold.total + inProgress.total, drinks: sold.drinks + inProgress.drinks, food: sold.food + inProgress.food };

    return NextResponse.json({
      ok: true,
      since: from,
      open_tables: new Set(open.map((r) => Number(r.table_no))).size,
      guests: open.reduce((n, r) => n + (Number(r.guest_count) || 0), 0),
      in_progress: major(inProgress),
      sold: major(sold),
      total: major(total),
    });
  } catch (error) {
    return serverError(error);
  }
}
