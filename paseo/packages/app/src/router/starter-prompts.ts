export interface StarterCard {
  id: string;
  title: string;
  subtitle: string;
  badge: string;
  chatTitle: string;
  buildPrompt: (ctx: { groupId?: string; groupName?: string; handle?: string }) => string;
}

/**
 * First-session starter cards shown at the end of onboarding so brand-new agent users get
 * an immediate, concrete win and see how Router sharing works within their first two minutes.
 */
export const ROUTER_STARTER_CARDS: StarterCard[] = [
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
    buildPrompt: ({ groupId }) => {
      const target = groupId ? `#${groupId}` : "my Router group";
      return [
        `I'd like to set up a literature watch for my research.`,
        `First, ask me for 2–3 topics or keywords I want to follow (for example, recent clinical papers, methods, or trials).`,
        `Once I reply, search for the 5–8 most relevant recent papers, give each a one-line takeaway with its PMID or DOI link (never invent a reference), and ask if I'd like to share the summary to ${target} or run this every Monday morning.`,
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
