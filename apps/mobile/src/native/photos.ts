// Picking photos to share in Community. Each photo is re-encoded on the
// phone as a JPEG of at most 1280 px on its long side, which keeps it under
// the relays' 512 KB limit. Re-encoding writes only the pixels, so
// metadata such as the location in the original file isn't copied.
import * as ImagePicker from 'expo-image-picker';
import { manipulateAsync, SaveFormat } from 'expo-image-manipulator';
import { MAX_IMAGES } from '../core/community';
import { b64urlDecode } from '../core/verify';

export interface PickedPhoto { bytes: Uint8Array; uri: string }

const LIMIT = 500 * 1024;

const toBytes = (b64: string) => b64urlDecode(b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''));

async function shrink(uri: string, width: number, height: number): Promise<PickedPhoto> {
  for (const [side, quality] of [[1280, 0.75], [960, 0.65], [720, 0.55]] as const) {
    const scale = Math.min(1, side / Math.max(width, height, 1));
    const r = await manipulateAsync(uri, scale < 1 ? [{ resize: { width: Math.round(width * scale), height: Math.round(height * scale) } }] : [],
      { compress: quality, format: SaveFormat.JPEG, base64: true });
    const bytes = toBytes(r.base64 ?? '');
    if (bytes.length > 0 && bytes.length <= LIMIT) return { bytes, uri: r.uri };
  }
  throw new Error('That photo is too large to share.');
}

/** Lets the person pick up to `max` photos from their library. */
export async function pickPhotos(max = MAX_IMAGES): Promise<PickedPhoto[]> {
  const res = await ImagePicker.launchImageLibraryAsync({ mediaTypes: ['images'], allowsMultipleSelection: max > 1, selectionLimit: max, quality: 1, exif: false });
  if (res.canceled) return [];
  const out: PickedPhoto[] = [];
  for (const a of res.assets.slice(0, max)) out.push(await shrink(a.uri, a.width, a.height));
  return out;
}

/** A data URI to show image bytes in <Image>. */
export function dataUri(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return `data:image/jpeg;base64,${btoa(s)}`;
}
