import { describe, it, expect, vi } from 'vitest';
import { authorStorage, recordCodec, LinkTimeoutError, type AuthorBinding, type LinkStep } from './author-store.js';
import { MemoryStorage, StagedStorage, type JournalEntry, type User } from './storage.js';
import { GroupStoreRevokedError, type GroupStore } from './group-store.js';
import {testWallet,versionedMemoryStore,legacyRecord} from './author-test-fixtures.js';
import {RECOVERY_KEY,recoverAuthorKey,decryptOwnerRecord} from './author-records.js';

const codec = recordCodec(Buffer.alloc(32, 7),Buffer.alloc(32, 8));
const post = (handle: string, content = `research ${handle}`): Omit<JournalEntry,'id'> => ({
  handle, pseudonym: `${handle}#123`, content, timestamp: 1000, client: 'code', to: ['#lab','@reader'], inReplyTo: 'parent',
});
const binding = (handle: string): AuthorBinding => ({ownerDid:`did:pkh:eip155:1:${testWallet(handle).address}`,space:`space:${handle}`,
  ownerPublicKey:testWallet(handle).signingKey.publicKey,prefix:'router/',delegation:`grant:${handle}`,pseudonym:`${handle}#123`,linkedAt:1000});

async function fixture() {
  const base = new MemoryStorage();
  const data = new Map<string,Map<string,string>>();
  const revoked = new Set<string>();
  const users: User[]=[];
  for(const handle of ['alice','bob','carol']) {
    users.push(await base.createUser({handle,secretKeyHash:handle,legacyPseudonym:`${handle}#123`}));
    data.set(`space:${handle}`,new Map());
  }
  const resolve = async (b:AuthorBinding): Promise<GroupStore> => {
    const check=()=>{if(revoked.has(b.space))throw new Error('delegation revoked');};
    const map=data.get(b.space)!;
    return versionedMemoryStore(map,check);
  };
  let clock=1000;
  const layer=authorStorage(base,resolve,codec,{leaseMs:60,now:()=>clock});
  return {base,data,revoked,users,resolve,layer,advance:()=>{clock+=61;}};
}

describe('Each author owns their published records',()=>{
  it('refuses to confirm deletion until a withheld note can be read again', async () => {
    const { base, layer } = await fixture();
    const note = await layer.storage.addEntry({ ...post('alice'), handle: undefined });
    vi.spyOn(base, 'getEntry').mockRejectedValueOnce(new Error('read interrupted'));
    await expect(layer.storage.migrateEntriesToHandle('alice#123', 'alice')).rejects.toThrow('read interrupted');
    await expect(layer.storage.deleteEntry(note.id)).rejects.toThrow('Retry the deletion');
    expect((await base.getEntry(note.id))?.handle).toBe('alice');

    expect(await layer.storage.migrateEntriesToHandle('alice#123', 'alice')).toBe(0);
    await layer.storage.deleteEntry(note.id);
    expect(await base.getEntry(note.id)).toBeNull();
  });

  it('finishes saving a legacy post before moving its ownership in storage and the index', async () => {
    const { base, layer } = await fixture();
    const add = base.addEntry.bind(base);
    let started!: () => void, release!: () => void;
    const saving = new Promise<void>(resolve => { started = resolve; });
    const resume = new Promise<void>(resolve => { release = resolve; });
    vi.spyOn(base, 'addEntry').mockImplementationOnce(async note => {
      const saved = await add(note);
      started();
      await resume;
      return saved;
    });
    const writing = layer.storage.addEntry({ ...post('alice'), handle: undefined });
    await saving;
    const moving = layer.storage.migrateEntriesToHandle('alice#123', 'alice');
    try { await layer.storage.addEntry(post('bob')); } finally { release(); }
    const saved = await writing;
    expect(await moving).toBe(1);
    expect((await base.getEntry(saved.id))?.handle).toBe('alice');
    expect((await layer.storage.getEntry(saved.id))?.handle).toBe('alice');
  });

  it('serves unlinked records while locked and keeps legacy copies of linked records out of every read', async () => {
    const f = await fixture();
    const linked = await f.base.addEntry(post('alice', 'research from linked storage'));
    await f.layer.link(f.users[0], binding('alice'));
    const visible = await f.base.addEntry(post('bob', 'available research'));
    // A copied note might still exist under the handle or only the earlier pseudonym.
    await f.base.addEntry({ ...linked, content: 'stale research copy' });
    await f.base.addEntry({ ...post('alice', 'research from old pseudonym'), handle: undefined });
    const locked = authorStorage(f.base, null, null);
    expect((await locked.storage.getEntries()).map(e => e.id)).toEqual([visible.id]);
    expect((await locked.storage.searchEntries('research')).map(e => e.id)).toEqual([visible.id]);
    expect(await locked.storage.getEntry(linked.id)).toBeNull();
    expect(await locked.status('alice')).toMatchObject({ linked: true, available: false });
    await expect(locked.storage.addEntry(post('alice'))).rejects.toThrow('unavailable');
    await expect(locked.storage.addEntry(post('bob'))).rejects.toThrow('unavailable');
    await expect(locked.storage.deleteEntry(visible.id)).rejects.toThrow('unavailable');
    await expect(locked.assetStore(binding('alice'))).rejects.toThrow('unavailable');
    expect(await f.base.getEntry(visible.id)).toEqual(visible);
    expect((await f.layer.storage.getEntry(linked.id))?.content).toBe(linked.content);
  });

  it('copies and verifies legacy records before switching, preserves IDs, and resumes after an empty index restart',async()=>{
    const f=await fixture();
    const original=await f.base.addEntry(post('alice'));
    const conversation=await f.base.addConversation({pseudonym:'alice#123',content:'imported research',title:'A conversation',
      sourceUrl:'https://example.test/chat',platform:'claude',summary:'summary',timestamp:999,keywords:['research']});
    expect(await f.layer.link(f.users[0],binding('alice'))).toEqual({copied:2,encrypted:2,legacyCleanupPending:0});
    expect(await f.base.getEntry(original.id)).toBeNull();
    expect(await f.base.getConversation(conversation.id)).toBeNull();
    const fresh=authorStorage(f.base,f.resolve,codec);
    expect(await fresh.storage.getEntry(original.id)).toEqual(original);
    expect(await fresh.storage.getConversation(conversation.id)).toEqual(conversation);
    expect((await fresh.storage.addEntry({...post('alice'),id:'waiting-id'} as JournalEntry)).id).toBe('waiting-id');
    expect(await f.base.getEntry('waiting-id')).toBeNull();
  });

  it('moves a linked account only after both owners approve, with recoverable notes and the existing private trace', async () => {
    const f = await fixture(), before = binding('alice');
    const after = { ...binding('bob'), space:'new-owner-space', pseudonym:before.pseudonym };
    f.data.set(after.space, new Map());
    await f.layer.link(f.users[0], before);
    const entry = await f.layer.storage.addEntry(post('alice'));
    const source = await f.resolve(before), target = await f.resolve(after);
    const { sealPart, openPart } = await import('./trace-envelope.js');
    // @ts-expect-error Browser WebCrypto is the production implementation the owner uses.
    const { rewrapTraceKey } = await import('../../browser/src/trace-keys.mjs');
    const context = {ownerDid:before.ownerDid, entryId:entry.id}, old = testWallet('alice'), next = testWallet('bob');
    const part = sealPart(Buffer.from('synthetic private trace'), context, 'full', {owner:old.signingKey.compressedPublicKey});
    const record = {v:1, ...context, full:{...part.meta,chunks:1}};
    await source.put('traces/'+entry.id+'/meta',JSON.stringify(record));
    await source.put('traces/'+entry.id+'/full-000',part.ciphertext.toString('base64'));
    await source.put('insights/consent','a synthetic historical policy');
    const options = {migrateFrom:before.ownerDid};
    await expect(f.layer.link(f.users[0],after)).rejects.toThrow('explicit migration');
    await expect(f.layer.link(f.users[0],after,undefined,options)).rejects.toThrow('Prepare');
    expect((await f.layer.status('alice')).ownerDid).toBe(before.ownerDid);
    const wrap = await rewrapTraceKey(part.meta,before.ownerDid,entry.id,old.privateKey,next.signingKey.compressedPublicKey,'full','owner',next.privateKey);
    await target.put('owner-move/'+old.address.toLowerCase()+'/'+entry.id, JSON.stringify({
      source:before.ownerDid,target:next.signingKey.compressedPublicKey,hashes:{full:part.meta.sha256},wraps:{full:wrap}}));
    await f.layer.link(f.users[0],after,undefined,options);
    expect((await f.layer.status('alice')).ownerDid).toBe(after.ownerDid);
    expect((await f.layer.storage.getEntry(entry.id))?.content).toBe(entry.content);
    const copied = JSON.parse((await target.get('traces/'+entry.id+'/meta'))!);
    expect(copied.ownerDid).toBe(after.ownerDid); expect(copied.sealedOwnerDid).toBe(before.ownerDid);
    expect(openPart(copied.full,part.ciphertext,context,'full','owner',next.privateKey).toString()).toBe('synthetic private trace');
    expect(await target.get('insights/consent')).toBeNull();
    expect(await target.get('previous-owners/'+old.address.toLowerCase()+'/insights/consent')).toContain('historical');
    expect(await source.get('posts/'+entry.id)).toBeTruthy();
    await expect((await f.layer.assetStore(before)).put('traces/late/meta','late')).rejects.toThrow('ownership changed');
  });

  it('keeps a skill note’s fields through encryption and a fresh load, and out of the older database',async()=>{
    const f=await fixture();
    await f.layer.link(f.users[0],binding('alice'));
    const skill={name:'tracing-latency',whenToUse:'A live pipeline got slower.',evidence:'26 cases over 7 days',origin:'own-sessions' as const,supersedes:'earlier-note'};
    const saved=await f.layer.storage.addEntry({...post('alice','STEP ONE: time each stage.'),skill});
    expect(saved.skill).toEqual(skill);
    expect(await f.base.getEntry(saved.id)).toBeNull();
    expect([...f.data.get('space:alice')!.values()].join('')).not.toContain('tracing-latency');
    const fresh=authorStorage(f.base,f.resolve,codec);
    expect((await fresh.storage.getEntry(saved.id))?.skill).toEqual(skill);
    expect((await fresh.storage.getChannelEntries('lab',10)).find(e=>e.id===saved.id)?.skill).toEqual(skill);
  });

  it('revokes one of three authors across every read surface, leaving the other two and the owner copy intact',async()=>{
    const f=await fixture();
    const records=[];
    for(const user of f.users) {
      await f.layer.link(user,binding(user.handle));
      records.push(await f.layer.storage.addEntry(post(user.handle)));
    }
    const storage=f.layer.storage as any;
    const convo=await storage.addConversation({pseudonym:'bob#123',content:'research import',title:'B',sourceUrl:'https://example.test/b',
      platform:'claude',summary:'B',timestamp:1000,keywords:['research']});
    await storage.addSummary({pseudonym:'bob#123',content:'research summary',timestamp:1000,entryIds:[records[1].id],startTime:0,endTime:1001});
    await storage.addDailySummary({date:'1970-01-01',content:'combined',timestamp:1000,entryCount:3,pseudonyms:f.users.map(u=>`${u.handle}#123`)});
    f.revoked.add('space:bob'); f.advance();
    const expected=[records[0].id,records[2].id].sort();
    for(const values of await Promise.all([
      storage.getEntries(),storage.searchEntries('research'),storage.getChannelEntries('lab'),storage.getEntriesSince(0),
      storage.getEntriesAddressedTo('reader'),storage.getRepliesTo('parent'),storage.getEntriesForDate('1970-01-01'),
    ])) expect(values.map((e:JournalEntry)=>e.id).sort()).toEqual(expected);
    expect(await storage.getEntry(records[1].id)).toBeNull();
    expect(await storage.getEntriesByHandle('bob')).toEqual([]);
    expect(await storage.getEntriesByPseudonym('bob#123')).toEqual([]);
    expect(await storage.getEntriesInRange('bob#123',0,2000)).toEqual([]);
    expect(await storage.getConversations()).toEqual([]);
    expect(await storage.getConversation(convo.id)).toBeNull();
    expect(await storage.searchConversations('research')).toEqual([]);
    expect(await storage.getSummaries()).toEqual([]);
    expect(await storage.getLastSummaryForPseudonym('bob#123')).toBeNull();
    expect(await storage.getDailySummaries()).toEqual([]);
    expect(await storage.getEntryCount()).toBe(2);
    expect(f.data.get('space:bob')!.has(`posts/${records[1].id}`)).toBe(true);
    expect(await storage.addEntry(post('alice','still writing'))).toBeTruthy();
    await expect(storage.addEntry(post('bob','cannot publish'))).rejects.toThrow();
    // A stale database copy must never restore a revoked author, including after restart.
    await f.base.addEntry(post('bob','stale database copy'));
    const fresh=authorStorage(f.base,f.resolve,codec);
    expect(await fresh.storage.getEntriesByHandle('bob')).toEqual([]);
    f.revoked.delete('space:bob');
    expect(await fresh.refresh('bob')).toBe(true);
    expect((await fresh.storage.getEntriesByHandle('bob')).map(e=>e.content)).toEqual(['research bob']);
  });

  it('keeps legacy storage authoritative when copying or readback fails, then permits a safe retry',async()=>{
    const f=await fixture();
    const original=await f.base.addEntry(post('alice'));
    const broken=authorStorage(f.base,async b=>({...await f.resolve(b),get:async()=>null}),codec);
    await expect(broken.link(f.users[0],binding('alice'))).rejects.toThrow('readback');
    expect((await f.base.getUser('alice'))?.tinycloud).toBeUndefined();
    expect(await f.base.getEntry(original.id)).toEqual(original);
    await f.layer.link(f.users[0],binding('alice'));
    expect(await f.layer.storage.getEntry(original.id)).toEqual(original);
  });

  it('rejects modified records and forged authors on a fresh load',async()=>{
    const f=await fixture(); await f.layer.link(f.users[0],binding('alice'));
    const e=await f.layer.storage.addEntry(post('alice'));
    const map=f.data.get('space:alice')!;
    const wire=JSON.parse(map.get(`posts/${e.id}`)!); wire.ciphertext=wire.ciphertext.slice(0,-2)+'aa';
    map.set(`posts/${e.id}`,JSON.stringify(wire));
    const fresh=authorStorage(f.base,f.resolve,codec);
    expect(await fresh.storage.getEntry(e.id)).toBeNull();
    expect(await fresh.status('alice')).toMatchObject({linked:true,available:false});
  });

  it('keeps summaries of private records out of public summary views',async()=>{
    const f=await fixture();await f.layer.link(f.users[0],binding('alice'));
    const hidden=await f.layer.storage.addEntry(post('alice','private'));
    const visible=await f.layer.storage.addEntry({...post('alice','public'),to:[]});
    const s=f.layer.storage as any;
    for(const e of [hidden,visible])await s.addSummary({pseudonym:'alice#123',content:e.content,timestamp:1000,entryIds:[e.id],startTime:0,endTime:1000});
    expect((await s.getSummaries()).map((v:any)=>v.content)).toEqual(['public']);
    expect(f.data.get('space:alice')!.size).toBe(5); // four records plus owner recovery
  });

  it('does not silently switch an existing identity to a different empty space',async()=>{
    const f=await fixture();await f.layer.link(f.users[0],binding('alice'));
    await expect(f.layer.link(f.users[0],{...binding('alice'),space:'another-space'})).rejects.toThrow('explicit migration');
    expect(await f.layer.status('alice')).toMatchObject({space:'space:alice',available:true});
  });

  it('retries incomplete cleanup without losing the verified destination',async()=>{
    const f=await fixture(); const e=await f.base.addEntry(post('alice'));
    const remove=vi.spyOn(f.base,'deleteEntry').mockRejectedValueOnce(new Error('unavailable'));
    expect(await f.layer.link(f.users[0],binding('alice'))).toMatchObject({legacyCleanupPending:1});
    expect(await f.layer.storage.getEntry(e.id)).toEqual(e);
    const fresh=authorStorage(f.base,f.resolve,codec);
    expect(await fresh.link((await f.base.getUser('alice'))!,binding('alice'))).toMatchObject({legacyCleanupPending:0});
    expect(await f.base.getEntry(e.id)).toBeNull(); remove.mockRestore();
  });

  it('serializes migration with new writes to the same author',async()=>{
    const f=await fixture(); await f.base.addEntry(post('alice','before'));
    const linking=f.layer.link(f.users[0],binding('alice'));
    const saving=f.layer.storage.addEntry(post('alice','during'));
    await linking; const saved=await saving;
    expect(await f.base.getEntriesByHandle('alice')).toEqual([]);
    expect((await f.layer.storage.getEntriesByHandle('alice')).map(e=>e.content).sort()).toEqual(['before','during']);
    expect(f.data.get('space:alice')!.has(`posts/${saved.id}`)).toBe(true);
  });
});

describe('Linking while other people link and read',()=>{
  it('links different accounts side by side',async()=>{
    const f=await fixture();
    let release!:()=>void; const gate=new Promise<void>(r=>{release=r;});
    // Alice's storage answers only when released, so her link is still running while Bob's runs.
    const layer=authorStorage(f.base,async b=>{const s=await f.resolve(b);
      return b.space==='space:alice'?{...s,list:async(p:string)=>{await gate;return s.list(p);}}:s;},codec);
    const alice=layer.link(f.users[0],binding('alice'));
    expect(await layer.link(f.users[1],binding('bob'))).toMatchObject({legacyCleanupPending:0});
    release(); await alice;
    expect(await layer.status('alice')).toMatchObject({linked:true,available:true});
  });

  it('never links one storage identity to two accounts, even when both ask at once',async()=>{
    const f=await fixture(); const shared=binding('alice');
    const results=await Promise.allSettled([
      f.layer.link(f.users[0],shared),
      f.layer.link(f.users[2],{...shared,space:'space:carol',delegation:'grant:carol',pseudonym:'carol#123'}),
    ]);
    expect(results.map(r=>r.status).sort()).toEqual(['fulfilled','rejected']);
    expect(String((results.find(r=>r.status==='rejected') as PromiseRejectedResult).reason)).toContain('already linked to another Router account');
    expect((await f.base.getAllUsers()).filter(u=>u.tinycloud?.ownerDid===shared.ownerDid)).toHaveLength(1);
  });

  it("finds an account's own records without reading everyone's",async()=>{
    const f=await fixture();
    const mine=await f.base.addEntry(post('alice'));
    const imported=await f.base.addConversation({pseudonym:'alice#123',content:'imported research',title:'A conversation',
      sourceUrl:'https://example.test/chat',platform:'claude',summary:'summary',timestamp:999,keywords:['research']});
    const theirs=await f.base.addEntry(post('bob'));
    await f.layer.ready();
    const reads=[vi.spyOn(f.base,'getEntries'),vi.spyOn(f.base,'getConversations'),vi.spyOn(f.base,'getSummaries')];
    expect(await f.layer.link(f.users[0],binding('alice'))).toMatchObject({copied:2,legacyCleanupPending:0});
    for(const read of reads)expect(read).not.toHaveBeenCalled();
    expect(await f.base.getEntry(mine.id)).toBeNull();
    expect(await f.base.getConversation(imported.id)).toBeNull();
    expect(await f.base.getEntry(theirs.id)).toEqual(theirs);
  });

  it('gives up on a storage call that never answers, and leaves the account free to retry',async()=>{
    const f=await fixture(); const e=await f.base.addEntry(post('alice'));
    let hang=true;
    const layer=authorStorage(f.base,async b=>{const s=await f.resolve(b);
      return {...s,list:(p:string)=>hang?new Promise<string[]>(()=>{}):s.list(p)};},codec);
    await expect(layer.link(f.users[0],binding('alice'),undefined,{callTimeoutMs:20})).rejects.toThrow(LinkTimeoutError);
    expect((await f.base.getUser('alice'))?.tinycloud).toBeUndefined();
    expect(await f.base.getEntry(e.id)).toEqual(e);
    hang=false;
    expect(await layer.link(f.users[0],binding('alice'))).toMatchObject({copied:1,legacyCleanupPending:0});
    expect(await layer.storage.getEntry(e.id)).toEqual(e);
  });

  it('does not start once its deadline has passed',async()=>{
    const f=await fixture(); const e=await f.base.addEntry(post('alice'));
    await expect(f.layer.link(f.users[0],binding('alice'),undefined,{deadline:0})).rejects.toThrow(LinkTimeoutError);
    expect((await f.base.getUser('alice'))?.tinycloud).toBeUndefined();
    expect(f.data.get('space:alice')!.size).toBe(0);
    expect(await f.base.getEntry(e.id)).toEqual(e);
  });

  it('reports each step as it goes',async()=>{
    const f=await fixture(); await f.base.addEntry(post('alice'));
    const steps:LinkStep[]=[];
    await f.layer.link(f.users[0],binding('alice'),undefined,{onStep:s=>steps.push(s)});
    expect(steps).toEqual(['waiting','checking','encrypting','finding','copying','reading','saving','cleaning']);
  });

  it("answers everyone's reads while one account re-links, and stops serving that account when its lease runs out",async()=>{
    const f=await fixture(); let clock=1000; let held=false;
    let release!:()=>void; const gate=new Promise<void>(r=>{release=r;});
    const layer=authorStorage(f.base,async b=>{const s=await f.resolve(b);
      return {...s,list:async(p:string)=>{if(held)await gate;return s.list(p);}};},codec,{leaseMs:60,now:()=>clock});
    await layer.link(f.users[0],binding('alice'));
    const mine=await layer.storage.addEntry(post('alice'));
    const theirs=await layer.storage.addEntry(post('bob'));
    held=true;
    const relink=layer.link(f.users[0],binding('alice'));
    clock+=61; // Alice's read lease runs out while her re-link waits on storage
    const during=(await layer.storage.getEntries()).map(e=>e.id);
    expect(during).toContain(theirs.id);
    expect(during).not.toContain(mine.id);
    release(); await relink;
    expect((await layer.storage.getEntries()).map(e=>e.id)).toContain(mine.id);
    expect(await layer.status('alice')).toMatchObject({linked:true,available:true});
  });

  it('reloads all of an account after a write that overlapped hiding it for a re-link that then failed',async()=>{
    const f=await fixture(); let clock=1000; let slowWrites=false; let failLists=false;
    let entered!:()=>void; const inWrite=new Promise<void>(r=>{entered=r;});
    let release!:()=>void; const gate=new Promise<void>(r=>{release=r;});
    const layer=authorStorage(f.base,async b=>{const s=await f.resolve(b);
      return {...s,
        put:async(...args:Parameters<GroupStore['put']>)=>{if(slowWrites){entered();await gate;}return s.put(...args);},
        list:async(p:string)=>{if(failLists)throw new Error('storage unavailable');return s.list(p);}};},codec,{leaseMs:60,now:()=>clock});
    await layer.link(f.users[0],binding('alice'));
    const first=await layer.storage.addEntry(post('alice','first'));
    slowWrites=true;
    const writing=layer.storage.addEntry(post('alice','second')); // holds Alice's account while its write waits
    await inWrite;
    failLists=true;
    const relink=layer.link(f.users[0],binding('alice')).catch((err:unknown)=>err); // queues behind the write, then fails
    clock+=61; // her lease runs out while the re-link waits: reads stop serving her records
    expect((await layer.storage.getEntries()).map(e=>e.id)).not.toContain(first.id);
    release(); const second=await writing;
    expect(await relink).toBeInstanceOf(Error);
    failLists=false;
    const ids=(await layer.storage.getEntries()).map(e=>e.id);
    expect(ids).toEqual(expect.arrayContaining([first.id,second.id]));
  });

  it('lets a slow write finish rather than give up on it',async()=>{
    const f=await fixture(); const e=await f.base.addEntry(post('alice'));
    const layer=authorStorage(f.base,async b=>{const s=await f.resolve(b);
      return {...s,put:async(...args:Parameters<GroupStore['put']>)=>{await new Promise(r=>setTimeout(r,60));return s.put(...args);}};},codec);
    expect(await layer.link(f.users[0],binding('alice'),undefined,{callTimeoutMs:20})).toMatchObject({copied:1,legacyCleanupPending:0});
    expect(await layer.storage.getEntry(e.id)).toEqual(e);
  });

  it('never claims a record that carries neither the handle nor a pseudonym of the account',async()=>{
    const f=await fixture();
    const dave=await f.base.createUser({handle:'dave',secretKeyHash:'dave'});
    f.data.set('space:dave',new Map());
    const orphan=await f.base.addEntry({content:'no author fields',timestamp:1000,client:'code'} as unknown as JournalEntry);
    await f.layer.link(dave,binding('dave'));
    expect(await f.base.getEntry(orphan.id)).toEqual(orphan);
    expect(f.data.get('space:dave')!.has(`posts/${orphan.id}`)).toBe(false);
  });
});

describe('Encryption migration of an already-linked author',()=>{
  async function legacyFixture() {
    const f=await fixture(); const b=binding('alice'); const {ownerPublicKey:_,...old}=b;
    await f.base.updateUser('alice',{tinycloud:old});
    const values=['old-a','old-b'].map(id=>({...post('alice',`private before encryption ${id}`),id}));
    const map=f.data.get(b.space)!;
    for(const value of values)map.set(`posts/${value.id}`,legacyRecord(Buffer.alloc(32,7),b.ownerDid,'posts',value));
    return {...f,b,map,values};
  }
  it('retains old reads, waits for owner recovery setup before new writes, then encrypts and persists the downgrade barrier',async()=>{
    const f=await legacyFixture();
    expect((await f.layer.storage.getEntriesByHandle('alice')).length).toBe(2);
    expect(await f.layer.status('alice')).toMatchObject({encryption:{version:1,setupRequired:true}});
    await expect(f.layer.storage.addEntry(post('alice'))).rejects.toThrow('Re-link');
    const old=f.map.get('posts/old-a')!;
    expect(await f.layer.link(f.users[0],f.b)).toMatchObject({encrypted:2});
    expect((await f.base.getUser('alice'))?.tinycloud?.minRecordVersion).toBe(2);
    const fresh=authorStorage(f.base,f.resolve,codec);
    expect((await fresh.storage.getEntriesByHandle('alice')).length).toBe(2);
    expect(await fresh.status('alice')).toMatchObject({encryption:{version:2,setupRequired:false}});
    f.revoked.add(f.b.space);
    expect(await fresh.refresh('alice')).toBe(false);
    const recovered=recoverAuthorKey(testWallet('alice').privateKey,f.map.get(RECOVERY_KEY)!,f.b);
    expect(decryptOwnerRecord(recovered,f.map.get('posts/old-a')!,f.b,'posts','old-a')).toEqual(f.values[0]);
    f.revoked.delete(f.b.space);f.map.set('posts/old-a',old);
    const replay=authorStorage(f.base,f.resolve,codec);
    expect(await replay.storage.getEntriesByHandle('alice')).toEqual([]);
    await expect(replay.link(f.users[0],f.b)).rejects.toThrow();
    expect((await f.base.getUser('alice'))?.tinycloud?.minRecordVersion).toBe(2);
  });
  it('retains a waiting post across recovery while encryption setup is pending, and fails direct imports/summaries cleanly',async()=>{
    const f=await legacyFixture();const staged=new StagedStorage(60000,f.layer.storage);
    const imported={pseudonym:'alice#123',content:'pending import',title:'Import',sourceUrl:'https://example.test/chat',platform:'claude' as const,summary:'Summary',timestamp:1000,keywords:[]};
    let restarted:StagedStorage|undefined;
    try {
      const pending=await staged.addEntry(post('alice','waiting through upgrade'));
      await expect(staged.publishEntry(pending.id)).rejects.toThrow('Re-link');
      await expect(staged.addConversation(imported)).rejects.toThrow('Re-link');
      await expect(staged.addSummary({pseudonym:'alice#123',content:'summary',timestamp:1000,entryIds:['old-a'],startTime:0,endTime:1000})).rejects.toThrow('Re-link');
      const saved=staged.getPendingState();staged.stop();
      const fresh=authorStorage(f.base,f.resolve,codec);restarted=new StagedStorage(60000,fresh.storage);restarted.restorePendingState(saved);
      expect(restarted.isPending(pending.id)).toBe(true);
      expect(await f.base.getConversations()).toEqual([]);
      await fresh.link(f.users[0],f.b);
      await restarted.publishEntry(pending.id);
      expect((await fresh.storage.getEntry(pending.id))?.content).toBe('waiting through upgrade');
      expect(restarted.isPending(pending.id)).toBe(false);
    } finally {staged.stop();restarted?.stop();}
  });
  it('resumes a partially committed migration without losing records or accepting a downgrade afterwards',async()=>{
    const f=await legacyFixture();let fail=true;
    const partial=authorStorage(f.base,async b=>{const s=await f.resolve(b);return {...s,async put(k,v,c){
      await s.put(k,v,c);if(k==='posts/old-b'&&fail){fail=false;throw new Error('ack lost');}
    }};},codec);
    await expect(partial.link(f.users[0],f.b)).rejects.toThrow('ack lost');
    expect((await f.base.getUser('alice'))?.tinycloud?.minRecordVersion).toBeUndefined();
    const fresh=authorStorage(f.base,f.resolve,codec);
    expect((await fresh.storage.getEntriesByHandle('alice')).length).toBe(2);
    await fresh.link(f.users[0],f.b);
    expect((await f.base.getUser('alice'))?.tinycloud?.minRecordVersion).toBe(2);
    for(const value of f.values)expect(codec.decode(f.map.get(`posts/${value.id}`)!,f.b,'posts',value.id)).toEqual(value);
  });
  it('recovers from a lost acknowledgement creating the recovery record without replacing it',async()=>{
    const f=await legacyFixture();let fail=true;
    const interrupted=authorStorage(f.base,async b=>{const s=await f.resolve(b);return {...s,async put(k,v,c){
      await s.put(k,v,c);if(k===RECOVERY_KEY&&fail){fail=false;throw new Error('recovery acknowledgement lost');}
    }};},codec);
    await expect(interrupted.link(f.users[0],f.b)).rejects.toThrow('recovery acknowledgement');
    const saved=f.map.get(RECOVERY_KEY);
    expect((await f.base.getUser('alice'))?.tinycloud?.minRecordVersion).toBeUndefined();
    await interrupted.link(f.users[0],f.b);
    expect(f.map.get(RECOVERY_KEY)).toBe(saved);
    expect((await f.base.getUser('alice'))?.tinycloud?.minRecordVersion).toBe(2);
  });
  it.each(['delete','edit'])('does not overwrite an owner %s between reading and conditional migration',async action=>{
    const f=await legacyFixture();let changed=false;
    const racing=authorStorage(f.base,async b=>{const s=await f.resolve(b);return {...s,async getVersioned(k){
      const got=await s.getVersioned!(k);
      if(k==='posts/old-a'&&!changed){changed=true;if(action==='delete')f.map.delete(k);else f.map.set(k,'owner changed this record');}
      return got;
    }};},codec);
    await expect(racing.link(f.users[0],f.b)).rejects.toThrow('changed');
    expect(f.map.get('posts/old-a')).toBe(action==='delete'?undefined:'owner changed this record');
    expect((await f.base.getUser('alice'))?.tinycloud?.minRecordVersion).toBeUndefined();
  });
  it('never restores an owner-deleted TinyCloud record from stale Firestore cleanup data',async()=>{
    const f=await legacyFixture();
    await f.base.addEntry(f.values[0]); // residue from the original storage migration
    await f.layer.ready();f.map.delete('posts/old-a');
    await f.layer.link(f.users[0],f.b);
    expect(f.map.has('posts/old-a')).toBe(false);
    expect(await f.base.getEntry('old-a')).toBeNull();
    expect(await f.layer.storage.getEntry('old-a')).toBeNull();
  });
  it('does not activate encryption if the durable version marker cannot be saved',async()=>{
    const f=await legacyFixture();await f.layer.ready();
    vi.spyOn(f.base,'updateUser').mockRejectedValueOnce(new Error('database unavailable'));
    await expect(f.layer.link(f.users[0],f.b)).rejects.toThrow('database unavailable');
    expect((await f.base.getUser('alice'))?.tinycloud?.minRecordVersion).toBeUndefined();
    expect(await f.layer.refresh('alice')).toBe(false);
    await expect(f.layer.storage.addEntry(post('alice'))).rejects.toThrow('metadata is pending');
    await f.layer.link(f.users[0],f.b);
    expect(await f.layer.status('alice')).toMatchObject({encryption:{version:2}});
  });
  it('honors a committed version floor even if its acknowledgement was lost',async()=>{
    const f=await legacyFixture();const old=f.map.get('posts/old-a')!;await f.layer.ready();
    const save=f.base.updateUser.bind(f.base);
    vi.spyOn(f.base,'updateUser').mockImplementationOnce(async(h,v)=>{await save(h,v);throw new Error('commit acknowledgement lost');});
    await expect(f.layer.link(f.users[0],f.b)).rejects.toThrow('acknowledgement');
    expect((await f.base.getUser('alice'))?.tinycloud?.minRecordVersion).toBe(2);
    f.map.set('posts/old-a',old);
    expect(await f.layer.refresh('alice')).toBe(false);
    expect(await f.layer.storage.getEntriesByHandle('alice')).toEqual([]);
    await expect(f.layer.link(f.users[0],f.b)).rejects.toThrow();
  });
});

describe('Publication when one author store is unavailable',()=>{
  it('keeps one published record if a backend commits but the acknowledgement is lost',async()=>{
    const base=new MemoryStorage(),staged=new StagedStorage(60000,base);
    const save=base.addEntry.bind(base); let fail=true;
    vi.spyOn(base,'addEntry').mockImplementation(async entry=>{
      const saved=await save(entry); if(fail){fail=false;throw new Error('acknowledgement lost');}return saved;
    });
    try {
      const waiting=await staged.addEntry(post('alice'));
      await expect(staged.publishEntry(waiting.id)).rejects.toThrow('acknowledgement');
      expect(staged.isPending(waiting.id)).toBe(true);
      expect((await staged.publishEntry(waiting.id))?.id).toBe(waiting.id);
      expect(await base.getEntryCount()).toBe(1);
    } finally {staged.stop();}
  });

  it('retains the failed waiting record and publishes other authors on the same sweep',async()=>{
    vi.useFakeTimers();
    const f=await fixture();
    for(const u of f.users)await f.layer.link(u,binding(u.handle));
    const staged=new StagedStorage(1,f.layer.storage);
    try {
      const a=await staged.addEntry(post('alice')), b=await staged.addEntry(post('bob'));
      f.revoked.add('space:alice');
      await vi.advanceTimersByTimeAsync(60000);
      expect(staged.isPending(a.id)).toBe(true); expect(staged.isPending(b.id)).toBe(false);
      expect(await f.layer.storage.getEntry(b.id)).toBeTruthy();
      f.revoked.delete('space:alice');
      await vi.advanceTimersByTimeAsync(60000);
      expect(staged.isPending(a.id)).toBe(false);
      expect((await f.layer.storage.getEntriesByHandle('alice')).length).toBe(1);
    } finally {staged.stop();vi.useRealTimers();}
  });

  it('coalesces concurrent publication and makes deletion wait for the in-flight write',async()=>{
    const base=new MemoryStorage(); const staged=new StagedStorage(60000,base);
    let release!:()=>void; const gate=new Promise<void>(r=>{release=r;});
    const save=base.addEntry.bind(base); const calls=vi.spyOn(base,'addEntry').mockImplementation(async e=>{await gate;return save(e);});
    try {
      const e=await staged.addEntry(post('alice'));
      const one=staged.publishEntry(e.id), two=staged.publishEntry(e.id), remove=staged.deleteEntry(e.id);
      release();
      const [a,b]=await Promise.all([one,two,remove]);
      expect(a).toEqual(b); expect(calls).toHaveBeenCalledTimes(1);
      expect(await base.getEntries()).toEqual([]); expect(staged.isPending(e.id)).toBe(false);
    } finally {staged.stop();}
  });
});

/** Alice, Bob and Carol each linked with one note, then a restarted server over the same storage. `wrap` changes
 * how that server's storage calls behave, per account. */
async function restarted(wrap:(store:GroupStore,b:AuthorBinding)=>GroupStore,options:Parameters<typeof authorStorage>[3]={}) {
  const f=await fixture(); const notes:Record<string,string>={};
  for(const u of f.users){await f.layer.link(u,binding(u.handle)); notes[u.handle]=(await f.layer.storage.addEntry(post(u.handle))).id;}
  let clock=1000; const logs:string[]=[];
  const layer=authorStorage(f.base,async b=>wrap(await f.resolve(b),b),codec,{leaseMs:60,now:()=>clock,readRetryMs:1,log:m=>logs.push(m),...options});
  const ids=async()=>(await layer.storage.getEntries()).map(e=>e.id);
  const of=(handle:string)=>layer.health().find(a=>a.handle===handle)!;
  return {f,notes,layer,logs,ids,of,tick:(ms:number)=>{clock+=ms;}};
}
const onlyAlice=(change:(store:GroupStore)=>Partial<GroupStore>)=>(store:GroupStore,b:AuthorBinding):GroupStore=>
  b.space==='space:alice'?{...store,...change(store)}:store;
const moment=(ms=5)=>new Promise(r=>setTimeout(r,ms));

describe('One account that is slow or cannot be read',()=>{
  it("answers reads with everyone else's notes while one account's load does not finish",async()=>{
    let release!:()=>void; const gate=new Promise<void>(r=>{release=r;});
    const r=await restarted(onlyAlice(s=>({list:async p=>{await gate;return s.list(p);}})),{readerWaitMs:20});
    expect((await r.ids()).sort()).toEqual([r.notes.bob,r.notes.carol].sort());
    expect(await r.layer.storage.getEntry(r.notes.alice)).toBeNull();
    expect(r.of('alice')).toMatchObject({available:false,loading:true,records:0});
    expect(r.of('bob')).toMatchObject({available:true,loading:false,records:1,failures:0});
    release(); await r.layer.ready('all');
    expect(await r.ids()).toContain(r.notes.alice);
    expect(r.of('alice')).toMatchObject({available:true,loading:false,records:1});
  });

  it('loads an account that cannot be read once per wait, however many reads and waiting posts ask, and waits longer each time',async()=>{
    let broken=true, lists=0;
    const r=await restarted(onlyAlice(s=>({list:async p=>{lists++;if(broken)throw new Error('storage unavailable');return s.list(p);}})),{readAttempts:1});
    expect(await r.ids()).not.toContain(r.notes.alice);
    expect(lists).toBe(1);
    for(let i=0;i<5;i++) await r.ids();
    await expect(r.layer.storage.addEntry(post('alice','waiting'))).rejects.toThrow('could not be read (a listing failed (Error))');
    await expect(r.layer.storage.addEntry(post('alice','also waiting'))).rejects.toThrow('could not be read');
    expect(lists).toBe(1);
    expect(r.of('alice')).toMatchObject({available:false,failures:1,lastError:'a listing failed (Error)',retryAt:1060});
    expect(r.logs).toHaveLength(1); expect(r.logs[0]).toContain('@alice is not being served: try 1 failed (a listing failed (Error))');
    r.tick(61); await r.ids();            // the first wait (60) is over: one more try, which fails
    expect(lists).toBe(2);
    r.tick(61); await r.ids();            // the second wait is twice as long
    expect(lists).toBe(2);
    r.tick(61); await r.ids();
    expect(lists).toBe(3);
    expect(r.of('alice')).toMatchObject({failures:3,retryAt:1183+240});
    // A waiting post tries the load itself once the wait is over, and its failure starts the next wait for everyone.
    r.tick(241); await expect(r.layer.storage.addEntry(post('alice','still waiting'))).rejects.toThrow('could not be read (a listing failed (Error))');
    expect(lists).toBe(4); await r.ids(); expect(lists).toBe(4);
    broken=false; r.tick(481);
    expect(await r.ids()).toContain(r.notes.alice);
    expect(r.of('alice')).toMatchObject({available:true,failures:0,records:1});
    expect(r.of('alice').lastError).toBeUndefined();
    expect(await r.layer.storage.addEntry(post('alice','published'))).toBeTruthy();
  });

  it('tries a failed read again before giving up on the account',async()=>{
    const seen=new Set<string>();
    const r=await restarted((s,b)=>({...s,get:async k=>{const id=`${b.space} ${k}`;
      if(!seen.has(id)){seen.add(id);throw new Error('connection reset');}return s.get(k);}}));
    expect((await r.ids()).sort()).toEqual(Object.values(r.notes).sort());
    expect(r.layer.health().every(a=>a.available&&a.failures===0)).toBe(true);
    expect(r.logs).toEqual([]);
  });

  it('gives up on a read that never answers, and says so',async()=>{
    const r=await restarted(onlyAlice(()=>({get:()=>new Promise<string|null>(()=>{})})),{readTimeoutMs:20,readAttempts:1,readerWaitMs:1000});
    expect((await r.ids()).sort()).toEqual([r.notes.bob,r.notes.carol].sort());
    expect(r.of('alice').lastError).toBe('storage did not answer a read in time');
  });

  it('reports why an account is not served without repeating what storage or a record said',async()=>{
    const quoted='the note began: my private plan';
    const leaky=await restarted(onlyAlice(()=>({list:async()=>{throw Object.assign(new Error(`TinyCloud list failed: KV_UNAVAILABLE 503 ${quoted}`),{code:'ECONNRESET'});}})),{readAttempts:1});
    await leaky.ids();
    expect(leaky.of('alice').lastError).toBe('a listing failed (Error, ECONNRESET, status 503)');
    await expect(leaky.layer.storage.addEntry(post('alice'))).rejects.toThrow('could not be read (a listing failed (Error, ECONNRESET, status 503))');
    expect(leaky.logs.join()).not.toContain('private');
    // An error's own name and code are compared with fixed lists, never copied.
    const named=await restarted(onlyAlice(()=>({list:async()=>{throw Object.assign(new Error('x'),{name:'my private plan',code:'MY_PRIVATE_PLAN'});}})),{readAttempts:1});
    await named.ids();
    expect(named.of('alice').lastError).toBe('a listing failed (Error, another code)');
    // A record that fails its own check is named by this code's fixed message; one that cannot be parsed, only by the kind of error.
    const tampered=await restarted(s=>s);
    const map=tampered.f.data.get('space:alice')!, key=`posts/${tampered.notes.alice}`;
    const wire=JSON.parse(map.get(key)!); wire.ciphertext=wire.ciphertext.slice(0,-2)+'aa'; map.set(key,JSON.stringify(wire));
    expect(await tampered.layer.refresh('alice')).toBe(false);
    expect(tampered.of('alice').lastError).toBe('checking a record: Unsupported state or unable to authenticate data');
    map.set(key,`{"version":2,${quoted}`);
    expect(await tampered.layer.refresh('alice')).toBe(false);
    expect(tampered.of('alice').lastError).toBe('checking a record failed (SyntaxError)');
    expect(tampered.logs.join()).not.toContain('private');
  });

  it('renews a lease ahead of time, so a read does not wait for the check',async()=>{
    let lists=0, held=false; let release!:()=>void; const gate=new Promise<void>(r=>{release=r;});
    const r=await restarted(onlyAlice(s=>({list:async p=>{lists++;if(held)await gate;return s.list(p);}})));
    await r.layer.ready('all'); const loaded=lists;
    r.tick(20); await r.ids(); await moment();
    expect(lists).toBe(loaded);              // the first half of the lease: no check
    r.tick(20); await r.ids(); await moment();
    expect(lists).toBe(loaded+3);            // past half: checked in the background, one listing per kind
    held=true; r.tick(40);                   // the first lease would be over by now; the renewed one is not
    expect(await r.ids()).toContain(r.notes.alice);
    release(); await r.layer.ready('all');
  });

  it("serves nothing past its lease when one account's lease runs out while a read waits for another",async()=>{
    const held=new Set<string>(); let release!:()=>void; const gate=new Promise<void>(r=>{release=r;});
    const r=await restarted((s,b)=>({...s,list:async p=>{if(held.has(b.space))await gate;return s.list(p);}}),{leaseWaitMs:60});
    await r.layer.ready('all');
    r.tick(30); expect(await r.layer.refresh('alice')).toBe(true);   // Alice's lease now ends 30 later than Bob's
    held.add('space:alice'); held.add('space:bob');
    r.tick(31);                              // Bob's lease is over; Alice's has 29 left, and neither check answers
    const reading=r.ids();
    await moment(20); r.tick(30);            // while the read waits for Bob, Alice's lease runs out too
    expect(await reading).toEqual([r.notes.carol]);
    expect(r.of('alice')).toMatchObject({available:false,records:0});
    expect(r.of('bob')).toMatchObject({available:false,records:0});
    release(); held.clear(); await r.layer.ready('all');
    expect((await r.ids()).sort()).toEqual(Object.values(r.notes).sort());
  });

  it('reads every record again on a forced refresh, even while a listing check is running',async()=>{
    let held=false, gets=0; let release!:()=>void; const gate=new Promise<void>(r=>{release=r;});
    const r=await restarted(onlyAlice(s=>({list:async p=>{if(held)await gate;return s.list(p);},get:async k=>{gets++;return s.get(k);}})));
    await r.layer.ready('all'); const loaded=gets;
    held=true; r.tick(61);
    const checking=r.layer.ready('all');     // Alice's lease ran out: a listing check starts and waits on storage
    await moment();
    const refreshed=r.layer.refresh('alice');
    held=false; release();
    expect(await refreshed).toBe(true); await checking;
    expect(gets).toBeGreaterThan(loaded);
  });

  it('does not load an account again from the state a link has just replaced',async()=>{
    // The same write and re-link, with and without a refresh queued behind them on the state from before the link.
    // That refresh must do nothing: it opens the storage no more often than when it was never asked for.
    const run=async(withRefresh:boolean)=>{
      let held=false, opens=0; let release!:()=>void; const gate=new Promise<void>(r=>{release=r;});
      const r=await restarted((s,b)=>{ if(b.space==='space:alice')opens++;
        return {...s,put:async(...args:Parameters<GroupStore['put']>)=>{if(held&&b.space==='space:alice')await gate;return s.put(...args);}}; });
      await r.layer.ready('all');
      held=true;
      const writing=r.layer.storage.addEntry(post('alice','second'));  // holds Alice's account
      await moment();
      const relink=r.layer.link(r.f.users[0],binding('alice'));        // queues behind the write, and replaces her state
      await moment();                                                  // the link is now waiting for her account
      const refreshed=withRefresh?r.layer.refresh('alice'):undefined;
      held=false; release();
      const second=await writing; await relink; await refreshed; await moment();
      const before=opens;
      expect(await r.ids()).toEqual(expect.arrayContaining([r.notes.alice,second.id]));
      expect(await r.layer.status('alice')).toMatchObject({linked:true,available:true});
      return before;
    };
    expect(await run(true)).toBe(await run(false));
  });

  it('keeps serving through a failed renewal ahead of time, and stops when the lease runs out unchecked',async()=>{
    let broken=false;
    const r=await restarted(onlyAlice(s=>({list:async p=>{if(broken)throw new Error('storage unavailable');return s.list(p);}})),{readAttempts:1});
    await r.layer.ready('all');
    broken=true; r.tick(40);
    expect(await r.ids()).toContain(r.notes.alice); await moment();
    expect(await r.ids()).toContain(r.notes.alice);
    expect(r.of('alice')).toMatchObject({available:true,failures:0,renewFailures:1,lastRenewError:'a listing failed (Error)'});
    r.tick(21);                              // the lease is over and the grant could not be checked
    expect(await r.ids()).not.toContain(r.notes.alice);
    expect(r.of('alice')).toMatchObject({available:false,failures:1,records:0});
    broken=false; r.tick(61);
    expect(await r.ids()).toContain(r.notes.alice);
  });

  it('stops serving at once when a check ahead of time finds the grant revoked',async()=>{
    // With the usual three tries per read: the first answer is that the grant is revoked, and storage is not asked again.
    let revoked=false, asked=0;
    const r=await restarted(onlyAlice(s=>({list:async p=>{if(revoked){if(asked++===0)throw new GroupStoreRevokedError();return new Promise<string[]>(()=>{});}return s.list(p);}})),{readTimeoutMs:30});
    await r.layer.ready('all');
    revoked=true; r.tick(40);                // well inside the lease
    await r.ids(); await moment();
    expect(asked).toBe(1);
    expect((await r.ids()).sort()).toEqual([r.notes.bob,r.notes.carol].sort());
    expect(r.of('alice')).toMatchObject({available:false,failures:1,lastError:'a listing: the grant was revoked or has expired'});
  });

  it('stops serving a note its owner deleted in their own storage, even while new posts keep the lease going',async()=>{
    const r=await restarted(s=>s);
    await r.layer.ready('all');
    r.f.data.get('space:alice')!.delete(`posts/${r.notes.alice}`);
    for(let i=0;i<3;i++){ r.tick(20); await r.layer.storage.addEntry(post('alice',`more ${i}`)); await r.ids(); await moment(); }
    expect(await r.ids()).not.toContain(r.notes.alice);
    expect(r.of('alice')).toMatchObject({available:true,failures:0,renewFailures:0,records:3});
    expect(r.of('alice').listedAt).toBeGreaterThan(1000);
  });

  it('stops serving an account whose lease ran out when its check does not answer in time',async()=>{
    let held=false; let release!:()=>void; const gate=new Promise<void>(r=>{release=r;});
    const r=await restarted(onlyAlice(s=>({list:async p=>{if(held)await gate;return s.list(p);}})),{leaseWaitMs:20});
    await r.layer.ready('all');
    held=true; r.tick(61);
    expect((await r.ids()).sort()).toEqual([r.notes.bob,r.notes.carol].sort());
    expect(r.of('alice')).toMatchObject({available:false,records:0});
    release(); held=false; await r.layer.ready('all');
    expect(await r.ids()).toContain(r.notes.alice);
  });

  it('waits for an account that is still loading before deleting one of its notes',async()=>{
    let release!:()=>void; const gate=new Promise<void>(r=>{release=r;});
    const r=await restarted(onlyAlice(s=>({list:async p=>{await gate;return s.list(p);}})),{readerWaitMs:10});
    const removing=r.layer.storage.deleteEntry(r.notes.alice);
    await moment(40);
    expect(r.f.data.get('space:alice')!.has(`posts/${r.notes.alice}`)).toBe(true);
    release(); await removing;
    expect(r.f.data.get('space:alice')!.has(`posts/${r.notes.alice}`)).toBe(false);
  });

  it('keeps cached sorted order, search, channel filtering, and O(1) stats accurate across writes, deletes, and evictions', async () => {
    const f = await fixture();
    await f.layer.link(f.users[0], binding('alice'));
    const a1 = await f.layer.storage.addEntry({ ...post('alice', 'alpha quantum note'), timestamp: 2000, channel: 'lab', to: ['#lab', '@bob'] });
    const b1 = await f.layer.storage.addEntry({ ...post('bob', 'beta quantum note'), timestamp: 2000, channel: 'lab', to: ['#lab', '@alice'] });
    const b2 = await f.layer.storage.addEntry({ ...post('bob', 'older gamma note'), timestamp: 1500, channel: 'other', to: ['#other'] });

    // Tie on timestamp: descending ASCII id order.
    const firstPage = await f.layer.storage.getEntries(10);
    const expectedTie = a1.id > b1.id ? [a1.id, b1.id] : [b1.id, a1.id];
    expect(firstPage.map(e => e.id)).toEqual([...expectedTie, b2.id]);
    expect(f.layer.stats()).toMatchObject({ entries: 3, authors: 1 });

    // Search, channel, since, and addressed queries use the cached index cleanly.
    expect((await f.layer.storage.searchEntries('quantum', 1)).map(e => e.id)).toEqual([expectedTie[0]]);
    expect((await f.layer.storage.searchEntries('quantum', 10, 1800)).map(e => e.id)).toEqual(expectedTie);
    expect((await f.layer.storage.getChannelEntries('lab', 1)).map(e => e.id)).toEqual([expectedTie[0]]);
    expect((await f.layer.storage.getEntriesSince(1800, 10)).map(e => e.id)).toEqual(expectedTie);
    expect((await f.layer.storage.getEntriesAddressedTo('bob', undefined, 10)).map(e => e.id)).toEqual([a1.id]);

    // Write newer note -> cache invalidates and places it first.
    const b3 = await f.layer.storage.addEntry({ ...post('bob', 'newest delta note'), timestamp: 3000, channel: 'lab', to: ['#lab'] });
    expect((await f.layer.storage.getEntries(2)).map(e => e.id)).toEqual([b3.id, expectedTie[0]]);

    // Delete note -> cache invalidates immediately.
    await f.layer.storage.deleteEntry(b3.id);
    expect((await f.layer.storage.getEntries(10)).map(e => e.id)).toEqual([...expectedTie, b2.id]);

    // Revoke alice -> eviction invalidates cache and removes alice's note.
    f.revoked.add('space:alice');
    f.advance();
    expect((await f.layer.storage.getEntries(10)).map(e => e.id)).toEqual([b1.id, b2.id]);
    expect(f.layer.stats().entries).toBe(2);
  });

  it('bounds concurrent background renewals and full reloads across authors', async () => {
    let activeLoads = 0, peakLoads = 0;
    let activeRenewals = 0, peakRenewals = 0;
    let phase: 'load' | 'renew' = 'load';
    const seenPosts = new Set<string>();
    const r = await restarted((store, b) => ({
      ...store,
      list: async (p) => {
        const isPosts = p === 'posts/';
        if (isPosts) {
          if (phase === 'load') { activeLoads++; peakLoads = Math.max(peakLoads, activeLoads); }
          else { activeRenewals++; peakRenewals = Math.max(peakRenewals, activeRenewals); }
          seenPosts.add(b.space);
        }
        try {
          await moment(10);
          return await store.list(p);
        } finally {
          if (isPosts) {
            if (phase === 'load') activeLoads--;
            else activeRenewals--;
          }
        }
      },
    }), { maxConcurrentLoads: 2, maxConcurrentRenewals: 2 });

    await r.layer.ready('all');
    expect(seenPosts.size).toBe(3);
    expect(peakLoads).toBeLessThanOrEqual(2);

    phase = 'renew';
    r.tick(45);
    await r.ids();
    await moment(60);
    expect(peakRenewals).toBeGreaterThan(0);
    expect(peakRenewals).toBeLessThanOrEqual(2);
  });

  it('backs off revoked grants up to revokedMaxRetryMs while capping transient errors at maxRetryMs', async () => {
    let mode: 'revoked' | 'transient' = 'revoked';
    const r = await restarted(
      onlyAlice(() => ({
        list: async () => {
          if (mode === 'revoked') throw new GroupStoreRevokedError();
          throw new Error('temporary network error');
        },
      })),
      { leaseMs: 60, retryMs: 60, maxRetryMs: 120, revokedMaxRetryMs: 480, readAttempts: 1 },
    );

    // 4 consecutive revoked failures: waits 60 -> 120 -> 240 -> 480 (capped at revokedMaxRetryMs)
    await r.ids();
    expect(r.of('alice').retryAt).toBe(1000 + 60);
    r.tick(61); await r.ids();
    expect(r.of('alice').retryAt).toBe(1061 + 120);
    r.tick(121); await r.ids();
    expect(r.of('alice').retryAt).toBe(1182 + 240);
    r.tick(241); await r.ids();
    expect(r.of('alice').retryAt).toBe(1423 + 480);
    r.tick(481); await r.ids();
    expect(r.of('alice').retryAt).toBe(1904 + 480);

    // Transient failure stays capped at maxRetryMs (120)
    mode = 'transient';
    r.tick(481); await r.ids();
    expect(r.of('alice').retryAt).toBe(2385 + 120);
  });
});
