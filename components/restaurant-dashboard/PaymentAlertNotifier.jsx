"use client";

import { useEffect, useRef } from "react";
import { useRouter } from "next/navigation";
import { supabaseBrowser } from "@/lib/supabaseBrowser";
import { useI18n } from "@/lib/i18n";
import { useTillPush } from "@/lib/useTillPush";
import { alertMerchant } from "@/lib/merchantAlerts";

const LOOKBACK_MS = 120000;

export function paymentTypeKey(p) {
  if (p.payment_context === "TABLE_ORDERS") return "payments.type.table";
  return p.is_order ? "payments.type.order" : "payments.type.bill";
}

export function money(amount, currency = "MUR") {
  return `${currency} ${Number(amount || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export default function PaymentAlertNotifier() {
  const router = useRouter();
  const { t } = useI18n();
  // Read inside the polling closure, so a language change applies to the next toast.
  const tRef = useRef(t);
  const routerRef = useRef(router);
  useEffect(() => {
    tRef.current = t;
    routerRef.current = router;
  }, [t, router]);
  const seenRef = useRef(new Set());
  const sinceRef = useRef(null);
  const pullRef = useRef(null);
  useTillPush(() => pullRef.current?.(), ["payment_sessions"], { background: true });
  const audioRef = useRef(null);
  const unlockedRef = useRef(false);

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

    const chime = async () => {
      if (!unlockedRef.current) return;
      try {
        audio.currentTime = 0;
        await audio.play();
        window.setTimeout(() => {
          audio.pause();
          audio.currentTime = 0;
        }, 2500);
      } catch {}
    };

    let active = true;
    let timer = null;

    const fetchPayments = (since, limit) =>
      supabaseBrowser.rpc("partner_recent_payments", { p_restaurant_id: null, p_since: since, p_limit: limit });

    const poll = async () => {
      if (!sinceRef.current) return;
      const from = new Date(sinceRef.current.getTime() - LOOKBACK_MS).toISOString();
      const { data, error } = await fetchPayments(from, 50);
      if (!active || error || !Array.isArray(data) || data.length === 0) return;
      const fresh = data.filter((p) => !seenRef.current.has(p.id)).reverse();
      data.forEach((p) => seenRef.current.add(p.id));
      const newest = new Date(data[0].paid_at);
      if (newest > sinceRef.current) sinceRef.current = newest;
      if (!fresh.length) return;
      const tr = tRef.current;
      fresh.forEach((p) =>
        alertMerchant({
          key: `payment:${p.id}`,
          tone: "success",
          title: `${tr("payments.received")}: ${money(p.amount, p.currency)}`,
          body: [tr(paymentTypeKey(p)), p.customer || tr("common.customer"), p.restaurant_name || ""].filter(Boolean).join(" · "),
          viewLabel: tr("payments.viewAll"),
          onView: () => routerRef.current.push("/restaurant/transactions"),
        })
      );
      chime();
    };

    const boot = async () => {
      const { data } = await supabaseBrowser.auth.getUser();
      if (!active || !data?.user) return;
      const { data: latest, error } = await fetchPayments(null, 50);
      if (!active || error) return;
      (latest || []).forEach((p) => seenRef.current.add(p.id));
      sinceRef.current = latest?.[0]?.paid_at ? new Date(latest[0].paid_at) : new Date();
      pullRef.current = poll;
    };

    boot();

    return () => {
      active = false;
      if (timer) window.clearInterval(timer);
      window.removeEventListener("pointerdown", unlock);
      window.removeEventListener("keydown", unlock);
      try {
        audio.pause();
      } catch {}
    };
  }, []);

  // New payments are shown as toasts (see alertMerchant above); nothing is rendered here.
  return null;
}
