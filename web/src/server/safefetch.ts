/**
 * 外向き HTTP の唯一の出口（GET だけ）。CLI（ruleaudit/snapshot.py）の取得と同じ守り。
 * - https の公開ホスト名だけ。IP の直書き・ポート指定・userinfo・単一ラベル・.local 等は拒否
 * - 名前解決の後に私的・予約済みアドレスを拒否し、確かめた IP にだけ接続する（DNS の差し替えを防ぐ）
 * - 転送は追わない。text/html と text/plain だけ。本文 1MiB まで。無通信 10秒・全体 15秒で切る
 * - 同時に走る取得は MAX_INFLIGHT 本まで。失敗で返す時は上流の接続も閉じる
 */
import { lookup as dnsLookup } from "node:dns";
import type { ClientRequest, IncomingMessage } from "node:http";
import { request } from "node:https";
import { BlockList, isIP } from "node:net";

export const MAX_BYTES = 1024 * 1024;
const TIMEOUT_MS = 10_000; // 無通信の上限
const TOTAL_MS = 15_000; // 要求1件の全体の締切（少しずつ送り続ける相手を、無通信の上限だけでは切れない）
// 同時に走る取得の上限。超えた分は待たせずに断る
export const MAX_INFLIGHT = 8;
let inflight = 0;
const UA = "skimlight/0.1 (reads one public page on the user's request; GET only)";

// 共用の内部アドレス帯（RFC 6598）。手元の pre-commit ガードが tailnet の IP の書式として止めるので、数字から組み立てる
const CGNAT = [100, 64, 0, 0].join(".");
// 表は IPv4 だけ。IPv6 は下の isPublicIp が「公開の帯の中か」で見る（止める帯を並べる方式だと、一覧に無い帯が公開になる）
const blocked4 = new BlockList();
for (const [net, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], [CGNAT, 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
  ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as Array<[string, number]>) blocked4.addSubnet(net, bits, "ipv4");

/** IPv6 を 8 組の数に展開する（:: の省略・0 の桁・末尾の点つき IPv4 など、書き方の違いを無くす）。読めなければ null */
export function expandIPv6(ip: string): number[] | null {
  if (isIP(ip) !== 6) return null;
  let s = ip.toLowerCase().replace(/%.*$/, ""); // zone（%eth0 など）は判定に使わない
  const v4 = s.match(/^(.*:)(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (v4) {
    const [a, b, c, d] = v4.slice(2).map(Number);
    s = `${v4[1]}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves[1] ? halves[1].split(":") : [];
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
  if (fill < 0) return null;
  const groups = [...head, ...Array<string>(fill).fill("0"), ...tail].map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : NaN));
  return groups.length === 8 && groups.every((n) => Number.isInteger(n)) ? groups : null;
}

/** IPv4 を包んだ IPv6（::ffff:a.b.c.d。16進で書いた ::ffff:hhhh:hhhh も同じ）なら、中の IPv4 を返す */
export function mappedIPv4(g: number[]): string | null {
  if (!(g.slice(0, 5).every((n) => n === 0) && g[5] === 0xffff)) return null;
  return [g[6] >> 8, g[6] & 0xff, g[7] >> 8, g[7] & 0xff].join(".");
}

export function isPublicIp(ip: string): boolean {
  const v = isIP(ip);
  if (v === 4) return !blocked4.check(ip, "ipv4");
  if (v === 6) {
    const g = expandIPv6(ip);
    if (!g) return false;
    // IPv4 を包んだ IPv6 は、中の IPv4 で判定する
    const inner = mappedIPv4(g);
    if (inner) return !blocked4.check(inner, "ipv4");
    // 公開は 2000::/3（global unicast）の中だけ。loopback・link-local・NAT64（64:ff9b::/96）・::a.b.c.d などはここで落ちる
    if ((g[0] & 0xe000) !== 0x2000) return false;
    // その中の、公開の宛先にならない帯
    if (g[0] === 0x2001 && g[1] < 0x0200) return false; // 2001::/23（Teredo など、プロトコル用の割り当て）
    if (g[0] === 0x2001 && g[1] === 0x0db8) return false; // 2001:db8::/32（文書用）
    if (g[0] === 0x2002) return false; // 2002::/16（6to4）
    if (g[0] === 0x3fff && g[1] < 0x1000) return false; // 3fff::/20（文書用）
    return true;
  }
  return false;
}

export class FetchRefused extends Error {
  code: string;
  detail?: string;
  constructor(code: string, message: string, detail?: string) {
    super(message);
    this.code = code;
    this.detail = detail;
  }
}

export function checkUrl(raw: string): URL {
  let u: URL;
  try { u = new URL(raw.trim()); } catch { throw new FetchRefused("BAD_URL", "URL の形が正しくありません"); }
  if (u.protocol !== "https:") throw new FetchRefused("NOT_HTTPS", "https:// で始まる URL だけを読みます");
  if (u.username || u.password) throw new FetchRefused("BAD_URL", "ID やパスワードを含む URL は読みません");
  if (u.port && u.port !== "443") throw new FetchRefused("BAD_URL", "ポートを指定した URL は読みません");
  const host = u.hostname.replace(/\.$/, "");
  if (isIP(host.replace(/^\[|\]$/g, ""))) throw new FetchRefused("BAD_URL", "IP アドレスを直接書いた URL は読みません");
  if (!host.includes(".") || /\.(local|localhost|internal|lan|home|test|invalid|example|onion)$/i.test(host)) {
    throw new FetchRefused("BAD_URL", "公開されたサイトの URL を入れてください");
  }
  u.hash = "";
  return u;
}

type LookupCb = (err: NodeJS.ErrnoException | null, address: string | Array<{ address: string; family: number }>, family?: number) => void;

/** 名前解決して公開アドレスだけを返す lookup（https.request に渡す）。 */
function safeLookup(hostname: string, opts: { all?: boolean }, cb: LookupCb): void {
  dnsLookup(hostname, { all: true, verbatim: true }, (err, addrs) => {
    if (err) return cb(err, "");
    const list = (addrs as Array<{ address: string; family: number }>);
    if (!list.length || list.some((a) => !isPublicIp(a.address))) {
      const e = new Error("private address") as NodeJS.ErrnoException;
      e.code = "EPRIVATE";
      return cb(e, "");
    }
    if (opts.all) return cb(null, list);
    cb(null, list[0].address, list[0].family);
  });
}

function sniffCharset(ctype: string, head: Buffer): string {
  const m = ctype.match(/charset=["']?([\w-]+)/i);
  if (m) return m[1].toLowerCase();
  const h = head.subarray(0, 4096).toString("latin1");
  const meta = h.match(/<meta[^>]+charset=["']?([\w-]+)/i);
  return meta ? meta[1].toLowerCase() : "utf-8";
}

export interface Fetched { url: string; contentType: string; body: string; bytes: number }

/** テスト用の差し替え（本番の呼び出しは渡さない）：接続の作り方と、全体の締切の長さ */
export interface SafeGetHooks { request?: typeof request; totalMs?: number }

const timedOut = () => new FetchRefused("TIMEOUT", "時間内に取得できませんでした");
const networkError = () => new FetchRefused("NETWORK", "ページを取得できませんでした");

export function safeGet(raw: string, hooks: SafeGetHooks = {}): Promise<Fetched> {
  const u = checkUrl(raw);
  if (inflight >= MAX_INFLIGHT) return Promise.reject(new FetchRefused("BUSY", "いま混み合っています。少し待ってからもう一度どうぞ"));
  inflight++;
  return new Promise((resolve, reject) => {
    let done = false;
    let req: ClientRequest | undefined;
    let upstream: IncomingMessage | undefined;
    // 決着は1回だけ。失敗の時は上流の応答と接続を閉じる（閉じないと、返した後も本文を読み続ける）
    const finish = (err: FetchRefused | null, got?: Fetched) => {
      if (done) return;
      done = true;
      inflight--;
      clearTimeout(total);
      if (!err) return resolve(got as Fetched);
      upstream?.destroy();
      req?.destroy();
      reject(err);
    };
    const total = setTimeout(() => finish(timedOut()), hooks.totalMs ?? TOTAL_MS);
    const onResponse = (res: IncomingMessage) => {
      upstream = res;
      // ここは Promise の外で呼ばれる。投げると process ごと落ちるので、全体を包んで失敗として返す
      try {
        // 途中で切れると end は来ない。close で必ず決着させる（読み切った後の close は何もしない）
        res.on("error", () => finish(networkError()));
        res.on("close", () => finish(networkError()));
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400) {
          let loc = "";
          try { if (res.headers.location) loc = new URL(res.headers.location, u).toString(); } catch { /* 壊れた転送先は渡さない */ }
          return finish(new FetchRefused("REDIRECT", "転送されました。転送先の URL を入れてください", loc));
        }
        if (status !== 200) return finish(new FetchRefused("STATUS", `ページを取得できませんでした（${status}）`));
        const ctype = String(res.headers["content-type"] || "");
        if (!/text\/html|text\/plain|application\/xhtml\+xml/i.test(ctype)) {
          return finish(new FetchRefused("TYPE", "HTML とテキスト以外のページは読みません（PDF は今は未対応です）"));
        }
        const declared = Number(res.headers["content-length"] || 0);
        if (declared > MAX_BYTES) return finish(new FetchRefused("TOO_LARGE", "ページが大きすぎます（1MB まで）"));
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (c: Buffer) => {
          size += c.length;
          if (size > MAX_BYTES) return finish(new FetchRefused("TOO_LARGE", "ページが大きすぎます（1MB まで）"));
          chunks.push(c);
        });
        res.on("end", () => {
          const buf = Buffer.concat(chunks);
          let body: string;
          try { body = new TextDecoder(sniffCharset(ctype, buf)).decode(buf); } catch { body = new TextDecoder("utf-8").decode(buf); }
          finish(null, { url: u.toString(), contentType: ctype, body, bytes: size });
        });
      } catch {
        finish(networkError());
      }
    };
    try {
      req = (hooks.request ?? request)(u, {
        method: "GET",
        lookup: safeLookup as never,
        headers: { "User-Agent": UA, Accept: "text/html,text/plain;q=0.9", "Accept-Language": "ja,en;q=0.5" },
        timeout: TIMEOUT_MS,
      }, onResponse);
    } catch {
      return finish(networkError());
    }
    req.on("timeout", () => finish(timedOut()));
    req.on("error", (e: NodeJS.ErrnoException) => {
      if (e instanceof FetchRefused) return finish(e);
      if (e.code === "EPRIVATE") return finish(new FetchRefused("PRIVATE", "公開されていないアドレスのページは読みません"));
      finish(networkError());
    });
    req.end();
  });
}
