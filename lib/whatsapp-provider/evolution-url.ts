/**
 * Para onde o servidor pode chamar uma Evolution API (e o Chatwoot da empresa).
 * - Compartilhada (EVOLUTION_API_URL / EVOLUTION_PUBLIC_URL): fetch normal; pode ser interna.
 * - Própria da empresa (Evolution ou Chatwoot): só endereço público (anti-SSRF), sem seguir redirect.
 */

import { lookup as dnsLookup } from "node:dns";
import { lookup as dnsResolve } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";

/**
 * A URL pública da Evolution passa pelo Cloudflare, que responde 403 ("Just a moment...")
 * a chamadas do servidor. Se a org salvou a URL pública, usa a interna (EVOLUTION_API_URL).
 */
export function toInternalEvolutionUrl(url?: string): string | undefined {
  const pub = process.env.EVOLUTION_PUBLIC_URL?.replace(/\/+$/, "");
  const internal = process.env.EVOLUTION_API_URL;
  if (url && pub && internal && url.replace(/\/+$/, "") === pub) return internal;
  return url;
}

/** URL (pública ou interna) da Evolution compartilhada, a única que pode receber EVOLUTION_API_KEY. */
export function isSharedEvolutionUrl(url?: string): boolean {
  const internal = process.env.EVOLUTION_API_URL?.replace(/\/+$/, "");
  return !!url && !!internal && toInternalEvolutionUrl(url)!.replace(/\/+$/, "") === internal;
}

// Faixas IPv4 que não são internet pública (privadas, loopback, link-local/metadata, CGNAT, reservadas)
const reserved = new BlockList();
for (const [net, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16],
  ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) reserved.addSubnet(net, prefix, "ipv4");
// IPv6: só unicast global (2000::/3), menos os túneis/documentação que embutem ou imitam outro destino
const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");
for (const [net, prefix] of [["2001::", 32], ["2001:db8::", 32], ["2002::", 16]] as const) {
  reserved.addSubnet(net, prefix, "ipv6");
}

export function isPublicIp(ip: string): boolean {
  const family = isIP(ip);
  if (family === 4) return !reserved.check(ip, "ipv4");
  return family === 6 && globalV6.check(ip, "ipv6") && !reserved.check(ip, "ipv6");
}

const BLOCKED_MSG = "Endereço externo não permitido: use um servidor http(s) público.";

function blocked(reason: string): Error {
  console.warn(`[seg][SSRF] chamada externa bloqueada: ${reason}`);
  return new Error(BLOCKED_MSG);
}

/** Valida protocolo e IP literal; devolve a URL e o host sem os colchetes do IPv6. */
function parseExternal(raw: string): { url: URL; host: string } {
  const url = new URL(raw);
  if (url.protocol !== "http:" && url.protocol !== "https:") throw blocked(`protocolo ${url.protocol}`);
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host) && !isPublicIp(host)) throw blocked(`IP interno ${host}`);
  return { url, host };
}

/** Para recusar já no salvamento. A garantia de verdade é o lookup de cada chamada (publicLookup). */
export async function isPublicUrl(raw: string): Promise<boolean> {
  try {
    const { host } = parseExternal(raw);
    if (isIP(host)) return true;
    const addresses = await dnsResolve(host, { all: true });
    return addresses.length > 0 && addresses.every((a) => isPublicIp(a.address));
  } catch {
    return false;
  }
}

// Valida o IP no momento da conexão: o DNS não pode trocar de resposta entre a checagem e o uso
const publicLookup: LookupFunction = (hostname, options, callback) => {
  dnsLookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err, "", 4);
    if (!addresses.length || addresses.some((a) => !isPublicIp(a.address))) {
      return callback(blocked(`${hostname} resolve para endereço interno`), "", 4);
    }
    if (options.all) callback(null, addresses);
    else callback(null, addresses[0].address, addresses[0].family);
  });
};

type SimpleInit = { method?: string; headers?: Record<string, string>; body?: string };

/** Fetch para URL escolhida pela empresa: IP público checado na conexão, sem redirect, 30 s. */
export function publicFetch(raw: string, init: SimpleInit = {}): Promise<Response> {
  return new Promise((resolve, reject) => {
    const { url } = parseExternal(raw);
    const client = url.protocol === "https:" ? https : http;
    const req = client.request(url, {
      method: init.method || "GET",
      headers: { "User-Agent": "smartzap", ...init.headers },
      lookup: publicLookup,
      agent: false, // conexão nova: um socket reaproveitado pularia o lookup
      signal: AbortSignal.timeout(30_000),
    }, (res) => {
      const status = res.statusCode || 0;
      // Redirect nunca é seguido: poderia apontar para a rede interna
      if (status >= 300 && status < 400) {
        res.destroy();
        return reject(blocked(`redirect ${status} de ${url.host}`));
      }
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("error", reject);
      res.on("end", () => {
        try {
          resolve(new Response([204, 205].includes(status) ? null : Buffer.concat(chunks), { status }));
        } catch (e) {
          reject(e); // status fora de 200–599
        }
      });
    });
    req.on("error", reject);
    req.end(init.body);
  });
}

/** Toda chamada à Evolution passa por aqui; `baseUrl` é a URL configurada, `url` o endpoint. */
export function evolutionFetch(baseUrl: string, url: string, init?: SimpleInit): Promise<Response> {
  return isSharedEvolutionUrl(baseUrl) ? fetch(url, init) : publicFetch(url, init);
}
