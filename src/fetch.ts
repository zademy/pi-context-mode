import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

export interface FetchAndExtractOptions {
  cacheDir: string;
  ttlHours: number;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  /** Largest response body read into memory; default 5 MiB. */
  maxBytes?: number;
}

export interface FetchAndExtractResult {
  url: string;
  title: string | null;
  markdown: string;
  cached: boolean;
  bytes: number;
}

interface CacheEntry {
  url: string;
  fetchedAt: number;
  markdown: string;
  title: string | null;
}

type HtmlToken =
  | { type: "text"; text: string }
  | { type: "start"; name: string; attrs: Record<string, string>; selfClosing: boolean }
  | { type: "end"; name: string };

const FETCH_TIMEOUT_MS = 20_000;
const DEFAULT_MAX_FETCH_BYTES = 5_242_880;
const USER_AGENT = "pi-context-mode";
const HOUR_MS = 3_600_000;
const RAW_TEXT_TAGS = new Set(["script", "style", "noscript", "title"]);
const VOID_TAGS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);
const SKIP_TAGS = new Set([
  "script",
  "style",
  "noscript",
  "svg",
  "nav",
  "header",
  "footer",
  "aside",
  "title",
]);
const BLOCK_TAGS = new Set([
  "p",
  "div",
  "section",
  "article",
  "main",
  "body",
  "html",
  "ul",
  "ol",
  "table",
  "blockquote",
  "form",
]);
const HEADING_TAGS = new Set(["h1", "h2", "h3", "h4", "h5", "h6"]);
const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

export async function fetchAndExtract(
  url: string,
  opts: FetchAndExtractOptions,
): Promise<FetchAndExtractResult> {
  const { cacheDir, ttlHours, fetchImpl = fetch, signal } = opts;
  const maxBytes =
    typeof opts.maxBytes === "number" && Number.isFinite(opts.maxBytes) && opts.maxBytes > 0
      ? Math.floor(opts.maxBytes)
      : DEFAULT_MAX_FETCH_BYTES;
  const cacheFile = join(cacheDir, sha256(url) + ".json");
  const ttlMs = ttlHours > 0 ? ttlHours * HOUR_MS : 0;

  if (ttlMs > 0) {
    const cached = await readCache(cacheFile);
    if (cached !== null && cached.url === url && Date.now() - cached.fetchedAt < ttlMs) {
      return {
        url,
        title: cached.title,
        markdown: cached.markdown,
        cached: true,
        bytes: Buffer.byteLength(cached.markdown, "utf8"),
      };
    }
  }

  const timeoutSignal = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  const response = await fetchImpl(url, {
    headers: { "User-Agent": USER_AGENT },
    signal: signal === undefined ? timeoutSignal : AbortSignal.any([signal, timeoutSignal]),
  });
  if (!response.ok) {
    await releaseBody(response);
    const statusText = response.statusText ? ` ${response.statusText}` : "";
    throw new Error(`fetch failed for ${url}: HTTP ${response.status}${statusText}`);
  }

  const body = await readBody(response, maxBytes, url);
  const contentType = response.headers.get("content-type") ?? "";
  const { markdown, title } = extract(body, contentType);
  await writeCache(cacheDir, cacheFile, { url, fetchedAt: Date.now(), markdown, title });

  return {
    url,
    title,
    markdown,
    cached: false,
    bytes: Buffer.byteLength(markdown, "utf8"),
  };
}

/**
 * Read a response body as UTF-8 without ever holding more than `maxBytes` of
 * it: a declared Content-Length above the limit fails before a byte is read,
 * and a streamed body is cancelled the moment it crosses the limit.
 */
async function readBody(response: Response, maxBytes: number, url: string): Promise<string> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await releaseBody(response);
    throw new Error(tooLargeMessage(url, maxBytes));
  }
  const reader = response.body?.getReader();
  if (reader === undefined) {
    return "";
  }
  const decoder = new TextDecoder("utf-8");
  let text = "";
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(tooLargeMessage(url, maxBytes));
      }
      // Streaming decode keeps a character split across chunks intact.
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
  return text + decoder.decode();
}

function tooLargeMessage(url: string, maxBytes: number): string {
  return `response from ${url} exceeds maxFetchBytes (${maxBytes} bytes); raise maxFetchBytes in config.json`;
}

// An early error leaves the body unread: release it so the connection is not
// held until garbage collection. Best effort: a body that cannot be cancelled
// must never hide the error that stopped the fetch.
async function releaseBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // nothing more to release
  }
}

export function htmlToMarkdown(html: string): string {
  return renderMarkdown(tokenize(html));
}

function extract(body: string, contentType: string): { markdown: string; title: string | null } {
  if (isJsonContentType(contentType)) {
    try {
      const parsed: unknown = JSON.parse(body);
      return { markdown: JSON.stringify(parsed, null, 2), title: null };
    } catch {
      return { markdown: body.trim(), title: null };
    }
  }
  const tokens = tokenize(body);
  return { markdown: renderMarkdown(tokens), title: extractTitle(tokens) };
}

function isJsonContentType(contentType: string): boolean {
  const type = contentType.split(";")[0].trim().toLowerCase();
  return type === "application/json" || type === "text/json" || type.endsWith("+json");
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

async function readCache(cacheFile: string): Promise<CacheEntry | null> {
  try {
    const raw = await readFile(cacheFile, "utf8");
    const parsed = JSON.parse(raw) as Partial<CacheEntry> | null;
    if (
      parsed !== null &&
      typeof parsed === "object" &&
      typeof parsed.url === "string" &&
      typeof parsed.fetchedAt === "number" &&
      typeof parsed.markdown === "string" &&
      (parsed.title === null || typeof parsed.title === "string")
    ) {
      return {
        url: parsed.url,
        fetchedAt: parsed.fetchedAt,
        markdown: parsed.markdown,
        title: parsed.title,
      };
    }
  } catch {
    // Missing, unreadable or corrupt cache entry: treat it as a miss.
  }
  return null;
}

async function writeCache(cacheDir: string, cacheFile: string, entry: CacheEntry): Promise<void> {
  const tmpFile = `${cacheFile}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await mkdir(cacheDir, { recursive: true });
    await writeFile(tmpFile, JSON.stringify(entry), "utf8");
    await rename(tmpFile, cacheFile);
  } catch {
    // Cache failures must never fail the fetch.
    await rm(tmpFile, { force: true }).catch(() => {});
  }
}

function tokenize(html: string): HtmlToken[] {
  const tokens: HtmlToken[] = [];
  const length = html.length;
  let i = 0;

  while (i < length) {
    if (html[i] !== "<") {
      const nextTag = html.indexOf("<", i);
      const end = nextTag === -1 ? length : nextTag;
      pushText(tokens, html.slice(i, end));
      i = end;
      continue;
    }

    if (html.startsWith("<!--", i)) {
      const close = html.indexOf("-->", i + 4);
      i = close === -1 ? length : close + 3;
      continue;
    }

    const nextChar = html[i + 1];
    if (nextChar === "!" || nextChar === "?") {
      const close = html.indexOf(">", i + 1);
      i = close === -1 ? length : close + 1;
      continue;
    }

    if (!isTagStart(nextChar)) {
      pushText(tokens, "<");
      i += 1;
      continue;
    }

    const tagEnd = findTagEnd(html, i + 1);
    if (tagEnd === -1) {
      pushText(tokens, html.slice(i));
      break;
    }

    const raw = html.slice(i + 1, tagEnd);
    i = tagEnd + 1;

    if (raw.startsWith("/")) {
      const name = leadingName(raw.slice(1).trimStart());
      if (name !== null) tokens.push({ type: "end", name });
      continue;
    }

    let inner = raw;
    let selfClosing = false;
    if (inner.endsWith("/")) {
      selfClosing = true;
      inner = inner.slice(0, -1);
    }

    const name = leadingName(inner);
    if (name === null) continue;
    const attrs = parseAttributes(inner.slice(name.length));
    if (VOID_TAGS.has(name)) selfClosing = true;
    tokens.push({ type: "start", name, attrs, selfClosing });

    if (!selfClosing && RAW_TEXT_TAGS.has(name)) {
      const closePos = findClosingTag(html, i, name);
      const textEnd = closePos === -1 ? length : closePos;
      if (textEnd > i) pushText(tokens, html.slice(i, textEnd));
      if (closePos === -1) {
        i = length;
      } else {
        const closeEnd = html.indexOf(">", closePos);
        tokens.push({ type: "end", name });
        i = closeEnd === -1 ? length : closeEnd + 1;
      }
    }
  }

  return tokens;
}

function pushText(tokens: HtmlToken[], text: string): void {
  if (text === "") return;
  const last = tokens[tokens.length - 1];
  if (last !== undefined && last.type === "text") {
    last.text += text;
  } else {
    tokens.push({ type: "text", text });
  }
}

function isTagStart(ch: string | undefined): boolean {
  return ch !== undefined && (ch === "/" || /[A-Za-z]/.test(ch));
}

function leadingName(source: string): string | null {
  const match = /^[A-Za-z][A-Za-z0-9:-]*/.exec(source);
  return match === null ? null : match[0].toLowerCase();
}

function findTagEnd(html: string, from: number): number {
  let quote: string | null = null;
  for (let i = from; i < html.length; i += 1) {
    const ch = html[i];
    if (quote !== null) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ">") {
      return i;
    }
  }
  return -1;
}

function findClosingTag(html: string, from: number, name: string): number {
  const pattern = new RegExp(`</${name}(?=[\\s>]|$)`, "gi");
  pattern.lastIndex = from;
  const match = pattern.exec(html);
  return match === null ? -1 : match.index;
}

function parseAttributes(source: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  let i = 0;
  while (i < source.length) {
    while (i < source.length && /\s/.test(source[i])) i += 1;
    if (i >= source.length) break;

    const nameStart = i;
    while (i < source.length && !/[\s=/]/.test(source[i])) i += 1;
    const name = source.slice(nameStart, i).toLowerCase();

    while (i < source.length && /\s/.test(source[i])) i += 1;
    if (source[i] !== "=") {
      if (name !== "") attrs[name] = "";
      if (name === "") i += 1;
      continue;
    }
    i += 1;
    while (i < source.length && /\s/.test(source[i])) i += 1;

    let value = "";
    const quote = source[i];
    if (quote === '"' || quote === "'") {
      i += 1;
      const valueStart = i;
      while (i < source.length && source[i] !== quote) i += 1;
      value = source.slice(valueStart, i);
      if (i < source.length) i += 1;
    } else {
      const valueStart = i;
      while (i < source.length && !/\s/.test(source[i])) i += 1;
      value = source.slice(valueStart, i);
    }
    if (name !== "") attrs[name] = decodeEntities(value);
  }
  return attrs;
}

function extractTitle(tokens: HtmlToken[]): string | null {
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token.type !== "start" || token.name !== "title") continue;
    let raw = "";
    for (let j = i + 1; j < tokens.length; j += 1) {
      const inner = tokens[j];
      if (inner.type === "end" && inner.name === "title") break;
      if (inner.type === "text") raw += inner.text;
    }
    const title = decodeEntities(raw).replace(/\s+/g, " ").trim();
    return title === "" ? null : title;
  }
  return null;
}

function renderMarkdown(tokens: HtmlToken[]): string {
  const blocks: string[] = [];
  const skipStack: string[] = [];
  const links: Array<{ start: number; href: string | null }> = [];
  let inline = "";
  let pre: string | null = null;
  let inlineCodeDepth = 0;

  const pushBlock = (text: string): void => {
    const trimmed = text.trim();
    if (trimmed === "") return;
    const previous = blocks[blocks.length - 1];
    if (previous !== undefined && trimmed.startsWith("- ") && previous.startsWith("- ")) {
      blocks[blocks.length - 1] = `${previous}\n${trimmed}`;
    } else {
      blocks.push(trimmed);
    }
  };

  const flush = (): void => {
    const text = inline;
    inline = "";
    pushBlock(text);
  };

  for (const token of tokens) {
    if (token.type === "text") {
      if (skipStack.length > 0) continue;
      const decoded = decodeEntities(token.text);
      if (pre !== null) {
        pre += decoded;
        continue;
      }
      if (inlineCodeDepth > 0) {
        inline += decoded;
        continue;
      }
      const normalized = decoded.replace(/\s+/g, " ");
      if (normalized.trim() === "") {
        if (normalized !== "" && inline !== "" && !inline.endsWith(" ") && !inline.endsWith("\n")) {
          inline += " ";
        }
        continue;
      }
      let text = normalized;
      if (inline === "" || inline.endsWith(" ") || inline.endsWith("\n")) {
        text = text.replace(/^ /, "");
      }
      inline += text;
      continue;
    }

    if (token.type === "start") {
      if (skipStack.length > 0) {
        if (!token.selfClosing && SKIP_TAGS.has(token.name)) skipStack.push(token.name);
        continue;
      }
      if (SKIP_TAGS.has(token.name)) {
        if (!token.selfClosing) skipStack.push(token.name);
        continue;
      }
      if (pre !== null) {
        if (token.name === "br") pre += "\n";
        continue;
      }
      if (BLOCK_TAGS.has(token.name)) {
        flush();
        continue;
      }
      if (HEADING_TAGS.has(token.name)) {
        flush();
        inline = `${"#".repeat(Number(token.name[1]))} `;
        continue;
      }
      switch (token.name) {
        case "li":
          flush();
          inline = "- ";
          break;
        case "pre":
          flush();
          pre = "";
          break;
        case "br":
          inline += "\n";
          break;
        case "hr":
          flush();
          pushBlock("---");
          break;
        case "strong":
        case "b":
          inline += "**";
          break;
        case "em":
        case "i":
          inline += "*";
          break;
        case "code":
          inlineCodeDepth += 1;
          inline += "`";
          break;
        case "a":
          links.push({ start: inline.length, href: token.attrs.href ?? null });
          break;
        case "img": {
          const src = token.attrs.src ?? "";
          const alt = token.attrs.alt ?? "";
          if (src !== "") inline += `![${alt}](${src})`;
          else if (alt !== "") inline += alt;
          break;
        }
        default:
          break;
      }
      continue;
    }

    if (skipStack.length > 0) {
      if (skipStack[skipStack.length - 1] === token.name) skipStack.pop();
      continue;
    }
    if (pre !== null) {
      if (token.name === "pre") {
        const body = pre.replace(/^\n+/, "").replace(/\n+$/, "");
        pre = null;
        if (body !== "") pushBlock(`\`\`\`\n${body}\n\`\`\``);
      }
      continue;
    }
    if (BLOCK_TAGS.has(token.name) || HEADING_TAGS.has(token.name) || token.name === "li") {
      flush();
      continue;
    }
    switch (token.name) {
      case "strong":
      case "b":
        inline += "**";
        break;
      case "em":
      case "i":
        inline += "*";
        break;
      case "code":
        if (inlineCodeDepth > 0) inlineCodeDepth -= 1;
        inline += "`";
        break;
      case "a": {
        const link = links.pop();
        if (link !== undefined && link.href !== null && link.href !== "") {
          const text = inline.slice(link.start);
          inline = inline.slice(0, link.start);
          if (text.trim() !== "") inline += `[${text.trim()}](${link.href})`;
          else inline += text;
        }
        break;
      }
      default:
        break;
    }
  }

  flush();
  return blocks.join("\n\n").replace(/\n{3,}/g, "\n\n").trim();
}

function decodeEntities(text: string): string {
  if (!text.includes("&")) return text;
  return text.replace(/&(#[xX][0-9a-fA-F]+|#\d+|[a-zA-Z][a-zA-Z0-9]*);/g, (match, body: string) => {
    if (body.startsWith("#")) {
      const hex = body[1] === "x" || body[1] === "X";
      const code = Number.parseInt(hex ? body.slice(2) : body.slice(1), hex ? 16 : 10);
      if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return match;
      try {
        return String.fromCodePoint(code);
      } catch {
        return match;
      }
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? match;
  });
}
