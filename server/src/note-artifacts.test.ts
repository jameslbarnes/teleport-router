import { describe, it, expect } from 'vitest';
import { randomBytes } from 'node:crypto';
import { Wallet } from 'ethers';
import {
  buildArtifactRecord, verifyArtifactRecord, parseArtifactRef, normalizeArtifactAudience,
  normalizeArtifactContentType, sliceArtifactContent, artifactFilename, createArtifactService,
  artifactUrl, sha256Text, MAX_ARTIFACT_BYTES, ArtifactError,
} from './note-artifacts.js';
import { normalizeSourceUrl } from './note-sources.js';
import { MemoryStorage } from './storage.js';
import { MemoryGroupStore } from './group-store.js';
import { authorStorage, type AuthorBinding } from './author-store.js';
import { recordCodec, recoverAuthorKey, decryptOwnerRecord } from './author-records.js';
import { moveAuthorFolder } from './author-move.js';

describe('note-artifacts pure helpers and validation', () => {
  it('validates content, content types, private audiences, and content-addressed sha256', () => {
    const md = '# 20-Page Research Report\n\nFindings and tables.';
    const rec = buildArtifactRecord(
      { content: md, title: 'University AI\nPolicy Report', contentType: 'md', to: ['#Research-Lab', '@Bob'] },
      { handle: 'alice', pseudonym: 'Alice#1' },
    );
    expect(rec.sha256).toBe(sha256Text(md));
    expect(rec.id).toBe(rec.sha256);
    expect(rec.title).toBe('University AI Policy Report');
    expect(rec.contentType).toBe('text/markdown');
    expect(rec.to).toEqual(['#research-lab', '@bob']);

    // Default audience is strictly private to the author
    expect(normalizeArtifactAudience(undefined, 'Alice')).toEqual(['@alice']);
    expect(normalizeArtifactAudience([], 'Alice')).toEqual(['@alice']);

    // Canonical URL integrates with note-sources.ts
    const url = artifactUrl('alice', rec.sha256);
    expect(url).toBe(`router://artifact/alice/${rec.sha256}`);
    expect(normalizeSourceUrl(url)).toEqual({ url, inferredKind: 'artifact' });
    expect(parseArtifactRef({ url })).toEqual({ handle: 'alice', sha256: rec.sha256 });
  });

  it('rejects oversized, NUL-byte, unsupported binary, and non-private audiences', () => {
    const author = { handle: 'alice', pseudonym: 'Alice#1' };
    expect(() => buildArtifactRecord({ content: '', title: 'Empty' }, author)).toThrow(ArtifactError);
    expect(() => buildArtifactRecord({ content: 'abc\u0000def', title: 'Binary' }, author)).toThrow(/NUL/);
    expect(() => buildArtifactRecord({ content: 'x'.repeat(MAX_ARTIFACT_BYTES + 1), title: 'Huge' }, author)).toThrow(/2 MB/);
    expect(() => buildArtifactRecord({ content: 'ok', title: '   ' }, author)).toThrow(/title/);
    expect(() => normalizeArtifactContentType('application/pdf')).toThrow(/Unsupported content_type/);
    expect(() => normalizeArtifactContentType('text/html')).toThrow(/Unsupported content_type/);
    expect(() => normalizeArtifactAudience(['alice@example.com'], 'alice')).toThrow(/never emails/);
    expect(() => normalizeArtifactAudience(['https://hooks.example.com/x'], 'alice')).toThrow(/never emails/);
    expect(() => normalizeArtifactAudience(['#BAD_GROUP'], 'alice')).toThrow(/Invalid group/);
  });

  it('detects tampering on read and slices long reports cleanly', () => {
    const rec = buildArtifactRecord({ content: 'alpha beta gamma', title: 'Report', to: ['#lab'] }, { handle: 'alice', pseudonym: 'Alice#1' });
    expect(verifyArtifactRecord(rec, 'alice', rec.sha256).content).toBe('alpha beta gamma');
    expect(() => verifyArtifactRecord({ ...rec, content: 'tampered' }, 'alice', rec.sha256)).toThrow(/SHA-256/);
    expect(() => verifyArtifactRecord({ ...rec, handle: 'mallory' }, 'alice', rec.sha256)).toThrow(/mismatch/);
    expect(() => verifyArtifactRecord({ ...rec, to: [] }, 'alice', rec.sha256)).toThrow(/no private audience/);

    const long = 'A'.repeat(250);
    const c1 = sliceArtifactContent(long, 0, 100);
    expect(c1).toEqual({ chunk: 'A'.repeat(100), offset: 0, nextOffset: 100, totalChars: 250, truncated: true });
    const c2 = sliceArtifactContent(long, 200, 100);
    expect(c2).toEqual({ chunk: 'A'.repeat(50), offset: 200, nextOffset: null, totalChars: 250, truncated: false });

    expect(artifactFilename('University AI Audit (2026)!', 'text/csv', rec.sha256)).toBe('university-ai-audit-2026.csv');
    expect(artifactFilename('!!!', 'application/json', rec.sha256)).toBe(`artifact-${rec.sha256.slice(0, 12)}.json`);
  });
});

describe('encrypted TinyCloud author-space artifacts', () => {
  it('encrypts artifacts in the author TinyCloud space, keeps them out of RAM, enforces live group access, supports owner recovery and folder move', async () => {
    const base = new MemoryStorage();
    const cloud = new MemoryGroupStore();
    const codec = recordCodec(randomBytes(32), randomBytes(32));
    const wallet1 = Wallet.createRandom();
    const wallet2 = Wallet.createRandom();

    const binding1: AuthorBinding = {
      ownerDid: `did:pkh:eip155:1:${wallet1.address}`,
      space: 'space-1',
      prefix: 'authors/alice/',
      delegation: 'del-1',
      pseudonym: 'Alice#1',
      linkedAt: Date.now(),
      ownerPublicKey: wallet1.signingKey.compressedPublicKey,
    };

    const alice = await base.createUser({ handle: 'alice', secretKeyHash: 'h-alice' });
    await base.createUser({ handle: 'bob', secretKeyHash: 'h-bob' });
    await base.createUser({ handle: 'carol', secretKeyHash: 'h-carol' });
    await base.createChannel({
      id: 'research-lab', name: 'Research Lab', visibility: 'private', joinRule: 'invite',
      createdBy: 'alice', createdAt: Date.now(), skills: [],
      subscribers: [{ handle: 'alice', role: 'admin', joinedAt: Date.now() }, { handle: 'bob', role: 'member', joinedAt: Date.now() }],
    });
    await base.createChannel({
      id: 'open-town', name: 'Open Town', visibility: 'public', joinRule: 'open',
      createdBy: 'alice', createdAt: Date.now(), skills: [],
      subscribers: [{ handle: 'alice', role: 'admin', joinedAt: Date.now() }, { handle: 'carol', role: 'member', joinedAt: Date.now() }],
    });

    const resolveStore = async (b: AuthorBinding) => cloud.resolver()({ id: b.space, store: { kind: 'tinycloud', prefix: b.prefix } } as any);
    const layer = authorStorage(base, resolveStore, codec);
    await layer.link(alice, binding1);

    const artifacts = createArtifactService({
      storage: layer.storage,
      authorStoreFor: b => layer.assetStore(b),
      authorCodec: codec,
      requireAuthorTinyCloud: true,
    });

    const reportText = '# Confidential 20-Page Study\n\nSensitive group synthesis text.';
    // Open group is refused
    await expect(artifacts.put({ handle: 'alice', pseudonym: 'Alice#1' }, {
      content: reportText, title: 'Study', to: ['#open-town'],
    })).rejects.toThrow(/open group/);

    // Upload private to author first
    const saved = await artifacts.put({ handle: 'alice', pseudonym: 'Alice#1' }, {
      content: reportText, title: '20-Page Study', contentType: 'text/markdown',
    });
    expect(saved.created).toBe(true);
    expect(saved.artifact.to).toEqual(['@alice']);

    // Stored encrypted under artifacts/<sha256> and NOT loaded into AuthorStorage feed RAM
    const rawKeys = cloud.keys();
    const artKey = `authors/alice/artifacts/${saved.artifact.sha256}`;
    expect(rawKeys).toContain(artKey);
    const rawStore = await resolveStore(binding1);
    const wire = await rawStore.get(`artifacts/${saved.artifact.sha256}`);
    expect(wire).toBeTruthy();
    expect(wire!).not.toContain('Confidential 20-Page Study');
    await layer.ready();
    expect(layer.health().find(h => h.handle === 'alice')?.records).toBe(0);

    // Owner offline recovery can decrypt the artifact without Router
    const recoveryEnvelope = (await rawStore.get('recovery-v1'))!;
    const recoveredKey = recoverAuthorKey(wallet1.privateKey, recoveryEnvelope, binding1);
    const recoveredArtifact = decryptOwnerRecord(recoveredKey, wire!, binding1, 'artifacts', saved.artifact.sha256);
    expect(recoveredArtifact.content).toBe(reportText);

    // Before granting group access: author can read, group member Bob cannot
    expect((await artifacts.get({ handle: 'alice', sha256: saved.artifact.sha256 }, { handle: 'alice' }))?.content).toBe(reportText);
    expect(await artifacts.get({ handle: 'alice', sha256: saved.artifact.sha256 }, { handle: 'bob' })).toBeNull();

    // Author grants #research-lab access
    await artifacts.setAccess({ handle: 'alice', pseudonym: 'Alice#1' }, saved.artifact.sha256, ['#research-lab']);
    expect((await artifacts.get({ handle: 'alice', sha256: saved.artifact.sha256 }, { handle: 'bob' }))?.content).toBe(reportText);
    expect(await artifacts.get({ handle: 'alice', sha256: saved.artifact.sha256 }, { handle: 'carol' })).toBeNull();
    // Room-scoped checks: #research-lab room can read; #other room and public room cannot
    expect((await artifacts.get({ handle: 'alice', sha256: saved.artifact.sha256 }, { room: { kind: 'group', groupId: 'research-lab' } }))?.content).toBe(reportText);
    expect(await artifacts.get({ handle: 'alice', sha256: saved.artifact.sha256 }, { room: { kind: 'group', groupId: 'other' } })).toBeNull();
    expect(await artifacts.get({ handle: 'alice', sha256: saved.artifact.sha256 }, { room: { kind: 'public' } })).toBeNull();

    // Removing Bob from #research-lab cuts off access immediately
    await layer.storage.removeSubscriber('research-lab', 'bob');
    expect(await artifacts.get({ handle: 'alice', sha256: saved.artifact.sha256 }, { handle: 'bob' })).toBeNull();

    // Moving the author's folder migrates and re-encrypts artifacts/<sha256> cleanly
    const binding2: AuthorBinding = {
      ownerDid: `did:pkh:eip155:1:${wallet2.address}`,
      space: 'space-2',
      prefix: 'authors/alice-v2/',
      delegation: 'del-2',
      pseudonym: 'Alice#1',
      linkedAt: Date.now(),
      ownerPublicKey: wallet2.signingKey.compressedPublicKey,
      minRecordVersion: 2,
    };
    const destStore = await resolveStore(binding2);
    const verifyMove = await moveAuthorFolder(
      rawStore, destStore, { ...binding1, minRecordVersion: 2 }, binding2, codec, () => true, () => {},
    );
    await verifyMove();
    const movedWire = await destStore.get(`artifacts/${saved.artifact.sha256}`);
    expect(movedWire).toBeTruthy();
    const movedDecoded = codec.decode(movedWire!, binding2, 'artifacts', saved.artifact.sha256, 2);
    expect(movedDecoded.content).toBe(reportText);

    // Revoking the TinyCloud grant cuts off artifact reads immediately
    cloud.revoke();
    await expect(artifacts.get({ handle: 'alice', sha256: saved.artifact.sha256 }, { handle: 'alice' })).rejects.toThrow();
    cloud.restore();
    expect(await artifacts.remove({ handle: 'alice' }, saved.artifact.sha256)).toBe(true);
    expect(await artifacts.get({ handle: 'alice', sha256: saved.artifact.sha256 }, { handle: 'alice' })).toBeNull();
  });
});
