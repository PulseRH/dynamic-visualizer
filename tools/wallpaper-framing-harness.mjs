import assert from 'node:assert/strict';
import { WallpaperFraming, FRAMING_STORAGE_KEY } from '../src/js/wallpaper-framing.js';

const data = new Map(), storage = { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => data.set(k, v) };
const centred = { imageOffsetX: 0, imageOffsetY: 0 };

// Updating from the single global offset: the first image keeps it, once.
const f = new WallpaperFraming(storage);
assert.deepEqual(f.activate('image-a', { imageOffsetX: 0, imageOffsetY: -.02 }), { imageOffsetX: 0, imageOffsetY: -.02 });
assert.deepEqual(f.activate('image-b', { imageOffsetX: 0, imageOffsetY: -.02 }), centred, 'a new wallpaper starts centred');

// Each wallpaper remembers its own offset, across reopening.
f.remember({ imageOffsetX: .01, imageOffsetY: .03 });
assert.deepEqual(f.activate('image-a', {}), { imageOffsetX: 0, imageOffsetY: -.02 });
const reopened = new WallpaperFraming(storage);
assert.deepEqual(reopened.lookup('image-b'), { imageOffsetX: .01, imageOffsetY: .03 });

// Centring removes the record; values are clamped; no image means no record.
reopened.activate('image-b', {});
reopened.remember(centred);
assert.equal(reopened.read().some((r) => r.key === 'image-b'), false);
reopened.remember({ imageOffsetX: 5, imageOffsetY: -5 });
assert.deepEqual(reopened.lookup('image-b'), { imageOffsetX: .1, imageOffsetY: -.1 });
const before = data.get(FRAMING_STORAGE_KEY);
reopened.activate(null, {});
reopened.remember({ imageOffsetX: .05, imageOffsetY: 0 });
assert.equal(data.get(FRAMING_STORAGE_KEY), before, 'procedural image writes nothing');
assert.deepEqual(reopened.lookup(null), centred);

// Corrupt storage reads as empty.
data.set(FRAMING_STORAGE_KEY, '{"not":"a list"}');
assert.deepEqual(new WallpaperFraming(storage).lookup('image-a'), centred);

console.log('PASS: per-wallpaper offsets, centred default, one-time migration, clamping, centring removes the record.');
