// Per-app capture, renderer side: PCM packets drive the bands, a quiet app
// (no packets) releases to silence without re-reading the last block, and the
// native helpers resolve an app's process tree to its topmost process.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { AudioEngine } from '../src/js/audio.js';

const require = createRequire(import.meta.url);
const { rootOf, findAppRoots } = require('../electron/app-audio.cjs');

// Root process: Spotify's audio child sits under the main Spotify.exe.
const table = new Map([
  [1, { name: 'explorer.exe', parent: 0 }],
  [10, { name: 'Spotify.exe', parent: 1 }],
  [11, { name: 'Spotify.exe', parent: 10 }],
  [12, { name: 'spotify.exe', parent: 11 }],
  [20, { name: 'steamwebhelper.exe', parent: 21 }],
  [21, { name: 'steam.exe', parent: 1 }],
  [30, { name: 'loop.exe', parent: 31 }],
  [31, { name: 'loop.exe', parent: 30 }],
]);
assert.equal(rootOf(12, table), 10);
assert.equal(rootOf(20, table), 20, 'a different parent exe is not part of the app');
assert.ok([30, 31].includes(rootOf(30, table)), 'parent cycles terminate');
assert.deepEqual(findAppRoots('SPOTIFY.EXE', table), [10]);
assert.deepEqual(findAppRoots('missing.exe', table), []);

// 44.1 kHz s16le stereo tone, as the main process sends it.
function tone(frames, hz, amp = 0.5) {
  const u8 = new Uint8Array(frames * 4), v = new DataView(u8.buffer);
  for (let i = 0; i < frames; i++) {
    const s = Math.round(Math.sin(2 * Math.PI * hz * i / 44100) * amp * 32767);
    v.setInt16(i * 4, s, true); v.setInt16(i * 4 + 2, s, true);
  }
  return u8;
}

let now = 1000;
globalThis.performance = { now: () => now };
const audio = new AudioEngine();
audio.mode = 'app';
for (let i = 0; i < 20; i++) {
  audio._ingestPcm(tone(882, 1000)); // one 20 ms packet
  now += 20;
  audio.frame();
}
const loud = audio.analyzer.energy;
const peak = () => Math.max(...audio.analyzer.bands);
assert.ok(loud > 0.01 && peak() > 0.3, `tone drives the bands (energy ${loud}, peak ${peak()})`);

// The app pauses: no more packets. Bands release instead of freezing.
for (let i = 0; i < 120; i++) { now += 33; audio.frame(); }
assert.ok(audio.analyzer.energy < loud * 0.1 && peak() < 0.05, `silence releases (energy ${audio.analyzer.energy}, peak ${peak()})`);
assert.equal(audio._ring.filled, 0, 'stale samples are dropped, not re-analysed');

// Playback resumes.
for (let i = 0; i < 20; i++) { audio._ingestPcm(tone(882, 1000)); now += 20; audio.frame(); }
assert.ok(peak() > 0.3, 'resumes after silence');

console.log('PASS: app process roots, PCM-driven bands, silence release and resume.');
