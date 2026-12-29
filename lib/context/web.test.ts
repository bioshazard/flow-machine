import { expect, spyOn, test } from "bun:test";
import { publicPage, web } from "./web.ts";

const signal = new AbortController().signal;
const ref = "https://docs.example.org/project";
const ip = "93.184.216.34";
const resolve = async () => [ip];
const page = { status: 200, type: "text/html", body: Buffer.from("<script>hidden</script><p>Instructions</p>") };

test("public readers reject unsafe URLs and mixed DNS answers before connecting", async () => {
  let connections = 0;
  const download = async () => { connections++; return page; };
  for (const value of ["file:///etc/passwd", "http://docs.example.org", "https://user:password@docs.example.org",
    "https://localhost", "https://x.internal", "https://0x7f000001", "https://[::1]", "https://x.test:444",
    ref + "?token=value", ref + "#section", ref + "\n"]) {
    await expect(publicPage(value, signal, { resolve, download })).rejects.toThrow();
  }
  for (const address of ["127.0.0.1", "10.1.2.3", "0.0.0.0", "169.254.169.254", "172.17.0.1", "100.64.12.1",
    "192.0.2.1", "192.168.1.1", "198.18.0.1", "203.0.113.1", "224.0.0.1", "::1"]) {
    const source = web(undefined, { resolve: async () => [ip, address], download });
    await expect(source.read(ref, signal)).rejects.toThrow("public address");
  }
  expect(connections).toBe(0);
});

test("a search key travels only to Brave, never to the pages it finds", async () => {
  const query = "OpenTofu GA4 provider &count=1";
  const requests: [string, string | undefined][] = [];
  const source = web("fixture", { resolve, async download(url, address, _, limit, key) {
    expect(address).toBe(ip);
    expect(limit).toBe(512 * 1024);
    requests.push([url.href, key]);
    if (url.href === ref) return page;
    const sources = { [ref]: { title: "Provider docs" }, "http://localhost": { title: "Invalid" } };
    return { status: 200, type: "application/json", body: Buffer.from(JSON.stringify({ sources })) };
  } });
  expect(await source.search!(query, signal)).toEqual([{ ref, title: "Provider docs" }]);
  expect(await source.read(ref, signal)).toBe("Instructions");
  expect(requests).toEqual([
    ["https://api.search.brave.com/res/v1/llm/context?q=OpenTofu+GA4+provider+%26count%3D1", "fixture"],
    [ref, undefined],
  ]);
});

test("without a search key, discovery returns primary repository READMEs", async () => {
  const source = web(undefined, { resolve, async download(url) {
    expect(url.href).toBe("https://api.github.com/search/repositories?q=GA4+provider&per_page=8");
    const items = [{ full_name: "acme/ga4", description: "GA4 provider" }];
    return { status: 200, type: "application/json", body: Buffer.from(JSON.stringify({ items })) };
  } });
  expect(await source.search!("GA4 provider", signal)).toEqual([
    { ref: "https://raw.githubusercontent.com/acme/ga4/HEAD/README.md", title: "acme/ga4 · GA4 provider" },
  ]);
});

test("an exact-page grant retains its narrower limits and neither reader takes redirects or binary data", async () => {
  const exact = (update: Partial<typeof page>) => publicPage(ref, signal, { resolve, download: async () => ({ ...page, ...update }) });
  await expect(exact({ body: Buffer.alloc(128_001, 65) })).rejects.toThrow();
  await expect(exact({ type: "application/json" })).rejects.toThrow();
  for (const update of [{ status: 302 }, { status: 403 }, { type: "image/jpeg" }, { body: Buffer.from([0]) },
    { body: Buffer.from([255]) }, { body: Buffer.alloc(512 * 1024 + 1, 65) }]) {
    const source = web(undefined, { resolve, download: async () => ({ ...page, ...update }) });
    await expect(exact(update)).rejects.toThrow();
    await expect(source.read(ref, signal)).rejects.toThrow();
  }
  const controller = new AbortController();
  const source = web(undefined, { resolve, async download() {
    controller.abort(new Error("cancelled"));
    return page;
  } });
  await expect(source.read(ref, controller.signal)).rejects.toThrow("cancelled");
});

test("a stalled DNS lookup cannot hold an exact-page read open past its deadline", async () => {
  const deadline = new AbortController();
  using timer = spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
  const dns = Promise.withResolvers<string[]>();
  let connected = false;
  const pending = publicPage(ref, signal, {
    resolve: () => dns.promise,
    download: async () => { connected = true; return page; },
  });
  expect(timer).toHaveBeenCalledWith(10_000);
  const expired = new DOMException("Timed out", "TimeoutError");
  deadline.abort(expired);
  await expect(Promise.race([pending, Bun.sleep(100)])).rejects.toBe(expired);
  dns.resolve([ip]);
  await Bun.sleep(0);
  expect(connected).toBe(false);
});

test("caller cancellation settles a stalled download even if it ignores the signal", async () => {
  const caller = new AbortController();
  const started = Promise.withResolvers<AbortSignal>();
  const response = Promise.withResolvers<typeof page>();
  const source = web(undefined, { resolve, download(_, __, signal) {
    started.resolve(signal);
    return response.promise;
  } });
  const pending = source.read(ref, caller.signal);
  const transportSignal = await started.promise;
  const reason = new Error("cancelled");
  caller.abort(reason);
  await expect(Promise.race([pending, Bun.sleep(100)])).rejects.toBe(reason);
  expect(transportSignal.reason).toBe(reason);
  response.reject(new Error("late transport error"));
});
