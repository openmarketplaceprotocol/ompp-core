// fetch with one retry on a reset connection.
//
// HTTP clients keep sockets open; when the server restarts, the next request
// on such a socket fails although the server is back. Retrying is safe here
// because every OMPP message carries its own id (a node processes it at most
// once) and queries change nothing.
//
// Redirects are never followed: an answer that says "look over there" would let whoever is asked
// choose the address, also one only this machine can reach. (Not with redirect: 'error': Node then
// cannot send again a request answered with 421, which is how a node says "not addressed to me".)

const RESET = new Set(['UND_ERR_SOCKET', 'ECONNRESET', 'EPIPE']);

export async function fetchRetry(fetchImpl, url, init = {}, timeoutMs = 15000) {
  const once = async () => {
    const res = await fetchImpl(url, { ...init, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
    if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) throw Object.assign(new TypeError(`${url} answered with a redirect`), { cause: { code: 'REDIRECT_REFUSED' } });
    return res;
  };
  try {
    return await once();
  } catch (e) {
    if (!RESET.has(e.cause?.code)) throw e;
    return once();
  }
}
