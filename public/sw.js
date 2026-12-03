// =====================================================================
// Service Worker: ブラウザPush通知の受信・表示のみを担当
// =====================================================================

self.addEventListener("push", (event) => {
  let data = { title: "トマト観察ログ", body: "" };
  try {
    data = event.data.json();
  } catch (e) {
    data.body = event.data ? event.data.text() : "";
  }

  const options = {
    body: data.body || "",
    icon: "/icon.png",
    badge: "/icon.png",
    data: { url: data.image ? data.image : "/" },
  };

  event.waitUntil(self.registration.showNotification(data.title || "トマト観察ログ", options));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = event.notification.data?.url || "/";
  event.waitUntil(clients.openWindow(url));
});
