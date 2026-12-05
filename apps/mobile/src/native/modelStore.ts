// On-device model library: download, verify (signed manifest + SHA-256), delete.
import { Directory, File, Paths } from 'expo-file-system';
import type { ApiClient, Model } from '../core/api';
import { verifyManifest, hashStream, ModelManifest } from '../core/verify';

const dir = () => new Directory(Paths.document, 'models');
const fileFor = (slug: string) => new File(dir(), `${slug}.gguf`);
const markerFor = (slug: string) => new File(dir(), `${slug}.verified.json`);

export interface InstalledModel {
  slug: string;
  path: string;
  sha256: string;
  sizeBytes: number;
}

export function installed(slug: string): InstalledModel | null {
  const f = fileFor(slug);
  const m = markerFor(slug);
  if (!f.exists || !m.exists) return null;
  try {
    const v = JSON.parse(m.textSync()) as { sha256: string; size: number };
    if (v.size !== f.size) return null; // file changed since verification
    return { slug, path: f.uri, sha256: v.sha256, sizeBytes: f.size ?? 0 };
  } catch {
    return null;
  }
}

export type Phase = { phase: 'downloading' | 'verifying'; fraction: number };

/**
 * Downloads a model and only marks it usable after the coordinator's
 * signature and the file hash both check out. A mismatch deletes the file.
 */
export async function download(api: ApiClient, model: Model, onProgress: (p: Phase) => void, signal: AbortSignal): Promise<InstalledModel> {
  const info = await api.networkInfo();
  const manifest: ModelManifest = verifyManifest(info.coordinator_public_key, await api.manifest(model.id));
  if (!dir().exists) dir().create({ intermediates: true });
  const dest = fileFor(model.id);
  if (dest.exists) dest.delete();
  const task = File.createDownloadTask(manifest.download_url, dest, {
    onProgress: ({ bytesWritten }: { bytesWritten: number }) =>
      onProgress({ phase: 'downloading', fraction: Math.min(1, bytesWritten / manifest.size_bytes) }),
  });
  const onAbort = () => task.cancel();
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    const file = await task.downloadAsync();
    if (!file) throw new Error('Download was cancelled.');
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
  onProgress({ phase: 'verifying', fraction: 0 });
  const got = await hashStream(dest.readableStream(), (n) => onProgress({ phase: 'verifying', fraction: n / manifest.size_bytes }));
  if (got !== manifest.sha256 || dest.size !== manifest.size_bytes) {
    dest.delete();
    throw new Error('The downloaded file did not match its verified checksum and was deleted.');
  }
  markerFor(model.id).write(JSON.stringify({ sha256: got, size: dest.size, verifiedAt: Date.now() }));
  return installed(model.id)!;
}

export function remove(slug: string): void {
  for (const f of [fileFor(slug), markerFor(slug)]) if (f.exists) f.delete();
}

export function freeSpaceBytes(): number | null {
  try {
    return Paths.availableDiskSpace;
  } catch {
    return null;
  }
}
