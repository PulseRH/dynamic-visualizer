// Image offset (framing) remembered for each wallpaper, by image content like
// the band memory. A wallpaper without a record is centred: alignment belongs
// to one picture, so it is never carried over to the next. The preview writes;
// wallpaper windows only read, and follow writes through storage events.
export const FRAMING_STORAGE_KEY = 'dv.wallpaper-framing.v1';
const clamp = (v) => Math.max(-.1, Math.min(.1, Number(v) || 0));

export class WallpaperFraming {
  constructor(storage = globalThis.localStorage) { this.storage = storage; this.active = null; }

  read() {
    try {
      const records = JSON.parse(this.storage.getItem(FRAMING_STORAGE_KEY) || '[]');
      return Array.isArray(records) ? records : [];
    } catch { return []; }
  }

  /** saved offset for `key`; centred when it has none */
  lookup(key) {
    const record = key ? this.read().find((r) => r?.key === key) : null;
    return { imageOffsetX: clamp(record?.x), imageOffsetY: clamp(record?.y) };
  }

  /** Switch to an image. `legacy` holds the single offset older versions
   *  kept for every image: the first image shown after updating keeps it. */
  activate(key, legacy) {
    this.active = key || null;
    if (this.active && this.storage.getItem(FRAMING_STORAGE_KEY) == null
        && (clamp(legacy?.imageOffsetX) || clamp(legacy?.imageOffsetY))) this.remember(legacy);
    return this.lookup(this.active);
  }

  remember({ imageOffsetX, imageOffsetY }) {
    if (!this.active) return;
    const x = clamp(imageOffsetX), y = clamp(imageOffsetY);
    const records = this.read().filter((r) => r?.key !== this.active);
    if (x || y) records.push({ key: this.active, x, y });
    try { this.storage.setItem(FRAMING_STORAGE_KEY, JSON.stringify(records.slice(-200))); } catch {}
  }
}
