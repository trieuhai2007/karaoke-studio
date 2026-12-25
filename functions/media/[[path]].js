/**
 * Cloudflare Pages Function proxy for /media/* -> Karaoke Media Gateway Worker.
 * Forwards Range headers transparently so MP3 seeking works identically on same-origin.
 */
export async function onRequest(context) {
  const { request, env } = context;
  const gatewayBase = String(env.GATEWAY_URL || "").trim().replace(/\/+$/, "");
  if (!gatewayBase) {
    return new Response(
      JSON.stringify({ error: "GATEWAY_URL is not configured in Cloudflare Pages environment variables." }),
      { status: 500, headers: { "Content-Type": "application/json; charset=utf-8" } }
    );
  }
  const incoming = new URL(request.url);
  const targetUrl = `${gatewayBase}${incoming.pathname}${incoming.search}`;
  const fwdHeaders = new Headers(request.headers);
  fwdHeaders.delete("host");
  return fetch(targetUrl, {
    method: request.method,
    headers: fwdHeaders,
    redirect: "follow",
  });
}
