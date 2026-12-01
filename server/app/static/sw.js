"use strict";
// Service Worker: empfängt Web-Push-Nachrichten, auch wenn die WebApp geschlossen ist.

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("push", (event) => {
  let d = {};
  try {
    d = event.data ? event.data.json() : {};
  } catch {
    d = { body: event.data ? event.data.text() : "" };
  }
  const options = {
    body: d.body || "",
    tag: d.tag || "heizung",
    renotify: true,
    icon: "icon-192.png",
    badge: "badge-96.png",
    data: d,
    requireInteraction: d.level === "critical" || d.level === "reminder",
  };
  // Erinnerung vor der Abschaltung: direkt aus der Nachricht verlängern (Android/Desktop)
  if (d.level === "reminder" && d.heater) {
    options.actions = [
      { action: "extend60", title: "+1 h" },
      { action: "extend120", title: "+2 h" },
    ];
  }
  event.waitUntil(self.registration.showNotification(d.title || "Heizung", options));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const d = event.notification.data || {};

  if (event.action && event.action.startsWith("extend") && d.heater) {
    const minutes = event.action === "extend120" ? 120 : 60;
    event.waitUntil(
      fetch(`/api/heater/${encodeURIComponent(d.heater)}/extend`, {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ minutes }),
      })
        .then((r) => r.json().then((j) => ({ ok: r.ok && j.ok, msg: j.message || j.detail })))
        .catch(() => ({ ok: false, msg: "Verlängern fehlgeschlagen – bitte App öffnen" }))
        .then((res) =>
          self.registration.showNotification(d.title || "Heizung", {
            body: res.msg || (res.ok ? "Verlängert" : "Verlängern fehlgeschlagen"),
            tag: "extend-result",
            icon: "icon-192.png",
            badge: "badge-96.png",
          }),
        ),
    );
    return;
  }

  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((list) => {
      for (const c of list) if ("focus" in c) return c.focus();
      return self.clients.openWindow("/");
    }),
  );
});
