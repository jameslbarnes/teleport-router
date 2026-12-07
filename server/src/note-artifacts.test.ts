import { describe, it, expect } from 'vitest';
import { createHash, randomBytes } from 'node:crypto';
import { Wallet } from 'ethers';
import {
  buildArtifactRecord, verifyArtifactRecord, parseArtifactRef, normalizeArtifactAudience,
  normalizeArtifactContentType, sliceArtifactContent, artifactFilename, createArtifactService,
  artifactUrl, sha256Text, sha256Bytes, artifactBytes, isPdfContentType, MAX_ARTIFACT_BYTES, MAX_PDF_BYTES,
  PDF_CONTENT_TYPE, ArtifactError,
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
    expect(() => normalizeArtifactContentType('image/png')).toThrow(/Unsupported content_type/);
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

/** Bytes that start like a PDF and, as in real PDFs, include bytes that are not UTF-8 text (NUL among them). */
function fakePdf(size: number, seed = 1): Buffer {
  const file = Buffer.alloc(size);
  for (let i = 0; i < size; i++) file[i] = (i * 31 + seed * 7) & 0xff;
  file.write('%PDF-1.7\n%âãÏÓ\n', 0, 'latin1');
  return file;
}
const sha256Of = (file: Buffer) => createHash('sha256').update(file).digest('hex');

describe('PDF artifacts', () => {
  const author = { handle: 'alice', pseudonym: 'Alice#1' };

  it('accepts a PDF sent as bytes: the SHA-256 and size are those of the exact file, kept as base64', () => {
    const file = fakePdf(5000);
    const rec = buildArtifactRecord({ bytes: file, title: 'Q3 Board\nReport', contentType: 'application/pdf', to: ['#Research-Lab'] }, author);
    expect(rec.contentType).toBe(PDF_CONTENT_TYPE);
    expect(rec.sha256).toBe(sha256Of(file));
    expect(rec.sha256).toBe(sha256Bytes(file));
    expect(rec.id).toBe(rec.sha256);
    expect(rec.bytes).toBe(5000);
    expect(rec.title).toBe('Q3 Board Report');
    expect(rec.content).toBe(file.toString('base64'));
    expect(artifactBytes(rec).equals(file)).toBe(true);
    expect(rec.to).toEqual(['#research-lab']);
    expect(buildArtifactRecord({ bytes: file, title: 'Mine', contentType: 'application/pdf' }, author).to).toEqual(['@alice']);

    // The type may be given as pdf, in any case, with parameters; it is stored as application/pdf.
    expect(normalizeArtifactContentType('application/pdf')).toBe(PDF_CONTENT_TYPE);
    expect(normalizeArtifactContentType('PDF')).toBe(PDF_CONTENT_TYPE);
    expect(isPdfContentType('Application/PDF; charset=binary')).toBe(true);
    expect(isPdfContentType('text/plain')).toBe(false);
    expect(isPdfContentType(undefined)).toBe(false);
    expect(buildArtifactRecord({ bytes: file, title: 'Same', contentType: 'pdf' }, author).sha256).toBe(rec.sha256);

    // A stored PDF reads back byte for byte, with a .pdf download name.
    const read = verifyArtifactRecord(JSON.parse(JSON.stringify(rec)), 'alice', rec.sha256);
    expect(read.contentType).toBe(PDF_CONTENT_TYPE);
    expect(read.bytes).toBe(5000);
    expect(artifactBytes(read).equals(file)).toBe(true);
    expect(artifactFilename('Q3 Board Report (final)', PDF_CONTENT_TYPE, rec.sha256)).toBe('q3-board-report-final.pdf');
    expect(artifactFilename('!!!', PDF_CONTENT_TYPE, rec.sha256)).toBe(`artifact-${rec.sha256.slice(0, 12)}.pdf`);
  });

  it('refuses files that are not PDFs, empty or over-limit files, and PDFs sent as text', () => {
    const pdf = (bytes: unknown, extra: Record<string, unknown> = {}) =>
      buildArtifactRecord({ bytes, title: 'Report', contentType: 'application/pdf', ...extra }, author);
    expect(() => pdf(Buffer.from('<html><script>alert(1)</script></html>'))).toThrow(/not a PDF/);
    expect(() => pdf(Buffer.from(' %PDF-1.7 with a space first'))).toThrow(/not a PDF/);
    expect(() => pdf(Buffer.from('%PDF'))).toThrow(/not a PDF/);
    expect(() => pdf(Buffer.alloc(0))).toThrow(/empty/);
    // Bytes only: a base64 string, or text content, is not the file itself.
    expect(() => pdf(fakePdf(100).toString('base64'))).toThrow(/file itself/);
    expect(() => pdf(undefined)).toThrow(/file itself/);
    expect(() => buildArtifactRecord({ content: '%PDF-1.7 as text', title: 'Report', contentType: 'application/pdf' }, author)).toThrow(/cannot be sent as text/);
    // Bytes with a text type, or with no type, are refused: only a PDF is sent as a file.
    expect(() => buildArtifactRecord({ bytes: fakePdf(100), title: 'Report', contentType: 'text/plain' }, author)).toThrow(/Only a PDF/);
    expect(() => buildArtifactRecord({ bytes: fakePdf(100), title: 'Report' }, author)).toThrow(/Only a PDF/);
    expect(() => pdf(fakePdf(100), { title: '   ' })).toThrow(/title/);
    expect(() => pdf(fakePdf(100), { to: ['https://hooks.example.com/x'] })).toThrow(/never emails/);

    // 10 MB exactly is accepted; one byte more is refused with 413.
    const atLimit = fakePdf(MAX_PDF_BYTES);
    expect(MAX_PDF_BYTES).toBe(10 * 1024 * 1024);
    expect(pdf(atLimit).bytes).toBe(MAX_PDF_BYTES);
    let over: unknown;
    try { pdf(fakePdf(MAX_PDF_BYTES + 1)); } catch (err) { over = err; }
    expect(over).toBeInstanceOf(ArtifactError);
    expect((over as ArtifactError).status).toBe(413);
    expect((over as ArtifactError).message).toMatch(/10 MB limit/);
  });

  it('detects a changed, disguised or mislabelled PDF on read', () => {
    const file = fakePdf(3000);
    const rec = buildArtifactRecord({ bytes: file, title: 'Report', contentType: 'application/pdf', to: ['#lab'] }, author);
    const changed = Buffer.from(file);
    changed[1000] ^= 1;
    expect(() => verifyArtifactRecord({ ...rec, content: changed.toString('base64') }, 'alice', rec.sha256)).toThrow(/SHA-256/);
    expect(() => verifyArtifactRecord({ ...rec, content: `${rec.content.slice(0, -4)}!!!!` }, 'alice', rec.sha256)).toThrow(/invalid/);
    expect(() => verifyArtifactRecord({ ...rec, content: '' }, 'alice', rec.sha256)).toThrow(/invalid/);
    // A record stored as a PDF must hold a PDF, even when its hash matches what it holds.
    const html = Buffer.from('<html><script>alert(1)</script></html>');
    expect(() => verifyArtifactRecord({ ...rec, id: sha256Of(html), sha256: sha256Of(html), content: html.toString('base64') }, 'alice', sha256Of(html)))
      .toThrow(/invalid/);
    // Relabelling a PDF record as text breaks its hash; a text record is never decoded as a PDF.
    expect(() => verifyArtifactRecord({ ...rec, contentType: 'text/plain' }, 'alice', rec.sha256)).toThrow(/SHA-256/);
    const text = buildArtifactRecord({ content: 'plain words', title: 'Notes' }, author);
    expect(() => verifyArtifactRecord({ ...text, contentType: 'pdf' }, 'alice', text.sha256)).toThrow(/invalid/);
    // Text artifacts read exactly as before.
    expect(verifyArtifactRecord(text, 'alice', text.sha256).content).toBe('plain words');
    expect(artifactBytes(text).toString('utf8')).toBe('plain words');
  });

  it('saving the same bytes as text and then as a PDF keeps one valid record', async () => {
    const base = new MemoryStorage();
    await base.createUser({ handle: 'alice', secretKeyHash: 'h-alice' });
    const artifacts = createArtifactService({ storage: base });
    // A PDF made only of text, so the same bytes are also valid text.
    const words = '%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n';
    const asText = await artifacts.put(author, { content: words, title: 'As text', contentType: 'text/plain' });
    const asPdf = await artifacts.put(author, { bytes: Buffer.from(words, 'latin1'), title: 'As PDF', contentType: 'application/pdf' });
    expect(asPdf.artifact.sha256).toBe(asText.artifact.sha256);
    expect(asPdf.created).toBe(false);
    const read = await artifacts.get({ handle: 'alice', sha256: asPdf.artifact.sha256 }, { handle: 'alice' });
    expect(read?.contentType).toBe(PDF_CONTENT_TYPE);
    expect(read?.title).toBe('As PDF');
    expect(read && artifactBytes(read).toString('latin1')).toBe(words);
    const back = await artifacts.put(author, { content: words, title: 'Text again', contentType: 'text/plain' });
    expect(back.created).toBe(false);
    const again = await artifacts.get({ handle: 'alice', sha256: asPdf.artifact.sha256 }, { handle: 'alice' });
    expect(again?.contentType).toBe('text/plain');
    expect(again?.content).toBe(words);
  });

  it('keeps a PDF encrypted in the author\'s TinyCloud space, byte-exact for allowed readers and closed to everyone else', async () => {
    const base = new MemoryStorage();
    const cloud = new MemoryGroupStore();
    const codec = recordCodec(randomBytes(32), randomBytes(32));
    const wallet1 = Wallet.createRandom();
    const wallet2 = Wallet.createRandom();
    const binding1: AuthorBinding = {
      ownerDid: `did:pkh:eip155:1:${wallet1.address}`, space: 'space-1', prefix: 'authors/alice/', delegation: 'del-1',
      pseudonym: 'Alice#1', linkedAt: Date.now(), ownerPublicKey: wallet1.signingKey.compressedPublicKey,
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

    const file = fakePdf(300_000, 3);
    await expect(artifacts.put(author, { bytes: file, title: 'Study', contentType: 'application/pdf', to: ['#open-town'] }))
      .rejects.toThrow(/open group/);
    const saved = await artifacts.put(author, { bytes: file, title: 'Q3 study', contentType: 'application/pdf', to: ['#research-lab'] });
    const sha = sha256Of(file);
    expect(saved.created).toBe(true);
    expect(saved.artifact.sha256).toBe(sha);
    expect(saved.url).toBe(`router://artifact/alice/${sha}`);
    const ref = { handle: 'alice', sha256: sha };

    // One record under artifacts/<sha256>, encrypted: neither the file nor its base64 is readable in storage.
    expect(cloud.keys().filter(k => k.startsWith('authors/alice/artifacts/'))).toEqual([`authors/alice/artifacts/${sha}`]);
    const rawStore = await resolveStore(binding1);
    const wire = (await rawStore.get(`artifacts/${sha}`))!;
    expect(wire).toBeTruthy();
    expect(wire).not.toContain('%PDF');
    expect(wire).not.toContain(file.toString('base64').slice(0, 40));
    await layer.ready();
    expect(layer.health().find(h => h.handle === 'alice')?.records).toBe(0);

    // The author and a member of the group get the exact bytes; nobody else gets anything.
    for (const reader of [{ handle: 'alice' }, { handle: 'bob' }, { room: { kind: 'group' as const, groupId: 'research-lab' } }]) {
      const got = await artifacts.get(ref, reader);
      expect(got && artifactBytes(got).equals(file)).toBe(true);
    }
    expect(await artifacts.get(ref, { handle: 'carol' })).toBeNull();
    expect(await artifacts.get(ref, {})).toBeNull();
    expect(await artifacts.get(ref, { room: { kind: 'public' } })).toBeNull();
    expect(await artifacts.get(ref, { room: { kind: 'group', groupId: 'open-town' } })).toBeNull();

    // The owner can decrypt it offline, without Router.
    const recoveredKey = recoverAuthorKey(wallet1.privateKey, (await rawStore.get('recovery-v1'))!, binding1);
    expect(Buffer.from(decryptOwnerRecord(recoveredKey, wire, binding1, 'artifacts', sha).content, 'base64').equals(file)).toBe(true);

    // Narrowing the audience keeps the bytes and shuts Bob out; leaving the group would too.
    await artifacts.setAccess(author, sha, []);
    expect(await artifacts.get(ref, { handle: 'bob' })).toBeNull();
    const mine = await artifacts.get(ref, { handle: 'alice' });
    expect(mine?.to).toEqual(['@alice']);
    expect(mine && artifactBytes(mine).equals(file)).toBe(true);

    // Moving the author's folder re-encrypts the record with the bytes intact.
    const binding2: AuthorBinding = {
      ownerDid: `did:pkh:eip155:1:${wallet2.address}`, space: 'space-2', prefix: 'authors/alice-v2/', delegation: 'del-2',
      pseudonym: 'Alice#1', linkedAt: Date.now(), ownerPublicKey: wallet2.signingKey.compressedPublicKey, minRecordVersion: 2,
    };
    const destStore = await resolveStore(binding2);
    const verifyMove = await moveAuthorFolder(rawStore, destStore, { ...binding1, minRecordVersion: 2 }, binding2, codec, () => true, () => {});
    await verifyMove();
    const moved = codec.decode((await destStore.get(`artifacts/${sha}`))!, binding2, 'artifacts', sha, 2);
    expect(Buffer.from(moved.content, 'base64').equals(file)).toBe(true);

    expect(await artifacts.remove(author, sha)).toBe(true);
    expect(await artifacts.get(ref, { handle: 'alice' })).toBeNull();
  });
});
