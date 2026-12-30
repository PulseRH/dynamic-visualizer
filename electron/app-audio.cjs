'use strict';
// Windows per-application audio capture: WASAPI process loopback (Windows 10
// 2004+). Captures one app's own output (its whole process tree, so helper
// processes such as Spotify's audio child are included) as 44.1 kHz s16le
// stereo, the same PCM the Linux PulseAudio path delivers. All calls are made
// in-process through koffi; nothing runs while capture is off.

let koffi = null;
try { koffi = require('koffi'); } catch {}

const SAMPLE_RATE = 44100;
const BYTES_PER_FRAME = 4;            // s16 stereo
const POLL_MS = 20;                   // WASAPI keeps 200 ms; 20 ms keeps latency low
const LIVENESS_EVERY = 50;            // ticks between "is the app still running" checks (1 s)
const RETRY_MS = 2000;                // app not running: look for it again this often

const MUSIC_PLAYERS = /^(spotify|tidal|deezer|applemusic|itunes|music\.ui|microsoft\.media\.player|foobar2000|musicbee|aimp|vlc|winamp|amazon music|youtube music.*|cider|qobuz|plexamp|dopamine|strawberry)$/i;
const E_NOINTERFACE = 0x80004002 | 0;
const CLSCTX_ALL = 0x17;

function guid(text) {
  const hex = text.replace(/[{}-]/g, '');
  const b = Buffer.alloc(16);
  b.writeUInt32LE(parseInt(hex.slice(0, 8), 16), 0);
  b.writeUInt16LE(parseInt(hex.slice(8, 12), 16), 4);
  b.writeUInt16LE(parseInt(hex.slice(12, 16), 16), 6);
  Buffer.from(hex.slice(16), 'hex').copy(b, 8);
  return b;
}

const IID = {
  IUnknown: guid('00000000-0000-0000-C000-000000000046'),
  IAgileObject: guid('94EA2B94-E9CC-49E0-C0FF-EE64CA8F5B90'),
  CompletionHandler: guid('41D949AB-9862-444A-80F6-C261334DA5EB'),
  IAudioClient: guid('1CB9AD4C-DBFA-4C32-B178-C2F568A703B2'),
  IAudioCaptureClient: guid('C8ADBD64-E71E-48A0-A4DE-185C395CD317'),
  IMMDeviceEnumerator: guid('A95664D2-9614-4F35-A746-DE8DB63617E6'),
  IAudioSessionManager2: guid('77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F'),
  IAudioSessionControl2: guid('BFB7FF88-7239-4FC9-8FA2-07C950BE9C6D'),
};
const CLSID_MMDeviceEnumerator = guid('BCDE0395-E52F-467C-8E3D-C4579291692E');

let api = null;
function native() {
  if (api) return api;
  if (process.platform !== 'win32' || !koffi) throw new Error('Per-app audio capture needs Windows 10 (version 2004) or newer.');
  const ole = koffi.load('ole32.dll');
  const k32 = koffi.load('kernel32.dll');
  const mmdev = koffi.load('mmdevapi.dll');
  const proto = (...args) => koffi.proto('__stdcall', 'int32', ['void *', ...args]);
  api = {
    CoInitializeEx: ole.func('int32 __stdcall CoInitializeEx(void *reserved, uint32 flags)'),
    CoCreateInstance: ole.func('int32 __stdcall CoCreateInstance(void *clsid, void *outer, uint32 ctx, void *iid, void *ppv)'),
    Activate: mmdev.func('int32 __stdcall ActivateAudioInterfaceAsync(str16 path, void *iid, void *params, void *handler, void *op)'),
    CreateToolhelp32Snapshot: k32.func('intptr_t __stdcall CreateToolhelp32Snapshot(uint32 flags, uint32 pid)'),
    Process32FirstW: k32.func('bool __stdcall Process32FirstW(intptr_t snap, void *entry)'),
    Process32NextW: k32.func('bool __stdcall Process32NextW(intptr_t snap, void *entry)'),
    OpenProcess: k32.func('intptr_t __stdcall OpenProcess(uint32 access, bool inherit, uint32 pid)'),
    WaitForSingleObject: k32.func('uint32 __stdcall WaitForSingleObject(intptr_t h, uint32 ms)'),
    CreateEventW: k32.func('intptr_t __stdcall CreateEventW(void *attrs, bool manual, bool initial, void *name)'),
    CloseHandle: k32.func('bool __stdcall CloseHandle(intptr_t h)'),
    copy: k32.func('void __stdcall RtlMoveMemory(void *dst, void *src, size_t len)'),
    p: {
      none: proto(),
      out: proto('void *'),
      inOut: proto('void *', 'void *'),
      u32: proto('uint32'),
      u32Out: proto('uint32', 'void *'),
      i32Out: proto('int32', 'void *'),
      enumEndpoints: proto('int32', 'uint32', 'void *'),
      activate: proto('void *', 'uint32', 'void *', 'void *'),
      init: proto('int32', 'uint32', 'int64', 'int64', 'void *', 'void *'),
      handle: proto('intptr_t'),
      getBuffer: proto('void *', 'void *', 'void *', 'void *', 'void *'),
    },
  };
  // Harmless when the thread already has an apartment (RPC_E_CHANGED_MODE).
  api.CoInitializeEx(null, 0);
  return api;
}

const outPtr = () => Buffer.alloc(8);
const readPtr = (b) => b.readBigUInt64LE(0);

/** Call COM method `index` of interface pointer `obj`. */
function vcall(obj, index, type, ...args) {
  const fn = koffi.decode(koffi.decode(obj, 'void *'), index * 8, 'void *');
  return koffi.call(fn, type, obj, ...args);
}
const release = (obj) => { if (obj) vcall(obj, 2, native().p.none); };
const check = (hr, what) => { if (hr < 0) throw new Error(`${what} failed (0x${(hr >>> 0).toString(16)})`); };

// ------------------------------------------------------------- processes

/** Every running process: pid -> { name, parent } */
function processTable() {
  const w = native();
  const table = new Map();
  const snap = w.CreateToolhelp32Snapshot(2 /* TH32CS_SNAPPROCESS */, 0);
  if (!snap || Number(snap) === -1) return table;
  const entry = Buffer.alloc(568); // PROCESSENTRY32W on 64-bit Windows
  entry.writeUInt32LE(entry.length, 0);
  try {
    for (let ok = w.Process32FirstW(snap, entry); ok; ok = w.Process32NextW(snap, entry)) {
      const raw = entry.toString('utf16le', 44, 44 + 520);
      table.set(entry.readUInt32LE(8), { name: raw.slice(0, raw.indexOf('\0')), parent: entry.readUInt32LE(32) });
    }
  } finally { w.CloseHandle(snap); }
  return table;
}

/** Topmost process of one executable: its tree holds all of the app's helpers. */
function rootOf(pid, table) {
  const name = table.get(pid)?.name.toLowerCase();
  const seen = new Set([pid]);
  for (;;) {
    const parent = table.get(pid)?.parent;
    if (!parent || seen.has(parent) || table.get(parent)?.name.toLowerCase() !== name) return pid;
    seen.add(parent);
    pid = parent;
  }
}

/** Root pids of every running copy of `exe` (case-insensitive). */
function findAppRoots(exe, table = processTable()) {
  const want = String(exe).toLowerCase();
  const roots = new Set();
  for (const [pid, p] of table) if (p.name.toLowerCase() === want) roots.add(rootOf(pid, table));
  return [...roots];
}

// --------------------------------------------------------------- sessions

/** Apps with an audio session on any active output device, playing first. */
function listAudioApps() {
  const w = native(), p = w.p;
  const table = processTable();
  const apps = new Map();
  const box = outPtr();
  check(w.CoCreateInstance(CLSID_MMDeviceEnumerator, null, CLSCTX_ALL, IID.IMMDeviceEnumerator, box), 'MMDeviceEnumerator');
  const enumerator = readPtr(box);
  let collection = 0n;
  try {
    check(vcall(enumerator, 3, p.enumEndpoints, 0 /* eRender */, 1 /* ACTIVE */, box), 'EnumAudioEndpoints');
    collection = readPtr(box);
    const count = Buffer.alloc(4);
    vcall(collection, 3, p.out, count);
    for (let d = 0; d < count.readUInt32LE(0); d++) {
      if (vcall(collection, 4, p.u32Out, d, box) < 0) continue;
      const device = readPtr(box);
      let manager = 0n, sessions = 0n;
      try {
        if (vcall(device, 3, p.activate, IID.IAudioSessionManager2, CLSCTX_ALL, null, box) < 0) continue;
        manager = readPtr(box);
        if (vcall(manager, 5, p.out, box) < 0) continue;
        sessions = readPtr(box);
        const n = Buffer.alloc(4);
        vcall(sessions, 3, p.out, n);
        for (let i = 0; i < n.readInt32LE(0); i++) {
          if (vcall(sessions, 4, p.i32Out, i, box) < 0) continue;
          const control = readPtr(box);
          let control2 = 0n;
          try {
            if (vcall(control, 0, p.inOut, IID.IAudioSessionControl2, box) < 0) continue;
            control2 = readPtr(box);
            const state = Buffer.alloc(4), pidBuf = Buffer.alloc(4);
            vcall(control2, 3, p.out, state);
            if (vcall(control2, 14, p.out, pidBuf) < 0) continue;
            const pid = pidBuf.readUInt32LE(0);
            if (!pid || pid === process.pid || !table.has(pid)) continue;
            const exe = table.get(rootOf(pid, table)).name;
            const key = exe.toLowerCase();
            const playing = state.readUInt32LE(0) === 1;
            const known = apps.get(key);
            if (known) known.playing ||= playing;
            else apps.set(key, { exe, name: exe.replace(/\.exe$/i, ''), playing });
          } finally { release(control2); release(control); }
        }
      } finally { release(sessions); release(manager); release(device); }
    }
  } finally { release(collection); release(enumerator); }
  // Music players rank first so the first-use pick is the music, not an
  // always-on audio processor (voice filters, RGB sync) that happens to play.
  const player = (a) => (MUSIC_PLAYERS.test(a.name) ? 1 : 0);
  return [...apps.values()]
    .filter((a) => !/^(audiodg|svchost|explorer|dynamic visualizer|electron)$/i.test(a.name))
    .sort((a, b) => (player(b) - player(a)) || (b.playing - a.playing) || a.name.localeCompare(b.name));
}

// --------------------------------------------------------------- capture

/** IActivateAudioInterfaceCompletionHandler: one static, agile COM object.
 *  Windows may release it after the completion callback returns, so it is
 *  never freed; reference counting is a no-op. */
let handler = null;
let onActivated = null;
function completionHandler() {
  if (handler) return handler;
  const p = native().p;
  const vtbl = koffi.alloc('uint8_t', 32);
  handler = koffi.alloc('uint8_t', 8);
  const callbacks = [
    koffi.register((self, riid, ppv) => {
      const id = Buffer.from(koffi.decode(riid, 'uint8_t', 16));
      const ok = [IID.IUnknown, IID.IAgileObject, IID.CompletionHandler].some((g) => g.equals(id));
      koffi.encode(ppv, 'void *', ok ? self : null);
      return ok ? 0 : E_NOINTERFACE;
    }, koffi.pointer(p.inOut)),
    koffi.register(() => 1, koffi.pointer(p.none)),
    koffi.register(() => 1, koffi.pointer(p.none)),
    // Runs on the main thread while a COM worker waits: defer the real work.
    koffi.register((_self, op) => { const done = onActivated; onActivated = null; setImmediate(() => done?.(op)); return 0; }, koffi.pointer(p.out)),
  ];
  callbacks.forEach((cb, i) => koffi.encode(vtbl, i * 8, 'void *', cb));
  koffi.encode(handler, 'void *', vtbl);
  return handler;
}

let activations = Promise.resolve();
/** Activate a loopback IAudioClient for `pid` and its child processes. */
function activateLoopback(pid) {
  const run = activations.then(() => activateOnce(pid));
  activations = run.catch(() => {});
  return run;
}

function activateOnce(pid) {
  const w = native(), p = w.p;
  // AUDIOCLIENT_ACTIVATION_PARAMS { PROCESS_LOOPBACK, { pid, INCLUDE_TARGET_PROCESS_TREE } }
  const params = koffi.alloc('uint8_t', 12);
  koffi.encode(params, 0, 'uint32_t', 1);
  koffi.encode(params, 4, 'uint32_t', pid);
  koffi.encode(params, 8, 'uint32_t', 0);
  // PROPVARIANT { VT_BLOB, blob { cbSize = 12, pBlobData = params } }
  const variant = koffi.alloc('uint8_t', 24);
  koffi.encode(variant, 0, 'uint64_t', 65n);
  koffi.encode(variant, 8, 'uint64_t', 12n);
  koffi.encode(variant, 16, 'void *', params);
  const iid = koffi.alloc('uint8_t', 16);
  IID.IAudioClient.forEach((v, i) => koffi.encode(iid, i, 'uint8_t', v));
  return new Promise((resolve, reject) => {
    let op = 0n, completed = false, called = false;
    const finish = () => {
      // Both the call's own result and the completion must have arrived.
      if (!completed || !called) return;
      release(op);
      koffi.free(params); koffi.free(variant); koffi.free(iid);
    };
    const timeout = setTimeout(() => { onActivated = null; reject(new Error('Process loopback activation timed out')); }, 5000);
    onActivated = (done) => {
      clearTimeout(timeout);
      try {
        const hr = Buffer.alloc(4), box = outPtr();
        check(vcall(done, 3, p.inOut, hr, box), 'GetActivateResult');
        check(hr.readInt32LE(0), 'Process loopback activation');
        resolve(readPtr(box));
      } catch (err) { reject(err); }
      completed = true; finish();
    };
    const box = outPtr();
    // Off the main thread: activation may call back into the handler while
    // this call is still running.
    w.Activate.async('VAD\\Process_Loopback', iid, variant, completionHandler(), box, (err, hr) => {
      called = true;
      if (err || hr < 0) {
        clearTimeout(timeout); onActivated = null;
        completed = true; finish();
        reject(err || new Error(`ActivateAudioInterfaceAsync failed (0x${(hr >>> 0).toString(16)})`));
        return;
      }
      op = readPtr(box);
      finish();
    });
  });
}

class AppCapture {
  constructor(exe, onPcm, onState) {
    this.exe = exe;
    this.onPcm = onPcm;
    this.onState = onState;
    this.stopped = false;
    this.client = 0n; this.capture = 0n; this.event = 0n; this.process = 0n;
    this.timer = null; this.retry = null; this.ticks = 0;
    this.chunk = Buffer.alloc(SAMPLE_RATE * BYTES_PER_FRAME); // 1 s scratch, reused
    this.state = '';
    this.io = { size: Buffer.alloc(4), data: outPtr(), frames: Buffer.alloc(4), flags: Buffer.alloc(4) };
  }

  _setState(state, detail) {
    if (state === this.state) return;
    this.state = state;
    this.onState?.({ state, exe: this.exe, detail });
  }

  async start() {
    if (this.stopped) return;
    const roots = findAppRoots(this.exe);
    if (!roots.length) { this._setState('waiting'); this._scheduleRetry(); return; }
    const w = native(), p = w.p;
    const pid = roots[0];
    let client = 0n;
    try {
      client = await activateLoopback(pid);
      if (this.stopped) { release(client); return; }
      const format = Buffer.alloc(18); // WAVEFORMATEX, 16-bit PCM stereo
      format.writeUInt16LE(1, 0); format.writeUInt16LE(2, 2);
      format.writeUInt32LE(SAMPLE_RATE, 4); format.writeUInt32LE(SAMPLE_RATE * BYTES_PER_FRAME, 8);
      format.writeUInt16LE(BYTES_PER_FRAME, 12); format.writeUInt16LE(16, 14);
      // LOOPBACK | EVENTCALLBACK | SRC_DEFAULT_QUALITY | AUTOCONVERTPCM
      const flags = 0x00020000 | 0x00040000 | 0x08000000 | 0x80000000;
      check(vcall(client, 3, p.init, 0, flags, 2000000n, 0n, format, null), 'IAudioClient.Initialize');
      // Event mode is required for process loopback; the timer drains it instead.
      this.event = w.CreateEventW(null, false, false, null);
      check(vcall(client, 13, p.handle, this.event), 'SetEventHandle');
      const box = outPtr();
      check(vcall(client, 14, p.inOut, IID.IAudioCaptureClient, box), 'GetService');
      this.capture = readPtr(box);
      check(vcall(client, 10, p.none), 'IAudioClient.Start');
      this.client = client;
      this.process = w.OpenProcess(0x00100000 /* SYNCHRONIZE */, false, pid);
      this.timer = setInterval(() => this._drain(), POLL_MS);
      this._setState('capturing');
    } catch (err) {
      if (!this.client) release(client);
      this._release();
      this._setState('error', err.message);
      this._scheduleRetry();
    }
  }

  _scheduleRetry() {
    if (this.stopped || this.retry) return;
    this.retry = setTimeout(() => { this.retry = null; this.start(); }, RETRY_MS);
  }

  _drain() {
    const w = native(), p = w.p;
    if (++this.ticks % LIVENESS_EVERY === 0 && this.process && w.WaitForSingleObject(this.process, 0) === 0) {
      this._release(); this._setState('waiting'); this._scheduleRetry(); return;
    }
    const { size, data, frames, flags } = this.io;
    let used = 0;
    try {
      for (;;) {
        check(vcall(this.capture, 5, p.out, size), 'GetNextPacketSize');
        if (!size.readUInt32LE(0)) break;
        check(vcall(this.capture, 3, p.getBuffer, data, frames, flags, null, null), 'GetBuffer');
        const n = frames.readUInt32LE(0), bytes = Math.min(n * BYTES_PER_FRAME, this.chunk.length - used);
        if (flags.readUInt32LE(0) & 2 /* SILENT */) this.chunk.fill(0, used, used + bytes);
        else if (bytes) w.copy(this.chunk.subarray(used), readPtr(data), bytes);
        used += bytes;
        vcall(this.capture, 4, p.u32, n);
      }
    } catch (err) {
      this._release(); this._setState('error', err.message); this._scheduleRetry(); return;
    }
    // Nothing is sent while the app is quiet: the renderer reads that as silence.
    if (used) this.onPcm(new Uint8Array(this.chunk.subarray(0, used)));
  }

  _release() {
    const w = api;
    clearInterval(this.timer); this.timer = null;
    if (this.client) { try { vcall(this.client, 11, w.p.none); } catch {} }
    release(this.capture); release(this.client);
    this.capture = 0n; this.client = 0n;
    if (this.event) w.CloseHandle(this.event);
    if (this.process) w.CloseHandle(this.process);
    this.event = 0n; this.process = 0n;
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.retry); this.retry = null;
    this._release();
  }
}

module.exports = { listAudioApps, AppCapture, findAppRoots, rootOf, SAMPLE_RATE };
