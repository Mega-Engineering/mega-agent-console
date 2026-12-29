// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import worker, { type Env } from "./index";

const SITE = "https://mega-agent-console.megaengineering-it.workers.dev";

function setup(api: () => Promise<Response> = async () => new Response("ok")) {
  const apiFetch = vi.fn<Env["API"]["fetch"]>(api);
  const assetsFetch = vi.fn<Env["ASSETS"]["fetch"]>(async () => new Response("page"));
  const env: Env = { API: { fetch: apiFetch }, ASSETS: { fetch: assetsFetch } };
  return { env, apiFetch, assetsFetch };
}

const sentHeaders = (init?: RequestInit) => new Headers(init?.headers);

describe("worker", () => {
  it("forwards /api paths with query, method and body", async () => {
    const { env, apiFetch, assetsFetch } = setup();
    const request = new Request(`${SITE}/api/jobs/a%20b?page=2&q=x%26y`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer test" },
      body: '{"a":1}',
    });

    await worker.fetch(request, env);

    const [url, init] = apiFetch.mock.calls[0];
    expect(url).toBe("http://127.0.0.1:5261/api/jobs/a%20b?page=2&q=x%26y");
    expect(init?.method).toBe("POST");
    expect(init?.redirect).toBe("manual");
    expect(init?.body).toBeInstanceOf(ReadableStream);
    expect(await new Response(init?.body).text()).toBe('{"a":1}');
    expect(sentHeaders(init).get("Content-Type")).toBe("application/json");
    expect(sentHeaders(init).get("Authorization")).toBe("Bearer test");
    expect(assetsFetch).not.toHaveBeenCalled();
  });

  it("forwards /healthz", async () => {
    const { env, apiFetch } = setup();
    await worker.fetch(new Request(`${SITE}/healthz`), env);
    expect(apiFetch.mock.calls[0][0]).toBe("http://127.0.0.1:5261/healthz");
  });

  it("replaces spoofed forwarding headers", async () => {
    const { env, apiFetch } = setup();
    await worker.fetch(
      new Request(`${SITE}/api/jobs`, {
        headers: {
          "X-Forwarded-For": "6.6.6.6",
          "X-Mega-Client-IP": "6.6.6.6",
          "X-Real-IP": "6.6.6.6",
          "True-Client-IP": "6.6.6.6",
          Forwarded: "for=6.6.6.6",
          "CF-Connecting-IP": "1.2.3.4",
        },
      }),
      env,
    );

    const headers = sentHeaders(apiFetch.mock.calls[0][1]);
    expect(headers.get("X-Forwarded-For")).toBe("1.2.3.4");
    expect(headers.get("X-Mega-Client-IP")).toBe("1.2.3.4");
    expect(headers.get("CF-Connecting-IP")).toBe("1.2.3.4");
    expect([...headers.values()].join()).not.toContain("6.6.6.6");
  });

  it("always sends a forwarding header", async () => {
    const { env, apiFetch } = setup();
    await worker.fetch(new Request(`${SITE}/api/jobs`), env);
    expect(sentHeaders(apiFetch.mock.calls[0][1]).get("X-Forwarded-For")).toBe("0.0.0.0");
  });

  it("answers 503 when the server is unreachable", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const { env, apiFetch } = setup(async () => {
      throw new Error("ProxyError: destination_unavailable");
    });

    const response = await worker.fetch(new Request(`${SITE}/api/jobs`), env);

    expect(response.status).toBe(503);
    expect(response.headers.get("Content-Type")).toContain("application/json");
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.text()).toBe(
      '{"error":"The MEGA server is not running. Open Mega Server on the server PC and press Start."}',
    );
    expect(apiFetch).toHaveBeenCalledTimes(1);
    log.mockRestore();
  });

  it.each([401, 500, 503])("passes API errors through (%i)", async (status) => {
    const { env } = setup(
      async () => new Response('{"error":"from api"}', { status, headers: { "X-Api": "1" } }),
    );
    const response = await worker.fetch(new Request(`${SITE}/api/jobs`), env);
    expect(response.status).toBe(status);
    expect(response.headers.get("X-Api")).toBe("1");
    expect(await response.text()).toBe('{"error":"from api"}');
  });

  it("passes redirects and empty responses through", async () => {
    const redirect = setup(async () => new Response(null, { status: 302, headers: { Location: "/x" } }));
    const moved = await worker.fetch(new Request(`${SITE}/api/file`), redirect.env);
    expect(moved.status).toBe(302);
    expect(moved.headers.get("Location")).toBe("/x");

    const empty = setup(async () => new Response(null, { status: 204 }));
    expect((await worker.fetch(new Request(`${SITE}/api/file`), empty.env)).status).toBe(204);
  });

  it("marks API responses uncacheable but keeps the API's own cache header", async () => {
    const plain = setup();
    const first = await worker.fetch(new Request(`${SITE}/healthz`), plain.env);
    expect(first.headers.get("Cache-Control")).toBe("no-store");

    const own = setup(
      async () => new Response("x", { headers: { "Cache-Control": "private, no-store" } }),
    );
    const second = await worker.fetch(new Request(`${SITE}/api/file`), own.env);
    expect(second.headers.get("Cache-Control")).toBe("private, no-store");
  });

  it.each(["/", "/jobs/12", "/landing-next/", "/apidocs", "/healthz/x"])(
    "serves everything else from assets (%s)",
    async (path) => {
      const { env, apiFetch, assetsFetch } = setup();
      const request = new Request(`${SITE}${path}`);
      const response = await worker.fetch(request, env);
      expect(await response.text()).toBe("page");
      expect(assetsFetch).toHaveBeenCalledWith(request);
      expect(apiFetch).not.toHaveBeenCalled();
    },
  );

  it("keeps a missing file as a 404", async () => {
    const { env, assetsFetch } = setup();
    assetsFetch.mockResolvedValue(new Response(null, { status: 404 }));
    const response = await worker.fetch(new Request(`${SITE}/assets/missing.js`), env);
    expect(response.status).toBe(404);
  });
});
