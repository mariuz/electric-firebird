/**
 * coi-sw.js – Cross-Origin Isolation Service Worker scoped strictly to
 * `/multithreaded/` (`{ scope: './' }`).
 *
 * GitHub Pages does not send `Cross-Origin-Opener-Policy` or
 * `Cross-Origin-Embedder-Policy` headers. Registering this Service Worker
 * under `./multithreaded/` supplies COOP/COEP/CORP for the multi-threaded
 * `-pthread` Firebird WASM playground (and its Web Workers) without isolating
 * the root single-threaded page (`../index.html`).
 */

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.cache === 'only-if-cached' && request.mode !== 'same-origin') {
    return;
  }

  event.respondWith(
    fetch(request).then((response) => {
      if (
        response.status === 0 ||
        response.type === 'opaque' ||
        response.type === 'opaqueredirect'
      ) {
        return response;
      }

      const headers = new Headers(response.headers);
      headers.set('Cross-Origin-Opener-Policy', 'same-origin');
      headers.set('Cross-Origin-Embedder-Policy', 'require-corp');
      if (!headers.has('Cross-Origin-Resource-Policy')) {
        headers.set('Cross-Origin-Resource-Policy', 'same-origin');
      }

      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    }),
  );
});
