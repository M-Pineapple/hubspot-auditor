import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type https from "node:https";
import { test } from "node:test";
import { assertReadOnly, HubSpotReadClient, ReadOnlyError } from "../src/hubspot/client.ts";
import {
  buildHttpsResponse,
  classifyMailAuth,
  isResolutionError,
  lookupTxtWithDoh,
  requestHttps,
  resolveWithDoh,
} from "../src/hubspot/net.ts";

test("the HubSpot client refuses every method except GET", () => {
  assert.doesNotThrow(() => assertReadOnly("GET", "/crm/v3/objects/contacts"));
  for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
    assert.throws(() => assertReadOnly(method, "/crm/v3/objects/contacts"), ReadOnlyError);
  }
  assert.doesNotThrow(() => assertReadOnly("GET", "/crm/v3/objects/contacts?note=POST"));
});

test("a 429 is retried and a 403 is not", async () => {
  let limited = 0;
  let forbidden = 0;
  const client = new HubSpotReadClient("token", async (url) => {
    const path = String(url);
    if (path.includes("case=limited")) {
      limited += 1;
      if (limited === 1) return new Response("{}", { status: 429, headers: { "retry-after": "0" } });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    forbidden += 1;
    return new Response("{}", { status: 403 });
  });
  const body = await client.get<{ ok: boolean }>("/crm/v3/objects/contacts?case=limited");
  assert.equal(body.ok, true);
  assert.equal(limited, 2);
  await assert.rejects(client.get("/crm/v3/objects/companies?case=forbidden"), /HTTP 403/);
  assert.equal(forbidden, 1);
});

test("name lookup failures are recognised on the error cause", () => {
  const error = new TypeError("fetch failed");
  (error as TypeError & { cause: { code: string } }).cause = { code: "ENOTFOUND" };
  assert.equal(isResolutionError(error), true);
  assert.equal(isResolutionError(new Error("HTTP 403")), false);
});

test("mail authentication reads SPF, DKIM, and DMARC records", () => {
  const auth = classifyMailAuth(
    [
      { name: "harbourglass.example", value: "v=spf1 include:example.net -all" },
      { name: "hs1._domainkey.harbourglass.example", value: "v=DKIM1; p=abc" },
    ],
    "harbourglass.example",
  );
  assert.equal(auth.spf, "pass");
  assert.equal(auth.dkim, "pass");
  assert.equal(auth.dmarc, "missing");
});

function fakeHttpsRequest(
  behavior: { statusCode?: number; headers?: Record<string, string>; body?: string; hang?: boolean; prematureClose?: boolean },
): typeof https.request {
  return ((_options: unknown, callback?: (res: unknown) => void) => {
    const req = new EventEmitter() as EventEmitter & {
      end: () => void;
      destroy: (err?: Error) => void;
      setTimeout: (ms: number, cb: () => void) => void;
    };
    req.setTimeout = () => {};
    req.destroy = (err?: Error) => {
      if (err) req.emit("error", err);
    };
    req.end = () => {
      if (behavior.hang) return;
      const res = new EventEmitter() as EventEmitter & {
        statusCode?: number;
        headers: Record<string, string>;
        complete: boolean;
      };
      res.statusCode = behavior.statusCode;
      res.headers = behavior.headers ?? {};
      res.complete = !behavior.prematureClose;
      callback?.(res);
      if (behavior.body) res.emit("data", Buffer.from(behavior.body));
      if (behavior.prematureClose) {
        res.emit("close");
      } else {
        res.emit("end");
      }
    };
    return req;
  }) as unknown as typeof https.request;
}

test("requestHttps handles null-body HTTP statuses without throwing and rejects invalid status codes", async () => {
  for (const statusCode of [204, 205, 304]) {
    const response = await requestHttps("93.184.216.34", "example.com", "/", {}, {
      httpsRequest: fakeHttpsRequest({ statusCode, headers: { etag: '"v1"' } }),
    });
    assert.equal(response.status, statusCode);
    assert.equal(response.body, null);
    assert.equal(response.headers.get("etag"), '"v1"');
  }

  for (const statusCode of [undefined, 0, 199, 600]) {
    assert.throws(() => buildHttpsResponse(statusCode, {}, []), /Invalid HTTP status code/);
    await assert.rejects(
      requestHttps("93.184.216.34", "example.com", "/", {}, {
        httpsRequest: fakeHttpsRequest({ statusCode }),
      }),
      /Invalid HTTP status code/,
    );
  }
});

test("requestHttps enforces maxBytes, premature close, and timeoutMs", async () => {
  await assert.rejects(
    requestHttps("93.184.216.34", "example.com", "/", {}, {
      maxBytes: 4,
      maxBytesMessage: "DNS-over-HTTPS response exceeded size limit.",
      httpsRequest: fakeHttpsRequest({ statusCode: 200, body: "12345" }),
    }),
    /exceeded size limit/,
  );
  await assert.rejects(
    requestHttps("93.184.216.34", "example.com", "/", {}, {
      httpsRequest: fakeHttpsRequest({ statusCode: 200, prematureClose: true }),
    }),
    /ended prematurely/,
  );
  await assert.rejects(
    requestHttps("1.1.1.1", "cloudflare-dns.com", "/dns-query", {}, {
      timeoutMs: 25,
      timeoutMessage: "DNS-over-HTTPS lookup timed out.",
      httpsRequest: fakeHttpsRequest({ hang: true }),
    }),
    /DNS-over-HTTPS lookup timed out/,
  );
});

test("DoH helpers pass timeouts, reject non-2xx responses before JSON parsing, and parse valid replies", async () => {
  const seenOptions: Array<{ timeoutMs?: number; maxBytes?: number } | undefined> = [];
  await assert.rejects(
    resolveWithDoh("api.hubapi.com", async (_ip, _host, _path, _headers, options) => {
      seenOptions.push(options);
      return new Response("<html>Bad Gateway</html>", { status: 502 });
    }),
    /DNS-over-HTTPS lookup for api\.hubapi\.com failed with HTTP 502/,
  );
  assert.ok((seenOptions[0]?.timeoutMs ?? 0) > 0);
  assert.ok((seenOptions[0]?.maxBytes ?? 0) > 0);

  await assert.rejects(
    lookupTxtWithDoh("example.com", async (_ip, _host, _path, _headers, options) => {
      seenOptions.push(options);
      return new Response("Service Unavailable", { status: 503 });
    }),
    /DNS-over-HTTPS TXT lookup for example\.com failed with HTTP 503/,
  );
  assert.ok((seenOptions[1]?.timeoutMs ?? 0) > 0);
  assert.ok((seenOptions[1]?.maxBytes ?? 0) > 0);

  const address = await resolveWithDoh("api.hubapi.com", async () =>
    Response.json({ Status: 0, Answer: [{ type: 1, data: "104.18.1.2" }] }),
  );
  assert.equal(address, "104.18.1.2");

  const txt = await lookupTxtWithDoh("example.com", async () =>
    Response.json({ Answer: [{ type: 16, data: '"v=spf1 -all"' }] }),
  );
  assert.deepEqual(txt, ["v=spf1 -all"]);

  await assert.rejects(
    resolveWithDoh("api.hubapi.com", async (ip, hostname, path, headers, options) =>
      requestHttps(ip, hostname, path, headers, { ...options, httpsRequest: fakeHttpsRequest({ hang: true }) }),
    25),
    /DNS-over-HTTPS lookup timed out/,
  );
});

test("resolveWithDoh requires DNS Status 0 and valid IPv4 or IPv6 Answer entries", async () => {
  await assert.rejects(
    resolveWithDoh("api.hubapi.com", async () =>
      Response.json({ Status: 3, Answer: [{ type: 1, data: "104.18.1.2" }] }),
    ),
    /DNS status 3/,
  );

  await assert.rejects(
    resolveWithDoh("api.hubapi.com", async () =>
      Response.json({ Status: 2, Answer: [{ type: 1, data: "104.18.1.2" }] }),
    ),
    /DNS status 2/,
  );

  await assert.rejects(
    resolveWithDoh("api.hubapi.com", async () =>
      Response.json({ Answer: [{ type: 1, data: "104.18.1.2" }] }),
    ),
    /DNS status/,
  );

  for (const badData of ["not-an-ip", "evil.example.", "127.0.0.1.5", "0177.0.0.1", " 104.18.1.2"]) {
    await assert.rejects(
      resolveWithDoh("api.hubapi.com", async () =>
        Response.json({ Status: 0, Answer: [{ type: 1, data: badData }] }),
      ),
      /No address for api\.hubapi\.com/,
    );
  }

  const ipv4 = await resolveWithDoh("api.hubapi.com", async () =>
    Response.json({
      Status: 0,
      Answer: [
        { type: 5, data: "alias.hubapi.com." },
        { type: 1, data: "not-an-ip" },
        { type: 1, data: "104.18.1.2" },
      ],
    }),
  );
  assert.equal(ipv4, "104.18.1.2");

  const ipv6 = await resolveWithDoh("api.hubapi.com", async () =>
    Response.json({
      Status: 0,
      Answer: [{ type: 28, data: "2606:4700:4700::1111" }],
    }),
  );
  assert.equal(ipv6, "2606:4700:4700::1111");
});
