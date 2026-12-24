import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { BlockList, isIP } from 'node:net';

/**
 * Fetches an address typed in by a stranger.
 *
 * The server can reach things its visitors cannot: itself, its private
 * network, the cloud provider's metadata service. The address is checked at
 * the moment of connecting, on the IP actually used, so a name that resolves
 * differently the second time gains nothing. Each redirect is checked again.
 */

export class BlockedAddressError extends Error {
  constructor() {
    super('That address is private or reserved, so it cannot be checked.');
  }
}

export interface PublicResponse {
  status: number;
  headers: Headers;
  url: URL;
}

type Lookup = (host: string, cb: (err: Error | null, addresses: LookupAddress[]) => void) => void;

const MAX_REDIRECTS = 5;

const blocked = new BlockList();
for (const [net, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) blocked.addSubnet(net, prefix, 'ipv4');
// Only 2000::/3 is public IPv6. These are special ranges inside it.
const publicV6 = new BlockList();
publicV6.addSubnet('2000::', 3, 'ipv6');
for (const [net, prefix] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]] as const) {
  blocked.addSubnet(net, prefix, 'ipv6');
}

export function isPublicAddress(ip: string): boolean {
  const family = isIP(ip);
  if (family === 4) return !blocked.check(ip, 'ipv4');
  if (family === 6) return publicV6.check(ip, 'ipv6') && !blocked.check(ip, 'ipv6');
  return false;
}

const systemLookup: Lookup = (host, cb) => dnsLookup(host, { all: true, verbatim: true }, (err, list) => cb(err, list ?? []));

function requestOnce(
  url: URL,
  headers: Record<string, string>,
  signal: AbortSignal,
  resolve: Lookup,
  allow: (ip: string) => boolean
): Promise<PublicResponse> {
  const host = url.hostname.replace(/^\[|\]$/g, '');
  // Node connects to a literal IP without a lookup, so check it here.
  if (isIP(host) && !allow(host)) return Promise.reject(new BlockedAddressError());

  return new Promise((done, fail) => {
    const req = (url.protocol === 'https:' ? https : http).request(
      url,
      {
        method: 'GET',
        headers,
        signal,
        agent: false,
        lookup: (name, options, cb) => {
          resolve(name, (err, list) => {
            if (err) return cb(err, '', 4);
            // One private answer is enough to refuse: which one is used is not ours to choose.
            if (!list.length || list.some((a) => !allow(a.address))) return cb(new BlockedAddressError(), '', 4);
            if (options.all) (cb as unknown as (e: null, l: LookupAddress[]) => void)(null, list);
            else cb(null, list[0].address, list[0].family);
          });
        },
      },
      (res) => {
        const out = new Headers();
        for (let i = 0; i < res.rawHeaders.length; i += 2) {
          try {
            out.append(res.rawHeaders[i], res.rawHeaders[i + 1]);
          } catch {
            /* a header Node accepts but the Headers class does not */
          }
        }
        // Only the headers matter here; never download the body.
        res.destroy();
        done({ status: res.statusCode ?? 0, headers: out, url });
      }
    );
    req.on('error', fail);
    req.end();
  });
}

export async function publicFetch(
  target: URL,
  opts: { timeoutMs: number; headers?: Record<string, string>; lookup?: Lookup; allow?: (ip: string) => boolean }
): Promise<PublicResponse> {
  const signal = AbortSignal.timeout(opts.timeoutMs);
  let url = target;
  for (let i = 0; i <= MAX_REDIRECTS; i++) {
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new BlockedAddressError();
    const res = await requestOnce(url, opts.headers ?? {}, signal, opts.lookup ?? systemLookup, opts.allow ?? isPublicAddress);
    const location = res.headers.get('location');
    if (![301, 302, 303, 307, 308].includes(res.status) || !location) return res;
    url = new URL(location, url);
  }
  throw new Error('Too many redirects');
}
