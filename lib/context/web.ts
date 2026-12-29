import { Resolver } from "node:dns/promises";
import { get } from "node:https";
import { isIPv4 } from "node:net";
import type { Source } from "./index.ts";

function pageURL(value: string) {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.port || url.username || url.password || url.search || url.hash ||
      !/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(url.hostname) || /\.(localhost|local|internal)$/i.test(url.hostname) ||
      /[\\\x00-\x20]/.test(value)) throw new Error("Expected a public HTTPS page without credentials, query or fragment.");
  return url;
}

function publicAddress(ip: string) {
  const [a,b,c] = ip.split(".").map(Number);
  return isIPv4(ip) && a > 0 && a < 224 && a !== 10 && a !== 127 &&
    !(a === 100 && b >= 64 && b < 128 || a === 169 && b === 254 || a === 172 && b >= 16 && b < 32 ||
      a === 192 && (b === 0 || b === 168 || b === 88 && c === 99) ||
      a === 198 && (b === 18 || b === 19 || b === 51 && c === 100) || a === 203 && b === 0 && c === 113);
}

async function resolve(host: string, signal: AbortSignal) {
  const resolver = new Resolver({ timeout: 2500, tries: 1 });
  const abort = () => resolver.cancel();
  signal.addEventListener("abort", abort, { once: true });
  try { return await resolver.resolve4(host); }
  finally { signal.removeEventListener("abort", abort); }
}

const maxBytes = 512 * 1024;
// Pin the address, keep the hostname for TLS, and never follow redirects.
function download(url: URL, ip: string, signal: AbortSignal, limit: number, key?: string) {
  return new Promise<{ status: number; type: string; body: Buffer }>((resolve, reject) => {
    get({ hostname: ip, servername: url.hostname, path: url.pathname + url.search, agent: false, signal,
      headers: { Host: url.hostname, "User-Agent": "FlowMachine", ...(key && { "X-Subscription-Token": key }) },
    }, response => {
      const chunks: Buffer[] = [];
      let bytes = 0;
      response.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > limit) response.destroy(new Error("Page too large."));
        else chunks.push(chunk);
      }).on("error", reject).on("end", () => resolve({
        status: response.statusCode ?? 0, type: (response.headers["content-type"] ?? "").split(";")[0],
        body: Buffer.concat(chunks),
      }));
    }).on("error", reject);
  });
}

const transport = { resolve, download };
async function request(url: URL, caller: AbortSignal, io: typeof transport, key?: string, exact = false) {
  const signal = AbortSignal.any([caller, AbortSignal.timeout(10_000)]);
  signal.throwIfAborted();
  // Bound the wait even if the resolver or HTTPS stream ignores cancellation.
  const stopped = Promise.withResolvers<never>();
  const abort = () => stopped.reject(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  try { return await Promise.race([stopped.promise, read(url, signal, io, key, exact)]); }
  finally { signal.removeEventListener("abort", abort); }
}

async function read(url: URL, signal: AbortSignal, io: typeof transport, key: string | undefined, exact: boolean) {
  const addresses = await io.resolve(url.hostname, signal);
  signal.throwIfAborted();
  if (!addresses.length || !addresses.every(publicAddress)) throw new Error("Expected a public address.");
  const limit = exact ? 128_000 : maxBytes;
  const { status, type, body } = await io.download(url, addresses[0], signal, limit, key);
  signal.throwIfAborted();
  if (status !== 200 || body.length > limit || body.includes(0) ||
      !(/^text\//i.test(type) || !exact && /^application\/(?:json|xml)$/i.test(type))) throw new Error("Unavailable page.");
  const raw = new TextDecoder("utf-8", { fatal: true }).decode(body);
  if (exact || type.toLowerCase() !== "text/html") return raw;
  const cleaned = new HTMLRewriter().on("script,style,template,noscript,nav,footer", {
    element(el) { el.remove(); },
  }).transform(raw);
  let text = "";
  new HTMLRewriter().on("p,div,br,li,h1,h2,h3,h4,h5,h6,pre,tr", { element() { text += "\n"; } })
    .onDocument({ text(t) { text += t.text; } }).transform(cleaned);
  return text.replace(/\n\s*\n/g, "\n").trim();
}

// The fixed-page reader retains its original text-only, 128 KB limit.
export async function publicPage(url: string, signal: AbortSignal, io = transport) {
  return request(pageURL(url), signal, io, undefined, true);
}

export function web(key?: string, io = transport): Source {
  return {
    id: "web",
    description: (key ? "Search public pages through Brave." :
      "Search public GitHub repositories with short keywords. Retry with fewer terms if empty.") +
      " Read any public HTTPS text, HTML or JSON URL without credentials, query, fragment or redirect.",
    async search(query, signal) {
      if (!query.trim()) return [];
      if (query.length > 512) throw new Error("Shorten the search.");
      const url = new URL(key ? "https://api.search.brave.com/res/v1/llm/context" : "https://api.github.com/search/repositories");
      url.searchParams.set("q", query);
      if (!key) url.searchParams.set("per_page", "8");
      const response = JSON.parse(await request(url, signal, io, key));
      if (!key) return response.items.map((repo: { full_name: string; description?: string }) => ({
        ref: "https://raw.githubusercontent.com/" + repo.full_name + "/HEAD/README.md",
        title: [repo.full_name, repo.description].filter(Boolean).join(" · "),
      }));
      // A result is a lead. The worker still has to read the source itself.
      return Object.entries(response.sources ?? {}).flatMap(([ref, source]) => {
        try { return [{ ref: pageURL(ref).href, title: (source as { title: string }).title || ref }]; }
        catch { return []; }
      });
    },
    async read(ref, signal) { return request(pageURL(ref), signal, io); },
  };
}
