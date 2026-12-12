"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { supabaseBrowser } from "@/lib/supabaseBrowser";
import { alertMerchant } from "@/lib/merchantAlerts";
import AppointmentActions, { APPOINTMENT_SELECT, guestConfirmedInfo, servicesLabel, slotLabel } from "./AppointmentActions";

export default function AppointmentAlert() {
  const router = useRouter();
  const [queue, setQueue] = useState([]);
  const seenRef = useRef(new Set());

  const load = useCallback(async () => {
    const { data, error } = await supabaseBrowser
      .from("store_orders")
      .select(APPOINTMENT_SELECT)
      .eq("service_type", "APPOINTMENT")
      .in("status", ["NEW", "PLACED"])
      .is("partner_seen_at", null)
      .gte("slot_start_at", new Date().toISOString())
      .order("created_at", { ascending: true })
      .limit(20);
    if (error) return;
    const pending = (data || []).filter((a) => a.cover_request_status !== "requested");
    for (const a of pending) {
      if (seenRef.current.has(a.id)) continue;
      seenRef.current.add(a.id);
      alertMerchant({
        key: `appointment:${a.id}`,
        title: "New appointment",
        body: [a.customer_name || "Guest", slotLabel(a.slot_start_at), a.stores?.name || ""].filter(Boolean).join(" · "),
        onView: () => router.push("/store-partner/appointments"),
      });
    }
    setQueue(pending);
  }, [router]);

  useEffect(() => {
    load();
    // Keeps checking while the merchant is in another tab or app, so the alert can reach them.
    const timer = setInterval(load, 20000);
    const onVisible = () => document.visibilityState === "visible" && load();
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [load]);

  const active = queue[0];
  if (!active) return null;
  const confirmed = guestConfirmedInfo(active);

  return (
    <div className="fixed inset-0 z-[90] flex items-center justify-center bg-black/40 p-4">
      <div className={`w-full max-w-lg overflow-hidden rounded-2xl bg-white shadow-xl ${confirmed ? "border border-green-300" : ""}`}>
        <div className={`border-b px-5 py-4 ${confirmed ? "border-green-200 bg-green-50" : "border-amber-200 bg-amber-50"}`}>
          <h3 className={`text-lg font-semibold ${confirmed ? "text-green-900" : "text-amber-900"}`}>
            {confirmed ? "Appointment confirmed" : String(active.status).toUpperCase() === "NEW" ? "New appointment request" : "New appointment"}
          </h3>
          {confirmed?.paid ? (
            <p className="text-sm font-medium text-green-800">Guest paid MUR {confirmed.paid.toLocaleString("en-US")} cover charge</p>
          ) : null}
          {confirmed?.acceptedTime ? (
            <p className="text-sm font-medium text-green-800">Guest accepted the new time: {confirmed.acceptedTime}</p>
          ) : null}
          <p className={`text-xs ${confirmed ? "text-green-800" : "text-amber-800"}`}>
            {active.stores?.name || "Your store"}
            {queue.length > 1 ? ` · ${queue.length - 1} more waiting` : ""}
          </p>
        </div>
        <div className="grid grid-cols-1 gap-2 px-5 py-4 text-sm text-gray-700 sm:grid-cols-2">
          <div><span className="font-medium text-gray-900">Guest:</span> {active.customer_name || "—"}</div>
          <div><span className="font-medium text-gray-900">Phone:</span> {active.customer_phone || "—"}</div>
          <div><span className="font-medium text-gray-900">When:</span> {slotLabel(active.slot_start_at)}</div>
          <div><span className="font-medium text-gray-900">Code:</span> {active.order_no || "—"}</div>
          <div className="sm:col-span-2"><span className="font-medium text-gray-900">Services:</span> {servicesLabel(active.items)}</div>
          {active.notes ? <div className="sm:col-span-2"><span className="font-medium text-gray-900">Note:</span> {active.notes}</div> : null}
          {Number(active.cover_charge_amount) > 0 ? (
            <div className="sm:col-span-2 text-xs text-gray-500">Guest prepaid MUR {Number(active.cover_charge_amount)} · comes off their bill</div>
          ) : null}
        </div>
        <div className="border-t border-gray-100 bg-gray-50 px-5 py-4">
          <AppointmentActions appointment={active} onDone={load} />
        </div>
      </div>
    </div>
  );
}
