import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export async function serveBundle(toolDir) {
  const names = ['tool.html', 'tool.css', 'tool.js', 'tool.json'];
  const bundle = Object.fromEntries(await Promise.all(names.map(async name => [name, await readFile(join(toolDir, name))])));
  const sha256 = Object.fromEntries(names.map(name => [name, createHash('sha256').update(bundle[name]).digest('hex')]));
  const tool = bundle['tool.js'].toString('utf8');
  const transformersVersion = tool.match(/@huggingface\/transformers@([\d.]+)\//)?.[1];
  const engineOptions = [...tool.matchAll(/dtype:\s*'([^']+)',\s*device:\s*'([^']+)'/g)].map(match => ({
    dtype: match[1], device: match[2]
  }));
  if (!transformersVersion || !engineOptions.length) throw new Error('Could not identify the supported TranscriptGrid bundle');
  const index = '<!doctype html><html lang="en"><meta charset="utf-8"><title>TranscriptGrid benchmark</title>' +
    '<meta name="viewport" content="width=device-width, initial-scale=1"><link rel="icon" href="data:,">' +
    '<link rel="stylesheet" href="/tool.css"><main id="tool-root">' + bundle['tool.html'] +
    '</main><script src="/tool.js" defer></script></html>';
  const inbound = [];
  const server = createServer((request, response) => {
    const path = new URL(request.url, 'http://127.0.0.1').pathname;
    const row = { path, method: request.method, atUnixMs: Date.now(), bodyBytes: 0 };
    inbound.push(row);
    request.on('data', chunk => { row.bodyBytes += chunk.length; });
    request.on('end', () => {
      const send = (status, type, body) => {
        row.status = status;
        response.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' });
        response.end(body);
      };
      if (path === '/audit-self-test' || path === '/audit-self-test-worker') return send(200, 'text/plain', 'audit self-test');
      if (request.method !== 'GET') return send(405, 'text/plain', 'Method not allowed');
      if (path === '/') return send(200, 'text/html; charset=utf-8', index);
      if (path === '/tool.css') return send(200, 'text/css', bundle['tool.css']);
      if (path === '/tool.js') {
        return send(200, 'text/javascript', '(function (root) {\n' + tool +
          '\n})(document.querySelector("#tool-root"));\n');
      }
      return send(404, 'text/plain', 'Not found');
    });
  });
  server.on('upgrade', (request, socket) => {
    if (request.url !== '/audit-self-test-ws' || !request.headers['sec-websocket-key']) return socket.destroy();
    const row = { path: request.url, method: 'WS-UPGRADE', atUnixMs: Date.now(), bodyBytes: 0, status: 101 };
    inbound.push(row);
    const accept = createHash('sha1').update(request.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
      .digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
    socket.setTimeout(3000, () => socket.destroy());
    socket.once('data', () => socket.end(Buffer.from([0x88, 0x00])));
    socket.on('error', () => socket.destroy());
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    origin: 'http://127.0.0.1:' + server.address().port, inbound, sha256, transformersVersion, engineOptions,
    async close() { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
  };
}

export async function launchChrome(chromium, resultsDir) {
  const profile = await mkdtemp(join(resultsDir, '.chrome-'));
  const executable = process.env.CHROME_PATH ||
    (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : chromium.executablePath());
  const args = [
    '--user-data-dir=' + profile, '--headless=new', '--remote-debugging-port=0',
    '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
    '--disable-component-update', '--disable-sync', '--disable-extensions', '--disable-breakpad',
    '--disable-features=OptimizationHints,MediaRouter', 'about:blank'
  ];
  if (process.env.BENCH_PROXY_SERVER) args.unshift('--proxy-server=' + process.env.BENCH_PROXY_SERVER);
  const child = spawn(executable, args, { stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  let startError;
  child.on('error', error => { startError = error; });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-12000); });
  const exited = new Promise(resolve => child.once('close', resolve));
  const close = async () => {
    if (child.exitCode === null && child.signalCode === null && child.pid) {
      child.kill('SIGTERM');
      await Promise.race([exited, delay(3000, undefined, { ref: false })]);
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
    await exited;
    await rm(profile, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
  };
  try {
    const activePort = join(profile, 'DevToolsActivePort');
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      if (startError) throw startError;
      if (child.exitCode !== null || child.signalCode) throw new Error(stderr);
      const data = await readFile(activePort, 'utf8').catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return '';
      });
      const [port, endpoint] = data.trim().split('\n');
      if (port && endpoint) {
        return {
          pid: child.pid, profile,
          endpoint: 'ws://127.0.0.1:' + port + endpoint,
          proxyConfigured: Boolean(process.env.BENCH_PROXY_SERVER), close
        };
      }
      await delay(100);
    }
    throw new Error('Chrome did not expose its temporary CDP port: ' + stderr);
  } catch (error) {
    await close();
    throw error;
  }
}
