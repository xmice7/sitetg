/*
      ██╗          ██╗     ██╗
      ██║          ╚██╗   ██╔╝
      ██║           ╚██╗ ██╔╝ 
      ██║            ╚████╔╝  
      ██║             ╚██╔╝   
      ██║             ██╔██╗  
      ██║            ██╔╝ ╚██╗ 
      ██║           ██╔╝   ╚██╗
      ██████████╗  ██╔╝     ╚██╗
      ██████████║  ╚═╝       ╚═╝
      ╚═════════╝               
*/

const CACHE_NAME = 'fep-schedule-v20-system';
const OFFLINE_PAGE = './index.html';

const PRECACHE_URLS = [
    './',
    './index.html',
    './manifest.json',
    './script.js',
    './admin-system.js',
    './firebase-client.js',
    './logo-96.png',
    './icon-192.png',
    'https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&display=swap',
    'https://telegram.org/js/telegram-web-app.js',
    'https://www.gstatic.com/firebasejs/10.12.0/firebase-app.js',
    'https://www.gstatic.com/firebasejs/10.12.0/firebase-firestore.js'
];

const NETWORK_ONLY_PATTERNS = [
    'firebaseio.com',
    'firestore.googleapis.com',
    'firebase.googleapis.com'
];

self.addEventListener('install', (event) => {
    event.waitUntil(
        caches.open(CACHE_NAME).then((cache) =>
            Promise.allSettled(
                PRECACHE_URLS.map((url) =>
                    cache.add(url).catch((e) => {
                        console.warn('[SW] Не вдалось закешувати:', url, e.message);
                    })
                )
            )
        )
    );
    event.waitUntil(self.skipWaiting());
});

self.addEventListener('activate', (event) => {
    event.waitUntil(
        caches.keys().then((keys) =>
            Promise.all(
                keys
                    .filter(key => key.startsWith('fep-schedule-') && key !== CACHE_NAME)
                    .map((key) => {
                        console.log('[SW] Видаляємо старий кеш:', key);
                        return caches.delete(key);
                    })
            )
        )
    );
    event.waitUntil(self.clients.claim());
});

async function getCachedIndex(request) {
    return (
        (await caches.match(request)) ||
        (await caches.match(OFFLINE_PAGE)) ||
        (await caches.match('./index.html')) ||
        (await caches.match('/index.html')) ||
        (await caches.match('./')) ||
        (await caches.match('/'))
    );
}

// Instant Stale-While-Revalidate navigation: opens in ~10ms from cache even on weak/spotty mobile signal,
// while refreshing index.html silently in the background for next visit!
async function handleNavigation(request, event) {
    const cachedResponse = await getCachedIndex(request);

    const networkUpdate = fetch(request)
        .then(async (response) => {
            if (response && response.ok) {
                const cache = await caches.open(CACHE_NAME);
                // Never persist the navigation URL (it may carry a one-time login token).
                await cache.put(OFFLINE_PAGE, response.clone()).catch(()=>{});
            }
            return response;
        })
        .catch(() => null);

    if (cachedResponse) {
        if (event) event.waitUntil(networkUpdate);
        return cachedResponse;
    }

    const fresh = await networkUpdate;
    if (fresh) return fresh;

    const fallback = await getCachedIndex(request);
    return fallback || new Response(
        '<!DOCTYPE html><html lang="uk"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Офлайн</title></head><body style="background:#0b0f19;color:#f8fafc;font-family:system-ui,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:24px;text-align:center;"><div><h2>📶 Немає підключення</h2><p style="color:#94a3b8">Оновіть сторінку при появі мережі.</p></div></body></html>',
        { headers: { 'Content-Type': 'text/html; charset=utf-8' } }
    );
}

// Local assets handler: Stale-While-Revalidate
async function handleLocalAsset(request, event) {
    const cached = await caches.match(request);
    const networkPromise = fetch(request).then(async (response) => {
        if (response && response.ok) {
            const cache = await caches.open(CACHE_NAME);
            await cache.put(request, response.clone());
        }
        return response;
    }).catch(() => null);

    if (cached) {
        if (event) event.waitUntil(networkPromise);
        return cached;
    }
    return (await networkPromise) || new Response('', { status: 504 });
}

// API handler (schedule/groups/teachers): Fast network with instant cache fallback
async function handleApiRequest(request) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3000);
    try {
        const response = await fetch(request, { signal: controller.signal });
        clearTimeout(timer);
        if (response.ok && !/no-store|private/i.test(response.headers.get('Cache-Control') || '')) {
            const cache = await caches.open(CACHE_NAME);
            await cache.put(request,response.clone()).catch(()=>{});
            const entries = (await cache.keys()).filter(k => new URL(k.url).origin === new URL(request.url).origin);
            await Promise.all(entries.slice(0,Math.max(0,entries.length-60)).map(k=>cache.delete(k)));
        }
        if (!response.ok) return (await caches.match(request)) || response;
        return response;
    } catch (e) {
        clearTimeout(timer);
        const cached = await caches.match(request);
        if (cached) return cached;
        throw e;
    }
}

// External assets & images: Cache-first with network fallback
async function handleExternalAsset(request) {
    const cached = await caches.match(request);
    if (cached) return cached;

    try {
        const response = await fetch(request);
        if (response && (response.ok || response.type === 'opaque')) {
            const clone = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(request, clone)).catch(() => {});
        }
        return response;
    } catch (e) {
        if (request.destination === 'image') {
            return new Response('', { status: 204 });
        }
        throw e;
    }
}

self.addEventListener('fetch', (event) => {
    const { request } = event;

    if (request.method !== 'GET') return;

    const isNetworkOnly = NETWORK_ONLY_PATTERNS.some((p) => request.url.includes(p));
    if (isNetworkOnly) {
        event.respondWith(fetch(request));
        return;
    }

    if (request.mode === 'navigate') {
        const params = new URL(request.url).searchParams;
        if (params.has('tg_token') || params.has('tg_code')) {
            event.respondWith(fetch(request).catch(()=>getCachedIndex(request)));
            return;
        }
        event.respondWith(handleNavigation(request, event));
        return;
    }

    const url = new URL(request.url);

    if (url.hostname.endsWith('.workers.dev')) {
        const publicRoute = ['/groups','/teachers','/schedule','/teacher-schedule'].includes(url.pathname);
        if (publicRoute && !request.headers.has('Authorization') && !request.headers.has('X-Telegram-Init-Data'))
            event.respondWith(handleApiRequest(request));
        return;
    }

    const isLocalAsset = url.origin === self.location.origin &&
        (url.pathname.endsWith('.js') || url.pathname.endsWith('.json') || url.pathname.endsWith('.png') || url.pathname.endsWith('.webp'));
    if (isLocalAsset) {
        event.respondWith(handleLocalAsset(request, event));
        return;
    }

    if (['fonts.googleapis.com','fonts.gstatic.com','telegram.org','www.gstatic.com'].includes(url.hostname))
        event.respondWith(handleExternalAsset(request));
});

self.addEventListener('message', (event) => {
    if (event.data === 'skipWaiting') {
        self.skipWaiting();
    }
    if (event.data === 'getCacheVersion' && event.ports && event.ports[0]) {
        event.ports[0].postMessage({ version: CACHE_NAME });
    }
});

/* =========================================================================
   WEB PUSH NOTIFICATIONS (iOS PWA / Desktop / Android)
   ========================================================================= */

self.addEventListener('push', (event) => {
    let data = {};
    try {
        data = event.data ? event.data.json() : {};
    } catch (e) {
        data = { title: 'Розклад ФЕП | Деканат', body: event.data ? event.data.text() : '' };
    }

    const title = data.title || 'Розклад ФЕП | Деканат';
    let iconUrl;
    try {
        iconUrl = new URL('icon-192.png', self.location.href).href;
    } catch(e) {
        iconUrl = './icon-192.png';
    }

    const options = {
        body: data.body || '',
        icon: iconUrl,
        badge: iconUrl,
        tag: data.tag || ('grade-' + Date.now()),
        renotify: true,
        data: { url: data.url || './' }
    };

    event.waitUntil(
        self.registration.showNotification(title, options).catch((err) => {
            console.error('[SW] showNotification error:', err);
            return self.registration.showNotification(title, {
                body: data.body || '',
                data: { url: data.url || './' }
            });
        })
    );
});

self.addEventListener('notificationclick', (event) => {
    event.notification.close();
    const target = new URL(event.notification.data?.url || './',self.location.href);
    const targetUrl = target.origin === self.location.origin ? target.href : './';
    event.waitUntil(
        clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientList) => {
            for (const client of clientList) {
                if ('focus' in client) {
                    client.focus();
                    if ('navigate' in client && targetUrl !== './') {
                        client.navigate(targetUrl);
                    }
                    return;
                }
            }
            if (clients.openWindow) return clients.openWindow(targetUrl);
        })
    );
});
