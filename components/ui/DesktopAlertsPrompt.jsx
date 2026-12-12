"use client";

import { useEffect, useState } from "react";
import { BellRing, X } from "lucide-react";
import {
  desktopAlertsPermission,
  desktopAlertsPromptDismissed,
  dismissDesktopAlertsPrompt,
  enableDesktopAlerts,
} from "@/lib/merchantAlerts";

/**
 * Asks once for permission to show desktop notifications. Browsers only allow this after
 * the merchant clicks, so it can't be switched on silently.
 */
export default function DesktopAlertsPrompt() {
  const [state, setState] = useState("hidden");

  useEffect(() => {
    const permission = desktopAlertsPermission();
    if (permission === "default" && !desktopAlertsPromptDismissed()) setState("ask");
    else if (permission === "denied" && !desktopAlertsPromptDismissed()) setState("blocked");
  }, []);

  if (state === "hidden") return null;

  const close = () => {
    dismissDesktopAlertsPrompt();
    setState("hidden");
  };

  const enable = async () => {
    const result = await enableDesktopAlerts();
    if (result === "granted") setState("hidden");
    else if (result === "denied") setState("blocked");
  };

  return (
    <div className="flex items-center gap-3 border-b border-amber-200 bg-amber-50 px-4 py-2 text-sm text-amber-900">
      <BellRing className="h-4 w-4 shrink-0" />
      <span className="flex-1">
        {state === "ask"
          ? "Get a desktop alert for new bookings, orders, collections and payments, even while you're on your till or another tab."
          : "Desktop alerts are blocked in this browser. Allow notifications for this site in the browser's address bar to get them."}
      </span>
      {state === "ask" ? (
        <button type="button" onClick={enable} className="rounded-lg bg-amber-900 px-3 py-1 text-xs font-semibold text-white hover:bg-amber-800">
          Turn on desktop alerts
        </button>
      ) : null}
      <button type="button" onClick={close} aria-label="Dismiss" className="rounded p-1 text-amber-700 hover:bg-amber-100">
        <X className="h-4 w-4" />
      </button>
    </div>
  );
}
