import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { platform, release, arch, cpus, totalmem } from 'node:os';
import { createRequire } from 'node:module';
import { chromium } from 'playwright';
import { CdpAudit, summarizeNetwork } from './cdp-audit.mjs';
import { serveBundle, launchChrome } from './local-chrome.mjs';
import { startSampler, sys, verifyExports } from './measure.mjs';
import { installProbe, transcriptSanity } from './page-probe.mjs';

const project = fileURLToPath(new URL('../', import.meta.url));
const require = createRequire(import.meta.url);
const { values } = parseArgs({
  options: {
    site: { type: 'string' }, models: { type: 'string', default: 'base,tiny' },
    durations: { type: 'string', default: '15,60,300,900' },
    'output-subdir': { type: 'string' },
    'timeout-scale': { type: 'string', default: '1' }
  }
});
if (!values.site) throw new Error('Pass --site /path/to/sites/transcriptgrid.com');
if (values['output-subdir'] && !/^[a-zA-Z0-9_-]+$/.test(values['output-subdir'])) throw new Error('Invalid output subdirectory');
const resultsDir = join(project, 'results', values['output-subdir'] ?? '');
const modelNames = [...new Set(values.models.split(','))];
const durations = [...new Set(values.durations.split(',').map(Number))];
const timeouts = { 15: 180_000, 60: 180_000, 300: 360_000, 900: 720_000 };
const timeoutScale = Number(values['timeout-scale']);
if (modelNames.some(name => !['tiny', 'base'].includes(name)) ||
    !durations.includes(15) || durations.some(duration => !timeouts[duration]) ||
    !Number.isFinite(timeoutScale) || timeoutScale <= 0) throw new Error('Invalid benchmark parameters');

const hardware = {
  platform: platform(), osRelease: release(), arch: arch(), logicalCpuCount: cpus().length,
  cpu: process.platform === 'darwin' ? sys('sysctl', '-n', 'machdep.cpu.brand_string') : cpus()[0]?.model,
  ramBytes: process.platform === 'darwin' ? Number(sys('sysctl', '-n', 'hw.memsize')) : totalmem(),
  machineModel: process.platform === 'darwin' ? sys('sysctl', '-n', 'hw.model') : null,
  macOSVersion: process.platform === 'darwin' ? sys('sw_vers', '-productVersion') : null,
  macOSBuild: process.platform === 'darwin' ? sys('sw_vers', '-buildVersion') : null
};
const manifest = JSON.parse(await readFile(join(project, 'fixtures', 'manifest.json'), 'utf8'));
const fixturePaths = new Map();
for (const duration of durations) {
  const fixture = manifest.fixtures.find(item => item.durationSec === duration);
  const file = join(project, 'fixtures', fixture.file);
  const bytes = await readFile(file);
  if (bytes.length !== fixture.bytes || createHash('sha256').update(bytes).digest('hex') !== fixture.sha256 ||
      bytes.readUInt32LE(24) !== manifest.sampleRate || bytes.readUInt32LE(40) / 2 / manifest.sampleRate !== duration) {
    throw new Error('Fixture bytes do not match the manifest: ' + fixture.file);
  }
  fixturePaths.set(duration, { ...fixture, filePath: file });
}
await mkdir(resultsDir, { recursive: true });
const runId = randomUUID();
const site = resolve(values.site);
const local = await serveBundle(join(site, 'tools', 'video-transcript-generator'));
let appRevision = null;
try { appRevision = sys('git', '-C', site, 'rev-parse', 'HEAD'); } catch {}
let chrome;
let browser;
let audit;
let downloads;
let runtime;
let fatalError = null;
let selfTest = null;
const trials = [];
const seenPids = new Set();
const observedWarnings = [];
const sampleIntervalMs = 1000;
const round = value => Number.isFinite(value) ? Number(value.toFixed(3)) : null;
const stripQueries = text => String(text).replace(/https?:\/\/[^\s"'<>]+/g, raw => {
  const end = raw.indexOf('?');
  return end === -1 ? raw : raw.slice(0, end) + '?[redacted]';
});

async function checkAudit(page) {
  audit.phase = 'audit-self-test';
  await page.evaluate(async () => {
    const pageTest = await fetch('/audit-self-test', { method: 'POST', body: 'page-cdp-check' });
    if (!pageTest.ok) throw new Error('Page audit self-test failed');
    await pageTest.text();
    const script = 'fetch(' + JSON.stringify(location.origin + '/audit-self-test-worker') + ', {method:"POST",body:"worker-cdp-check"}).then(async r=>{await r.text();postMessage(r.ok)},()=>postMessage(false))';
    const url = URL.createObjectURL(new Blob([script], { type: 'text/javascript' }));
    const worker = new Worker(url);
    await new Promise((ok, fail) => {
      worker.onmessage = ({ data }) => data ? ok() : fail(new Error('Worker HTTP audit self-test failed'));
      worker.onerror = fail;
    });
    worker.terminate();
    URL.revokeObjectURL(url);
    await new Promise((ok, fail) => {
      const ws = new WebSocket(location.origin.replace(/^http/, 'ws') + '/audit-self-test-ws');
      ws.onopen = () => ws.send('ws-cdp-check');
      ws.onclose = ok;
      ws.onerror = fail;
    });
  });
  await delay(100);
  const entries = audit.entries.filter(entry => entry.phase === 'audit-self-test');
  const checkPost = (path, type, message) => {
    const entry = entries.find(entry => entry.url.endsWith(path) && entry.targetType === type);
    const serverEntry = local.inbound.find(entry => entry.path === path);
    return Boolean(entry && entry.method === 'POST' && entry.response?.status === 200 &&
      entry.requestBodyBytes === Buffer.byteLength(message) && serverEntry?.bodyBytes === entry.requestBodyBytes);
  };
  const checks = {
    pageHttpBody: checkPost('/audit-self-test', 'page', 'page-cdp-check'),
    workerHttpBody: checkPost('/audit-self-test-worker', 'worker', 'worker-cdp-check'),
    webSocketFrame: entries.some(entry => entry.kind === 'websocket' && entry.status === 101 &&
      entry.framesSent.some(frame => frame.opcode === 1 && frame.bytes === Buffer.byteLength('ws-cdp-check')))
  };
  return { ...checks, passed: Object.values(checks).every(Boolean) };
}

async function openTool(page) {
  await page.goto(local.origin, { waitUntil: 'load', timeout: 30_000 });
  await page.locator('[data-model]').waitFor({ state: 'visible' });
}

async function runTrial(page, cdp, { model, duration, cache, offline = false }) {
  const fixture = fixturePaths.get(duration);
  const modelId = 'Xenova/whisper-' + model;
  const id = model + '-' + cache + '-' + duration + 's';
  const timeoutMs = Math.round(timeouts[duration] * timeoutScale);
  const trial = {
    id, modelId, cacheState: cache, offline, status: 'error', durationSec: duration, timeoutMs,
    fixtureFile: fixture.file, fixtureSha256: fixture.sha256, fixtureBytes: fixture.bytes
  };
  let sampler;
  let observer;
  try {
    await page.locator('[data-model]').selectOption(modelId);
    await page.locator('[data-lang]').selectOption('english');
    sampler = startSampler(cdp, chrome.pid, seenPids, sampleIntervalMs);
    await sampler.baseline();
    observer = {
      inboundIndex: local.inbound.length,
      priorWarningCount: observedWarnings.length
    };
    trial.auditStartUnixMs = Date.now();
    audit.phase = id;
    await page.locator('[data-file]').setInputFiles(fixture.filePath, { timeout: 15_000 });
    await page.locator('[data-start]').click({ timeout: 15_000 });
    try {
      await page.waitForFunction(() => {
        const error = document.querySelector('[data-error]');
        const status = document.querySelector('[data-status]');
        return (!error.hidden && Boolean(error.textContent)) || status.textContent.startsWith('Done:');
      }, null, { timeout: timeoutMs, polling: 'raf' });
    } finally {
      trial.auditEndUnixMs = Date.now();
      audit.phase = id + '-after-transcription';
    }
    trial.status = 'ok';
  } catch (error) {
    trial.status = error.name === 'TimeoutError' ? 'timeout' : 'error';
    trial.error = stripQueries(error.message);
  } finally {
    trial.auditEndUnixMs ??= Date.now();
    audit.phase = id + '-after-transcription';
    if (sampler) trial.memory = await sampler.finish();
  }
  const ui = await page.evaluate(() => {
    const status = document.querySelector('[data-status]');
    const error = document.querySelector('[data-error]');
    return {
      status: status.textContent, error: error.hidden ? null : error.textContent,
      events: window.__benchmarkEvents ?? [], timeOriginUnixMs: performance.timeOrigin,
      rows: [...document.querySelectorAll('[data-rows] tr')].map(tr => ({
        start: tr.querySelector('[data-act=seek]').textContent,
        text: tr.querySelector('[data-act=text]').textContent
      }))
    };
  }).catch(error => ({ error: stripQueries(error.message), events: [], rows: [] }));
  trial.uiStatus = ui.status ?? null;
  trial.browserTimeOriginUnixMs = ui.timeOriginUnixMs ?? null;
  trial.timeline = ui.events.map(event => event.message ? { ...event, message: stripQueries(event.message) } : event);
  trial.browserWarnings = observedWarnings.slice(observer?.priorWarningCount ?? observedWarnings.length);
  if (ui.error && trial.status === 'ok') {
    trial.status = 'error';
    trial.error = stripQueries(ui.error);
  }
  const first = event => trial.timeline.find(item => item.event === event);
  const last = event => trial.timeline.findLast(item => item.event === event);
  const status = prefix => trial.timeline.find(item => item.event === 'status' && item.text.startsWith(prefix));
  const click = first('click');
  const load = first('workerLoad');
  const ready = first('workerReady');
  const firstChunk = first('workerRun');
  const lastChunk = last('workerResult');
  const transcribing = status('Transcribing ');
  const done = status('Done:');
  const loading = status('Loading the speech engine');
  trial.execution = {
    requestedDevice: local.engineOptions[0].device, dtype: local.engineOptions[0].dtype,
    modelIdFromWorkerLoad: load?.model ?? null,
    modelIdFromUI: modelId,
    location: firstChunk ? 'dedicated-worker' : (transcribing && !ready ? 'main-thread-or-unresolved' : null),
    workerLoads: trial.timeline.filter(item => item.event === 'workerLoad').length,
    workerErrors: trial.timeline.filter(item => item.event === 'workerError').length,
    workerChunks: trial.timeline.filter(item => item.event === 'workerRun').length,
    workerResults: trial.timeline.filter(item => item.event === 'workerResult').length
  };
  const diff = (end, start) => round(end && start ? end.atMs - start.atMs : null);
  const processingMs = diff(done, transcribing);
  trial.timing = {
    workerModelInitMs: diff(ready, load),
    enginePhaseMsFromUI: diff(transcribing, loading),
    workerFirstDispatchToLastResultMs: diff(lastChunk, firstChunk),
    transcribeMs: processingMs,
    transcribeRtf: processingMs === null ? null : Number((processingMs / 1000 / duration).toFixed(6)),
    endToEndMs: diff(done, click)
  };
  trial.loopbackDuringAudit = local.inbound.slice(observer?.inboundIndex ?? local.inbound.length)
    .filter(entry => entry.atUnixMs <= trial.auditEndUnixMs);
  if (ui.rows.length) trial.transcript = transcriptSanity(ui.rows, fixture.referenceText);
  if (trial.status === 'ok') {
    try {
      trial.exports = await verifyExports(page, downloads, fixture.file, ui.rows.length);
    } catch (error) {
      trial.exportError = stripQueries(error.message);
    }
  }
  console.log(id, trial.status, JSON.stringify(trial.timing), trial.error ?? trial.exportError ?? '');
  return trial;
}

async function browserBackendProbe(model) {
  const entry = audit.entries.findLast(item => item.category === 'runtime' && item.asset === 'transformers.min.js' &&
    item.phase.startsWith(model + '-') && item.targetType === 'worker' && item.completion === 'finished');
  if (!entry) return null;
  const sessionId = [...audit.sessions].find(([, target]) => target.id === entry.targetId)?.[0];
  if (!sessionId) return null;
  try {
    const script = 'import(' + JSON.stringify(entry.url) + ').then(T=>({' +
      'crossOriginIsolated:self.crossOriginIsolated, sharedArrayBuffer:typeof SharedArrayBuffer!=="undefined",' +
      'webGPUApi:!!navigator.gpu, cacheStorageEnabled:T.env.useBrowserCache,' +
      'wasmThreads:T.env.backends.onnx.wasm.numThreads??null,' +
      'wasmSimdConfig:T.env.backends.onnx.wasm.simd??null}))';
    const { result, exceptionDetails } = await audit.send('Runtime.evaluate', {
      expression: script, awaitPromise: true, returnByValue: true
    }, sessionId);
    return exceptionDetails ? { error: exceptionDetails.text } : result.value;
  } catch (error) {
    return { error: stripQueries(error.message) };
  }
}

try {
  downloads = await mkdtemp(join(resultsDir, '.downloads-'));
  chrome = await launchChrome(chromium, resultsDir);
  seenPids.add(chrome.pid);
  audit = new CdpAudit(chrome.endpoint, local.origin);
  await audit.start();
  browser = await chromium.connectOverCDP(chrome.endpoint, { timeout: 30_000 });
  const version = await audit.send('Browser.getVersion');
  runtime = {
    browserProduct: version.product, browserRevision: version.revision, userAgent: version.userAgent,
    v8Version: version.jsVersion, protocolVersion: version.protocolVersion,
    playwright: require('playwright/package.json').version, node: process.version,
    proxyConfiguredByHarness: chrome.proxyConfigured, headless: true, transformers: local.transformersVersion,
    bundleExecutionOptions: local.engineOptions, backendProbe: {}
  };
  for (const model of modelNames) {
    audit.phase = 'setup-' + model;
    const context = await browser.newContext({ serviceWorkers: 'block', acceptDownloads: true });
    try {
      await context.addInitScript(installProbe);
      const page = await context.newPage();
      page.on('console', message => {
        if (['error', 'warning'].includes(message.type())) observedWarnings.push({ phase: audit.phase, type: message.type(), text: stripQueries(message.text()) });
      });
      page.on('pageerror', error => observedWarnings.push({ phase: audit.phase, type: 'pageerror', text: stripQueries(error.message) }));
      const cdp = await context.newCDPSession(page);
      await cdp.send('Performance.enable');
      await openTool(page);
      if (!selfTest) {
        selfTest = await checkAudit(page);
        if (!selfTest.passed) throw new Error('Audit self-test failed: ' + JSON.stringify(selfTest));
      }
      audit.phase = 'setup-' + model;
      const pageEnvironment = await page.evaluate(() => ({
        crossOriginIsolated, sharedArrayBuffer: typeof SharedArrayBuffer !== 'undefined',
        secureContext: isSecureContext, webGPUApi: Boolean(navigator.gpu)
      }));
      runtime.pageEnvironment ??= pageEnvironment;
      trials.push(await runTrial(page, cdp, { model, duration: 15, cache: 'cold' }));
      audit.phase = 'reload-' + model;
      await openTool(page);
      trials.push(await runTrial(page, cdp, { model, duration: 15, cache: 'cached-reload' }));
      for (const duration of durations.filter(duration => duration !== 15)) {
        const previous = trials.at(-1);
        const reusable = previous.status === 'ok' && previous.execution.location === 'dedicated-worker';
        if (!reusable) await openTool(page);
        trials.push(await runTrial(page, cdp, { model, duration, cache: reusable ? 'resident' : 'recovery-reload' }));
      }
      if (trials.at(-1).status === 'ok') {
        await context.setOffline(true);
        try {
          trials.push(await runTrial(page, cdp, { model, duration: 15, cache: 'offline-resident', offline: true }));
        } finally { await context.setOffline(false); }
      }
      audit.phase = 'diagnostics-' + model;
      runtime.backendProbe[model] = await browserBackendProbe(model);
    } finally {
      await context.close();
    }
  }
} catch (error) {
  fatalError = stripQueries(error.stack ?? error.message);
  console.error(fatalError);
} finally {
  audit?.close();
  if (browser) await browser.close().catch(() => {});
  if (chrome) await chrome.close();
  await local.close();
  if (downloads) await rm(downloads, { recursive: true, force: true });
}

const entries = audit?.entries ?? [];
const phases = trials.map(trial => {
  const summary = summarizeNetwork(entries, trial.id);
  const isClean = selfTest?.passed && audit.errors.length === 0 &&
    summary.externalHttpUnknownTransferCount === 0 && summary.externalUnknownRequestBodyCount === 0 &&
    summary.externalHttpRequestBodyBytesKnown === 0 && summary.externalWebSocketCount === 0 &&
    summary.externalUploadOrUnclassifiedCandidates.length === 0 && trial.loopbackDuringAudit.length === 0;
  return {
    ...summary, zeroUploadEvidenceComplete: Boolean(isClean),
    audioPayloadUploadBytes: isClean ? 0 : null,
    externalTranscriptionApiCallsObserved: isClean ? 0 : null
  };
});
const activeChromePidsAfterCleanup = [];
for (const pid of seenPids) {
  try {
    const name = sys('ps', '-p', String(pid), '-o', 'comm=');
    if (/Chrome|Chromium/i.test(name)) activeChromePidsAfterCleanup.push(pid);
  } catch {}
}
const netEvidence = {
  runId, auditMethod: 'CDP Network events attached before execution on page and dedicated workers',
  auditScope: 'App targets in the test Chromium instance. Each trial starts before file selection and ends when the UI reports completion/error or the timeout fires.',
  routeInterceptionUsed: false, serviceWorkers: 'blocked', origin: local.origin,
  positiveControl: selfTest, targets: audit?.targets ?? [], captureErrors: audit?.errors ?? [],
  perTrial: phases, loopbackServerRequests: local.inbound, requests: entries
};
for (const trial of trials) trial.network = phases.find(phase => phase.phase === trial.id);
const stats = model => {
  const runs = trials.filter(trial => trial.modelId === 'Xenova/whisper-' + model && trial.status === 'ok');
  const rtfs = runs.filter(trial => trial.cacheState === 'resident').map(trial => trial.timing.transcribeRtf).filter(Number.isFinite);
  return {
    coldInitMs: runs.find(trial => trial.cacheState === 'cold')?.timing.workerModelInitMs ?? null,
    cachedReloadInitMs: runs.find(trial => trial.cacheState === 'cached-reload')?.timing.workerModelInitMs ?? null,
    coldWeightDownloadBytes: runs.find(trial => trial.cacheState === 'cold')?.network.modelWeightDecodedDownloadBytes ?? null,
    residentTrialCount: rtfs.length,
    minResidentRtf: rtfs.length ? Math.min(...rtfs) : null,
    maxResidentRtf: rtfs.length ? Math.max(...rtfs) : null
  };
};
const results = {
  runId, completedAtUtc: new Date().toISOString(), hardware, runtime, fatalError, appRevision,
  bundleFileSha256: local.sha256,
  configuration: { models: modelNames, durations, timeoutsMs: timeouts, timeoutScale, sampleIntervalMs },
  fixtures: manifest.fixtures.filter(fixture => durations.includes(fixture.durationSec)).map(({ referenceText, ...fixture }) => fixture),
  positiveControl: selfTest, summary: Object.fromEntries(modelNames.map(model => [model, stats(model)])),
  browserWarnings: observedWarnings, trials, cleanup: { activeChromePidsAfterCleanup, serverClosed: true }
};
for (const [name, data] of [['network-audit.json', netEvidence], ['benchmark-results.json', results]]) {
  const path = join(resultsDir, name);
  const temp = join(dirname(path), name + '.tmp');
  await writeFile(temp, JSON.stringify(data, null, 2) + '\n');
  await rename(temp, path);
}
console.log('Saved results for', runId, 'to', resultsDir);
if (fatalError || trials.some(trial => trial.status !== 'ok')) process.exitCode = 1;
