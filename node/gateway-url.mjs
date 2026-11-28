/** Gateway addresses carry guest traffic; accept secure endpoints or loopback development. */
export function gatewayUrl(value, base) {
  const url = new URL(value, base);
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    throw new Error('Use an HTTPS network gateway, or HTTP on localhost for a local test.');
  }
  if (url.username || url.password || url.href.includes('?') || url.href.includes('#')) {
    throw new Error('The network gateway URL must not contain credentials, a query, or a fragment.');
  }
  return url.href.replace(/\/+$/, '');
}

/** Forward only the network and session options understood by the Android runtime. */
export function guestLaunchUrl(href) {
  const page = new URL(href);
  const app = new URL('app/', page);
  app.searchParams.set('v', 'net5');
  if (page.searchParams.get('temporary') === '1') app.searchParams.set('temporary', '1');
  if (page.searchParams.get('net') === 'offline') app.searchParams.set('net', 'offline');
  else if (page.searchParams.has('gateway')) {
    app.searchParams.set('gateway', gatewayUrl(page.searchParams.get('gateway'), page));
  }
  return app;
}
