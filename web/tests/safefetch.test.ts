import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { test } from "node:test";

import { checkUrl, FetchRefused, isPublicIp, MAX_BYTES, MAX_INFLIGHT, safeGet } from "../src/server/safefetch.ts";

test("公開アドレスの判定", () => {
  for (const ip of ["133.130.34.142", "8.8.8.8", "2606:4700::1111", "::ffff:133.130.34.142"]) assert.equal(isPublicIp(ip), true, ip);
  for (const ip of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.1", "169.254.169.254", [100, 64, 0, 1].join("."), "198.18.0.1", "0.0.0.0",
    "224.0.0.1", "::1", "::", "fe80::1", "fd00::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "::127.0.0.1", "64:ff9b::7f00:1", "2001:db8::1", "ff02::1", "not-an-ip"]) {
    assert.equal(isPublicIp(ip), false, ip);
  }
});

test("IPv6 は書き方が違っても同じ判定（IPv4 を包んだ形・変換用の帯は公開にしない）", () => {
  // 正規でない書き方・IPv4 を包んだ形・変換用の帯
  for (const ip of ["0::ffff:169.254.169.254", "::7f00:1", "0000::ffff:7f00:0001", "::ffff:0:7f00:1", "64:ff9b::7f00:1",
    "0:0:0:0:0:ffff:7f00:1", "::ffff:a9fe:a9fe", "::ffff:0:127.0.0.1", "64:ff9b::127.0.0.1", "0:0:0:0:0:0:0:1", "::8.8.8.8",
    "2001:0:4136:e378:8000:63bf:3fff:fdd2", "2001:0db8:0:0:0:0:0:1", "2002:7f00:1::1", "3fff::1", "100::1", "fec0::1", "4000::1", "fe80::1%lo0"]) {
    assert.equal(isPublicIp(ip), false, ip);
  }
  // 負の対照：普通の global の IPv6 と IPv4、公開の IPv4 を包んだ形（2通りの書き方）
  for (const ip of ["2606:4700::1111", "2606:4700:0:0:0:0:0:1111", "2001:4860:4860::8888", "2400:cb00:2048:1::c629:d7a2", "2a00:1450:4001:81b::200e",
    "8.8.8.8", "133.130.34.142", "::ffff:8.8.8.8", "::ffff:808:808", "0:0:0:0:0:ffff:0808:0808"]) {
    assert.equal(isPublicIp(ip), true, ip);
  }
});

test("URL の入口の検査", () => {
  assert.equal(checkUrl("https://lolipop.jp/deploy-now/contest/#top").toString(), "https://lolipop.jp/deploy-now/contest/");
  for (const bad of ["http://example.com/", "https://127.0.0.1/", "https://[::1]/", "https://localhost/", "https://user:pw@example.com/",
    "https://example.com:8443/", "https://intranet/", "https://printer.local/", "ftp://example.com/", "javascript:alert(1)", "not a url"]) {
    assert.throws(() => checkUrl(bad), FetchRefused, bad);
  }
});

// ---- ここから下は取得そのものの test。相手は手元（127.0.0.1）の server だけで、外へは通信しない ----

const PAGE = "https://example.com/private/path?token=abc123";
const BODY_TICK_MS = 20;

/** 取得の接続先を手元の server へ差し替える（URL の host へは接続しない） */
const viaLocal = (port: number) => ((_u: URL, opts: http.RequestOptions, cb: (res: http.IncomingMessage) => void) =>
  http.request({ host: "127.0.0.1", port, path: "/", method: opts.method, headers: opts.headers, timeout: opts.timeout, agent: false }, cb)) as never;

/** 決めた byte 列を返すだけの server。reply は要求を受けた時に1回呼ばれる */
async function upstream(reply: (s: net.Socket) => void) {
  const sockets: net.Socket[] = [];
  const timers: NodeJS.Timeout[] = [];
  const srv = net.createServer((s) => {
    sockets.push(s);
    s.on("error", () => { /* 相手が切った時 */ });
    s.once("data", () => reply(s));
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  return {
    port: (srv.address() as net.AddressInfo).port,
    sockets,
    /** 終わらない本文：少しずつ送り続ける */
    drip(s: net.Socket, chunk: string) {
      const t = setInterval(() => { if (!s.destroyed) s.write(chunk); }, BODY_TICK_MS);
      timers.push(t);
    },
    async close() {
      for (const t of timers) clearInterval(t);
      for (const s of sockets) s.destroy();
      await new Promise<void>((r) => srv.close(() => r()));
    },
  };
}

/** 決着しない Promise で test が止まらないようにする（時間内に決着しなければ "pending"） */
function settled<T>(p: Promise<T>, ms: number): Promise<{ ok: true; value: T } | { ok: false; error: unknown } | "pending"> {
  return Promise.race([
    p.then((value) => ({ ok: true as const, value }), (error) => ({ ok: false as const, error })),
    new Promise<"pending">((r) => { setTimeout(() => r("pending"), ms).unref(); }),
  ]);
}

async function refusedCode(p: Promise<unknown>, ms = 2000): Promise<string> {
  const r = await settled(p, ms);
  if (r === "pending") return "（決着しない）";
  if (r.ok) return "（成功）";
  return r.error instanceof FetchRefused ? r.error.code : `（別の例外）${String(r.error)}`;
}

const closed = (s: net.Socket, ms: number) => new Promise<boolean>((r) => {
  if (s.destroyed) return r(true);
  s.once("close", () => r(true));
  setTimeout(() => r(s.destroyed), ms).unref();
});

test("壊れた Location の転送でも落ちない（転送の失敗として返し、URL を出力しない）", async () => {
  for (const loc of ["http://[", "//", "https://a b/", "http://x:99999/"]) {
    const up = await upstream((s) => s.end(`HTTP/1.1 302 Found\r\nLocation: ${loc}\r\nContent-Length: 0\r\n\r\n`));
    const out: string[] = [];
    const orig = { log: console.log, error: console.error, warn: console.warn, info: console.info, write: process.stderr.write };
    for (const k of ["log", "error", "warn", "info"] as const) console[k] = (...a: unknown[]) => { out.push(a.map(String).join(" ")); };
    process.stderr.write = ((c: unknown) => { out.push(String(c)); return true; }) as never;
    try {
      const r = await settled(safeGet(PAGE, { request: viaLocal(up.port) }), 2000);
      assert.ok(r !== "pending" && !r.ok, loc);
      assert.ok(r.error instanceof FetchRefused, `${loc}: ${String(r.error)}`);
      assert.equal(r.error.code, "REDIRECT", loc);
      assert.ok(!r.error.detail, loc); // 読めない転送先は渡さない
    } finally {
      Object.assign(console, { log: orig.log, error: orig.error, warn: orig.warn, info: orig.info });
      process.stderr.write = orig.write;
      await up.close();
    }
    assert.deepEqual(out.filter((l) => /example\.com|private\/path|abc123/.test(l)), [], loc);
  }
});

test("少しずつ送り続ける相手でも、全体の締切で切る", async () => {
  const up = await upstream((s) => { s.write("HTTP/1.1 200 OK\r\nContent-Type: text/html\r\n\r\n"); up.drip(s, "a"); });
  try {
    const t0 = Date.now();
    assert.equal(await refusedCode(safeGet(PAGE, { request: viaLocal(up.port), totalMs: 300 })), "TIMEOUT");
    assert.ok(Date.now() - t0 < 1500);
    assert.equal(await closed(up.sockets[0], 500), true); // 締切の後は接続も閉じる
  } finally { await up.close(); }
});

test("本文の途中で切れた時も決着する", async () => {
  const up = await upstream((s) => { s.write("HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: 100\r\n\r\nabc"); setTimeout(() => s.destroy(), 50); });
  try {
    assert.equal(await refusedCode(safeGet(PAGE, { request: viaLocal(up.port) })), "NETWORK");
  } finally { await up.close(); }
});

test("同時に走る取得は上限まで。超えた分は待たせずに断り、空けばまた受ける", async () => {
  const up = await upstream(() => { /* 返事をしない */ });
  try {
    const running = Array.from({ length: MAX_INFLIGHT }, () => refusedCode(safeGet(PAGE, { request: viaLocal(up.port), totalMs: 600 })));
    const t0 = Date.now();
    assert.equal(await refusedCode(safeGet(PAGE, { request: viaLocal(up.port), totalMs: 600 }), 300), "BUSY");
    assert.ok(Date.now() - t0 < 300);
    assert.deepEqual(await Promise.all(running), Array(MAX_INFLIGHT).fill("TIMEOUT"));
    assert.equal(await refusedCode(safeGet(PAGE, { request: viaLocal(up.port), totalMs: 100 })), "TIMEOUT"); // 空いた後は断らない
  } finally { await up.close(); }
});

{
  const endless = "Transfer-Encoding: chunked\r\n\r\n";
  const cases: Array<[string, string]> = [
    ["REDIRECT", `HTTP/1.1 302 Found\r\nLocation: https://example.com/next\r\n${endless}`],
    ["STATUS", `HTTP/1.1 404 Not Found\r\nContent-Type: text/html\r\n${endless}`],
    ["TYPE", `HTTP/1.1 200 OK\r\nContent-Type: application/pdf\r\n${endless}`],
    ["TOO_LARGE", `HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: ${MAX_BYTES + 1}\r\n\r\n`],
  ];
  for (const [code, head] of cases) {
    test(`失敗（${code}）で返した後は、上流の接続を閉じる（本文を読み続けない）`, async () => {
      const up = await upstream((s) => { s.write(head); up.drip(s, head.includes("chunked") ? "1\r\na\r\n" : "a"); });
      try {
        assert.equal(await refusedCode(safeGet(PAGE, { request: viaLocal(up.port) })), code);
        assert.equal(await closed(up.sockets[0], 500), true, "上流の接続が開いたまま");
      } finally { await up.close(); }
    });
  }
}

test("読み切れた時は本文を返す（負の対照）", async () => {
  const up = await upstream((s) => s.end("HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: 5\r\n\r\nhello"));
  try {
    const got = await safeGet(PAGE, { request: viaLocal(up.port) });
    assert.equal(got.body, "hello");
    assert.equal(got.bytes, 5);
  } finally { await up.close(); }
  // 長さの宣言が無く、接続の終わりで本文が終わる相手（何回かに分けて届く）
  const big = "あ".repeat(100_000);
  const up2 = await upstream((s) => {
    s.write("HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\n\r\n");
    const buf = Buffer.from(big);
    for (let i = 0; i < buf.length; i += 30_000) s.write(buf.subarray(i, i + 30_000));
    s.end();
  });
  try {
    const got = await safeGet(PAGE, { request: viaLocal(up2.port) });
    assert.equal(got.body, big);
    assert.equal(got.bytes, 300_000);
  } finally { await up2.close(); }
});
