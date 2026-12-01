/** What Router itself tells an author about a set of requests: what their own tool checks before a run and what it
 *  cannot, and a prompt they can hand to their agent. Router writes these, never the requester, so they read the same
 *  for every set and depend only on facts Router holds: who asked, and whether the apps ask a model and where.
 *  The same text goes in the set's email and in the author's inbox. See docs/attested-trace-apps.md. */

export interface SetGuideFacts {
  /** The requester's name as Router records it. */
  requester: string;
  /** The provider's display name when any app in the set asks a model; otherwise null. */
  provider: string | null;
}

/** What is checked and what is not. Plain sentences; the caller escapes them for HTML. */
export function setChecksText({ provider }: Pick<SetGuideFacts, 'provider'>): string[] {
  const base = 'You do not have to trust the requester or Router. Before each run, your own tool checks the enclave\'s attestation against the code, the request and the trace it showed you. '
    + 'The app has no network, files or keys of its own. Its answer is sealed to you, and nothing reaches the requester unless you release it.';
  if (!provider) return [base];
  return [base,
    `Apps in this set ask a model at ${provider}. The enclave sends a prompt only after checking by attestation that ${provider}'s endpoint is an enclave running a release Router accepts. `
    + 'A prompt can hold parts of the trace, so allowing a run allows that to go to the provider before you have seen any answer. '
    + `Not covered: what ${provider}'s operator keeps. The requester's account there also shows that calls were made and how many tokens they used, even if you withhold the answer.`];
}

/** A prompt the author can paste to their own agent. It asks for one run and then a stop. */
export function setAgentPrompt({ requester, provider }: SetGuideFacts): string {
  return `Update the Router plugin to its latest version. Show me the set of trace requests from ${requester}: its objective, each note's role, and what each app does`
    + `${provider ? ' and sends to the model' : ''}. Read the code and say what an answer could reveal. `
    + 'Run one request, show me the attestation result and the answer, then wait for me before releasing anything or running more. '
    + 'When I say so, run the rest of the set in one go with the owner tool\'s run-set, show me every answer, and release only what I approve. '
    + 'The owner tool finds the session behind an older note by itself when I approve a run; if it says no session log is on this machine, tell me which notes that is true for instead of trying another way. '
    + 'If it proposes a session for a note because a write in that session carried the note\'s text, show me that evidence and link it only if I agree.';
}
