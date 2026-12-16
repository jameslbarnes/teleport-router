import { describe, expect, it } from "vitest";
import { ROUTER_STARTER_CARDS } from "./starter-prompts";

describe("ROUTER_STARTER_CARDS", () => {
  it("guides Beat 2 exclusions and Beat 4 multi-horizon recurring scans in build-research-harness", () => {
    const card = ROUTER_STARTER_CARDS.find((c) => c.id === "build-research-harness");
    expect(card).toBeDefined();

    const prompt = card!.buildPrompt({
      groupId: "example-lab",
      displayName: "Dr. Rivera",
      researcher: {
        openalexId: "https://openalex.org/A5012345678",
        displayName: "Alex Rivera",
        affiliation: "Benchmarking Lab",
        orcid: "https://orcid.org/0000-0002-1825-0097",
        worksCount: 42,
      },
    });

    expect(prompt).toContain("https://openalex.org/A5012345678");
    expect(prompt).toContain("#example-lab");
    expect(prompt).toContain("out-of-scope topics/trials");
    expect(prompt).toContain("anchors/brief.md");
    expect(prompt).toContain("Weekly");
    expect(prompt).toContain("Monthly");
    expect(prompt).toContain("Each new frontier model");
    expect(prompt).toContain("never error-hunting");
    expect(prompt).toContain("scans/YYYY-MM-DD-<model>.md");
    expect(prompt).toContain("nothing scheduled until I confirm");
  });

  it("falls back cleanly when no OpenAlex profile is linked", () => {
    const card = ROUTER_STARTER_CARDS.find((c) => c.id === "build-research-harness");
    expect(card).toBeDefined();

    const prompt = card!.buildPrompt({ handle: "researcher" });
    expect(prompt).toContain("@researcher");
    expect(prompt).toContain("haven't linked an OpenAlex profile yet");
    expect(prompt).toContain("scans/YYYY-MM-DD-<model>.md");
  });
});
