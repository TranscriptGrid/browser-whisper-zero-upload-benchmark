import { Buffer } from 'node:buffer';

function sanitizedUrl(raw) {
  const url = new URL(raw);
  const query = [...new Set(url.searchParams.keys())];
  return {
    url: url.origin + url.pathname,
    host: url.host,
    scheme: url.protocol.slice(0, -1),
    redactedQueryKeys: query
  };
}

function isNetwork(raw) {
  return /^(https?|wss?):\/\//i.test(raw);
}

function captureStackOrigin(initiator) {
  const raw = initiator?.url || initiator?.stack?.callFrames?.[0]?.url;
  return raw && isNetwork(raw) ? sanitizedUrl(raw).url : null;
}

function responseDetails(response) {
  const headers = Object.fromEntries(Object.entries(response.headers).map(([key, value]) => [key.toLowerCase(), value]));
  const integer = key => /^\d+$/.test(headers[key] ?? '') ? Number(headers[key]) : null;
  return {
    status: response.status,
    protocol: response.protocol,
    mimeType: response.mimeType,
    contentType: headers['content-type'] ?? null,
    contentLength: integer('content-length'),
    linkedSize: integer('x-linked-size'),
    repoCommit: headers['x-repo-commit'] ?? null,
    fromDiskCache: Boolean(response.fromDiskCache),
    fromPrefetchCache: Boolean(response.fromPrefetchCache),
    fromServiceWorker: Boolean(response.fromServiceWorker)
  };
}

function classify(raw, inherited, origin) {
  const url = new URL(raw);
  if (url.origin === origin || url.host === new URL(origin).host) {
    return { category: 'loopback', asset: url.pathname };
  }
  if (url.hostname === 'huggingface.co') {
    const hit = url.pathname.match(/^\/([^/]+\/[^/]+)\/resolve\/[^/]+\/(.+)$/);
    if (hit) {
      const [, modelId, asset] = hit;
      return { category: asset.endsWith('.onnx') ? 'model-weights' : 'model-support', modelId, asset };
    }
  }
  if (inherited?.modelId) {
    return { category: inherited.category, modelId: inherited.modelId, asset: inherited.asset };
  }
  if (/transformers@|onnxruntime-web@|\/transformers\/|\/onnxruntime-web\//.test(url.pathname) &&
      ['cdn.jsdelivr.net', 'unpkg.com'].includes(url.hostname)) {
    return { category: 'runtime', asset: url.pathname.split('/').at(-1) };
  }
  return { category: 'unclassified', asset: null };
}

function postBytes(request) {
  if (request.postDataEntries?.length && request.postDataEntries.every(entry => typeof entry.bytes === 'string')) {
    return request.postDataEntries.reduce((total, entry) => total + Buffer.from(entry.bytes, 'base64').length, 0);
  }
  if (!request.hasPostData && request.postData === undefined && !request.postDataEntries?.length) return 0;
  // CDP's decoded text can misrepresent arbitrary binary data and file-backed form bodies.
  return null;
}

export class CdpAudit {
  constructor(url, origin) {
    this.origin = origin;
    this.entries = [];
    this.targets = [];
    this.errors = [];
    this.pending = new Map();
    this.activeHttp = new Map();
    this.activeSockets = new Map();
    this.sessions = new Map();
    this.phase = 'setup';
    this.nextId = 0;
    this.socket = new WebSocket(url);
    this.open = new Promise((resolve, reject) => {
      this.socket.addEventListener('open', resolve, { once: true });
      this.socket.addEventListener('error', reject, { once: true });
    });
    this.socket.addEventListener('message', event => this.receive(JSON.parse(event.data)));
    this.socket.addEventListener('close', () => {
      for (const pending of this.pending.values()) pending.reject(new Error('CDP disconnected'));
      this.pending.clear();
    });
  }

  async start() {
    await this.open;
    await this.send('Target.setAutoAttach', {
      autoAttach: true,
      waitForDebuggerOnStart: true,
      flatten: true,
      filter: [{ type: 'page' }, { type: 'iframe' }, { type: 'worker' }, { type: 'shared_worker' }, { exclude: true }]
    });
  }

  send(method, params = {}, sessionId) {
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(method + ' did not reply'));
      }, 10_000);
      this.pending.set(id, {
        resolve: value => { clearTimeout(timeout); resolve(value); },
        reject: error => { clearTimeout(timeout); reject(error); }
      });
      this.socket.send(JSON.stringify({ id, sessionId, method, params }));
    });
  }

  async attach({ sessionId, targetInfo, waitingForDebugger }) {
    const target = {
      id: targetInfo.targetId, type: targetInfo.type,
      phase: this.phase, networkEnabled: false
    };
    this.targets.push(target);
    this.sessions.set(sessionId, target);
    try {
      await this.send('Network.enable', { maxPostDataSize: 65_536 }, sessionId);
      target.networkEnabled = true;
      await this.send('Target.setAutoAttach', {
        autoAttach: true, waitForDebuggerOnStart: true, flatten: true
      }, sessionId);
    } catch (error) {
      this.errors.push({ phase: this.phase, type: target.type, message: error.message });
    } finally {
      if (waitingForDebugger) {
        try {
          await this.send('Runtime.runIfWaitingForDebugger', {}, sessionId);
        } catch (error) {
          this.errors.push({ phase: this.phase, type: target.type, message: error.message });
        }
      }
    }
  }

  receive(message) {
    if (message.id) {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      if (message.error) pending.reject(new Error(message.error.message));
      else pending.resolve(message.result);
      return;
    }
    const { method, params, sessionId } = message;
    if (method === 'Target.attachedToTarget') {
      void this.attach(params);
      return;
    }
    if (!method?.startsWith('Network.')) return;
    const key = sessionId + ':' + params.requestId;
    const target = this.sessions.get(sessionId);
    const http = this.activeHttp.get(key);
    const ws = this.activeSockets.get(key);
    switch (method) {
      case 'Network.requestWillBeSent': {
        const request = params.request;
        if (http && params.redirectResponse) {
          http.response = responseDetails(params.redirectResponse);
          http.encodedTransferBytes = params.redirectResponse.encodedDataLength;
          http.completion = 'redirect';
        }
        if (!isNetwork(request.url)) {
          this.activeHttp.delete(key);
          return;
        }
        const entry = {
          phase: this.phase, sequence: this.entries.length + 1,
          kind: 'http', targetId: target?.id ?? null, targetType: target?.type ?? null,
          wallTimeUnixMs: params.wallTime * 1000, timestampCdpSec: params.timestamp,
          method: request.method, ...sanitizedUrl(request.url),
          ...classify(request.url, http, this.origin),
          initiatorType: params.initiator?.type ?? null, initiatorUrl: captureStackOrigin(params.initiator),
          hasPostData: Boolean(request.hasPostData || request.postData !== undefined || request.postDataEntries?.length),
          requestBodyBytes: postBytes(request),
          redirectedFromSequence: params.redirectResponse ? http?.sequence ?? null : null,
          resourceType: params.type ?? null, decodedResponseBodyBytes: 0,
          encodedTransferBytes: null, servedFromCache: false, response: null, completion: null
        };
        this.entries.push(entry);
        this.activeHttp.set(key, entry);
        break;
      }
      case 'Network.requestServedFromCache':
        if (http) http.servedFromCache = true;
        break;
      case 'Network.responseReceived':
        if (http) http.response = responseDetails(params.response);
        break;
      case 'Network.dataReceived':
        if (http) http.decodedResponseBodyBytes += params.dataLength;
        break;
      case 'Network.loadingFinished':
        if (http) {
          http.encodedTransferBytes = params.encodedDataLength;
          http.completion = 'finished';
          this.activeHttp.delete(key);
        }
        break;
      case 'Network.loadingFailed':
        if (http) {
          http.completion = 'failed';
          http.failure = {
            errorText: params.errorText, blockedReason: params.blockedReason ?? null,
            canceled: Boolean(params.canceled), corsError: params.corsErrorStatus?.corsError ?? null
          };
          this.activeHttp.delete(key);
        }
        break;
      case 'Network.webSocketCreated': {
        const entry = {
          phase: this.phase, sequence: this.entries.length + 1,
          kind: 'websocket', targetId: target?.id ?? null, targetType: target?.type ?? null,
          ...sanitizedUrl(params.url), ...classify(params.url, null, this.origin),
          initiatorUrl: captureStackOrigin(params.initiator), framesSent: [], closed: false
        };
        this.entries.push(entry);
        this.activeSockets.set(key, entry);
        break;
      }
      case 'Network.webSocketWillSendHandshakeRequest':
        if (ws) ws.wallTimeUnixMs = params.wallTime * 1000;
        break;
      case 'Network.webSocketHandshakeResponseReceived':
        if (ws) ws.status = params.response.status;
        break;
      case 'Network.webSocketFrameSent':
        if (ws) {
          const { opcode, payloadData } = params.response;
          const bytes = opcode === 1 ? Buffer.byteLength(payloadData) : Buffer.from(payloadData, 'base64').length;
          ws.framesSent.push({ phase: this.phase, opcode, bytes });
        }
        break;
      case 'Network.webSocketClosed':
        if (ws) ws.closed = true;
        this.activeSockets.delete(key);
        break;
    }
  }

  close() {
    this.socket.close();
  }
}

export function summarizeNetwork(entries, phase) {
  const requests = entries.filter(entry => entry.phase === phase);
  const sockets = entries.filter(entry => entry.kind === 'websocket' &&
    (entry.phase === phase || entry.framesSent.some(frame => frame.phase === phase)));
  const http = requests.filter(entry => entry.kind === 'http');
  const external = http.filter(entry => entry.category !== 'loopback');
  const realTransfer = entry => !entry.servedFromCache && !entry.response?.fromDiskCache &&
    !entry.response?.fromPrefetchCache && !entry.response?.fromServiceWorker;
  const sum = (items, pick) => items.reduce((total, item) => total + (pick(item) ?? 0), 0);
  const downloaded = external.filter(realTransfer);
  const weights = downloaded.filter(entry =>
    entry.category === 'model-weights' && entry.completion === 'finished' && entry.response?.status === 200);
  const bytesFrom = entry => ({ url: entry.url, asset: entry.asset, modelId: entry.modelId, bodyBytes: entry.decodedResponseBodyBytes });
  const socketBytes = sum(sockets, entry => sum(entry.framesSent.filter(frame => frame.phase === phase), frame => frame.bytes));
  const indirectUploadCandidates = external.filter(entry => entry.category === 'unclassified' || entry.hasPostData ||
    !['GET', 'HEAD', 'OPTIONS'].includes(entry.method));
  return {
    phase, httpRequests: http.length, externalHttpRequests: external.length,
    hosts: [...new Set(requests.map(entry => entry.host))].sort(),
    externalHttpRequestBodyBytesKnown: sum(external, entry => entry.requestBodyBytes),
    externalUnknownRequestBodyCount: external.filter(entry => entry.requestBodyBytes === null).length,
    externalHttpNonReadRequests: external.filter(entry => !['GET', 'HEAD', 'OPTIONS'].includes(entry.method)).length,
    externalWebSocketCount: sockets.filter(entry => entry.category !== 'loopback').length,
    webSocketFrameBytes: socketBytes,
    externalUploadOrUnclassifiedCandidates: indirectUploadCandidates.map(entry => entry.sequence),
    externalHttpEncodedTransferBytes: sum(downloaded, entry => entry.encodedTransferBytes),
    externalHttpUnknownTransferCount: downloaded.filter(entry => entry.encodedTransferBytes === null).length,
    externalHttpFailed: external.filter(entry => entry.completion === 'failed').length,
    modelWeightDecodedDownloadBytes: sum(weights, entry => entry.decodedResponseBodyBytes),
    modelWeights: weights.map(bytesFrom)
  };
}
