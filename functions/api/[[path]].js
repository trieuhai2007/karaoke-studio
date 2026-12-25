/**
 * Cloudflare Pages Function proxy for /api/* -> Karaoke Media Gateway Worker.
 * Set GATEWAY_URL in Cloudflare Pages Environment Variables, e.g.:
 *   https://karaoke-media-gateway.<subdomain>.workers.dev
 * This keeps the web app same-origin on https://karaoke.is-local.org/ with ZERO Render needed.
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
    body: request.method === "GET" || request.method === "HEAD" ? undefined : request.body,
    redirect: "follow",
  });
}
