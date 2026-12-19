/**
 * 取得口（POST /api/page）の入口の検査。handler を直に呼ぶ（server は立てない・外へは通信しない）。
 * URL は入口の検査（checkUrl）で落ちる物だけを使うので、取得には進まない。
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { MAX_BODY_BYTES, POST } from "../src/pages/api/page.ts";

const REFUSED_URL = "https://printer.local/a"; // 入口で BAD_URL になる（取りに行かない）

function post(ip: string, init: { headers?: Record<string, string>; body?: BodyInit | null }) {
  const request = new Request("http://127.0.0.1/api/page", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Forwarded-For": ip, ...init.headers },
    body: init.body,
    duplex: "half",
  } as RequestInit);
  return POST({ request, clientAddress: ip } as never) as Promise<Response>;
}

const jsonBody = (url: string) => JSON.stringify({ url });

/** 読まれた量を数える本文（chunk は 1KiB ずつ） */
function countedBody(totalBytes: number) {
  const state = { pulled: 0 };
  const body = new ReadableStream<Uint8Array>({
    pull(c) {
      if (state.pulled >= totalBytes) return c.close();
      state.pulled += 1024;
      c.enqueue(new Uint8Array(1024).fill(0x20));
    },
  }, { highWaterMark: 0 });
  return { state, body };
}

test("入口：普通の要求は通る（負の対照）", async () => {
  const res = await post("198.51.100.10", { body: jsonBody(REFUSED_URL) });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).code, "BAD_URL");
  // charset つきの Content-Type と、上限ちょうどの本文も通る
  const pad = " ".repeat(MAX_BODY_BYTES - jsonBody(REFUSED_URL).length);
  const res2 = await post("198.51.100.10", { headers: { "Content-Type": "application/json; charset=utf-8" }, body: jsonBody(REFUSED_URL) + pad });
  assert.equal(res2.status, 200);
  assert.equal((await res2.json()).code, "BAD_URL");
});

test("入口：Content-Type が application/json でなければ 415（本文は読まない）", async () => {
  for (const ctype of ["text/plain", "application/x-www-form-urlencoded", "application/jsonp", ""]) {
    const { state, body } = countedBody(64 * 1024);
    const res = await post("198.51.100.11", { headers: { "Content-Type": ctype }, body });
    assert.equal(res.status, 415, ctype);
    assert.equal((await res.json()).ok, false);
    assert.equal(state.pulled, 0, ctype);
    assert.equal(res.headers.get("cache-control"), "no-store");
  }
});

test("入口：Content-Length が上限を超えていれば、読む前に 413", async () => {
  const { state, body } = countedBody(64 * 1024);
  const res = await post("198.51.100.12", { headers: { "Content-Length": String(MAX_BODY_BYTES + 1) }, body });
  assert.equal(res.status, 413);
  assert.equal((await res.json()).ok, false);
  assert.equal(state.pulled, 0);
});

test("入口：Content-Length が無い時は、上限まで読んだ所で 413（残りは読まない）", async () => {
  const total = 1024 * 1024;
  const { state, body } = countedBody(total);
  const res = await post("198.51.100.13", { body });
  assert.equal(res.status, 413);
  assert.ok(state.pulled <= MAX_BODY_BYTES + 2048, `読んだ量 ${state.pulled}`);
});

test("入口：回数の数えは本文より先（URL の無い要求も数える）", async () => {
  const codes: Array<[number, string]> = [];
  for (let i = 0; i < 6; i++) {
    const res = await post("198.51.100.14", { body: "{}" });
    codes.push([res.status, (await res.json()).code]);
  }
  assert.deepEqual(codes.slice(0, 5), Array(5).fill([400, "BAD_URL"]));
  assert.deepEqual(codes[5], [429, "RATE"]);
  // 回数を超えた後は、大きい本文も読まずに断る
  const { state, body } = countedBody(64 * 1024);
  const res = await post("198.51.100.14", { body });
  assert.equal(res.status, 429);
  assert.equal(state.pulled, 0);
});

test("回数の鍵：IPv6 は /64 でまとめる（同じ /64 の別の address は同じ利用者として数える）", async () => {
  const codes: string[] = [];
  for (let i = 1; i <= 6; i++) {
    const res = await post(`2400:cb00:2048:1::${i.toString(16)}`, { body: jsonBody(REFUSED_URL) });
    codes.push((await res.json()).code);
  }
  assert.deepEqual(codes, ["BAD_URL", "BAD_URL", "BAD_URL", "BAD_URL", "BAD_URL", "RATE"]);
  // 書き方が違っても同じ /64
  assert.equal((await (await post("2400:CB00:2048:0001:0:0:0:99", { body: jsonBody(REFUSED_URL) })).json()).code, "RATE");
  // 負の対照：隣の /64 と、IPv4 を包んだ形（中の IPv4 ごと）は別の鍵
  assert.equal((await (await post("2400:cb00:2048:2::1", { body: jsonBody(REFUSED_URL) })).json()).code, "BAD_URL");
  for (const ip of ["::ffff:198.51.100.21", "::ffff:198.51.100.22"]) {
    for (let i = 0; i < 5; i++) assert.equal((await (await post(ip, { body: jsonBody(REFUSED_URL) })).json()).code, "BAD_URL", ip);
  }
  // IPv4 を包んだ形は、中の IPv4 と同じ鍵
  assert.equal((await (await post("198.51.100.21", { body: jsonBody(REFUSED_URL) })).json()).code, "RATE");
});
