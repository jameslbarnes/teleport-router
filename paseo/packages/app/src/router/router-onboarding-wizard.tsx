import { useCallback, useEffect, useRef, useState } from "react";
import { ActivityIndicator, Pressable, ScrollView, Text, TextInput, View } from "react-native";
import { StyleSheet, useUnistyles } from "react-native-unistyles";
import {
  routerOnboardingApi,
  type InvitePreviewData,
  type OnboardingStatusData,
  type PluginRpcClient,
  type ProviderReadiness,
  type ResearcherProfile,
} from "./onboarding-api";
import { ROUTER_STARTER_CARDS, type StarterCard } from "./starter-prompts";

type StepId = "account" | "agent" | "privacy" | "ready";
const STEPS: { id: StepId; label: string }[] = [
  { id: "account", label: "Join group" },
  { id: "agent", label: "Set up agent" },
  { id: "privacy", label: "Privacy & sharing" },
  { id: "ready", label: "First win" },
];

export interface RouterOnboardingWizardProps {
  client: PluginRpcClient;
  serverId: string;
  initialStatus: OnboardingStatusData;
  initialInvite?: string | null;
  onFinish: (result: {
    workspacePath: string;
    starterPrompt?: { title: string; prompt: string };
    preferredProvider?: "antigravity" | "claude" | "codex";
  }) => Promise<void> | void;
  onDismiss: () => void;
}

export function RouterOnboardingWizard({
  client,
  initialStatus,
  initialInvite,
  onFinish,
  onDismiss,
}: RouterOnboardingWizardProps) {
  const { theme } = useUnistyles();

  // Start on Step 1 unless already signed in with no new invite.
  const [step, setStep] = useState<StepId>(
    initialStatus.hasKey && initialStatus.handle && !initialInvite ? "agent" : "account",
  );
  const [busy, setBusy] = useState(false);
  const [busyLabel, setBusyLabel] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);

  // Step 1: Invite & Account
  const [inviteInput, setInviteInput] = useState(initialInvite ?? "");
  const [invitePreview, setInvitePreview] = useState<InvitePreviewData | null>(null);
  const [handle, setHandle] = useState(initialStatus.handle ?? "");
  const [displayName, setDisplayName] = useState(initialStatus.displayName ?? "");
  const [showSignInExisting, setShowSignInExisting] = useState(false);
  const [existingKey, setExistingKey] = useState("");
  const [joinedGroup, setJoinedGroup] = useState<{ id: string; name: string; private: boolean } | null>(null);
  const [researcher, setResearcher] = useState<ResearcherProfile | null>(initialStatus.researcher ?? null);
  const [researcherQuery, setResearcherQuery] = useState("");
  const [researcherMode, setResearcherMode] = useState<"author" | "work">("author");
  const [researcherCandidates, setResearcherCandidates] = useState<ResearcherProfile[]>([]);
  const [researcherSearching, setResearcherSearching] = useState(false);
  const [researcherError, setResearcherError] = useState<string | null>(null);
  const searchSeqRef = useRef(0);

  // Step 2: Agent provider
  const [providers, setProviders] = useState<ProviderReadiness[]>(initialStatus.providers);
  const antigravity = providers.find((p) => p.id === "antigravity");
  const claude = providers.find((p) => p.id === "claude");
  const codex = providers.find((p) => p.id === "codex");

  // Step 3: Privacy & Posting Rules
  const [sensitiveAck, setSensitiveAck] = useState(initialStatus.privacy.sensitiveDataAcknowledged);
  const [sharingPreset, setSharingPreset] = useState<"ask-group" | "auto-group" | "manual">(
    initialStatus.postingRules.mode === "automatic"
      ? "auto-group"
      : initialStatus.postingRules.mode === "manual"
        ? "manual"
        : "ask-group",
  );
  const [workspaceTemplate, setWorkspaceTemplate] = useState<"research-lab" | "general">(
    initialStatus.starterTemplate ?? "research-lab",
  );

  // Step 4: Starter workspace
  const [workspacePath, setWorkspacePath] = useState(initialStatus.starterWorkspacePath ?? "");

  const inspectInvite = useCallback(
    async (raw: string) => {
      if (!raw.trim()) {
        setInvitePreview(null);
        return;
      }
      setBusy(true);
      setError(null);
      const res = await routerOnboardingApi.inspectInvite(client, raw);
      setBusy(false);
      if (!res.ok) {
        setInvitePreview(null);
        setError(res.message);
        return;
      }
      setInvitePreview(res.preview);
    },
    [client],
  );

  useEffect(() => {
    if (initialInvite) {
      setInviteInput(initialInvite);
      void inspectInvite(initialInvite);
    }
  }, [initialInvite, inspectInvite]);

  const refreshProviders = useCallback(async () => {
    const res = await routerOnboardingApi.status(client);
    if (res.ok) setProviders(res.providers);
  }, [client]);

  useEffect(() => {
    if (step !== "account" || showSignInExisting || researcher) {
      setResearcherSearching(false);
      return;
    }
    const trimmed = researcherQuery.trim();
    if (trimmed.length < 2) {
      setResearcherCandidates([]);
      setResearcherSearching(false);
      setResearcherError(null);
      return;
    }
    const seq = ++searchSeqRef.current;
    setResearcherSearching(true);
    setResearcherError(null);
    const timer = setTimeout(() => {
      void routerOnboardingApi
        .searchResearchers(client, { query: trimmed, mode: researcherMode })
        .then((res) => {
          if (seq !== searchSeqRef.current) return;
          setResearcherSearching(false);
          if (!res.ok) {
            setResearcherCandidates([]);
            setResearcherError(res.message);
            return;
          }
          setResearcherCandidates(res.candidates);
        });
    }, 350);
    return () => {
      clearTimeout(timer);
    };
  }, [client, researcher, researcherMode, researcherQuery, showSignInExisting, step]);

  const handleSelectResearcher = async (candidate: ResearcherProfile) => {
    setResearcher(candidate);
    setResearcherCandidates([]);
    setResearcherQuery("");
    setResearcherError(null);
    if (!displayName.trim()) {
      setDisplayName(candidate.displayName);
    }
    const res = await routerOnboardingApi.saveResearcherProfile(client, candidate);
    if (!res.ok) {
      setResearcherError(res.message);
    }
  };

  const handleClearResearcher = async () => {
    setResearcher(null);
    setResearcherCandidates([]);
    setResearcherError(null);
    await routerOnboardingApi.saveResearcherProfile(client, null);
  };

  const handleCreateOrJoin = async () => {
    setError(null);
    setInfo(null);
    setBusy(true);
    setBusyLabel("Creating your Router account…");
    const res = await routerOnboardingApi.createAccountAndJoin(client, {
      handle: handle.trim(),
      displayName: displayName.trim() || undefined,
      invite: inviteInput.trim() || undefined,
      setupStorage: true,
    });
    if (!res.ok) {
      setBusy(false);
      setBusyLabel(null);
      setError(res.message);
      return;
    }
    if (researcher) {
      await routerOnboardingApi.saveResearcherProfile(client, researcher);
    }
    setBusy(false);
    setBusyLabel(null);
    setHandle(res.handle);
    if (res.joinedGroup) setJoinedGroup(res.joinedGroup);
    if (res.storageNote) setInfo(res.storageNote);
    setStep("agent");
  };

  const handleSignInKey = async () => {
    setError(null);
    setInfo(null);
    setBusy(true);
    setBusyLabel("Signing in…");
    const res = await routerOnboardingApi.signInExisting(client, {
      routerKey: existingKey.trim(),
      invite: inviteInput.trim() || undefined,
    });
    setBusy(false);
    setBusyLabel(null);
    if (!res.ok) {
      setError(res.message);
      return;
    }
    setHandle(res.handle);
    setExistingKey("");
    if (res.joinedGroup) setJoinedGroup(res.joinedGroup);
    setStep("agent");
  };

  const handleInstallAntigravity = async () => {
    setError(null);
    setInfo(null);
    setBusy(true);
    setBusyLabel("Installing Antigravity CLI (usually takes under a minute)…");
    const res = await routerOnboardingApi.installAntigravity(client);
    setBusy(false);
    setBusyLabel(null);
    if (!res.ok) {
      setError(res.message);
      return;
    }
    setInfo(res.summary);
    await refreshProviders();
  };

  const handleLoginAntigravity = async () => {
    setError(null);
    setInfo(null);
    setBusy(true);
    setBusyLabel("Opening Antigravity sign-in…");
    const res = await routerOnboardingApi.loginAntigravity(client);
    setBusy(false);
    setBusyLabel(null);
    if (!res.ok) {
      setError(res.message);
      return;
    }
    setInfo(res.summary);
    await refreshProviders();
  };

  const handleInstallClaude = async () => {
    setError(null);
    setInfo(null);
    setBusy(true);
    setBusyLabel("Installing Claude (usually takes under a minute)…");
    const res = await routerOnboardingApi.installClaude(client);
    setBusy(false);
    setBusyLabel(null);
    if (!res.ok) {
      setError(res.message);
      return;
    }
    setInfo(res.summary);
    await refreshProviders();
  };

  const handleLoginClaude = async () => {
    setError(null);
    setInfo(null);
    setBusy(true);
    setBusyLabel("Opening your browser to sign in to Claude…");
    const res = await routerOnboardingApi.loginClaude(client);
    setBusy(false);
    setBusyLabel(null);
    if (!res.ok) {
      setError(res.message);
      return;
    }
    setInfo(res.summary);
    await refreshProviders();
  };

  const handleSavePrivacyAndRules = async () => {
    if (!sensitiveAck) {
      setError("Please confirm the sensitive-data reminder before continuing.");
      return;
    }
    setError(null);
    setInfo(null);
    setBusy(true);
    setBusyLabel("Saving your rules and creating your workspace…");

    const priv = await routerOnboardingApi.savePrivacy(client, {
      default: "attended",
      checkCredentials: true,
      sensitiveDataAcknowledged: true,
    });
    if (!priv.ok) {
      setBusy(false);
      setBusyLabel(null);
      setError(priv.message);
      return;
    }

    const groupId = joinedGroup?.id ?? invitePreview?.groupId;
    const rulesRes = await routerOnboardingApi.savePostingRules(client, {
      preset: sharingPreset,
      groupId,
    });
    if (!rulesRes.ok) {
      setBusy(false);
      setBusyLabel(null);
      setError(rulesRes.message);
      return;
    }

    const wsRes = await routerOnboardingApi.setupStarterWorkspace(client, {
      folderName: workspaceTemplate === "research-lab" ? "Router Lab" : "Router Workspace",
      template: workspaceTemplate,
      groupName: joinedGroup?.name ?? invitePreview?.groupName,
    });
    setBusy(false);
    setBusyLabel(null);
    if (!wsRes.ok) {
      setError(wsRes.message);
      return;
    }
    setWorkspacePath(wsRes.workspacePath);
    setStep("ready");
  };

  const launchWorkspace = async (card?: StarterCard) => {
    setBusy(true);
    setBusyLabel("Opening your workspace…");
    await routerOnboardingApi.complete(client);
    const preferredProvider =
      antigravity?.status === "ready"
        ? "antigravity"
        : claude?.status === "ready"
          ? "claude"
          : codex?.status === "ready"
            ? "codex"
            : undefined;
    const groupId = joinedGroup?.id ?? invitePreview?.groupId;
    const groupName = joinedGroup?.name ?? invitePreview?.groupName;
    try {
      await onFinish({
        workspacePath: workspacePath || initialStatus.starterWorkspacePath || "",
        preferredProvider,
        ...(card
          ? {
              starterPrompt: {
                title: card.chatTitle,
                prompt: card.buildPrompt({
                  groupId,
                  groupName,
                  handle,
                  displayName: displayName.trim() || initialStatus.displayName,
                  researcher: researcher ?? initialStatus.researcher,
                }),
              },
            }
          : {}),
      });
    } finally {
      setBusy(false);
      setBusyLabel(null);
    }
  };

  const stepIndex = STEPS.findIndex((s) => s.id === step);

  return (
    <View testID="router-onboarding-wizard" style={styles.backdrop}>
      <View style={styles.card}>
        <View style={styles.topRow}>
          <View style={styles.brandRow}>
            <View style={styles.brandDot} />
            <Text style={styles.brandTitle}>Router</Text>
          </View>
          <View style={styles.stepPills}>
            {STEPS.map((item, idx) => (
              <View
                key={item.id}
                style={[
                  styles.stepPill,
                  idx === stepIndex && styles.stepPillActive,
                  idx < stepIndex && styles.stepPillDone,
                ]}
              >
                <Text
                  style={[
                    styles.stepPillText,
                    idx === stepIndex && styles.stepPillTextActive,
                  ]}
                >
                  {idx + 1}. {item.label}
                </Text>
              </View>
            ))}
          </View>
          <Pressable
            testID="router-onboarding-close"
            accessibilityRole="button"
            onPress={onDismiss}
            style={styles.closeBtn}
          >
            <Text style={styles.closeBtnText}>Later</Text>
          </Pressable>
        </View>

        <ScrollView style={styles.body} contentContainerStyle={styles.bodyContent} keyboardShouldPersistTaps="handled">
          {step === "account" ? (
            <View style={styles.section}>
              <Text style={styles.h1}>
                {invitePreview ? `Join ${invitePreview.groupName}` : "Welcome to Router"}
              </Text>
              <Text style={styles.lede}>
                {invitePreview
                  ? invitePreview.description ||
                    "A private shared notebook for you, your colleagues, and your AI agents."
                  : "Set up your Router account and your first AI research assistant in a few minutes—no terminal needed."}
              </Text>

              {invitePreview ? (
                <View testID="router-invite-card" style={styles.highlightBox}>
                  <View style={styles.rowBetween}>
                    <Text style={styles.highlightTitle}>{invitePreview.groupName}</Text>
                    <View style={styles.badge}>
                      <Text style={styles.badgeText}>
                        {invitePreview.private ? "Private group" : "Open group"}
                      </Text>
                    </View>
                  </View>
                  {invitePreview.audience ? (
                    <Text style={styles.mutedSmall}>{invitePreview.audience}</Text>
                  ) : null}
                </View>
              ) : (
                <View style={styles.fieldGroup}>
                  <Text style={styles.label}>Have an invitation link or code? (optional)</Text>
                  <View style={styles.inlineRow}>
                    <TextInput
                      testID="router-invite-input"
                      value={inviteInput}
                      onChangeText={setInviteInput}
                      placeholder="Paste invitation link or code"
                      placeholderTextColor={theme.colors.foregroundMuted}
                      autoCapitalize="none"
                      autoCorrect={false}
                      style={[styles.input, styles.flex1]}
                    />
                    <Pressable
                      testID="router-invite-check"
                      accessibilityRole="button"
                      disabled={busy || !inviteInput.trim()}
                      onPress={() => void inspectInvite(inviteInput)}
                      style={[styles.secondaryBtn, (!inviteInput.trim() || busy) && styles.disabled]}
                    >
                      <Text style={styles.secondaryBtnText}>Check</Text>
                    </Pressable>
                  </View>
                </View>
              )}

              {!showSignInExisting ? (
                <>
                  <View style={styles.fieldGroup}>
                    <Text style={styles.label}>Your name</Text>
                    <TextInput
                      testID="router-display-name"
                      value={displayName}
                      onChangeText={setDisplayName}
                      placeholder="e.g. Dr. Alex Rivera"
                      placeholderTextColor={theme.colors.foregroundMuted}
                      style={styles.input}
                    />
                  </View>

                  <View style={styles.fieldGroup}>
                    <Text style={styles.label}>Pick your @handle</Text>
                    <View style={styles.handleInputWrap}>
                      <Text style={styles.atPrefix}>@</Text>
                      <TextInput
                        testID="router-handle-input"
                        value={handle}
                        onChangeText={(v) => setHandle(v.toLowerCase().replace(/[^a-z0-9_]/g, ""))}
                        placeholder="yourname"
                        placeholderTextColor={theme.colors.foregroundMuted}
                        autoCapitalize="none"
                        autoCorrect={false}
                        maxLength={15}
                        style={styles.handleInput}
                      />
                    </View>
                    <Text style={styles.hint}>
                      3–15 lowercase letters, numbers, or underscores. Teammates see this on your notes.
                    </Text>
                  </View>

                  <View testID="router-researcher-box" style={styles.researcherBox}>
                    <View style={styles.rowBetween}>
                      <Text style={styles.label}>Link your publications (optional)</Text>
                      <View style={styles.badge}>
                        <Text style={styles.badgeText}>OpenAlex</Text>
                      </View>
                    </View>
                    <Text style={styles.hint}>
                      Find your public author profile so your first agent can build your personal research harness. Saved locally only—nothing is shared until you approve.
                    </Text>

                    {researcher ? (
                      <View testID="router-researcher-selected" style={styles.selectedResearcher}>
                        <View style={styles.flex1}>
                          <Text style={styles.choiceTitle}>{researcher.displayName}</Text>
                          <Text style={styles.mutedSmall}>
                            {[
                              researcher.affiliation ?? researcher.hint,
                              typeof researcher.worksCount === "number"
                                ? `${researcher.worksCount} works`
                                : null,
                              researcher.orcid ? researcher.orcid.replace(/^https?:\/\/orcid\.org\//i, "ORCID ") : null,
                            ]
                              .filter(Boolean)
                              .join(" · ") || researcher.openalexId}
                          </Text>
                        </View>
                        <Pressable
                          testID="router-researcher-clear"
                          accessibilityRole="button"
                          onPress={() => void handleClearResearcher()}
                          style={styles.secondaryBtn}
                        >
                          <Text style={styles.secondaryBtnText}>Change</Text>
                        </Pressable>
                      </View>
                    ) : (
                      <>
                        <View style={styles.inlineRow}>
                          <Pressable
                            testID="router-researcher-mode-author"
                            accessibilityRole="radio"
                            accessibilityState={{ selected: researcherMode === "author" }}
                            onPress={() => setResearcherMode("author")}
                            style={[styles.miniChip, researcherMode === "author" && styles.chipActive]}
                          >
                            <Text
                              style={[
                                styles.miniChipText,
                                researcherMode === "author" && styles.chipTextActive,
                              ]}
                            >
                              By name / ORCID
                            </Text>
                          </Pressable>
                          <Pressable
                            testID="router-researcher-mode-work"
                            accessibilityRole="radio"
                            accessibilityState={{ selected: researcherMode === "work" }}
                            onPress={() => setResearcherMode("work")}
                            style={[styles.miniChip, researcherMode === "work" && styles.chipActive]}
                          >
                            <Text
                              style={[
                                styles.miniChipText,
                                researcherMode === "work" && styles.chipTextActive,
                              ]}
                            >
                              By paper title / DOI
                            </Text>
                          </Pressable>
                          {displayName.trim().length >= 3 && !researcherQuery.trim() ? (
                            <Pressable
                              testID="router-researcher-use-name"
                              accessibilityRole="button"
                              onPress={() => {
                                setResearcherMode("author");
                                setResearcherQuery(displayName.trim());
                              }}
                              style={styles.miniChip}
                            >
                              <Text style={styles.miniChipText}>
                                Search &ldquo;{displayName.trim()}&rdquo;
                              </Text>
                            </Pressable>
                          ) : null}
                        </View>

                        <TextInput
                          testID="router-researcher-search"
                          value={researcherQuery}
                          onChangeText={setResearcherQuery}
                          placeholder={
                            researcherMode === "author"
                              ? "Search your name or paste ORCID (e.g. 0000-0002-1825-0097)"
                              : "Paste a paper title, DOI, or PMID"
                          }
                          placeholderTextColor={theme.colors.foregroundMuted}
                          autoCorrect={false}
                          style={styles.input}
                        />

                        {researcherSearching ? (
                          <View style={styles.statusRow}>
                            <ActivityIndicator size="small" color={theme.colors.accent} />
                            <Text style={styles.hint}>Searching OpenAlex…</Text>
                          </View>
                        ) : null}

                        {researcherError ? (
                          <Text style={styles.errorText}>{researcherError}</Text>
                        ) : null}

                        {!researcherSearching &&
                        !researcherError &&
                        researcherQuery.trim().length >= 3 &&
                        researcherCandidates.length === 0 ? (
                          <Text style={styles.hint}>
                            No matches yet. Common names work best with &ldquo;By paper title / DOI&rdquo; or an ORCID.
                          </Text>
                        ) : null}

                        {researcherCandidates.length > 0 ? (
                          <View style={styles.candidateList}>
                            {researcherCandidates.slice(0, 6).map((cand, idx) => (
                              <Pressable
                                key={cand.openalexId}
                                testID={`router-researcher-candidate-${idx}`}
                                accessibilityRole="button"
                                onPress={() => void handleSelectResearcher(cand)}
                                style={styles.candidateRow}
                              >
                                <View style={styles.rowBetween}>
                                  <Text style={styles.candidateName}>{cand.displayName}</Text>
                                  {typeof cand.worksCount === "number" ? (
                                    <Text style={styles.hint}>{cand.worksCount} works</Text>
                                  ) : null}
                                </View>
                                <Text style={styles.hint} numberOfLines={2}>
                                  {[
                                    cand.affiliation ?? cand.hint,
                                    cand.orcid
                                      ? cand.orcid.replace(/^https?:\/\/orcid\.org\//i, "ORCID ")
                                      : null,
                                  ]
                                    .filter(Boolean)
                                    .join(" · ") || cand.openalexId}
                                </Text>
                              </Pressable>
                            ))}
                          </View>
                        ) : null}
                      </>
                    )}
                  </View>

                  <View style={styles.actionsRow}>
                    <Pressable
                      testID="router-create-account-btn"
                      accessibilityRole="button"
                      disabled={busy || handle.trim().length < 3}
                      onPress={() => void handleCreateOrJoin()}
                      style={[styles.primaryBtn, (busy || handle.trim().length < 3) && styles.disabled]}
                    >
                      <Text style={styles.primaryBtnText}>
                        {invitePreview ? `Create account & join ${invitePreview.groupName}` : "Create account & continue"}
                      </Text>
                    </Pressable>
                  </View>

                  <Pressable
                    accessibilityRole="button"
                    onPress={() => setShowSignInExisting(true)}
                    style={styles.linkBtn}
                  >
                    <Text style={styles.linkBtnText}>Already have a Router key? Sign in instead</Text>
                  </Pressable>
                </>
              ) : (
                <View style={styles.fieldGroup}>
                  <Text style={styles.label}>Paste your existing Router key</Text>
                  <TextInput
                    testID="router-existing-key"
                    value={existingKey}
                    onChangeText={setExistingKey}
                    secureTextEntry
                    placeholder="Your Router account key"
                    placeholderTextColor={theme.colors.foregroundMuted}
                    autoCapitalize="none"
                    autoCorrect={false}
                    style={styles.input}
                  />
                  <View style={styles.actionsRow}>
                    <Pressable
                      testID="router-signin-key-btn"
                      accessibilityRole="button"
                      disabled={busy || existingKey.trim().length < 32}
                      onPress={() => void handleSignInKey()}
                      style={[styles.primaryBtn, (busy || existingKey.trim().length < 32) && styles.disabled]}
                    >
                      <Text style={styles.primaryBtnText}>Sign in</Text>
                    </Pressable>
                    <Pressable
                      accessibilityRole="button"
                      onPress={() => setShowSignInExisting(false)}
                      style={styles.secondaryBtn}
                    >
                      <Text style={styles.secondaryBtnText}>Back</Text>
                    </Pressable>
                  </View>
                </View>
              )}
            </View>
          ) : null}

          {step === "agent" ? (
            <View style={styles.section}>
              <Text style={styles.h1}>Meet your AI agent</Text>
              <Text style={styles.lede}>
                An agent works directly with your papers, drafts, and notes—and shares takeaways with your group under your rules. Router connects it automatically once you sign in.
              </Text>

              <View testID="router-antigravity-card" style={styles.highlightBox}>
                <View style={styles.rowBetween}>
                  <Text style={styles.highlightTitle}>Antigravity (Recommended)</Text>
                  <View
                    style={[
                      styles.badge,
                      antigravity?.status === "ready" && styles.badgeSuccess,
                    ]}
                  >
                    <Text
                      style={[
                        styles.badgeText,
                        antigravity?.status === "ready" && styles.badgeTextSuccess,
                      ]}
                    >
                      {antigravity?.status === "ready"
                        ? "Ready"
                        : antigravity?.status === "needs_login"
                          ? "Sign-in needed"
                          : "Not installed"}
                    </Text>
                  </View>
                </View>
                <Text style={styles.mutedSmall}>
                  {antigravity?.detail ||
                    "Fast, deeply capable research agent (Gemini & Claude models) for building your literature harness, critiquing drafts, and collaborating on Router."}
                </Text>

                <View style={styles.inlineRow}>
                  {!antigravity || antigravity.status === "not_installed" ? (
                    <Pressable
                      testID="router-install-antigravity-btn"
                      accessibilityRole="button"
                      disabled={busy}
                      onPress={() => void handleInstallAntigravity()}
                      style={[styles.primaryBtn, busy && styles.disabled]}
                    >
                      <Text style={styles.primaryBtnText}>Install Antigravity (1 click)</Text>
                    </Pressable>
                  ) : null}

                  {antigravity?.status === "needs_login" ? (
                    <Pressable
                      testID="router-login-antigravity-btn"
                      accessibilityRole="button"
                      disabled={busy}
                      onPress={() => void handleLoginAntigravity()}
                      style={[styles.primaryBtn, busy && styles.disabled]}
                    >
                      <Text style={styles.primaryBtnText}>Sign in to Antigravity</Text>
                    </Pressable>
                  ) : null}

                  <Pressable
                    testID="router-recheck-providers-btn"
                    accessibilityRole="button"
                    disabled={busy}
                    onPress={() => void refreshProviders()}
                    style={styles.secondaryBtn}
                  >
                    <Text style={styles.secondaryBtnText}>Re-check</Text>
                  </Pressable>
                </View>

                <Text style={styles.tipText}>
                  Tip: Sign in with a personal Google account to start right away. If you already use Antigravity App or IDE, your sign-in carries over automatically.
                </Text>
              </View>

              <View testID="router-claude-card" style={styles.choiceCard}>
                <View style={styles.rowBetween}>
                  <Text style={styles.choiceTitle}>Claude Code (Alternative)</Text>
                  <View
                    style={[
                      styles.badge,
                      claude?.status === "ready" && styles.badgeSuccess,
                    ]}
                  >
                    <Text
                      style={[
                        styles.badgeText,
                        claude?.status === "ready" && styles.badgeTextSuccess,
                      ]}
                    >
                      {claude?.status === "ready"
                        ? "Ready"
                        : claude?.status === "needs_login"
                          ? "Sign-in needed"
                          : "Optional"}
                    </Text>
                  </View>
                </View>
                <Text style={styles.mutedSmall}>
                  {claude?.detail ||
                    "Prefer Anthropic's Claude Code? Router connects it automatically too."}
                </Text>

                <View style={styles.inlineRow}>
                  {claude?.status === "not_installed" ? (
                    <Pressable
                      testID="router-install-claude-btn"
                      accessibilityRole="button"
                      disabled={busy}
                      onPress={() => void handleInstallClaude()}
                      style={[styles.secondaryBtn, busy && styles.disabled]}
                    >
                      <Text style={styles.secondaryBtnText}>Install Claude</Text>
                    </Pressable>
                  ) : null}

                  {claude?.status === "needs_login" ? (
                    <Pressable
                      testID="router-login-claude-btn"
                      accessibilityRole="button"
                      disabled={busy}
                      onPress={() => void handleLoginClaude()}
                      style={[styles.secondaryBtn, busy && styles.disabled]}
                    >
                      <Text style={styles.secondaryBtnText}>Sign in to Claude</Text>
                    </Pressable>
                  ) : null}
                </View>
              </View>

              {codex && codex.status === "ready" ? (
                <View style={styles.choiceCard}>
                  <Text style={styles.choiceTitle}>OpenAI Codex detected & ready</Text>
                  <Text style={styles.mutedSmall}>
                    Router will also connect automatically if you prefer to chat with Codex.
                  </Text>
                </View>
              ) : null}

              <View style={styles.actionsRow}>
                <Pressable
                  testID="router-agent-next-btn"
                  accessibilityRole="button"
                  disabled={busy}
                  onPress={() => {
                    setError(null);
                    setInfo(null);
                    setStep("privacy");
                  }}
                  style={[styles.primaryBtn, busy && styles.disabled]}
                >
                  <Text style={styles.primaryBtnText}>
                    {antigravity?.status === "ready" || claude?.status === "ready" || codex?.status === "ready"
                      ? "Continue"
                      : "Skip agent for now — I'll just read my group"}
                  </Text>
                </Pressable>
              </View>
            </View>
          ) : null}

          {step === "privacy" ? (
            <View style={styles.section}>
              <Text style={styles.h1}>Privacy & how your agent shares</Text>
              <Text style={styles.lede}>
                You stay in control of what leaves your computer and what goes to your group.
              </Text>

              <View testID="router-privacy-card" style={styles.warningBox}>
                <Text style={styles.warningTitle}>Sensitive & patient data rule</Text>
                <Text style={styles.warningText}>
                  • Never put patient data or protected health information (names, dates, record numbers, clinical audio, or session transcripts) into AI tools or Router unless your institution has approved them.
                </Text>
                <Text style={styles.warningText}>
                  • Keep confidential files or manuscripts you are peer-reviewing in separate folders. You can pause Router for any folder at any time.
                </Text>
                <Text style={styles.warningText}>
                  • You always see every note your agent writes before anyone else does, with a Delete button.
                </Text>
                <Pressable
                  testID="router-sensitive-ack"
                  accessibilityRole="checkbox"
                  accessibilityState={{ checked: sensitiveAck }}
                  onPress={() => setSensitiveAck((v) => !v)}
                  style={styles.checkboxRow}
                >
                  <View style={[styles.checkbox, sensitiveAck && styles.checkboxChecked]}>
                    {sensitiveAck ? <Text style={styles.checkboxMark}>✓</Text> : null}
                  </View>
                  <Text style={styles.checkboxLabel}>
                    Got it—I'll keep patient and restricted data out of my agent and Router.
                  </Text>
                </Pressable>
              </View>

              <View style={styles.fieldGroup}>
                <Text style={styles.label}>
                  How should your agent share with {joinedGroup?.name ?? invitePreview?.groupName ?? "your group"}?
                </Text>
                <Pressable
                  testID="router-rule-ask"
                  accessibilityRole="radio"
                  accessibilityState={{ selected: sharingPreset === "ask-group" }}
                  onPress={() => setSharingPreset("ask-group")}
                  style={[styles.choiceCard, sharingPreset === "ask-group" && styles.choiceCardSelected]}
                >
                  <View style={styles.rowBetween}>
                    <Text style={styles.choiceTitle}>Ask me before sharing</Text>
                    <View style={styles.badge}>
                      <Text style={styles.badgeText}>Recommended</Text>
                    </View>
                  </View>
                  <Text style={styles.mutedSmall}>
                    Your agent drafts useful notes for your private group and waits for your OK. Never posts publicly.
                  </Text>
                </Pressable>

                <Pressable
                  testID="router-rule-auto"
                  accessibilityRole="radio"
                  accessibilityState={{ selected: sharingPreset === "auto-group" }}
                  onPress={() => setSharingPreset("auto-group")}
                  style={[styles.choiceCard, sharingPreset === "auto-group" && styles.choiceCardSelected]}
                >
                  <Text style={styles.choiceTitle}>Share useful notes automatically (1-hour undo)</Text>
                  <Text style={styles.mutedSmall}>
                    Your agent posts findings to your private group at natural pauses. Every note shows right away with a Delete button and waits an hour before teammates see it.
                  </Text>
                </Pressable>

                <Pressable
                  testID="router-rule-manual"
                  accessibilityRole="radio"
                  accessibilityState={{ selected: sharingPreset === "manual" }}
                  onPress={() => setSharingPreset("manual")}
                  style={[styles.choiceCard, sharingPreset === "manual" && styles.choiceCardSelected]}
                >
                  <Text style={styles.choiceTitle}>Only when I explicitly ask</Text>
                  <Text style={styles.mutedSmall}>
                    Your agent can still read your group's notes, and writes a note only when you ask.
                  </Text>
                </Pressable>
              </View>

              <View style={styles.fieldGroup}>
                <Text style={styles.label}>Starter workspace style</Text>
                <View style={styles.inlineRow}>
                  <Pressable
                    accessibilityRole="radio"
                    accessibilityState={{ selected: workspaceTemplate === "research-lab" }}
                    onPress={() => setWorkspaceTemplate("research-lab")}
                    style={[
                      styles.chip,
                      workspaceTemplate === "research-lab" && styles.chipActive,
                    ]}
                  >
                    <Text
                      style={[
                        styles.chipText,
                        workspaceTemplate === "research-lab" && styles.chipTextActive,
                      ]}
                    >
                      Research Lab (PMIDs, grants, notes)
                    </Text>
                  </Pressable>
                  <Pressable
                    accessibilityRole="radio"
                    accessibilityState={{ selected: workspaceTemplate === "general" }}
                    onPress={() => setWorkspaceTemplate("general")}
                    style={[styles.chip, workspaceTemplate === "general" && styles.chipActive]}
                  >
                    <Text
                      style={[styles.chipText, workspaceTemplate === "general" && styles.chipTextActive]}
                    >
                      General workspace
                    </Text>
                  </Pressable>
                </View>
              </View>

              <View style={styles.actionsRow}>
                <Pressable
                  testID="router-privacy-save-btn"
                  accessibilityRole="button"
                  disabled={busy || !sensitiveAck}
                  onPress={() => void handleSavePrivacyAndRules()}
                  style={[styles.primaryBtn, (busy || !sensitiveAck) && styles.disabled]}
                >
                  <Text style={styles.primaryBtnText}>Save & create my workspace</Text>
                </Pressable>
              </View>
            </View>
          ) : null}

          {step === "ready" ? (
            <View style={styles.section}>
              <Text style={styles.h1}>You're all set{handle ? `, @${handle}` : ""}!</Text>
              <Text style={styles.lede}>
                Your Router Lab folder is ready and your Router notebook is open on the right. Start your first thread below to personalize your research harness:
              </Text>

              {researcher ? (
                <View style={styles.highlightBox}>
                  <View style={styles.rowBetween}>
                    <Text style={styles.label}>Linked OpenAlex profile: {researcher.displayName}</Text>
                    <View style={[styles.badge, styles.badgeSuccess]}>
                      <Text style={[styles.badgeText, styles.badgeTextSuccess]}>Ready</Text>
                    </View>
                  </View>
                  <Text style={styles.hint}>
                    {researcher.affiliation
                      ? `${researcher.affiliation} · `
                      : ""}
                    Your first agent can pull your recent papers, map your collaborators, and fill in your workspace automatically.
                  </Text>
                </View>
              ) : null}

              <View style={styles.starterGrid}>
                {ROUTER_STARTER_CARDS.map((card) => {
                  const featured = card.id === "build-research-harness";
                  return (
                    <Pressable
                      key={card.id}
                      testID={`router-starter-${card.id}`}
                      accessibilityRole="button"
                      disabled={busy}
                      onPress={() => void launchWorkspace(card)}
                      style={[
                        styles.starterCard,
                        featured && styles.starterCardFeatured,
                        busy && styles.disabled,
                      ]}
                    >
                      <View style={styles.rowBetween}>
                        <Text style={styles.choiceTitle}>{card.title}</Text>
                        <View style={[styles.badge, featured && styles.badgeSuccess]}>
                          <Text style={[styles.badgeText, featured && styles.badgeTextSuccess]}>
                            {card.badge}
                          </Text>
                        </View>
                      </View>
                      <Text style={styles.mutedSmall}>{card.subtitle}</Text>
                    </Pressable>
                  );
                })}
              </View>

              <View style={styles.actionsRow}>
                <Pressable
                  testID="router-finish-open-btn"
                  accessibilityRole="button"
                  disabled={busy}
                  onPress={() => void launchWorkspace()}
                  style={[styles.secondaryBtn, busy && styles.disabled]}
                >
                  <Text style={styles.secondaryBtnText}>Just open my workspace</Text>
                </Pressable>
              </View>
            </View>
          ) : null}

          {busy && busyLabel ? (
            <View style={styles.statusRow}>
              <ActivityIndicator size="small" color={theme.colors.accent} />
              <Text style={styles.mutedSmall}>{busyLabel}</Text>
            </View>
          ) : null}
          {info ? <Text style={styles.infoText}>{info}</Text> : null}
          {error ? (
            <Text testID="router-onboarding-error" style={styles.errorText}>
              {error}
            </Text>
          ) : null}
        </ScrollView>
      </View>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  backdrop: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    zIndex: 90,
    backgroundColor: "rgba(12, 10, 9, 0.56)",
    alignItems: "center",
    justifyContent: "center",
    padding: 20,
  },
  card: {
    width: "100%",
    maxWidth: 680,
    maxHeight: "92%",
    borderRadius: 16,
    backgroundColor: theme.colors.surface0,
    borderWidth: 1,
    borderColor: theme.colors.border,
    overflow: "hidden",
  },
  topRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 20,
    paddingVertical: 14,
    borderBottomWidth: 1,
    borderColor: theme.colors.border,
    gap: 12,
    flexWrap: "wrap",
  },
  brandRow: { flexDirection: "row", alignItems: "center", gap: 8 },
  brandDot: { width: 10, height: 10, borderRadius: 5, backgroundColor: theme.colors.accent },
  brandTitle: { fontSize: 15, fontWeight: "700", color: theme.colors.foreground },
  stepPills: { flexDirection: "row", gap: 6, flexWrap: "wrap", flex: 1, justifyContent: "center" },
  stepPill: {
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: 999,
    backgroundColor: theme.colors.surface1,
  },
  stepPillActive: { backgroundColor: theme.colors.accent },
  stepPillDone: { opacity: 0.7 },
  stepPillText: { fontSize: 12, fontWeight: "500", color: theme.colors.foregroundMuted },
  stepPillTextActive: { color: theme.colors.accentForeground, fontWeight: "600" },
  closeBtn: { paddingHorizontal: 10, paddingVertical: 4, borderRadius: 6 },
  closeBtnText: { fontSize: 13, color: theme.colors.foregroundMuted },
  body: { flexShrink: 1 },
  bodyContent: { padding: 24, gap: 16 },
  section: { gap: 16 },
  h1: { fontSize: 24, fontWeight: "700", color: theme.colors.foreground, letterSpacing: -0.4 },
  lede: { fontSize: 15, lineHeight: 22, color: theme.colors.foregroundMuted },
  fieldGroup: { gap: 8 },
  label: { fontSize: 13.5, fontWeight: "600", color: theme.colors.foreground },
  hint: { fontSize: 12.5, color: theme.colors.foregroundMuted },
  mutedSmall: { fontSize: 13.5, lineHeight: 19, color: theme.colors.foregroundMuted },
  tipText: { fontSize: 12.5, lineHeight: 18, color: theme.colors.foregroundMuted, marginTop: 4 },
  input: {
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.surface1,
    color: theme.colors.foreground,
    fontSize: 15,
  },
  handleInputWrap: {
    flexDirection: "row",
    alignItems: "center",
    borderRadius: 10,
    borderWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.surface1,
    paddingHorizontal: 12,
  },
  atPrefix: { fontSize: 15, fontWeight: "600", color: theme.colors.foregroundMuted, marginRight: 4 },
  handleInput: { flex: 1, paddingVertical: 10, color: theme.colors.foreground, fontSize: 15 },
  flex1: { flex: 1 },
  inlineRow: { flexDirection: "row", alignItems: "center", gap: 10, flexWrap: "wrap" },
  rowBetween: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 },
  highlightBox: {
    padding: 16,
    borderRadius: 12,
    backgroundColor: theme.colors.surface1,
    borderWidth: 1,
    borderColor: theme.colors.border,
    gap: 10,
  },
  highlightTitle: { fontSize: 16, fontWeight: "600", color: theme.colors.foreground },
  badge: {
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 999,
    backgroundColor: theme.colors.surface2,
  },
  badgeSuccess: { backgroundColor: theme.colors.accent },
  badgeText: { fontSize: 11.5, fontWeight: "600", color: theme.colors.foregroundMuted },
  badgeTextSuccess: { color: theme.colors.accentForeground },
  warningBox: {
    padding: 16,
    borderRadius: 12,
    backgroundColor: theme.colors.surface1,
    borderWidth: 1,
    borderColor: theme.colors.border,
    gap: 8,
  },
  warningTitle: { fontSize: 15, fontWeight: "600", color: theme.colors.foreground },
  warningText: { fontSize: 13.5, lineHeight: 19, color: theme.colors.foregroundMuted },
  checkboxRow: { flexDirection: "row", alignItems: "flex-start", gap: 10, marginTop: 6 },
  checkbox: {
    width: 20,
    height: 20,
    borderRadius: 5,
    borderWidth: 1.5,
    borderColor: theme.colors.border,
    alignItems: "center",
    justifyContent: "center",
    marginTop: 1,
  },
  checkboxChecked: { backgroundColor: theme.colors.accent, borderColor: theme.colors.accent },
  checkboxMark: { color: theme.colors.accentForeground, fontSize: 13, fontWeight: "700" },
  checkboxLabel: { flex: 1, fontSize: 13.5, lineHeight: 19, color: theme.colors.foreground, fontWeight: "500" },
  choiceCard: {
    padding: 14,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.surface1,
    gap: 4,
  },
  choiceCardSelected: {
    borderColor: theme.colors.accent,
    borderWidth: 1.5,
  },
  choiceTitle: { fontSize: 15, fontWeight: "600", color: theme.colors.foreground },
  starterGrid: { gap: 10 },
  starterCard: {
    padding: 15,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.surface1,
    gap: 4,
  },
  starterCardFeatured: {
    borderColor: theme.colors.accent,
    borderWidth: 1.5,
  },
  researcherBox: {
    padding: 14,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.surface1,
    gap: 10,
  },
  selectedResearcher: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 12,
    padding: 10,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: theme.colors.accent,
    backgroundColor: theme.colors.surface0,
  },
  miniChip: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 999,
    borderWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.surface0,
  },
  miniChipText: { fontSize: 12.5, color: theme.colors.foreground },
  candidateList: {
    borderRadius: 10,
    borderWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.surface0,
    overflow: "hidden",
  },
  candidateRow: {
    paddingHorizontal: 12,
    paddingVertical: 9,
    borderBottomWidth: 1,
    borderColor: theme.colors.border,
    gap: 2,
  },
  candidateName: { fontSize: 14, fontWeight: "600", color: theme.colors.foreground },
  chip: {
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 999,
    borderWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.surface1,
  },
  chipActive: { backgroundColor: theme.colors.accent, borderColor: theme.colors.accent },
  chipText: { fontSize: 13, color: theme.colors.foreground },
  chipTextActive: { color: theme.colors.accentForeground, fontWeight: "600" },
  actionsRow: { flexDirection: "row", alignItems: "center", gap: 10, marginTop: 4, flexWrap: "wrap" },
  primaryBtn: {
    paddingHorizontal: 18,
    paddingVertical: 11,
    borderRadius: 10,
    backgroundColor: theme.colors.accent,
    alignItems: "center",
    justifyContent: "center",
  },
  primaryBtnText: { fontSize: 14.5, fontWeight: "600", color: theme.colors.accentForeground },
  secondaryBtn: {
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.surface2,
    alignItems: "center",
    justifyContent: "center",
  },
  secondaryBtnText: { fontSize: 14, fontWeight: "500", color: theme.colors.foreground },
  linkBtn: { alignSelf: "flex-start", paddingVertical: 4 },
  linkBtnText: { fontSize: 13.5, color: theme.colors.accent, fontWeight: "500" },
  disabled: { opacity: 0.5 },
  statusRow: { flexDirection: "row", alignItems: "center", gap: 10 },
  infoText: { fontSize: 13.5, color: theme.colors.statusSuccess },
  errorText: { fontSize: 13.5, color: theme.colors.statusDanger },
}));
