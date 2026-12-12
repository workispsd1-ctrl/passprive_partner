"use client";

import { toast } from "sonner";

/**
 * Tells the merchant about a new booking/order, collection or payment on the partner dashboard
 * (web only; the POS/cashier pages and the Partner App don't use this).
 *
 * Every alert does three things:
 * 1. Toast on whatever dashboard tab is open. While the merchant is away it stays until
 *    dismissed, so it's still there when they come back.
 * 2. Desktop (system) notification while the merchant is away (on their till software,
 *    another app or another tab), if they allowed notifications. Clicking it brings the
 *    dashboard to the front.
 * 3. Gmail-style browser tab: "(3) PassPrive - Partner Dashboard" plus a red count on the tab
 *    icon, until the merchant comes back to the dashboard.
 */

const VISIBLE_MS = 15000;
const DISMISSED_KEY = "pp_desktop_alerts_dismissed";
const COUNT_PREFIX = /^\(\d+\+?\) /;

let unseen = 0;
let listening = false;
let titleObserver = null;
let iconLinks = null; // [{ el, href }]: the page's own icons, restored when the count clears
let iconImage = null;
const openNotifications = new Set();

function isAway() {
  return document.visibilityState !== "visible" || !document.hasFocus();
}

/* ---------------- Tab title + favicon badge ---------------- */

function countLabel() {
  return unseen > 99 ? "99+" : String(unseen);
}

function applyTitle() {
  const base = document.title.replace(COUNT_PREFIX, "");
  const next = unseen > 0 ? `(${countLabel()}) ${base}` : base;
  if (document.title !== next) document.title = next;
}

// Next.js resets <title> on navigation; keep the count on it while there is one.
function watchTitle() {
  if (titleObserver) return;
  const el = document.querySelector("title");
  if (!el) return;
  titleObserver = new MutationObserver(() => {
    if (unseen > 0 && !COUNT_PREFIX.test(document.title)) applyTitle();
  });
  titleObserver.observe(el, { childList: true, characterData: true, subtree: true });
}

function pageIconLinks() {
  if (!iconLinks) {
    iconLinks = [...document.querySelectorAll('link[rel~="icon"], link[rel="shortcut icon"]')].map((el) => ({
      el,
      href: el.getAttribute("href"),
    }));
  }
  return iconLinks;
}

function loadIcon() {
  if (iconImage) return Promise.resolve(iconImage);
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      iconImage = img;
      resolve(img);
    };
    img.onerror = () => resolve(null);
    img.src = "/icon.png?v=2";
  });
}

async function applyFavicon() {
  const links = pageIconLinks();
  if (!links.length) return;
  if (unseen <= 0) {
    links.forEach(({ el, href }) => href && el.setAttribute("href", href));
    return;
  }
  const img = await loadIcon();
  if (unseen <= 0) return; // cleared while the icon loaded
  const size = 64;
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  if (img) ctx.drawImage(img, 0, 0, size, size);

  const label = countLabel();
  const r = label.length > 1 ? 24 : 20;
  const cx = size - r;
  const cy = r;
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.fillStyle = "#d93025";
  ctx.fill();
  ctx.lineWidth = 4;
  ctx.strokeStyle = "#ffffff";
  ctx.stroke();
  ctx.fillStyle = "#ffffff";
  ctx.font = `bold ${label.length > 2 ? 18 : label.length > 1 ? 24 : 30}px Arial, sans-serif`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(label, cx, cy + 2);

  const url = canvas.toDataURL("image/png");
  links.forEach(({ el }) => el.setAttribute("href", url));
}

function updateTab() {
  applyTitle();
  applyFavicon();
}

function clearUnseen() {
  if (unseen === 0 && !openNotifications.size) return;
  unseen = 0;
  updateTab();
  openNotifications.forEach((n) => {
    try {
      n.close();
    } catch {}
  });
  openNotifications.clear();
}

function listenForReturn() {
  if (listening) return;
  listening = true;
  const back = () => {
    if (!isAway()) clearUnseen();
  };
  window.addEventListener("focus", back);
  document.addEventListener("visibilitychange", back);
  watchTitle();
}

/* ---------------- Desktop notifications ---------------- */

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

function notifyDesktop({ key, title, body, onView }) {
  if (desktopAlertsPermission() !== "granted") return;
  try {
    const n = new Notification(title, { body, tag: key, icon: "/icon.png", requireInteraction: true });
    n.onclick = () => {
      window.focus();
      n.close();
      onView?.();
    };
    n.onclose = () => openNotifications.delete(n);
    openNotifications.add(n);
  } catch {
    // Some browsers only allow notifications from a service worker; the toast and tab count still work.
  }
}

/* ---------------- Entry point ---------------- */

/**
 * @param {{ key: string, title: string, body?: string, tone?: "info" | "success", onView?: () => void, viewLabel?: string }} alert
 *   key: unique per item (e.g. "booking:<id>"), so the same item never alerts twice.
 */
export function alertMerchant({ key, title, body = "", tone = "info", onView, viewLabel = "View" }) {
  if (typeof window === "undefined") return;
  listenForReturn();
  const away = isAway();

  const show = tone === "success" ? toast.success : toast.info;
  show(title, {
    id: key,
    description: body || undefined,
    duration: away ? Infinity : VISIBLE_MS,
    closeButton: true,
    action: onView
      ? {
          label: viewLabel,
          onClick: () => {
            toast.dismiss(key);
            onView();
          },
        }
      : undefined,
  });

  if (!away) return;
  unseen += 1;
  updateTab();
  notifyDesktop({ key, title, body, onView });
}
