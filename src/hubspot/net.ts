import https from "node:https";
import { lookup, resolveTxt } from "node:dns/promises";
import { isIP } from "node:net";
import type { IncomingHttpHeaders } from "node:http";

const cache = new Map<string, { address: string; until: number }>();
const NULL_BODY_STATUSES = new Set([204, 205, 304]);
const DOH_TIMEOUT_MS = 5_000;
const DOH_MAX_BYTES = 256_000;
const FALLBACK_TIMEOUT_MS = 30_000;

export function isResolutionError(error: unknown): boolean {
  const pending = [error];
  const seen = new Set<unknown>();
  while (pending.length > 0) {
    const current = pending.pop();
    if (!current || typeof current !== "object" || seen.has(current)) continue;
    seen.add(current);
    const code = (current as { code?: string }).code;
    if (code === "ENOTFOUND" || code === "EAI_AGAIN") return true;
    const cause = (current as { cause?: unknown }).cause;
    if (cause) pending.push(cause);
    const errors = (current as { errors?: unknown[] }).errors;
    if (Array.isArray(errors)) pending.push(...errors);
  }
  return false;
}

function headerList(headers: IncomingHttpHeaders): [string, string][] {
  const pairs: [string, string][] = [];
  for (const [key, value] of Object.entries(headers)) {
    if (typeof value === "string") pairs.push([key, value]);
    else if (Array.isArray(value)) for (const item of value) pairs.push([key, item]);
  }
  return pairs;
}

export interface HttpsRequestOptions {
  timeoutMs?: number;
  maxBytes?: number;
  timeoutMessage?: string;
  maxBytesMessage?: string;
  httpsRequest?: typeof https.request;
}

export type HttpsRequester = (
  ip: string,
  hostname: string,
  path: string,
  headers: Record<string, string>,
  options?: HttpsRequestOptions,
) => Promise<Response>;

export function buildHttpsResponse(
  statusCode: number | undefined,
  headers: IncomingHttpHeaders,
  chunks: Buffer[],
): Response {
  if (typeof statusCode !== "number" || !Number.isInteger(statusCode) || statusCode < 200 || statusCode > 599) {
    throw new Error(`Invalid HTTP status code: ${statusCode ?? "none"}.`);
  }
  const body = NULL_BODY_STATUSES.has(statusCode) ? null : Buffer.concat(chunks);
  return new Response(body, { status: statusCode, headers: headerList(headers) });
}

export function requestHttps(
  ip: string,
  hostname: string,
  path: string,
  headers: Record<string, string>,
  options?: HttpsRequestOptions,
): Promise<Response> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const done = (fn: () => void) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      fn();
    };
    const timeoutMessage = options?.timeoutMessage ?? "The site fetch timed out.";
    const maxBytesMessage = options?.maxBytesMessage ?? "Page is larger than 2 MB.";
    const requestImpl = options?.httpsRequest ?? https.request;
    const req = requestImpl(
      {
        host: ip,
        servername: hostname,
        path,
        method: "GET",
        headers: { ...headers, host: hostname },
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (options?.maxBytes && size > options.maxBytes) {
            const error = new Error(maxBytesMessage);
            req.destroy(error);
            done(() => reject(error));
            return;
          }
          chunks.push(chunk);
        });
        res.on("error", (error: Error) => done(() => reject(error)));
        res.on("end", () => {
          done(() => {
            try {
              resolve(buildHttpsResponse(res.statusCode, res.headers, chunks));
            } catch (error) {
              reject(error);
            }
          });
        });
        res.on("close", () => {
          if (res.complete === false) {
            done(() => reject(new Error("The HTTPS response ended prematurely.")));
          }
        });
      },
    );
    if (options?.timeoutMs) {
      const failTimeout = () => {
        const error = new Error(timeoutMessage);
        req.destroy(error);
        done(() => reject(error));
      };
      req.setTimeout(options.timeoutMs, failTimeout);
      timer = setTimeout(failTimeout, options.timeoutMs);
    }
    req.on("error", (error: Error) => done(() => reject(error)));
    req.end();
  });
}

export function httpsGet(target: URL, address: string, options?: HttpsRequestOptions): Promise<Response> {
  return requestHttps(address, target.hostname, `${target.pathname}${target.search}`, {}, options);
}

export function dohEnabled(): boolean {
  return process.env.HUBSPOT_AUDITOR_DOH !== "0";
}

export async function resolveWithDoh(
  hostname: string,
  requester: HttpsRequester = requestHttps,
  timeoutMs = DOH_TIMEOUT_MS,
): Promise<string> {
  const response = await requester(
    "1.1.1.1",
    "cloudflare-dns.com",
    `/dns-query?name=${encodeURIComponent(hostname)}&type=A`,
    { accept: "application/dns-json" },
    {
      timeoutMs,
      maxBytes: DOH_MAX_BYTES,
      timeoutMessage: "DNS-over-HTTPS lookup timed out.",
      maxBytesMessage: "DNS-over-HTTPS response exceeded size limit.",
    },
  );
  if (!response.ok) {
    throw new Error(`DNS-over-HTTPS lookup for ${hostname} failed with HTTP ${response.status}.`);
  }
  const body = (await response.json()) as {
    Status?: unknown;
    Answer?: { type?: unknown; data?: unknown }[];
  } | null;
  if (!body || typeof body !== "object" || body.Status !== 0) {
    const status = body && typeof body === "object" ? String(body.Status ?? "missing") : "missing";
    throw new Error(`DNS-over-HTTPS lookup for ${hostname} failed with DNS status ${status}.`);
  }
  const addresses = (Array.isArray(body.Answer) ? body.Answer : [])
    .filter((item): item is { type: number; data: string } => {
      if (!item || typeof item !== "object" || typeof item.data !== "string") return false;
      const version = isIP(item.data);
      return (item.type === 1 && version === 4) || (item.type === 28 && version === 6);
    })
    .map((item) => item.data);
  const address = addresses[0];
  if (!address) throw new Error(`No address for ${hostname}`);
  return address;
}

export async function resolveHost(hostname: string): Promise<string> {
  const cached = cache.get(hostname);
  if (cached && cached.until > Date.now()) return cached.address;
  let address: string;
  try {
    address = (await lookup(hostname)).address;
  } catch (error) {
    if (!isResolutionError(error)) throw error;
    address = await resolveWithDoh(hostname);
  }
  cache.set(hostname, { address, until: Date.now() + 60_000 });
  return address;
}

function headerRecord(headers: HeadersInit | undefined): Record<string, string> {
  const record: Record<string, string> = {};
  if (!headers) return record;
  const entries = headers instanceof Headers ? headers.entries() : Object.entries(headers);
  for (const [key, value] of entries) {
    if (typeof value === "string") record[key] = value;
  }
  return record;
}

export interface MailAuth {
  spf: "pass" | "missing";
  dkim: "pass" | "missing";
  dmarc: "pass" | "missing";
}

export function classifyMailAuth(records: { name: string; value: string }[], domain: string): MailAuth {
  const host = domain.toLowerCase().replace(/\.$/, "");
  const rows = records.map((record) => ({
    name: record.name.toLowerCase().replace(/\.$/, ""),
    value: record.value.toLowerCase().replaceAll('"', ""),
  }));
  const spf = rows.some((row) => (row.name === host || row.name.endsWith(`.${host}`)) && row.value.includes("v=spf1") && row.name === host);
  const dmarc = rows.some((row) => row.name === `_dmarc.${host}` && row.value.includes("v=dmarc1"));
  const dkim = rows.some((row) => row.name.endsWith(`._domainkey.${host}`) && (row.value.includes("v=dkim1") || row.value.includes("p=")));
  return {
    spf: spf ? "pass" : "missing",
    dkim: dkim ? "pass" : "missing",
    dmarc: dmarc ? "pass" : "missing",
  };
}

export async function lookupTxtWithDoh(
  hostname: string,
  requester: HttpsRequester = requestHttps,
  timeoutMs = DOH_TIMEOUT_MS,
): Promise<string[]> {
  const response = await requester(
    "1.1.1.1",
    "cloudflare-dns.com",
    `/dns-query?name=${encodeURIComponent(hostname)}&type=TXT`,
    { accept: "application/dns-json" },
    {
      timeoutMs,
      maxBytes: DOH_MAX_BYTES,
      timeoutMessage: "DNS-over-HTTPS lookup timed out.",
      maxBytesMessage: "DNS-over-HTTPS response exceeded size limit.",
    },
  );
  if (!response.ok) {
    throw new Error(`DNS-over-HTTPS TXT lookup for ${hostname} failed with HTTP ${response.status}.`);
  }
  const body = (await response.json()) as { Answer?: { type?: number; data?: string }[] };
  return (body.Answer ?? [])
    .filter((item) => item.type === 16 && item.data)
    .map((item) => String(item.data).replaceAll('"', ""));
}

export async function lookupTxt(hostname: string): Promise<string[]> {
  try {
    const rows = await resolveTxt(hostname);
    return rows.map((parts) => parts.join(""));
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === "ENOTFOUND" || code === "ENODATA") return [];
    if (!dohEnabled()) return [];
    return lookupTxtWithDoh(hostname);
  }
}

export async function resilientFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  try {
    return await fetch(input, init);
  } catch (error) {
    if (!isResolutionError(error) || !dohEnabled()) throw error;
    const method = (init?.method ?? "GET").toUpperCase();
    if (method !== "GET") throw error;
    const target = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const address = await resolveHost(target.hostname);
    return requestHttps(address, target.hostname, `${target.pathname}${target.search}`, headerRecord(init?.headers), {
      timeoutMs: FALLBACK_TIMEOUT_MS,
      timeoutMessage: "The HubSpot request timed out.",
    });
  }
}
