import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { setAgentPrompt } from './trace-set-guide.js';

const read = (path: string) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8');

describe('finding the session behind an older note', () => {
  // The owner tool looks further back only when the capture script says the note is not linked to a session, and it
  // recognises that by this sentence. If the sentence changes in one file and not the other, the retry silently stops.
  it('keeps the owner tool and the capture script agreed on the sentence that starts a wider look', () => {
    const sentence = 'No session log on this machine is indexed for that post';
    const capture = read('../../plugins/teleport-router/scripts/capture-traces.mjs');
    expect(capture).toContain(`const NOT_INDEXED = '${sentence}.';`);
    expect(capture).toContain('error: notFound.get(entryId) || `${NOT_INDEXED} Try a larger --days.`');
    const owner = read('../scripts/trace-app-owner.mjs');
    expect(owner).toContain(`const NOT_INDEXED = /${sentence}/;`);
    expect(owner).toContain("capture(['--days', String(days)], 15)");
  });

  it('tells the author\'s agent what a missing session log means', () => {
    expect(setAgentPrompt({ requester: '@asker', provider: null })).toContain('if it says no session log is on this machine, tell me which notes that is true for');
  });
});
