import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { scanAttackTarget } from '../modules/attack/scanner.js';
import { BlockedAddressError, isPublicAddress, publicFetch } from './publicFetch.js';

describe('isPublicAddress', () => {
  it('refuses private, local, metadata and reserved addresses', () => {
    for (const ip of [
      '127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '255.255.255.255',
      '::1', '::', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '64:ff9b::7f00:1', '2002:7f00:1::', '2001:db8::1', 'not-an-ip',
    ]) assert.equal(isPublicAddress(ip), false, ip);
  });
  it('allows public ones', () => {
    for (const ip of ['1.1.1.1', '8.8.8.8', '2606:4700::1111']) assert.equal(isPublicAddress(ip), true, ip);
  });
});

describe('publicFetch', () => {
  let server: http.Server;
  let port: number;
  let hits: string[] = [];

  before(async () => {
    server = http.createServer((req, res) => {
      hits.push(req.url ?? '');
      if (req.url === '/to-metadata') return void res.writeHead(302, { location: 'http://169.254.169.254/latest' }).end();
      if (req.url === '/to-private-name') return void res.writeHead(302, { location: `http://inside.test:${port}/secret` }).end();
      if (req.url === '/loop') return void res.writeHead(302, { location: '/loop' }).end();
      if (req.url === '/ok-redirect') return void res.writeHead(301, { location: '/final' }).end();
      res.writeHead(200, { server: 'nginx', 'x-frame-options': 'DENY' }).end('body');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    port = (server.address() as AddressInfo).port;
  });
  after(() => server.close());

  // "site.test" stands for a public site; every other name is on the private network.
  const opts = {
    timeoutMs: 3000,
    lookup: (host: string, cb: (e: null, l: Array<{ address: string; family: number }>) => void) =>
      cb(null, [{ address: host === 'site.test' ? '127.0.0.1' : '10.0.0.5', family: 4 }]),
    allow: (ip: string) => ip === '127.0.0.1' || isPublicAddress(ip),
  };
  const get = (path: string, host = 'site.test') => publicFetch(new URL(`http://${host}:${port}${path}`), opts);

  it('reads a public site and follows its redirects', async () => {
    const res = await get('/ok-redirect');
    assert.equal(res.status, 200);
    assert.equal(res.url.pathname, '/final');
    assert.equal(res.headers.get('x-frame-options'), 'DENY');
  });

  it('refuses names that resolve to a private address', async () => {
    await assert.rejects(get('/', 'inside.test'), BlockedAddressError);
  });

  it('refuses redirects to private addresses, by number or by name', async () => {
    hits = [];
    await assert.rejects(get('/to-metadata'), BlockedAddressError);
    await assert.rejects(get('/to-private-name'), BlockedAddressError);
    assert.deepEqual(hits, ['/to-metadata', '/to-private-name']);
  });

  it('stops on a redirect loop', async () => {
    await assert.rejects(get('/loop'), /Too many redirects/);
  });

  it('protects the URL scanner itself', async () => {
    hits = [];
    for (const target of [`http://127.0.0.1:${port}/`, `http://localhost:${port}/`, `http://2130706433:${port}/`, `http://[::ffff:127.0.0.1]:${port}/`]) {
      const scan = await scanAttackTarget(target);
      assert.equal(scan.status, 'failed', target);
      assert.match(scan.error ?? '', /private or reserved/, target);
    }
    assert.deepEqual(hits, []);
  });
});
