import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const output = fileURLToPath(new URL('../fixtures/', import.meta.url));
const voice = 'Samantha';
const wordsPerMinute = 145;
const sampleRate = 16_000;
const blockSeconds = 15;
const durations = [15, 60, 300, 900];
const passages = [
  'The morning train arrived beside the river, just as the first light reached the bridge. A bicycle bell rang, and the station doors opened.',
  'In the library, a student unrolled a map across the table. The corners curled upward, so she held them down with four wooden blocks.',
  'The garden path was still wet from last night. A robin hopped through the leaves while a neighbor carried a basket of apples home.',
  'At the community hall, volunteers set chairs in a circle. They left the windows open so everyone could hear the rain on the roof.',
  'Our guide pointed to a small clearing above the trail. We stopped to drink water and watched a cloud pass across the face of the hill.',
  'A baker pulled the first tray from the oven. The crusts made a quiet crackling sound as the loaves cooled beside a bowl of flour.',
  'The harbor was busy before breakfast. Two workers checked the rope, lifted a wooden crate, and walked slowly to the far end of the dock.',
  'When the meeting finished, I wrote the next steps on a sheet of paper. We agreed to check the plan again on Friday morning.',
  'A musician tuned her guitar near the front door. Outside, a bus waited at the corner and someone crossed the street with a blue umbrella.',
  'At the museum, we compared two sketches of the same valley. The earlier drawing showed a wide meadow where the newer map showed houses.',
  'The kettle began to whistle while I searched the shelf for a cup. I poured the tea, opened the window, and listened to the birds.',
  'After sunset, the street lamps came on one by one. We folded the chairs, turned off the lights, and carried the last boxes to the car.'
];

function waveHeader(bytes) {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + bytes, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(bytes, 40);
  return header;
}

if (process.platform !== 'darwin') throw new Error('Fixture generation requires macOS say.');
mkdirSync(output, { recursive: true });
const scratch = mkdtempSync(join(output, '.build-'));
try {
  const pcmBlocks = passages.map((passage, index) => {
    const aiff = join(scratch, index + '.aiff');
    execFileSync('say', ['-v', voice, '-r', String(wordsPerMinute), '-o', aiff, passage]);
    const raw = execFileSync('ffmpeg', [
      '-nostdin', '-hide_banner', '-loglevel', 'error', '-i', aiff,
      '-ac', '1', '-ar', String(sampleRate), '-c:a', 'pcm_s16le', '-f', 's16le', 'pipe:1'
    ]);
    const startOffset = sampleRate / 2;
    const padded = Buffer.alloc(blockSeconds * sampleRate * 2);
    if (raw.length + startOffset > padded.length || raw.length < sampleRate * 2 * 6) {
      throw new Error('Unexpected speech duration for passage ' + (index + 1) + ': ' + raw.length / (sampleRate * 2));
    }
    raw.copy(padded, startOffset);
    return padded;
  });

  const fixtures = durations.map(durationSec => {
    const blockIds = Array.from({ length: durationSec / blockSeconds }, (_, i) => i % passages.length);
    const pcm = Buffer.concat(blockIds.map(id => pcmBlocks[id]));
    const wav = Buffer.concat([waveHeader(pcm.length), pcm]);
    const file = 'speech-' + durationSec + 's.wav';
    writeFileSync(join(output, file), wav);
    return {
      file, durationSec, frames: pcm.length / 2, bytes: wav.length,
      sha256: createHash('sha256').update(wav).digest('hex'),
      referenceText: blockIds.map(id => passages[id]).join(' ')
    };
  });
  const manifest = {
    voice, wordsPerMinute, sampleRate, channels: 1, bitsPerSample: 16, blockSeconds,
    macOS: execFileSync('sw_vers', ['-productVersion'], { encoding: 'utf8' }).trim(),
    ffmpeg: execFileSync('ffmpeg', ['-version'], { encoding: 'utf8' }).split('\n')[0],
    fixtures
  };
  writeFileSync(join(output, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  for (const { file, durationSec, bytes, sha256 } of fixtures) console.log(file, durationSec, bytes, sha256);
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
