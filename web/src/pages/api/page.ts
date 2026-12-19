/**
 * POST /api/page {"url": "https://..."} → {"ok": true, "url", "html"} | {"ok": false, "code", "message", "detail?"}
 * 1回の要求で GET を1回だけ。解析はしない（ブラウザがする）。URL も URL から作った記号も記録しない（残すのは結果の種類と大きさだけ）。
 * URL を本文で受ける（アクセスログの URL に載せないため POST にしている）。
 * 本文は application/json・MAX_BODY_BYTES まで（外れたら 415 / 413）。回数の数えは本文を読む前。
 */
import type { APIRoute } from "astro";

import { expandIPv6, FetchRefused, mappedIPv4, safeGet } from "../../server/safefetch.ts";

export const prerender = false;

const WINDOW_MS = 60_000;
const PER_WINDOW = 5;
// 全体の上限（無料枠の CPU と、取りに行く先への負荷を守る）。超えたら全員に「混んでいます」
const GLOBAL_PER_WINDOW = 60;
// 本文の上限。URL 1 本（2048 字まで）が入れば足りる
export const MAX_BODY_BYTES = 8 * 1024;
const hits = new Map<string, number[]>();
let globalHits: number[] = [];
let lastSweep = 0;

function clientKey(request: Request, clientAddress: string | undefined): string {
  // 前段のプロキシが足した右端の値を使う（左端は利用者が偽れる）
  const xff = request.headers.get("x-forwarded-for");
  if (xff) {
    const parts = xff.split(",").map((s) => s.trim()).filter(Boolean);
    if (parts.length) return rateKey(parts[parts.length - 1]);
  }
  return rateKey(clientAddress || "unknown");
}

/** IPv6 は /64 に丸めて鍵にする（1台が /64 の中で address を替えても、同じ利用者として数える）。IPv4 を包んだ形は中の IPv4 */
function rateKey(addr: string): string {
  const g = expandIPv6(addr);
  if (!g) return addr;
  return mappedIPv4(g) ?? `${g.slice(0, 4).map((n) => n.toString(16)).join(":")}::/64`;
}

type Verdict = "ok" | "rate" | "busy";

/** 回数の数え。IP はメモリの上だけに置き、最後に使ってから1分（窓）を過ぎたものは掃除のたびに消す。 */
function allow(key: string): Verdict {
  const now = Date.now();
  if (now - lastSweep > 10_000) {
    for (const [k, v] of hits) if (!v.some((t) => now - t < WINDOW_MS)) hits.delete(k);
    lastSweep = now;
  }
  globalHits = globalHits.filter((t) => now - t < WINDOW_MS);
  if (globalHits.length >= GLOBAL_PER_WINDOW) return "busy";
  const list = (hits.get(key) || []).filter((t) => now - t < WINDOW_MS);
  if (list.length >= PER_WINDOW) { hits.set(key, list); return "rate"; }
  list.push(now);
  hits.set(key, list);
  globalHits.push(now);
  return "ok";
}

// 要求が来ない間も、30秒ごとに掃除する（来なければ残り続ける、を無くす）
const sweeper = setInterval(() => {
  const now = Date.now();
  for (const [k, v] of hits) if (!v.some((t) => now - t < WINDOW_MS)) hits.delete(k);
  lastSweep = now;
}, 30_000);
sweeper.unref?.();

/** テスト用：いま覚えている IP の数 */
export const _rememberedClients = () => hits.size;

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
  });

/** 本文を上限まで読む。上限を超えたら、そこで読むのをやめて null を返す */
async function readBody(request: Request): Promise<string | null> {
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => { /* 読むのをやめるだけ */ });
      return null;
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

const tooLarge = () => json(413, { ok: false, code: "BODY_TOO_LARGE", message: "URL の形が正しくありません" });

export const POST: APIRoute = async ({ request, clientAddress }) => {
  // 本文を読む前に断れる物は、読まずに断る（型・宣言された大きさ・回数の順）
  if (!/^application\/json\s*(;|$)/i.test(request.headers.get("content-type") || "")) {
    return json(415, { ok: false, code: "UNSUPPORTED_TYPE", message: "URL を入れてください" });
  }
  if (Number(request.headers.get("content-length") || 0) > MAX_BODY_BYTES) return tooLarge();
  const v = allow(clientKey(request, clientAddress));
  if (v === "busy") return json(429, { ok: false, code: "BUSY", message: "いま混み合っています。少し待ってからもう一度どうぞ" });
  if (v === "rate") return json(429, { ok: false, code: "RATE", message: "続けて読みすぎです。1分ほど待ってからもう一度どうぞ" });
  let url = "";
  try {
    // Content-Length が無い（または偽の）時も、同じ上限で止める
    const text = await readBody(request);
    if (text === null) return tooLarge();
    const body = JSON.parse(text);
    url = typeof body?.url === "string" ? body.url.slice(0, 2048) : "";
  } catch { /* 下で扱う */ }
  if (!url) return json(400, { ok: false, code: "BAD_URL", message: "URL を入れてください" });
  try {
    const got = await safeGet(url);
    console.log(JSON.stringify({ ev: "page", ok: true, bytes: got.bytes }));
    return json(200, { ok: true, url: got.url, html: got.body, contentType: got.contentType });
  } catch (e) {
    const r = e instanceof FetchRefused ? e : new FetchRefused("NETWORK", "ページを取得できませんでした");
    console.log(JSON.stringify({ ev: "page", ok: false, code: r.code }));
    return json(200, { ok: false, code: r.code, message: r.message, detail: r.detail });
  }
};
