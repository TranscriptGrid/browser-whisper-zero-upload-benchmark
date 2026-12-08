import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

const root = new URL('../', import.meta.url);
const read = path => readFile(new URL(path, root), 'utf8');
const data = JSON.parse(await read('results/benchmark-results.json'));
const audit = JSON.parse(await read('results/network-audit.json'));
const fixtureManifest = JSON.parse(await read('fixtures/manifest.json'));
const updates = process.argv.includes('--update-docs');
const display = value => (value ?? '—').toString();

assert.equal(data.runId, audit.runId);
assert.equal(data.fatalError, null);
assert.equal(data.cleanup.serverClosed, true);
assert.deepEqual(data.cleanup.activeChromePidsAfterCleanup, []);
assert.equal(data.positiveControl.passed, true);
assert.deepEqual(data.positiveControl, audit.positiveControl);
assert.equal(audit.routeInterceptionUsed, false);
assert.deepEqual(audit.captureErrors, []);
assert.equal(audit.targets.every(target => target.networkEnabled), true);
assert.equal(audit.targets.some(target => target.type === 'worker'), true);

for (const fixture of data.fixtures) {
  const metadata = fixtureManifest.fixtures.find(item => item.file === fixture.file);
  assert.equal(metadata.sha256, fixture.sha256);
  assert.equal(metadata.bytes, fixture.bytes);
  assert.equal(metadata.durationSec, fixture.durationSec);
  const wav = await readFile(new URL('fixtures/' + fixture.file, root)).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (wav) {
    assert.equal(wav.length, fixture.bytes);
    assert.equal(createHash('sha256').update(wav).digest('hex'), fixture.sha256);
  }
}
const trials = data.trials;
const allVerified = trial => trial.exports?.length === 4 && trial.exports.every(entry =>
  entry.verified && entry.rowOrCueCount === trial.transcript.cueCount);
for (const model of data.configuration.models) {
  const modelId = 'Xenova/whisper-' + model;
  assert.ok(trials.some(trial => trial.modelId === modelId && trial.cacheState === 'cold'));
  assert.ok(trials.some(trial => trial.modelId === modelId && trial.cacheState === 'cached-reload'));
  for (const duration of data.configuration.durations) {
    assert.ok(trials.some(trial => trial.modelId === modelId && trial.durationSec === duration));
  }
}
for (const trial of trials) {
  const phase = audit.perTrial.find(entry => entry.phase === trial.id);
  assert.deepEqual(trial.network, phase, trial.id);
  const requests = audit.requests.filter(entry => entry.phase === trial.id);
  const http = requests.filter(entry => entry.kind === 'http');
  const external = http.filter(entry => entry.category !== 'loopback');
  const externalSockets = audit.requests.filter(entry => entry.kind === 'websocket' && entry.category !== 'loopback' &&
    (entry.phase === trial.id || entry.framesSent.some(frame => frame.phase === trial.id)));
  assert.equal(phase.externalHttpRequests, external.length);
  assert.equal(phase.externalWebSocketCount, externalSockets.length);
  const transferred = external.filter(entry => !entry.servedFromCache && !entry.response?.fromDiskCache &&
    !entry.response?.fromPrefetchCache && !entry.response?.fromServiceWorker);
  const fullWeights = transferred.filter(entry => entry.category === 'model-weights' &&
    entry.completion === 'finished' && entry.response?.status === 200);
  assert.equal(phase.externalHttpEncodedTransferBytes,
    transferred.reduce((sum, entry) => sum + (entry.encodedTransferBytes ?? 0), 0));
  assert.equal(phase.modelWeightDecodedDownloadBytes,
    fullWeights.reduce((sum, entry) => sum + entry.decodedResponseBodyBytes, 0));
  assert.ok(requests.every(entry => !new URL(entry.url).search && !new URL(entry.url).hash));
  if (phase.zeroUploadEvidenceComplete) {
    assert.ok(external.every(entry => entry.requestBodyBytes === 0 && !entry.hasPostData &&
      ['GET', 'HEAD', 'OPTIONS'].includes(entry.method) && entry.category !== 'unclassified'));
    assert.equal(externalSockets.length, 0);
    assert.equal(phase.externalUnknownRequestBodyCount, 0);
    assert.equal(trial.loopbackDuringAudit.length, 0);
    assert.equal(phase.audioPayloadUploadBytes, 0);
    assert.equal(phase.externalTranscriptionApiCallsObserved, 0);
  } else {
    assert.equal(phase.audioPayloadUploadBytes, null);
  }
  if (trial.status === 'ok') {
    assert.ok(trial.timing.transcribeMs > 0, trial.id);
    assert.equal(trial.timing.transcribeRtf, Number((trial.timing.transcribeMs / 1000 / trial.durationSec).toFixed(6)), trial.id);
    assert.ok(trial.timing.endToEndMs >= trial.timing.transcribeMs, trial.id);
    assert.ok(trial.transcript.cueCount > 0 && trial.transcript.words > 0, trial.id);
    assert.equal(trial.transcript.wordEdits / trial.transcript.referenceWords, trial.transcript.wordErrorRate, trial.id);
    assert.ok(allVerified(trial), 'Missing or unverified export: ' + trial.id);
  } else {
    assert.ok(trial.error, trial.id);
    assert.equal(trial.timing.transcribeRtf, null, trial.id);
  }
  assert.equal(trial.memory.peakPageJsHeapUsedBytes, Math.max(...trial.memory.samples.map(item => item.JSHeapUsedSize)));
  assert.equal(trial.memory.peakBrowserTreeRssBytes, Math.max(...trial.memory.samples.map(item => item.browserTreeRssBytes)));
}

function comparisonRows(rows = trials) {
  return [
    '| Model | Audio (s) | Cache | Result | Init (ms) | Processing (ms) | RTF | Click to done (ms) |',
    '| --- | ---: | --- | --- | ---: | ---: | ---: | ---: |',
    ...rows.map(trial => {
      const { workerModelInitMs, transcribeMs, transcribeRtf, endToEndMs } = trial.timing;
      return '| ' + [
        trial.modelId, trial.durationSec, trial.cacheState, trial.status,
        workerModelInitMs, transcribeMs, transcribeRtf, endToEndMs
      ].map(display).join(' | ') + ' |';
    })
  ].join('\n');
}

function memoryRows(rows = trials) {
  return [
    '| Model | Audio (s) | Cache | Peak page JS heap (bytes) | Peak renderers RSS (bytes) | Peak Chrome tree RSS (bytes) | Words | Cues | Normalized word edits / reference words | Exports |',
    '| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |',
    ...rows.map(trial => {
      const { peakPageJsHeapUsedBytes, peakRenderersRssBytes, peakBrowserTreeRssBytes } = trial.memory;
      const output = trial.transcript;
      return '| ' + [
        trial.modelId, trial.durationSec, trial.cacheState, peakPageJsHeapUsedBytes, peakRenderersRssBytes,
        peakBrowserTreeRssBytes, output?.words, output?.cueCount, output ? output.wordEdits + ' / ' + output.referenceWords : null,
        allVerified(trial) ? 'SRT, VTT, CSV, XLSX' : trial.status === 'ok' ? 'Incomplete' : null
      ].map(display).join(' | ') + ' |';
    })
  ].join('\n');
}

function networkRows(rows = trials) {
  return [
    '| Model | Audio (s) | Cache | External HTTP requests | External encoded transfer (bytes) | Full ONNX weight payload (bytes) | Observed audio upload (bytes) | External WebSockets | External transcription calls |',
    '| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: |',
    ...rows.map(trial => {
      const phase = trial.network;
      return '| ' + [
        trial.modelId, trial.durationSec, trial.cacheState, phase.externalHttpRequests,
        phase.externalHttpUnknownTransferCount ? null : phase.externalHttpEncodedTransferBytes,
        phase.modelWeightDecodedDownloadBytes, phase.audioPayloadUploadBytes, phase.externalWebSocketCount,
        phase.externalTranscriptionApiCallsObserved
      ].map(display).join(' | ') + ' |';
    })
  ].join('\n');
}

const hardwareLine = 'Measured on **' + data.hardware.cpu + '** (' + data.hardware.machineModel + ', ' +
  data.hardware.logicalCpuCount + ' logical CPUs, ' + data.hardware.ramBytes + ' bytes (' + data.hardware.ramBytes / (1024 ** 3) + ' GiB) of RAM), macOS ' +
  data.hardware.macOSVersion + ' (' + data.hardware.macOSBuild + '), ' + data.runtime.browserProduct +
  ' in headless mode, Playwright ' + data.runtime.playwright + ', Node.js ' + data.runtime.node +
  ' and Transformers.js ' + data.runtime.transformers + '.';

const cleanTrials = trials.filter(trial => trial.network.zeroUploadEvidenceComplete && trial.status === 'ok');
const networkHosts = [...new Set(audit.requests.filter(entry => trials.some(trial => trial.id === entry.phase) &&
  entry.category !== 'loopback').map(entry => entry.host))].sort();
const wasmAssets = [...new Set(audit.requests.filter(entry => entry.category === 'runtime' &&
  entry.asset?.endsWith('.wasm') && entry.completion === 'finished').map(entry => entry.asset))];
const findings = [
  ...Object.entries(data.summary).map(([name, summary]) => {
    const model = name === 'base' ? 'Base' : 'Tiny';
    const probe = data.runtime.backendProbe[name];
    const runtime = probe?.wasmThreads != null ? ' ONNX Runtime reported ' + probe.wasmThreads +
      ' WASM thread' + (probe.wasmThreads === 1 ? '' : 's') + ' in the worker.' : '';
    return model + ' initialized in ' + display(summary.coldInitMs) + ' ms cold and ' +
      display(summary.cachedReloadInitMs) + ' ms after a cached reload. Its cold ONNX weight bodies totaled ' +
      display(summary.coldWeightDownloadBytes) + ' bytes.' + runtime;
  }),
  ...(wasmAssets.length ? ['Chrome loaded ' + wasmAssets.map(asset => '`' + asset + '`').join(', ') +
    '. The worker diagnostics report the thread setting separately from the SIMD build name.'] : []),
  cleanTrials.length === trials.length ?
    'All ' + trials.length + ' trial windows recorded 0 bytes of audio upload, 0 external WebSockets and 0 calls to an external transcription API. External hosts recorded during those windows were ' +
      networkHosts.map(host => '`' + host + '`').join(', ') + '.' :
    'The available capture supports the zero-upload finding in ' + cleanTrials.length + ' of ' + trials.length + ' trial windows.'
].join('\n\n');

const blocks = {
  HARDWARE: hardwareLine,
  FINDINGS: findings,
  TIMINGS: comparisonRows(),
  MEMORY: memoryRows(),
  NETWORK: networkRows(),
  FIXTURES: [
    '| WAV | Duration (s) | File bytes | SHA-256 |',
    '| --- | ---: | ---: | --- |',
    ...data.fixtures.map(item => '| ' + [item.file, item.durationSec, item.bytes, '`' + item.sha256 + '`'].join(' | ') + ' |')
  ].join('\n')
};
const files = ['README.md', 'articles/devto-browser-whisper-benchmark-zero-upload.md'];
for (const file of files) {
  let markdown = await read(file);
  const article = file.startsWith('articles/');
  const selectedBlocks = article ? {
    ...blocks,
    TIMINGS: comparisonRows(trials.filter(trial => trial.cacheState !== 'offline-resident')),
    MEMORY: memoryRows(trials.filter(trial => trial.durationSec === Math.max(...data.configuration.durations))),
    NETWORK: networkRows(trials.filter(trial => trial.cacheState === 'cold' || trial.cacheState === 'offline-resident'))
  } : blocks;
  for (const [label, expected] of Object.entries(selectedBlocks)) {
    const pattern = new RegExp('<!-- BEGIN ' + label + ' -->\\n([\\s\\S]*?)\\n<!-- END ' + label + ' -->');
    if (!pattern.test(markdown) && label === 'FIXTURES' && file.startsWith('articles/')) continue;
    assert.ok(pattern.test(markdown), 'Missing ' + label + ' in ' + file);
    if (updates) {
      markdown = markdown.replace(pattern, () => '<!-- BEGIN ' + label + ' -->\n' + expected + '\n<!-- END ' + label + ' -->');
    } else {
      assert.equal(markdown.match(pattern)[1], expected, file + ' has stale ' + label);
    }
  }
  if (updates) await writeFile(fileURLToPath(new URL(file, root)), markdown);
}
console.log('Verified exported documents, fixture hashes, raw trial math and paired network evidence for', data.runId);
