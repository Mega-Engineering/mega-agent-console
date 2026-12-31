export interface Env {
  API: { fetch(input: string, init?: RequestInit): Promise<Response> };
  ASSETS: { fetch(request: Request): Promise<Response> };
}

// The API as the tunnel on the server PC sees it; reached only through the VPC binding.
const API_ORIGIN = "http://127.0.0.1:5261";

const NOT_RUNNING =
  "The MEGA server is not running. Open Mega Server on the server PC and press Start.";

function apiHeaders(request: Request): Headers {
  const headers = new Headers(request.headers);
  // Cloudflare sets CF-Connecting-IP itself, so it is the one address a client cannot choose.
  // A forwarding header must always be sent: without one the API takes a loopback request
  // for the local admin.
  const clientIp = headers.get("CF-Connecting-IP") ?? "0.0.0.0";
  for (const name of ["Forwarded", "X-Real-IP", "True-Client-IP"]) headers.delete(name);
  for (const name of ["CF-Connecting-IP", "X-Forwarded-For", "X-Mega-Client-IP"]) {
    headers.set(name, clientIp);
  }
  return headers;
}

async function forwardToApi(request: Request, url: URL, env: Env): Promise<Response> {
  let upstream: Response;
  try {
    upstream = await env.API.fetch(`${API_ORIGIN}${url.pathname}${url.search}`, {
      method: request.method,
      headers: apiHeaders(request),
      body: request.body,
      redirect: "manual",
    });
  } catch (error) {
    // The binding throws when the API or the tunnel is down. Any status the API itself
    // returns, 5xx included, is not an exception and passes through below.
    console.error("MEGA server unreachable", error);
    return Response.json(
      { error: NOT_RUNNING },
      {
        status: 503,
        headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
      },
    );
  }

  const response = new Response(upstream.body, upstream);
  // API responses share the console's origin, and public/_headers covers static files only.
  response.headers.set("X-Content-Type-Options", "nosniff");
  if (!response.headers.has("Cache-Control")) response.headers.set("Cache-Control", "no-store");
  return response;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/healthz" || url.pathname.startsWith("/api/")) {
      return forwardToApi(request, url, env);
    }
    return env.ASSETS.fetch(request);
  },
};
