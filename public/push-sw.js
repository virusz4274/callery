// Imported by Serwist. A subscription alone cannot identify the currently signed-in user.
self.addEventListener('push', event => {
    event.waitUntil(showCurrentNotification(event));
});

async function showCurrentNotification(event) {
    try {
        const notificationId = event.data?.json()?.notificationId;
        if (!notificationId) return;
        const subscription = await self.registration.pushManager.getSubscription();
        if (!subscription) return;
        const response = await fetch('/api/notifications/subscribe', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ status: subscription.toJSON(), notificationId }),
        });
        if (!response.ok) return;
        const { preview } = await response.json();
        if (!preview) return;
        await self.registration.showNotification(preview.title, {
            body: preview.body,
            icon: '/icons/callery/android-chrome-192x192.png',
            badge: '/icons/callery/android-chrome-192x192.png',
            tag: 'callery-notification',
            data: { url: preview.url },
            vibrate: [200, 100, 200],
            requireInteraction: true,
        });
    } catch {
        // No private previews when the account or delivery cannot be confirmed.
    }
}

self.addEventListener('notificationclick', (event) => {
    console.log('[Service Worker] Notification click Received.');
    event.notification.close();

    const target = new URL(event.notification.data?.url || '/', self.location.origin);
    const url = target.origin === self.location.origin ? target.href : self.location.origin;

    event.waitUntil(
        clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientList) => {
            // Focus on existing window if available
            for (const client of clientList) {
                if (client.url.includes(self.location.origin) && 'focus' in client) {
                    return client.focus().then(() => client.navigate(url));
                }
            }
            // Open new window if no existing window
            if (clients.openWindow) {
                return clients.openWindow(url);
            }
        })
    );
});
