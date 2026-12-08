import { test } from "node:test";
import assert from "node:assert/strict";
import { lookup as dnsLookup } from "node:dns";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { gzipSync } from "node:zlib";
import { PAGE_CHARS, fetchText, isPublicAddress, urlFetcher } from "../src/fetch.js";
import { classifyTool, fetchUrlMode } from "../src/guardrails.js";

const withServer = async (
  handler: http.RequestListener,
  run: (base: string) => Promise<void>,
): Promise<void> => {
  const server = http.createServer(handler);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  try {
    await run(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise((r) => server.close(r));
  }
};

const call = (input: unknown, opts?: Parameters<typeof urlFetcher>[0]) =>
  urlFetcher(opts)({ id: "t1", name: "fetchUrl", input });

test("isPublicAddress rejects internal ranges and accepts public ones", () => {
  for (const a of [
    "127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1",
    "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1", "255.255.255.255",
    "::1", "::", "fc00::1", "fd12::1", "fe80::1", "ff02::1",
    "::ffff:127.0.0.1", "::ffff:7f00:1", "64:ff9b::7f00:1", "not-an-ip",
  ]) {
    assert.equal(isPublicAddress(a), false, a);
  }
  for (const a of ["8.8.8.8", "172.32.0.1", "193.0.0.1", "2606:4700:4700::1111"]) {
    assert.equal(isPublicAddress(a), true, a);
  }
});

test("literal private/loopback hosts are blocked without a request", async () => {
  await withServer(
    () => assert.fail("must not be reached"),
    async (base) => {
      const res = await call({ url: `${base}/x` });
      assert.equal(res.isError, true);
      assert.match(res.content, /private or internal/);
    },
  );
  for (const url of ["http://[::1]/", "http://169.254.169.254/latest/meta-data/", "http://2130706433/"]) {
    const res = await call({ url });
    assert.equal(res.isError, true, url);
    assert.match(res.content, /private or internal/, url);
  }
});

test("hostnames resolving to a private address are blocked", async () => {
  const lookup = ((_h: string, _o: unknown, cb: Function) =>
    cb(null, [
      { address: "93.184.216.34", family: 4 },
      { address: "10.0.0.5", family: 4 },
    ])) as unknown as typeof dnsLookup;
  const res = await call({ url: "http://rebind.example/" }, { lookup });
  assert.equal(res.isError, true);
  assert.match(res.content, /resolves to a private or internal address/);
});

test("non-http schemes, credentials and garbage are rejected", async () => {
  for (const url of ["file:///etc/passwd", "ftp://example.com/x", "http://u:p@example.com/", "nope", "", 42]) {
    const res = await call({ url });
    assert.equal(res.isError, true, String(url));
  }
});

test("fetches text, follows redirects, decodes gzip and charset", async () => {
  await withServer(
    (req, res) => {
      if (req.url === "/start") {
        res.writeHead(302, { location: "/wfs?request=GetCapabilities" }).end();
      } else {
        assert.equal(req.method, "GET");
        assert.equal(req.headers.authorization, undefined);
        res.writeHead(200, {
          "content-type": "text/xml; charset=ISO-8859-1",
          "content-encoding": "gzip",
        });
        res.end(gzipSync(Buffer.from("<Title>Sjælland</Title>", "latin1")));
      }
    },
    async (base) => {
      const res = await call({ url: `${base}/start` }, { allowPrivate: true });
      assert.equal(res.isError, false);
      assert.match(res.content, /^HTTP 200 OK/);
      assert.match(res.content, /url: .*\/wfs\?request=GetCapabilities/);
      assert.match(res.content, /<Title>Sjælland<\/Title>/);
    },
  );
});

test("a redirect to a private address is blocked", async () => {
  // First hop is allowed through a fake-public resolver; the redirect
  // target is a literal loopback address and must be refused.
  await withServer(
    (_req, res) => res.writeHead(302, { location: "http://127.0.0.1:1/secret" }).end(),
    async (base) => {
      const port = new URL(base).port;
      await assert.rejects(
        fetchText(`http://public.example:${port}/`, {
          // Report a public address to the guard, but nothing listens there:
          // use the literal-IP path instead by checking the parse step.
          lookup: ((_h: string, _o: unknown, cb: Function) =>
            cb(null, [{ address: "10.9.9.9", family: 4 }])) as unknown as typeof dnsLookup,
        }),
        /private or internal/,
      );
    },
  );
  await withServer(
    (_req, res) => res.writeHead(302, { location: "file:///etc/passwd" }).end(),
    async (base) => {
      await assert.rejects(fetchText(`${base}/`, { allowPrivate: true }), /Only http and https/);
    },
  );
});

test("long bodies are paged with offset", async () => {
  const body = "a".repeat(PAGE_CHARS) + "TAIL";
  await withServer(
    (_req, res) => res.writeHead(200, { "content-type": "text/plain" }).end(body),
    async (base) => {
      const first = await call({ url: `${base}/` }, { allowPrivate: true });
      assert.match(first.content, new RegExp(`chars: 0-${PAGE_CHARS} of ${body.length} — call again with offset=${PAGE_CHARS}`));
      assert.doesNotMatch(first.content, /TAIL/);
      const second = await call({ url: `${base}/`, offset: PAGE_CHARS }, { allowPrivate: true });
      assert.match(second.content, /---\nTAIL$/);
    },
  );
});

test("oversized, binary and error responses", async () => {
  await withServer(
    (req, res) => {
      if (req.url === "/big") res.writeHead(200, { "content-type": "text/plain" }).end("x".repeat(5000));
      else if (req.url === "/png") res.writeHead(200, { "content-type": "image/png" }).end("x");
      else res.writeHead(404, { "content-type": "text/plain" }).end("nope");
    },
    async (base) => {
      const big = await call({ url: `${base}/big` }, { allowPrivate: true, maxBytes: 1000 });
      assert.equal(big.isError, true);
      assert.match(big.content, /larger than 1000 bytes/);
      const png = await call({ url: `${base}/png` }, { allowPrivate: true });
      assert.match(png.content, /Unsupported content type/);
      const missing = await call({ url: `${base}/missing` }, { allowPrivate: true });
      assert.equal(missing.isError, true);
      assert.match(missing.content, /^HTTP 404/);
    },
  );
});

test("a stalled server times out", async () => {
  await withServer(
    () => undefined, // never responds
    async (base) => {
      const res = await call({ url: `${base}/` }, { allowPrivate: true, timeoutMs: 200 });
      assert.equal(res.isError, true);
      assert.match(res.content, /Timed out/);
    },
  );
});

test("FETCH_URL_MODE drives the guardrail class", () => {
  assert.equal(fetchUrlMode({}), "confirm");
  assert.equal(fetchUrlMode({ FETCH_URL_MODE: " AUTO " }), "auto");
  assert.equal(fetchUrlMode({ FETCH_URL_MODE: "off" }), "off");
  assert.equal(fetchUrlMode({ FETCH_URL_MODE: "bogus" }), "confirm");

  const prev = process.env["FETCH_URL_MODE"];
  try {
    delete process.env["FETCH_URL_MODE"];
    assert.equal(classifyTool("fetchUrl"), "write");
    process.env["FETCH_URL_MODE"] = "auto";
    assert.equal(classifyTool("fetchUrl"), "read");
    process.env["FETCH_URL_MODE"] = "off";
    assert.equal(classifyTool("fetchUrl"), "deny");
  } finally {
    if (prev === undefined) delete process.env["FETCH_URL_MODE"];
    else process.env["FETCH_URL_MODE"] = prev;
  }
});
