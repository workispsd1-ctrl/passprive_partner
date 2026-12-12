"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { CircleCheck, ShoppingBag, X } from "lucide-react";
import { supabaseBrowser } from "@/lib/supabaseBrowser";
import { fetchMyStoreIds } from "@/lib/store-partner/stores";
import { alertMerchant } from "@/lib/merchantAlerts";

/**
 * Store dashboard pop-up for new collection (pickup) orders and payments.
 * It keeps checking while the merchant is in their till software or another tab, so a
 * desktop notification and a flashing tab title can tell them to come back.
 */

const POLL_MS = 15000;
const PAID = ["FINALIZED", "VERIFIED_SUCCESS"];

const money = (amount, currency = "MUR") =>
  `${currency || "MUR"} ${Number(amount || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export default function StoreActivityAlert() {
  const router = useRouter();
  const [queue, setQueue] = useState([]);
  const storeIdsRef = useRef([]);
  const storeNamesRef = useRef(new Map());
  const seenRef = useRef(new Set());
  const paymentsSinceRef = useRef(null);
  const audioRef = useRef(null);
  const unlockedRef = useRef(false);

  const chime = useCallback(async () => {
    const audio = audioRef.current;
    if (!audio || !unlockedRef.current) return;
    try {
      audio.currentTime = 0;
      await audio.play();
      window.setTimeout(() => {
        audio.pause();
        audio.currentTime = 0;
      }, 2500);
    } catch {}
  }, []);

  useEffect(() => {
    const audio = new Audio("/sound.wav");
    audio.preload = "auto";
    audioRef.current = audio;
    const unlock = async () => {
      if (unlockedRef.current) return;
      try {
        audio.muted = true;
        await audio.play();
        audio.pause();
        audio.currentTime = 0;
        audio.muted = false;
        unlockedRef.current = true;
      } catch {
        audio.muted = false;
      }
    };
    window.addEventListener("pointerdown", unlock);
    window.addEventListener("keydown", unlock);
    return () => {
      window.removeEventListener("pointerdown", unlock);
      window.removeEventListener("keydown", unlock);
      try {
        audio.pause();
      } catch {}
    };
  }, []);

  useEffect(() => {
    let active = true;
    let timer = null;

    const storeName = (id) => storeNamesRef.current.get(String(id)) || "";

    const fetchCollections = () =>
      supabaseBrowser
        .from("store_orders")
        .select("id, store_id, order_no, customer_name, total_amount, created_at")
        .in("store_id", storeIdsRef.current)
        .eq("order_flow", "PREMIUM")
        .in("status", ["NEW", "PLACED"])
        .is("partner_seen_at", null)
        .order("created_at", { ascending: true })
        .limit(20);

    const fetchPayments = (since) => {
      let q = supabaseBrowser
        .from("payment_sessions")
        .select("id, store_id, amount_major, currency_code, status, verified_at, updated_at")
        .in("store_id", storeIdsRef.current)
        .in("status", PAID)
        .order("updated_at", { ascending: false })
        .limit(20);
      if (since) q = q.gt("updated_at", since);
      return q;
    };

    const pull = async ({ announce }) => {
      if (!storeIdsRef.current.length) return;
      const [orders, payments] = await Promise.all([fetchCollections(), fetchPayments(paymentsSinceRef.current)]);
      if (!active) return;

      const fresh = [];
      for (const o of orders.data || []) {
        const key = `collection:${o.id}`;
        if (seenRef.current.has(key)) continue;
        seenRef.current.add(key);
        fresh.push({ key, kind: "collection", id: o.id, title: "New collection order", amount: o.total_amount, ref: o.order_no, customer: o.customer_name, store: storeName(o.store_id) });
      }
      const paid = payments.data || [];
      if (paid.length) paymentsSinceRef.current = paid[0].updated_at;
      for (const p of [...paid].reverse()) {
        const key = `payment:${p.id}`;
        if (seenRef.current.has(key)) continue;
        seenRef.current.add(key);
        // The first pull only records what already happened; payments are announced from then on.
        if (!announce) continue;
        fresh.push({ key, kind: "payment", id: p.id, title: "Payment received", amount: p.amount_major, currency: p.currency_code, store: storeName(p.store_id) });
      }
      if (!fresh.length) return;

      fresh.forEach((item) =>
        alertMerchant({
          key: item.key,
          title: item.kind === "payment" ? `Payment received: ${money(item.amount, item.currency)}` : item.title,
          body: [item.ref ? `#${item.ref}` : "", item.customer || "", item.store].filter(Boolean).join(" · "),
        })
      );
      setQueue((prev) => [...prev, ...fresh]);
      chime();
    };

    const boot = async () => {
      const { data } = await supabaseBrowser.auth.getUser();
      if (!active || !data?.user) return;
      const ids = await fetchMyStoreIds(data.user.id).catch(() => []);
      if (!active || !ids.length) return;
      storeIdsRef.current = ids;
      const { data: stores } = await supabaseBrowser.from("stores").select("id, name").in("id", ids);
      storeNamesRef.current = new Map((stores || []).map((s) => [String(s.id), s.name]));
      await pull({ announce: false });
      // Runs whether or not the tab is visible: this is what reaches a merchant who is elsewhere.
      timer = window.setInterval(() => pull({ announce: true }), POLL_MS);
    };

    boot();
    return () => {
      active = false;
      if (timer) window.clearInterval(timer);
    };
  }, [chime]);

  const current = queue[0];
  if (!current) return null;

  const dismiss = () => setQueue((prev) => prev.slice(1));
  const open = () => {
    dismiss();
    router.push(current.kind === "collection" ? "/store-partner/pickup-orders" : "/store-partner/transactions");
  };
  const isPayment = current.kind === "payment";

  return (
    <div role="status" aria-live="polite" className="fixed bottom-4 right-4 z-[110] w-[calc(100%-2rem)] max-w-sm">
      <div className={`overflow-hidden rounded-2xl border bg-white shadow-2xl ${isPayment ? "border-green-200" : "border-indigo-200"}`}>
        <div className="flex items-start gap-3 p-4">
          <span className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-full ${isPayment ? "bg-green-50" : "bg-indigo-50"}`}>
            {isPayment ? <CircleCheck className="h-6 w-6 text-green-600" /> : <ShoppingBag className="h-6 w-6 text-indigo-600" />}
          </span>
          <div className="min-w-0 flex-1">
            <div className={`text-xs font-semibold uppercase tracking-wide ${isPayment ? "text-green-700" : "text-indigo-700"}`}>{current.title}</div>
            {current.amount ? <div className="mt-0.5 text-2xl font-bold text-gray-900">{money(current.amount, current.currency)}</div> : null}
            <div className="mt-1 truncate text-sm text-gray-600">
              {[current.ref ? `#${current.ref}` : "", current.customer || ""].filter(Boolean).join(" · ") || (isPayment ? "In-app payment" : "Customer order")}
            </div>
            {current.store ? <div className="truncate text-xs text-gray-400">{current.store}</div> : null}
          </div>
          <button type="button" onClick={dismiss} aria-label="Dismiss" className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-gray-400 hover:bg-gray-100 hover:text-gray-700">
            <X className="h-4 w-4" />
          </button>
        </div>
        <div className="flex items-center justify-between gap-2 border-t border-gray-100 bg-gray-50 px-4 py-2.5">
          <span className="text-xs text-gray-500">{queue.length > 1 ? `${queue.length - 1} more` : ""}</span>
          <button type="button" onClick={open} className="rounded-lg bg-gray-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-gray-800">
            {isPayment ? "View transactions" : "View order"}
          </button>
        </div>
      </div>
    </div>
  );
}
