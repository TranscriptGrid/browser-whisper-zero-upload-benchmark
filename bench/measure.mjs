import { execFileSync, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

const exec = promisify(execFile);

export function sys(command, ...args) {
  return execFileSync(command, args, { encoding: 'utf8' }).trim();
}

async function processStats(rootPid, seen) {
  const { stdout } = await exec('ps', ['-axo', 'pid=,ppid=,rss=,command=']);
  const processes = stdout.trim().split('\n').map(line => line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/))
    .filter(Boolean).map(([, pid, ppid, rss, command]) => ({
      pid: Number(pid), ppid: Number(ppid), rssBytes: Number(rss) * 1024,
      role: command.match(/(?:^|\s)--type=([^\s]+)/)?.[1] ?? 'browser-or-helper'
    }));
  const descendants = new Set([rootPid]);
  for (let previousSize = -1; descendants.size > previousSize;) {
    previousSize = descendants.size;
    for (const process of processes) if (descendants.has(process.ppid)) descendants.add(process.pid);
  }
  const members = processes.filter(process => descendants.has(process.pid));
  for (const member of members) seen.add(member.pid);
  const sum = group => group.reduce((total, process) => total + process.rssBytes, 0);
  return {
    browserTreeRssBytes: sum(members),
    renderersRssBytes: sum(members.filter(process => process.role === 'renderer')),
    rendererCount: members.filter(process => process.role === 'renderer').length,
    processCount: members.length
  };
}

export function startSampler(cdp, rootPid, seen, intervalMs) {
  const samples = [];
  const errors = [];
  let pending;
  function collect(label) {
    if (pending) return pending;
    const unixMs = Date.now();
    pending = Promise.allSettled([
      cdp.send('Performance.getMetrics'),
      processStats(rootPid, seen)
    ]).then(([cdpResult, rssResult]) => {
      const sample = { label, unixMs };
      if (cdpResult.status === 'fulfilled') {
        const metrics = Object.fromEntries(cdpResult.value.metrics.map(({ name, value }) => [name, value]));
        for (const name of ['JSHeapUsedSize', 'JSHeapTotalSize', 'TaskDuration', 'ScriptDuration', 'Nodes']) {
          sample[name] = metrics[name] ?? null;
        }
      } else errors.push({ label, message: cdpResult.reason.message });
      if (rssResult.status === 'fulfilled') Object.assign(sample, rssResult.value);
      else errors.push({ label, message: rssResult.reason.message });
      samples.push(sample);
    }).finally(() => { pending = null; });
    return pending;
  }
  const timer = setInterval(() => void collect('periodic'), intervalMs);
  return {
    async baseline() { await collect('baseline'); },
    async finish() {
      clearInterval(timer);
      await pending;
      await collect('end');
      const peak = name => {
        const values = samples.map(sample => sample[name]).filter(Number.isFinite);
        return values.length ? Math.max(...values) : null;
      };
      return {
        intervalMs, samples, errors, baseline: samples[0],
        peakPageJsHeapUsedBytes: peak('JSHeapUsedSize'),
        peakBrowserTreeRssBytes: peak('browserTreeRssBytes'),
        peakRenderersRssBytes: peak('renderersRssBytes')
      };
    }
  };
}

function countMatches(text, pattern) {
  return [...text.matchAll(pattern)].length;
}

export async function verifyExports(page, downloadDir, sampleName, cueCount) {
  const exports = [];
  for (const format of ['srt', 'vtt', 'csv', 'xlsx']) {
    const started = performance.now();
    const [download] = await Promise.all([
      page.waitForEvent('download', { timeout: 15_000 }),
      page.locator('[data-export="' + format + '"]').click({ timeout: 15_000 })
    ]);
    const exportDispatchMs = performance.now() - started;
    const filename = download.suggestedFilename();
    const expected = sampleName.replace(/\.wav$/, '-transcript.' + format);
    if (filename !== expected) throw new Error('Unexpected export filename ' + filename);
    const artifact = downloadDir + '/' + filename;
    await download.saveAs(artifact);
    const bytes = await readFile(artifact);
    const payload = bytes.toString('utf8');
    let rows;
    let signature;
    if (format === 'srt' || format === 'vtt') {
      signature = format === 'vtt' ? /^WEBVTT/.test(payload) : /^1\r?\n/.test(payload);
      rows = countMatches(payload, /^\d\d:\d\d:\d\d[.,]\d{3} --> \d\d:\d\d:\d\d[.,]\d{3}/gm);
    } else if (format === 'csv') {
      signature = /^\uFEFF?Timecode,Speaker,Text/i.test(payload);
      rows = payload.trimEnd().split(/\r?\n/).length - 1;
    } else {
      const sheet = sys('unzip', '-p', artifact, 'xl/worksheets/sheet1.xml');
      const types = sys('unzip', '-p', artifact, '[[]Content_Types].xml');
      signature = bytes.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04])) &&
        types.includes('spreadsheetml.sheet.main+xml') && ['Timecode', 'Speaker', 'Text'].every(label => sheet.includes(label));
      rows = countMatches(sheet, /<row(?:\s|>)/g) - 1;
    }
    exports.push({
      format, filename, bytes: bytes.length, exportDispatchMs, rowOrCueCount: rows, verified: signature && rows === cueCount,
      sha256: createHash('sha256').update(bytes).digest('hex')
    });
  }
  return exports;
}
