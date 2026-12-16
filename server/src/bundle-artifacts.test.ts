import { describe, it, expect } from 'vitest';
import { randomBytes } from 'node:crypto';
import { MemoryStorage } from './storage.js';
import { MemoryGroupStore } from './group-store.js';
import { recordCodec } from './author-records.js';
import { normalizeNoteSources } from './note-sources.js';
import {
  ArtifactError,
  sha256Bytes,
} from './note-artifacts.js';
import {
  normalizeBundleFilePath,
  hasRawPathTraversal,
  normalizeBundleMimeType,
  validateBundleFileBytes,
  computeBundleRootSha256,
  parseBundleRef,
  parseHttpByteRange,
  createBundleViewToken,
  verifyBundleViewToken,
  createBundleService,
  MAX_BUNDLE_FILE_BYTES,
} from './bundle-artifacts.js';

describe('bundle-artifacts unit tests', () => {
  describe('normalizeBundleFilePath & hasRawPathTraversal', () => {
    it('accepts clean relative paths and rejects traversal / unsafe characters', () => {
      expect(normalizeBundleFilePath('index.html')).toBe('index.html');
      expect(normalizeBundleFilePath('media/clip_01.mp4')).toBe('media/clip_01.mp4');
      expect(normalizeBundleFilePath('assets/css/main-v2.css')).toBe('assets/css/main-v2.css');

      const bad = [
        '',
        '../secret.txt',
        'media/../../etc/passwd',
        './index.html',
        '/index.html',
        'media/',
        'media//clip.mp4',
        'media\\clip.mp4',
        'C:/Windows/win.ini',
        '.env',
        'media/.hidden',
        'index.html?foo=1',
        'index.html#frag',
        'index%2ehtml',
        'bad\0null.txt',
        'manifest.json',
        'MANIFEST.JSON',
      ];
      for (const p of bad) {
        expect(() => normalizeBundleFilePath(p), `should reject ${JSON.stringify(p)}`).toThrow(ArtifactError);
      }
    });

    it('detects raw path traversal before URL normalization', () => {
      expect(hasRawPathTraversal('/api/bundles/alice/abc/index.html')).toBe(false);
      expect(hasRawPathTraversal('/api/bundles/alice/abc/../secret')).toBe(true);
      expect(hasRawPathTraversal('/api/bundles/alice/abc/%2e%2e/secret')).toBe(true);
      expect(hasRawPathTraversal('/api/bundles/alice/abc/media/..%2fsecret')).toBe(true);
      expect(hasRawPathTraversal('/api/bundles/alice/abc/media\\clip.mp4')).toBe(true);
      expect(hasRawPathTraversal('/api/bundles/alice/abc/a%00b')).toBe(true);
    });
  });

  describe('normalizeBundleMimeType & validateBundleFileBytes', () => {
    it('allows all required dashboard/media MIME types and rejects unsafe ones', () => {
      expect(normalizeBundleMimeType('text/html; charset=utf-8')).toBe('text/html');
      expect(normalizeBundleMimeType('text/javascript')).toBe('application/javascript');
      expect(normalizeBundleMimeType('video/mp4')).toBe('video/mp4');
      expect(normalizeBundleMimeType('audio/mpeg')).toBe('audio/mpeg');
      expect(normalizeBundleMimeType('image/svg+xml')).toBe('image/svg+xml');
      expect(normalizeBundleMimeType(undefined, 'media/clip.mp4')).toBe('video/mp4');
      expect(normalizeBundleMimeType(undefined, 'data/table.csv')).toBe('text/csv');

      expect(() => normalizeBundleMimeType('application/x-msdownload')).toThrow(ArtifactError);
      expect(() => normalizeBundleMimeType('application/zip')).toThrow(ArtifactError);
      expect(() => normalizeBundleMimeType(undefined, 'script.exe')).toThrow(ArtifactError);
    });

    it('validates magic bytes and size limits', () => {
      expect(() => validateBundleFileBytes(Buffer.alloc(0), 'text/plain')).toThrow(ArtifactError);
      expect(() => validateBundleFileBytes(Buffer.from('hi\0there'), 'text/html')).toThrow(ArtifactError);
      expect(() => validateBundleFileBytes(Buffer.from('not a pdf'), 'application/pdf')).toThrow(ArtifactError);
      expect(() => validateBundleFileBytes(Buffer.from('%PDF-1.7\n'), 'application/pdf')).not.toThrow();
      expect(() => validateBundleFileBytes(Buffer.from('not a png'), 'image/png')).toThrow(ArtifactError);
      expect(() => validateBundleFileBytes(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]), 'image/png')).not.toThrow();
      expect(() => validateBundleFileBytes(Buffer.alloc(MAX_BUNDLE_FILE_BYTES + 1, 0x41), 'video/mp4')).toThrow(ArtifactError);
    });
  });

  describe('computeBundleRootSha256 & parseBundleRef', () => {
    it('computes identical root_sha256 regardless of input file order', () => {
      const a = { path: 'index.html', sha256: 'a'.repeat(64), size: 100, content_type: 'text/html' as const };
      const b = { path: 'media/clip.mp4', sha256: 'b'.repeat(64), size: 2048, content_type: 'video/mp4' as const };
      expect(computeBundleRootSha256('index.html', [a, b])).toBe(computeBundleRootSha256('index.html', [b, a]));
      expect(computeBundleRootSha256('index.html', [a, b])).not.toBe(computeBundleRootSha256('media/clip.mp4', [a, b]));
    });

    it('parses canonical bundle URIs and normalizes sources[] URIs', () => {
      const sha = 'a1b2c3d4'.repeat(8);
      expect(parseBundleRef({ url: `router://bundle/alice/${sha}/` })).toEqual({ handle: 'alice', rootSha256: sha });
      expect(parseBundleRef({ url: `router://bundle/Alice/${sha.toUpperCase()}` })).toEqual({ handle: 'alice', rootSha256: sha });

      const sources = normalizeNoteSources([
        { url: `router://bundle/alice/${sha}`, title: 'Speech Dashboard' },
        { url: `router://bundle/alice/${sha}/media/clip.mp4`, title: 'Clip' },
      ]);
      expect(sources).toEqual([
        { url: `router://bundle/alice/${sha}/`, kind: 'artifact', status: 'cited', title: 'Speech Dashboard' },
        { url: `router://bundle/alice/${sha}/media/clip.mp4`, kind: 'artifact', status: 'cited', title: 'Clip' },
      ]);
      expect(() => normalizeNoteSources([{ url: `router://bundle/alice/${sha}/../escape` }])).toThrow();
    });
  });

  describe('parseHttpByteRange', () => {
    it('handles standard, open-ended, suffix, clamped, and unsatisfiable ranges', () => {
      expect(parseHttpByteRange(undefined, 5000)).toEqual({ kind: 'none' });
      expect(parseHttpByteRange('bytes=0-1023', 5000)).toEqual({ kind: 'range', start: 0, end: 1023 });
      expect(parseHttpByteRange('bytes=0-1023', 500)).toEqual({ kind: 'range', start: 0, end: 499 });
      expect(parseHttpByteRange('bytes=4000-', 5000)).toEqual({ kind: 'range', start: 4000, end: 4999 });
      expect(parseHttpByteRange('bytes=-256', 5000)).toEqual({ kind: 'range', start: 4744, end: 4999 });
      expect(parseHttpByteRange('bytes=-9999', 500)).toEqual({ kind: 'range', start: 0, end: 499 });
      expect(parseHttpByteRange('bytes=5000-5010', 5000)).toEqual({ kind: 'unsatisfiable' });
      expect(parseHttpByteRange('bytes=500-100', 5000)).toEqual({ kind: 'unsatisfiable' });
      expect(parseHttpByteRange('bytes=0-10', 0)).toEqual({ kind: 'unsatisfiable' });
      expect(parseHttpByteRange('bytes=0-10, 20-30', 5000)).toEqual({ kind: 'none' });
    });
  });

  describe('bundle view tokens', () => {
    it('verifies valid scoped tokens and rejects wrong bundle, tampered, or expired tokens', () => {
      const secret = randomBytes(32);
      const rootSha256 = 'c'.repeat(64);
      const token = createBundleViewToken(secret, { viewerHandle: 'bob', bundleHandle: 'alice', rootSha256 }, 60_000, 1_000);
      expect(verifyBundleViewToken(secret, token, { bundleHandle: 'alice', rootSha256 }, 10_000)).toEqual({ viewerHandle: 'bob' });
      expect(verifyBundleViewToken(secret, token, { bundleHandle: 'alice', rootSha256: 'd'.repeat(64) }, 10_000)).toBeNull();
      expect(verifyBundleViewToken(secret, token, { bundleHandle: 'carol', rootSha256 }, 10_000)).toBeNull();
      expect(verifyBundleViewToken(secret, token, { bundleHandle: 'alice', rootSha256 }, 70_000)).toBeNull();
      expect(verifyBundleViewToken(secret, `${token}x`, { bundleHandle: 'alice', rootSha256 }, 10_000)).toBeNull();
    });
  });

  describe('createBundleService with encrypted TinyCloud recordCodec', () => {
    it('encrypts manifests and blobs in TinyCloud, verifies integrity on read, and cleans up blobs on delete', async () => {
      const storage = new MemoryStorage();
      const cloud = new MemoryGroupStore();
      const codec = recordCodec(randomBytes(32), randomBytes(32));
      const binding = {
        ownerDid: 'did:pkh:eip155:1:0x1111111111111111111111111111111111111111',
        space: 'space-alice',
        prefix: 'router/alice/',
        delegation: 'fake-delegation',
        pseudonym: 'pseudo-alice',
        linkedAt: Date.now(),
        minRecordVersion: 2 as const,
      };
      const store = await cloud.resolver()({ id: binding.space, store: { kind: 'tinycloud', prefix: binding.prefix } } as any);
      await storage.createUser({
        handle: 'alice',
        secretKeyHash: 'hash-alice',
        tinycloud: binding,
      });
      await storage.createUser({ handle: 'bob', secretKeyHash: 'hash-bob' });

      const service = createBundleService({
        storage,
        authorStoreFor: async () => store,
        authorCodec: codec,
        requireAuthorTinyCloud: true,
      });

      const mp4 = Buffer.concat([Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]), randomBytes(2048)]);
      const blobRes = await service.putBlob({ handle: 'alice', pseudonym: 'pseudo-alice' }, { bytes: mp4, contentType: 'video/mp4' });
      expect(blobRes.created).toBe(true);
      expect(blobRes.sha256).toBe(sha256Bytes(mp4));

      const html = '<!doctype html><h1>Dashboard</h1><video src="media/clip.mp4"></video>';
      const putRes = await service.putBundle(
        { handle: 'alice', pseudonym: 'pseudo-alice' },
        {
          title: 'Encrypted Dashboard',
          entry: 'index.html',
          to: ['@bob'],
          files: [
            { path: 'index.html', content_type: 'text/html', content: html },
            { path: 'media/clip.mp4', content_type: 'video/mp4', sha256: blobRes.sha256, size: mp4.length },
          ],
        },
      );
      expect(putRes.created).toBe(true);
      expect(putRes.url).toBe(`router://bundle/alice/${putRes.manifest.root_sha256}/`);

      // Verify raw TinyCloud values are encrypted (v2 envelopes, not plaintext HTML)
      const keys = await store.list('bundles/');
      expect(keys).toContain(`bundles/${putRes.manifest.root_sha256}`);
      expect(keys).toContain(`bundles/blob-${blobRes.sha256}`);
      const rawManifest = await store.get(`bundles/${putRes.manifest.root_sha256}`);
      expect(rawManifest).toBeTruthy();
      expect(rawManifest!).not.toContain('Encrypted Dashboard');
      expect(JSON.parse(rawManifest!).version).toBe(2);

      // Bob can read manifest + both files, bytes match exactly
      const manifestForBob = await service.getManifest({ handle: 'alice', rootSha256: putRes.manifest.root_sha256 }, { handle: 'bob' });
      expect(manifestForBob?.title).toBe('Encrypted Dashboard');
      const gotMp4 = await service.getFileBytes(manifestForBob!, 'media/clip.mp4');
      expect(gotMp4?.bytes.equals(mp4)).toBe(true);

      // Outsider carol cannot read
      expect(await service.getManifest({ handle: 'alice', rootSha256: putRes.manifest.root_sha256 }, { handle: 'carol' })).toBeNull();

      // Deleting removes manifest and orphaned blobs from TinyCloud
      expect(await service.remove({ handle: 'alice' }, putRes.manifest.root_sha256)).toBe(true);
      expect(await store.list('bundles/')).toEqual([]);
    });
  });
});
