// Bridges Electron-specific capabilities when running inside Electron,
// and degrades gracefully (browser dev mode) when not.

const ev = typeof window !== 'undefined' && window.dv;

export const isElectron = !!ev;
export const platform = ev ? (await ev.info()).platform : 'browser';

const dummyInputs = {};

function ensureInput(kind) {
  if (!dummyInputs[kind]) {
    const el = document.createElement('input');
    el.type = 'file';
    el.hidden = true;
    if (kind === 'image') el.accept = 'image/*';
    if (kind === 'audio') el.accept = 'audio/*';
    document.body.appendChild(el);
    dummyInputs[kind] = el;
  }
  return dummyInputs[kind];
}

function pickFileBrowser(kind) {
  return new Promise((resolve) => {
    const el = ensureInput(kind);
    el.value = '';
    el.onchange = () => {
      const f = el.files && el.files[0];
      resolve(f ? { file: f, url: URL.createObjectURL(f), path: f.name } : null);
    };
    el.click();
  });
}

export const bridge = {
  getProcessUsage: () => ev ? ev.getProcessUsage() : Promise.resolve([]),
  recentImages: () => ev ? ev.recentImages() : Promise.resolve([]),
  rememberImage: (url, thumb) => ev ? ev.rememberImage(url, thumb) : Promise.resolve([]),
  settingsOnly: (enabled, expand = false) => ev ? ev.settingsOnly(enabled, expand) : Promise.resolve(),
  async getWallpaper() {
    if (ev) return ev.getWallpaper(); // { ok, path, url }
    return { ok: false, path: null };
  },

  async chooseImage() {
    if (ev) return ev.chooseImage(); // { path, url }
    return pickFileBrowser('image');
  },

  async chooseAudioFile() {
    if (ev) return ev.chooseAudioFile();
    return pickFileBrowser('audio');
  },

  async startPulseCapture(onPcm, onError) {
    if (!ev) throw new Error('PulseAudio capture requires the Electron app (Linux).');
    const offPcm = ev.onPcm((u8) => onPcm(u8));
    const offErr = ev.onCaptureError((m) => onError(m));
    const res = await ev.startPulseCapture();
    if (!res.ok) { offPcm(); offErr(); throw new Error(res.error); }
    return () => { offPcm(); offErr(); ev.stopPulseCapture(); };
  },

  stopPulseCapture() { if (ev) ev.stopPulseCapture(); },

  /** Windows: apps with an audio session, playing first: [{ exe, name, playing }] */
  async listAudioApps() {
    if (!ev || !ev.listAudioApps) return [];
    const res = await ev.listAudioApps();
    return res.ok ? res.apps : [];
  },

  /** Windows: capture one app's audio (its whole process tree) as s16le PCM. */
  async startAppCapture(exe, onPcm, onState) {
    if (!ev || !ev.startAppCapture) throw new Error('Per-app capture needs the Windows desktop app.');
    const offPcm = ev.onPcm((u8) => onPcm(u8));
    const offState = ev.onAppCaptureState((s) => onState(s));
    const res = await ev.startAppCapture(exe);
    if (!res.ok) { offPcm(); offState(); throw new Error(res.error); }
    return () => { offPcm(); offState(); ev.stopAppCapture(); };
  },

  async enableWallpaper() {
    if (!ev) throw new Error('Wallpaper mode needs the desktop app.');
    const res = await ev.enableWallpaper();
    if (!res.ok) throw new Error(res.error || 'failed');
  },

  async disableWallpaper() {
    if (!ev) throw new Error('Wallpaper mode needs the desktop app.');
    const res = await ev.disableWallpaper();
    if (!res.ok) throw new Error(res.error || 'failed');
  },

  async isWallpaperActive() {
    if (!ev) return false;
    return !!(await ev.isWallpaperActive());
  },
  isVisualizerPaused: () => ev ? ev.isVisualizerPaused() : Promise.resolve(false),
  isWindowVisible: () => ev ? ev.isWindowVisible() : Promise.resolve(!document.hidden),
  onWindowVisibility: cb => {
    if(ev) return ev.onWindowVisibility(cb);
    const handler=()=>cb(!document.hidden);
    document.addEventListener('visibilitychange',handler);
    return ()=>document.removeEventListener('visibilitychange',handler);
  },

  saveImage(dataUrl) {
    if (ev) return ev.saveImage(dataUrl);
    return Promise.resolve(null); // browser dev mode: blob fallback handles it
  },

  onWallpaperState(cb) {
    if (ev) ev.onWallpaperState(cb);
    else cb(false);
  },

  onCursor(cb) {
    if (ev) return ev.onCursor(cb);
    return () => {};
  },

  sendSpectrum(bands, energy, loud) {
    if (ev) ev.sendSpectrum(bands, energy, loud);
  },

  onSpectrum(cb) {
    if (ev) return ev.onSpectrum(cb);
    return () => {};
  },

  sendDepthGrid(payload) {
    if (ev) ev.sendDepthGrid(payload);
  },

  onDepthGrid(cb) {
    if (ev) return ev.onDepthGrid(cb);
    return () => {};
  },

  requestDepthGrid() {
    if (ev) ev.requestDepthGrid();
  },

  onDepthGridRequest(cb) {
    if (ev) return ev.onDepthGridRequest(cb);
    return () => {};
  },

  async getConfig() {
    if (ev) return ev.getConfig();
    return {};
  },

  async setConfig(patch) {
    if (ev) return ev.setConfig(patch);
    return {};
  },

  onGameMode(cb) {
    if (ev) return ev.onGameMode(cb);
    return () => {};
  },
};
