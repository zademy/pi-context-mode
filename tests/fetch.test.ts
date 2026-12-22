import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fetchAndExtract, htmlToMarkdown } from "../src/fetch.ts";

async function tempDir(t: TestContext, prefix = "pi-ctx-fetch-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function stubFetch(
  handler: (url: string, init?: RequestInit) => Response | Promise<Response>,
): typeof fetch {
  return ((input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    return Promise.resolve(handler(url, init));
  }) as typeof fetch;
}

function htmlResponse(body: string): Response {
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/html; charset=utf-8" },
  });
}

function cachePath(cacheDir: string, url: string): string {
  return join(cacheDir, createHash("sha256").update(url).digest("hex") + ".json");
}

const FIXTURE_URL = "https://example.com/doc";
const FIXTURE_HTML =
  '<html><head><title>Doc</title><script>x</script></head><body><h1>Title</h1><p>Hello <a href="/x">link</a></p><pre><code>const a = 1;</code></pre></body></html>';

test("fetchAndExtract converts HTML to markdown, caches it and sets request options", async (t) => {
  const cacheDir = await tempDir(t);
  let seenUrl = "";
  let seenInit: RequestInit | undefined;
  const fetchImpl = stubFetch((url, init) => {
    seenUrl = url;
    seenInit = init;
    return htmlResponse(FIXTURE_HTML);
  });

  const result = await fetchAndExtract(FIXTURE_URL, { cacheDir, ttlHours: 24, fetchImpl });

  assert.equal(result.url, FIXTURE_URL);
  assert.equal(result.cached, false);
  assert.equal(result.title, "Doc");
  assert.ok(result.markdown.includes("# Title"), `markdown: ${result.markdown}`);
  assert.ok(result.markdown.includes("[link](/x)"), `markdown: ${result.markdown}`);
  assert.ok(result.markdown.includes("```\nconst a = 1;\n```"), `markdown: ${result.markdown}`);
  // Script body is only "x"; the only x left is the href in [link](/x).
  assert.equal(result.markdown.match(/x/g)?.length, 1, `markdown: ${result.markdown}`);
  assert.ok(!result.markdown.includes("Doc"), "head/title text must not leak into body");
  assert.equal(result.bytes, Buffer.byteLength(result.markdown, "utf8"));

  assert.equal(seenUrl, FIXTURE_URL);
  const headers = seenInit?.headers as Record<string, string>;
  assert.equal(headers["User-Agent"], "pi-context-mode");
  assert.ok(seenInit?.signal instanceof AbortSignal, "a timeout signal must be passed to fetch");

  const files = await readdir(cacheDir);
  assert.deepEqual(files, [createHash("sha256").update(FIXTURE_URL).digest("hex") + ".json"]);
});

test("fetchAndExtract combines a caller abort signal with its timeout", async (t) => {
  const cacheDir = await tempDir(t);
  const controller = new AbortController();
  let seenSignal: AbortSignal | undefined;
  const fetchImpl = stubFetch((_url, init) => {
    seenSignal = init?.signal ?? undefined;
    return htmlResponse("<p>ok</p>");
  });

  await fetchAndExtract(FIXTURE_URL, { cacheDir, ttlHours: 0, fetchImpl, signal: controller.signal });

  assert.ok(seenSignal instanceof AbortSignal);
  assert.equal(seenSignal.aborted, false);
  controller.abort();
  assert.equal(seenSignal.aborted, true, "caller abort must propagate to the fetch signal");
});

test("second call within ttl returns the cached markdown without fetching", async (t) => {
  const cacheDir = await tempDir(t);
  const first = await fetchAndExtract(FIXTURE_URL, {
    cacheDir,
    ttlHours: 24,
    fetchImpl: stubFetch(() => htmlResponse(FIXTURE_HTML)),
  });
  const failure = stubFetch(() => {
    throw new Error("network disabled");
  });

  const second = await fetchAndExtract(FIXTURE_URL, { cacheDir, ttlHours: 24, fetchImpl: failure });

  assert.equal(second.cached, true);
  assert.equal(second.markdown, first.markdown);
  assert.equal(second.title, "Doc");
  assert.equal(second.url, FIXTURE_URL);
  assert.equal(second.bytes, first.bytes);

  const stored = JSON.parse(await readFile(cachePath(cacheDir, FIXTURE_URL), "utf8")) as Record<
    string,
    unknown
  >;
  assert.deepEqual(Object.keys(stored).sort(), ["fetchedAt", "markdown", "title", "url"]);
  assert.equal(stored.url, FIXTURE_URL);
  assert.equal(typeof stored.fetchedAt, "number");
  assert.equal(stored.markdown, first.markdown);
  assert.equal(stored.title, "Doc");
});

test("ttlHours: 0 forces a refetch even when a cache file exists", async (t) => {
  const cacheDir = await tempDir(t);
  await fetchAndExtract(FIXTURE_URL, {
    cacheDir,
    ttlHours: 24,
    fetchImpl: stubFetch(() => htmlResponse("<title>First</title><p>old</p>")),
  });

  let calls = 0;
  const result = await fetchAndExtract(FIXTURE_URL, {
    cacheDir,
    ttlHours: 0,
    fetchImpl: stubFetch(() => {
      calls += 1;
      return htmlResponse("<title>Second</title><p>new</p>");
    }),
  });

  assert.equal(calls, 1);
  assert.equal(result.cached, false);
  assert.equal(result.title, "Second");
  assert.equal(result.markdown, "new");
});

test("an expired cache entry is refetched", async (t) => {
  const cacheDir = await tempDir(t);
  await writeFile(
    cachePath(cacheDir, FIXTURE_URL),
    JSON.stringify({
      url: FIXTURE_URL,
      fetchedAt: Date.now() - 2 * 3_600_000,
      markdown: "stale",
      title: "Old",
    }),
    "utf8",
  );

  const result = await fetchAndExtract(FIXTURE_URL, {
    cacheDir,
    ttlHours: 1,
    fetchImpl: stubFetch(() => htmlResponse("<title>Fresh</title><p>fresh</p>")),
  });

  assert.equal(result.cached, false);
  assert.equal(result.title, "Fresh");
  assert.equal(result.markdown, "fresh");
});

test("JSON responses are pretty-printed and pass through with a null title", async (t) => {
  const cacheDir = await tempDir(t);
  const body = JSON.stringify({ b: 1, a: [1, 2], nested: { ok: true } });
  const result = await fetchAndExtract("https://example.com/data.json", {
    cacheDir,
    ttlHours: 24,
    fetchImpl: stubFetch(
      () =>
        new Response(body, {
          status: 200,
          headers: { "content-type": "application/json; charset=utf-8" },
        }),
    ),
  });

  assert.equal(result.title, null);
  assert.equal(result.markdown, JSON.stringify(JSON.parse(body), null, 2));
  assert.equal(result.cached, false);
  assert.equal(result.bytes, Buffer.byteLength(result.markdown, "utf8"));
});

test("HTTP 404 rejects with a message containing the status and releases the body", async () => {
  const cacheDir = await mkdtemp(join(tmpdir(), "pi-ctx-fetch-"));
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("missing"));
      controller.close();
    },
    cancel() {
      cancelled = true;
    },
  });
  try {
    await assert.rejects(
      fetchAndExtract(FIXTURE_URL, {
        cacheDir,
        ttlHours: 24,
        fetchImpl: stubFetch(() => new Response(body, { status: 404, statusText: "Not Found" })),
      }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /404/);
        assert.ok(err.message.includes(FIXTURE_URL));
        return true;
      },
    );
    assert.equal(cancelled, true, "an error response body must be released");
    assert.deepEqual(await readdir(cacheDir), []);
  } finally {
    await rm(cacheDir, { recursive: true, force: true });
  }
});

test("cache write errors are swallowed", async (t) => {
  const dir = await tempDir(t);
  const cacheDir = join(dir, "blocked");
  await writeFile(cacheDir, "not a directory", "utf8");

  const result = await fetchAndExtract(FIXTURE_URL, {
    cacheDir,
    ttlHours: 24,
    fetchImpl: stubFetch(() => htmlResponse(FIXTURE_HTML)),
  });

  assert.equal(result.title, "Doc");
  assert.ok(result.markdown.includes("# Title"));
  assert.equal(result.cached, false);
});

test("htmlToMarkdown returns plain text unchanged", () => {
  assert.equal(htmlToMarkdown("plain text"), "plain text");
  assert.equal(htmlToMarkdown(""), "");
});

test("htmlToMarkdown handles headings, inline styling, lists, images, breaks and entities", () => {
  const html = [
    "<!DOCTYPE html><!-- comment -->",
    "<h2>Sub &amp; title</h2>",
    "<p>Hello <strong>bold</strong> and <em>em</em> and <code>x = 1</code> &lt;tag&gt; &#39;q&#39; &#x21;</p>",
    '<ul><li>one</li><li>two <a href="https://e.com/?a=1&amp;b=2">site</a></li></ul>',
    "<ol><li>first</li></ol>",
    '<img src="/i.png" alt="Pic">',
    "<p>a<br>b</p>",
    "<hr>",
  ].join("");
  const md = htmlToMarkdown(html);

  assert.ok(md.includes("## Sub & title"), md);
  assert.ok(md.includes("Hello **bold** and *em* and `x = 1` <tag> 'q' !"), md);
  assert.ok(md.includes("- one"), md);
  assert.ok(md.includes("- two [site](https://e.com/?a=1&b=2)"), md);
  assert.ok(md.includes("- first"), md);
  assert.ok(md.includes("![Pic](/i.png)"), md);
  assert.ok(md.includes("a\nb"), md);
  assert.ok(md.includes("---"), md);
});

test("htmlToMarkdown strips script, style, noscript, svg, nav, header, footer and aside", () => {
  const html = [
    "<style>.hidden{color:red}</style>",
    "<noscript>NOSCRIPT_BODY</noscript>",
    "<svg><path d='M0 0'/><text>SVG_BODY</text></svg>",
    "<nav>NAV_BODY</nav>",
    "<header>HEADER_BODY</header>",
    "<main><p>KEEP_BODY</p></main>",
    "<footer>FOOTER_BODY</footer>",
    "<aside>ASIDE_BODY</aside>",
    "<script>if (a < b) { var SCRIPT_BODY = '</div>'; }</script>",
  ].join("");
  const md = htmlToMarkdown(html);

  assert.equal(md, "KEEP_BODY");
});

test("htmlToMarkdown collapses runs of blank lines", () => {
  const md = htmlToMarkdown("<p>a</p>\n\n\n\n<p></p><p>b</p>");
  assert.equal(md, "a\n\nb");
  assert.ok(!md.includes("\n\n\n"));
});

test("htmlToMarkdown keeps body content when <head> is not closed", async (t) => {
  const html = "<html><head><title>Doc</title><body><p>Hi</p></body></html>";
  const md = htmlToMarkdown(html);
  assert.ok(md.includes("Hi"), md);
  assert.ok(!md.includes("Doc"), md);

  const cacheDir = await tempDir(t);
  const result = await fetchAndExtract("https://example.com/unclosed-head", {
    cacheDir,
    ttlHours: 24,
    fetchImpl: stubFetch(() => htmlResponse(html)),
  });
  assert.equal(result.title, "Doc");
  assert.ok(result.markdown.includes("Hi"), result.markdown);
});

test("htmlToMarkdown tolerates malformed tags and literal angle brackets", () => {
  const md = htmlToMarkdown('<p>a < b and 3 > 2</p><img src="/i.png" alt="pic" / >');
  assert.ok(md.includes("a < b and 3 > 2"), md);
  assert.ok(md.includes("![pic](/i.png)"), md);
});

test("fetchAndExtract returns a null title when the document has none", async (t) => {
  const cacheDir = await tempDir(t);
  const result = await fetchAndExtract("https://example.com/plain", {
    cacheDir,
    ttlHours: 24,
    fetchImpl: stubFetch(() => htmlResponse("<p>just text</p>")),
  });
  assert.equal(result.title, null);
  assert.equal(result.markdown, "just text");
});

test("a Content-Length above maxBytes rejects before the body is read and releases it", async (t) => {
  const cacheDir = await tempDir(t);
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.enqueue(new TextEncoder().encode("x".repeat(1000)));
    },
    cancel() {
      cancelled = true;
    },
  });
  let readStarted = false;
  const fetchImpl = stubFetch(() => {
    const response = new Response(body, {
      status: 200,
      headers: { "content-type": "text/html", "content-length": String(10 * 1024 * 1024) },
    });
    // A ReadableStream prefetches on construction, so watch the reader instead
    // of `pull` to know whether the body was actually read.
    const stream = response.body as ReadableStream<Uint8Array>;
    Object.defineProperty(response, "body", {
      value: {
        getReader() {
          readStarted = true;
          return stream.getReader();
        },
        cancel(reason?: unknown) {
          return stream.cancel(reason);
        },
      },
    });
    return response;
  });

  await assert.rejects(
    fetchAndExtract(FIXTURE_URL, { cacheDir, ttlHours: 24, fetchImpl, maxBytes: 65536 }),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /exceeds maxFetchBytes/);
      assert.ok(err.message.includes(FIXTURE_URL));
      assert.match(err.message, /raise maxFetchBytes/, "the error names the remedy");
      return true;
    },
  );
  assert.equal(readStarted, false, "the body must not be read when Content-Length already exceeds the limit");
  assert.equal(cancelled, true, "the unread body must be released, not left holding the connection");
  assert.deepEqual(await readdir(cacheDir), []);
});

test("a streamed body above maxBytes rejects and cancels the stream", async (t) => {
  const cacheDir = await tempDir(t);
  let cancelled = false;
  const chunk = new TextEncoder().encode("y".repeat(8192));
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.enqueue(chunk);
    },
    cancel() {
      cancelled = true;
    },
  });
  const fetchImpl = stubFetch(
    () => new Response(body, { status: 200, headers: { "content-type": "text/html" } }),
  );

  await assert.rejects(
    fetchAndExtract(FIXTURE_URL, { cacheDir, ttlHours: 24, fetchImpl, maxBytes: 65536 }),
    /exceeds maxFetchBytes/,
  );
  assert.equal(cancelled, true, "the reader must be cancelled as soon as the limit is crossed");
  assert.deepEqual(await readdir(cacheDir), []);
});

test("a body just under maxBytes passes unchanged", async (t) => {
  const cacheDir = await tempDir(t);
  const text = `<p>${"z".repeat(60000)}</p>`;
  const result = await fetchAndExtract(FIXTURE_URL, {
    cacheDir,
    ttlHours: 24,
    fetchImpl: stubFetch(() => htmlResponse(text)),
    maxBytes: 65536,
  });
  assert.equal(result.markdown, "z".repeat(60000));
  assert.equal(result.bytes, 60000);
});

test("a multi-byte character split across stream chunks decodes correctly", async (t) => {
  const cacheDir = await tempDir(t);
  const encoded = new TextEncoder().encode("<p>café 😀 done</p>");
  // Cut after the lead byte of the 2-byte "é" and inside the 4-byte emoji.
  const firstCut = encoded.indexOf(0xc3) + 1;
  const secondCut = encoded.indexOf(0xf0) + 2;
  const parts = [encoded.slice(0, firstCut), encoded.slice(firstCut, secondCut), encoded.slice(secondCut)];
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const part of parts) controller.enqueue(part);
      controller.close();
    },
  });
  const result = await fetchAndExtract(FIXTURE_URL, {
    cacheDir,
    ttlHours: 0,
    fetchImpl: stubFetch(
      () => new Response(body, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } }),
    ),
    maxBytes: 65536,
  });
  assert.equal(result.markdown, "café 😀 done");
});
