// Use the pinned HTTP/1.1-only Epoxy build with the existing Wisp authorization.
export async function createHttp1Transport(wispUrl) {
  const { default: init, EpoxyClient, EpoxyClientOptions } = await import('./transport/epoxy-http1.mjs');
  await init();
  const options = new EpoxyClientOptions();
  options.user_agent = navigator.userAgent;
  const client = new EpoxyClient(wispUrl, options);

  return {
    async request(remote, method, body, headers, signal) {
      signal?.throwIfAborted();
      if (body instanceof Blob) body = await body.arrayBuffer();
      signal?.throwIfAborted();
      // The minimal client streams bytes and does not decompress content.
      const requestHeaders = Object.fromEntries(headers.filter(([name]) => name.toLowerCase() !== 'accept-encoding'));
      requestHeaders['accept-encoding'] = 'identity';
      const response = await client.fetch(remote.href, { method, body, headers: requestHeaders, redirect: 'manual' });
      const encoding = response.headers.get('content-encoding');
      if (signal?.aborted || (encoding && encoding.toLowerCase() !== 'identity')) {
        await response.body?.cancel().catch(() => {});
        signal?.throwIfAborted();
        throw new Error('This server sent an unsupported compressed response over HTTP/1.1.');
      }
      const rawHeaders = Object.entries(response.rawHeaders).flatMap(([name, value]) =>
        Array.isArray(value) ? value.map(item => [name, item]) : [[name, value]],
      );
      return { body: response.body, headers: rawHeaders, status: response.status, statusText: response.statusText };
    },
    close() {
      client.free();
    },
  };
}
