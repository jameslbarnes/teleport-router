import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * RPC contracts for first-time Router onboarding, first-time AI agent setup (Claude / Codex),
 * local privacy controls, posting rules, recovery backups, and teammate invitations.
 *
 * Security rule: no RPC ever accepts or returns raw secret keys except `signInExisting`,
 * which accepts the key once over the local host transport, validates it, and stores it on disk.
 */

const ok = z.literal(true);
const privacyRuleSchema = z.enum(["on", "read", "off", "attended"]);
const failureSchema = z.object({ ok: z.literal(false), message: z.string() });

export const privacySettingsSchema = z.object({
  default: privacyRuleSchema,
  folders: z.record(z.string(), privacyRuleSchema),
  neverSend: z.array(z.string()),
  checkCredentials: z.boolean(),
  sensitiveDataAcknowledged: z.boolean(),
});
export type PrivacySettingsSnapshot = z.infer<typeof privacySettingsSchema>;

export const postingRulesSummarySchema = z.object({
  saved: z.boolean(),
  mode: z.enum(["automatic", "review", "manual"]).optional(),
  audience: z.string().optional(),
  destinations: z.array(z.string()).optional(),
  instructions: z.string().optional(),
  revision: z.number().int().optional(),
});
export type PostingRulesSummary = z.infer<typeof postingRulesSummarySchema>;

export const providerReadinessSchema = z.object({
  id: z.enum(["antigravity", "claude", "codex"]),
  name: z.string(),
  status: z.enum(["ready", "needs_login", "not_installed", "error"]),
  version: z.string().optional(),
  account: z.string().optional(),
  detail: z.string().optional(),
  canAutoInstall: z.boolean(),
  canBrowserLogin: z.boolean(),
});
export type ProviderReadiness = z.infer<typeof providerReadinessSchema>;

export const researcherProfileSchema = z.object({
  openalexId: z.string().min(1).max(120),
  displayName: z.string().min(1).max(120),
  affiliation: z.string().max(240).optional(),
  orcid: z.string().max(120).optional(),
  worksCount: z.number().int().nonnegative().optional(),
  citedByCount: z.number().int().nonnegative().optional(),
  hint: z.string().max(240).optional(),
});
export type ResearcherProfile = z.infer<typeof researcherProfileSchema>;

export const onboardingStatus = defineRpc({
  name: "router-messages.onboarding.status",
  input: z.object({}).strict(),
  output: z.discriminatedUnion("ok", [
    z.object({
      ok,
      hasKey: z.boolean(),
      handle: z.string().optional(),
      displayName: z.string().optional(),
      baseUrl: z.string(),
      storageLinked: z.boolean(),
      storageSpace: z.string().optional(),
      onboardingCompleted: z.boolean(),
      starterWorkspacePath: z.string().optional(),
      starterTemplate: z.enum(["research-lab", "general"]).optional(),
      researcher: researcherProfileSchema.optional(),
      postingRules: postingRulesSummarySchema,
      privacy: privacySettingsSchema,
      providers: z.array(providerReadinessSchema),
      platform: z.enum(["darwin", "win32", "linux"]),
    }),
    failureSchema,
  ]),
});

export const invitePreviewSchema = z.object({
  token: z.string(),
  groupId: z.string(),
  groupName: z.string(),
  description: z.string().optional(),
  private: z.boolean(),
  audience: z.string().optional(),
  alreadyMember: z.boolean(),
  hasGroupOnlyRules: z.boolean(),
});
export type InvitePreview = z.infer<typeof invitePreviewSchema>;

export const inspectInvite = defineRpc({
  name: "router-messages.onboarding.inspect-invite",
  input: z.object({ invite: z.string().min(4).max(1000) }).strict(),
  output: z.discriminatedUnion("ok", [z.object({ ok, preview: invitePreviewSchema }), failureSchema]),
});

export const createAccountAndJoin = defineRpc({
  name: "router-messages.onboarding.create-account-and-join",
  input: z
    .object({
      handle: z.string().min(3).max(20),
      displayName: z.string().max(60).optional(),
      invite: z.string().max(1000).optional(),
      setupStorage: z.boolean().default(true),
    })
    .strict(),
  output: z.discriminatedUnion("ok", [
    z.object({
      ok,
      handle: z.string(),
      displayName: z.string().optional(),
      joinedGroup: z.object({ id: z.string(), name: z.string(), private: z.boolean() }).optional(),
      storageState: z.enum(["connected", "pending", "skipped"]),
      storageNote: z.string().optional(),
    }),
    failureSchema,
  ]),
});

export const signInExisting = defineRpc({
  name: "router-messages.onboarding.sign-in-existing",
  input: z
    .object({
      routerKey: z.string().min(32).max(128),
      baseUrl: z.string().max(200).optional(),
      invite: z.string().max(1000).optional(),
    })
    .strict(),
  output: z.discriminatedUnion("ok", [
    z.object({
      ok,
      handle: z.string(),
      displayName: z.string().optional(),
      joinedGroup: z.object({ id: z.string(), name: z.string(), private: z.boolean() }).optional(),
    }),
    failureSchema,
  ]),
});

export const savePostingRulesRpc = defineRpc({
  name: "router-messages.onboarding.save-posting-rules",
  input: z
    .object({
      preset: z.enum(["ask-group", "auto-group", "manual", "custom"]),
      groupId: z.string().max(60).optional(),
      customInstructions: z.string().max(4000).optional(),
    })
    .strict(),
  output: z.discriminatedUnion("ok", [z.object({ ok, postingRules: postingRulesSummarySchema }), failureSchema]),
});

export const savePrivacySettingsRpc = defineRpc({
  name: "router-messages.onboarding.save-privacy",
  input: z
    .object({
      default: privacyRuleSchema.optional(),
      folders: z.record(z.string(), privacyRuleSchema).optional(),
      neverSend: z.array(z.string().max(120)).max(200).optional(),
      checkCredentials: z.boolean().optional(),
      sensitiveDataAcknowledged: z.boolean().optional(),
    })
    .strict(),
  output: z.discriminatedUnion("ok", [z.object({ ok, privacy: privacySettingsSchema }), failureSchema]),
});

export const installAgentProvider = defineRpc({
  name: "router-messages.onboarding.install-provider",
  input: z.object({ provider: z.enum(["antigravity", "claude"]) }).strict(),
  output: z.discriminatedUnion("ok", [
    z.object({ ok, provider: providerReadinessSchema, summary: z.string() }),
    failureSchema,
  ]),
});

export const loginAgentProvider = defineRpc({
  name: "router-messages.onboarding.login-provider",
  input: z.object({ provider: z.enum(["antigravity", "claude"]) }).strict(),
  output: z.discriminatedUnion("ok", [
    z.object({ ok, provider: providerReadinessSchema, summary: z.string() }),
    failureSchema,
  ]),
});

export const setupStarterWorkspace = defineRpc({
  name: "router-messages.onboarding.setup-starter-workspace",
  input: z
    .object({
      folderName: z.string().min(1).max(60).default("Router Lab"),
      template: z.enum(["research-lab", "general"]).default("research-lab"),
      groupName: z.string().max(80).optional(),
    })
    .strict(),
  output: z.discriminatedUnion("ok", [
    z.object({
      ok,
      workspacePath: z.string(),
      createdFiles: z.array(z.string()),
    }),
    failureSchema,
  ]),
});

export const completeOnboardingRpc = defineRpc({
  name: "router-messages.onboarding.complete",
  input: z.object({}).strict(),
  output: z.discriminatedUnion("ok", [z.object({ ok }), failureSchema]),
});

export const exportRecoveryBackup = defineRpc({
  name: "router-messages.onboarding.export-recovery",
  input: z.object({ password: z.string().min(12).max(200) }).strict(),
  output: z.discriminatedUnion("ok", [
    z.object({ ok, savedPath: z.string(), filename: z.string() }),
    failureSchema,
  ]),
});

export const createGroupInviteRpc = defineRpc({
  name: "router-messages.group.create-invite",
  input: z
    .object({
      groupId: z.string().min(1).max(60),
      expiresInHours: z.number().int().min(1).max(720).default(168),
      maxUses: z.number().int().min(1).max(100).default(10),
    })
    .strict(),
  output: z.discriminatedUnion("ok", [
    z.object({
      ok,
      inviteUrl: z.string(),
      appLink: z.string(),
      token: z.string(),
      message: z.string(),
    }),
    failureSchema,
  ]),
});

export const searchResearchersRpc = defineRpc({
  name: "router-messages.onboarding.search-researchers",
  input: z
    .object({
      query: z.string().min(2).max(200),
      mode: z.enum(["author", "work"]).default("author"),
    })
    .strict(),
  output: z.discriminatedUnion("ok", [
    z.object({
      ok,
      candidates: z.array(researcherProfileSchema),
    }),
    failureSchema,
  ]),
});

export const saveResearcherProfileRpc = defineRpc({
  name: "router-messages.onboarding.save-researcher-profile",
  input: z
    .object({
      researcher: researcherProfileSchema.nullable(),
    })
    .strict(),
  output: z.discriminatedUnion("ok", [
    z.object({
      ok,
      researcher: researcherProfileSchema.nullable(),
    }),
    failureSchema,
  ]),
});
