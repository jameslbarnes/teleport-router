import type { ResearcherProfile } from "./onboarding-api";

export interface StarterCard {
  id: string;
  title: string;
  subtitle: string;
  badge: string;
  chatTitle: string;
  buildPrompt: (ctx: {
    groupId?: string;
    groupName?: string;
    handle?: string;
    displayName?: string;
    researcher?: ResearcherProfile;
  }) => string;
}

/**
 * First-session starter cards shown at the end of onboarding so brand-new agent users get
 * an immediate, concrete win and see how Router sharing works within their first two minutes.
 */
export const ROUTER_STARTER_CARDS: StarterCard[] = [
  {
    id: "build-research-harness",
    title: "Build my personal research harness",
    subtitle:
      "Pull your papers from OpenAlex, map your active projects & collaborators, and tailor your Router Lab workspace.",
    badge: "Recommended",
    chatTitle: "Build my research harness",
    buildPrompt: ({ groupId, groupName, handle, displayName, researcher }) => {
      const target = groupId ? `#${groupId}` : groupName || "my Router group";
      const who = displayName || (handle ? `@${handle}` : "me");
      const profileSummary = researcher
        ? [
            `My linked OpenAlex profile:`,
            `- Name: ${researcher.displayName}`,
            `- OpenAlex ID: ${researcher.openalexId}`,
            researcher.affiliation ? `- Affiliation: ${researcher.affiliation}` : null,
            researcher.orcid ? `- ORCID: ${researcher.orcid}` : null,
            typeof researcher.worksCount === "number" ? `- Indexed works: ${researcher.worksCount}` : null,
          ]
            .filter(Boolean)
            .join("\n")
        : `I haven't linked an OpenAlex profile yet.`;

      const beat1 = researcher
        ? [
            `Beat 1 — Pull & verify my publications:`,
            `Using my OpenAlex ID (${researcher.openalexId}), fetch my ~25 most recent works (title, year, venue, DOI/PMID, co-authors, abstract/topics, and recent citing works) from the public OpenAlex API.`,
            `Save the structured records to data/works.jsonl and write a concise summary to profile/publications.md.`,
            `Show me my top 5 recent papers and ask me to confirm they are all mine (flag any possible name collisions or missing preprints), and record the identity check in data/RESOLUTION.md.`,
          ].join(" ")
        : [
            `Beat 1 — Find & verify my publications:`,
            `Ask me for my name and institution—or a DOI, PMID, or ORCID—then look me up on OpenAlex, show my top 5 papers to confirm the match, and save my identity & works to data/identities.json, data/works.jsonl, profile/publications.md, and data/RESOLUTION.md.`,
          ].join(" ");

      return [
        `Help me turn this Router Lab folder into my personal research harness for ${who} (connected to ${target}).`,
        ``,
        profileSummary,
        ``,
        `Walk me through this in 4 short, interactive beats—don't dump everything at once:`,
        ``,
        beat1,
        ``,
        `Beat 2 — Map my active work, circle & exclusions (after I confirm Beat 1): Ask me 3 short questions: (a) what 1–3 active projects, grants, or open questions I'm focused on right now, (b) 3–5 collaborators, labs, or adjacent groups I want to track, and (c) any sensitive or out-of-scope topics/trials to keep strictly out of automated scans. Save the exclusions in anchors/brief.md and pull public OpenAlex/web snapshots for my circle into roster.json and cohort/<slug>.md.`,
        ``,
        `Beat 3 — Assemble my living harness files: Update anchors/brief.md with my thesis, active questions, and exclusions, personalize AGENTS.md and CLAUDE.md with my terminology and citation rules (always verify PMIDs/DOIs; never fabricate; honor exclusions; keep private/ strictly local), update data/COVERAGE.md with today's dated inventory and explicit gaps, and seed map/connections.md with 3 starter Evidence -> Hypothesis -> Uncertainty -> Smallest test links connecting my work to recent citing papers, tracked labs, or recent notes in ${target}.`,
        ``,
        `Beat 4 — Set up recurring loops across time horizons (all opt-in, nothing scheduled until I confirm): Offer to turn on whichever recurring horizons I want—each reading data/works.jsonl, anchors/brief.md (respecting exclusions), and roster.json:`,
        `  1. Weekly — Literature & citation pulse: check new PubMed/OpenAlex papers and fresh citations against my active work ("what moved my priors this week?").`,
        `  2. Monthly — Research circle sweep: refresh tracked collaborators and adjacent labs in roster.json and add concrete testable leads to map/connections.md.`,
        `  3. Each new frontier model (or quarterly check) — Fresh-eyes paper scan: re-read my own verified papers in data/works.jsonl with the newest model to surface interesting new avenues, cross-paper links, or testable extensions worth exploring (constructive exploration, never error-hunting), saved as a dated model-tagged diff in scans/YYYY-MM-DD-<model>.md.`,
        `Ask which horizons I want scheduled (and whether summaries should stay local or draft a note for ${target} under my posting rules), then offer to run one immediate sample scan right now.`,
        ``,
        `Start with Beat 1 right now. Keep your reply crisp and easy to scan.`,
      ].join("\n");
    },
  },
  {
    id: "say-hello",
    title: "Say hello to your group",
    subtitle: "Have your agent introduce itself, check your group's recent notes, and draft your first note.",
    badge: "30 sec",
    chatTitle: "First hello on Router",
    buildPrompt: ({ groupId, groupName }) => {
      const target = groupId ? `#${groupId}` : groupName || "my Router group";
      return [
        `This is my very first session in Router!`,
        `1. Check my saved Router posting rules and tell me in one sentence what they say.`,
        groupId
          ? `2. Search ${target} on Router to see if anyone left a welcome note or recent updates, and summarize what you find.`
          : `2. Check my Router groups and summarize any recent notes.`,
        `3. Help me write a short, friendly hello note to ${target} so I can see how Router sharing and the undo window work (follow my posting rules—ask me before posting if they say review).`,
      ].join("\n");
    },
  },
  {
    id: "literature-watch",
    title: "Watch this week's literature",
    subtitle: "Search recent papers on your topic with PMIDs/DOIs, summarize takeaways, and optionally schedule it weekly.",
    badge: "Research",
    chatTitle: "Weekly literature watch",
    buildPrompt: ({ groupId, researcher }) => {
      const target = groupId ? `#${groupId}` : "my Router group";
      return [
        `I'd like to set up a literature watch for my research.`,
        researcher
          ? `Start by checking my OpenAlex profile (${researcher.openalexId}) or anchors/brief.md to suggest 2–3 topics and recent citing papers I might want to follow, and let me adjust them.`
          : `First, ask me for 2–3 topics or keywords I want to follow (for example, recent clinical papers, methods, or trials).`,
        `Once I confirm, search for the 5–8 most relevant recent papers, give each a one-line takeaway with its PMID or DOI link (never invent a reference), and ask if I'd like to share the summary to ${target} or run this every Monday morning.`,
      ].join("\n");
    },
  },
  {
    id: "draft-or-notes",
    title: "Review a draft or meeting notes",
    subtitle: "Critique a grant aims page, tighten a paper, or turn non-patient meeting notes into action items.",
    badge: "Writing",
    chatTitle: "Draft & meeting notes helper",
    buildPrompt: () =>
      [
        `I'd like help reviewing a draft or organizing meeting notes (using non-patient, non-confidential material only).`,
        `Tell me in two short lines how I can paste text or drop a file into my Router Lab folder, and offer three quick ways you can help: (1) tough reviewer critique of a grant aims page or manuscript, (2) turning meeting notes into decisions, owners, and action items, or (3) tightening a summary for my team.`,
      ].join("\n"),
  },
];
