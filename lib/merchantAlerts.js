"use client";

/**
 * Gets a merchant's attention when something new arrives while they are not looking at the
 * dashboard: working in their till software, another app, or another browser tab.
 *
 * - Dashboard visible and focused: nothing here; the in-page pop-up already shows it.
 * - Otherwise: a desktop (system) notification, if the merchant allowed them, and the browser
 *   tab title flashes with a count until they come back.
 *
 * Partner dashboard (web) only; the POS/cashier pages and the Partner App don't use this.
 */

const FLASH_MS = 1200;
const DISMISSED_KEY = "pp_desktop_alerts_dismissed";

let baseTitle = "";
let unseen = 0;
let latest = "";
let flashTimer = null;
let showingAlert = false;
let listening = false;
const open = new Set();

function isAway() {
  return document.visibilityState !== "visible" || !document.hasFocus();
}

function stopFlashing() {
  if (flashTimer) window.clearInterval(flashTimer);
  flashTimer = null;
  if (showingAlert && baseTitle) document.title = baseTitle;
  showingAlert = false;
  baseTitle = "";
  unseen = 0;
  open.forEach((n) => {
    try {
      n.close();
    } catch {}
  });
  open.clear();
}

function listenForReturn() {
  if (listening) return;
  listening = true;
  const back = () => {
    if (!isAway()) stopFlashing();
  };
  window.addEventListener("focus", back);
  document.addEventListener("visibilitychange", back);
}

function flash() {
  if (flashTimer) return;
  baseTitle = document.title;
  flashTimer = window.setInterval(() => {
    showingAlert = !showingAlert;
    document.title = showingAlert ? `(${unseen}) ${latest}` : baseTitle;
  }, FLASH_MS);
}

export function desktopAlertsSupported() {
  return typeof window !== "undefined" && "Notification" in window && window.isSecureContext;
}

export function desktopAlertsPermission() {
  return desktopAlertsSupported() ? Notification.permission : "unsupported";
}

export async function enableDesktopAlerts() {
  if (!desktopAlertsSupported()) return "unsupported";
  try {
    return await Notification.requestPermission();
  } catch {
    return Notification.permission;
  }
}

export function desktopAlertsPromptDismissed() {
  try {
    return localStorage.getItem(DISMISSED_KEY) === "1";
  } catch {
    return false;
  }
}

export function dismissDesktopAlertsPrompt() {
  try {
    localStorage.setItem(DISMISSED_KEY, "1");
  } catch {}
}

/**
 * @param {{ key: string, title: string, body?: string }} alert
 *   key: unique per item (e.g. "booking:<id>"), so the same item never notifies twice.
 */
export function alertMerchant({ key, title, body = "" }) {
  if (typeof window === "undefined" || !isAway()) return;
  listenForReturn();

  unseen += 1;
  latest = title;
  flash();

  if (desktopAlertsPermission() !== "granted") return;
  try {
    const n = new Notification(title, {
      body,
      tag: key,
      icon: "/icon.png",
      requireInteraction: true,
    });
    n.onclick = () => {
      window.focus();
      n.close();
    };
    n.onclose = () => open.delete(n);
    open.add(n);
  } catch {
    // Some browsers only allow notifications from a service worker; the title flash still works.
  }
}
