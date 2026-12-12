"use client";

import { useCallback, useEffect, useRef } from "react";
import { useRouter } from "next/navigation";
import { supabaseBrowser } from "@/lib/supabaseBrowser";
import { fetchMyStoreIds } from "@/lib/store-partner/stores";
import { alertMerchant } from "@/lib/merchantAlerts";

/**
 * Toasts on any store dashboard tab for new collection (pickup) orders and payments.
 * It keeps checking while the merchant is on their till or another tab, so the toast is
 * waiting for them when they come back.
 */

const POLL_MS = 15000;
const PAID = ["FINALIZED", "VERIFIED_SUCCESS"];

const money = (amount, currency = "MUR") =>
  `${currency || "MUR"} ${Number(amount || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export default function StoreActivityAlert() {
  const router = useRouter();
  const routerRef = useRef(router);
  useEffect(() => {
    routerRef.current = router;
  }, [router]);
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

      fresh.forEach((item) => {
        const isPayment = item.kind === "payment";
        alertMerchant({
          key: item.key,
          tone: isPayment ? "success" : "info",
          title: isPayment ? `Payment received: ${money(item.amount, item.currency)}` : item.title,
          body: [
            item.ref ? `#${item.ref}` : "",
            item.customer || "",
            !isPayment && item.amount ? money(item.amount) : "",
            item.store,
          ]
            .filter(Boolean)
            .join(" · "),
          viewLabel: isPayment ? "Transactions" : "View order",
          onView: () => routerRef.current.push(isPayment ? "/store-partner/transactions" : "/store-partner/pickup-orders"),
        });
      });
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

  return null;
}
