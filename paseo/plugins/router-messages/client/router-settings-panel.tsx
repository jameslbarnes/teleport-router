import { useCallback, useEffect, useState } from "react";
import { Pressable, ScrollView, Switch, Text, TextInput, View } from "react-native";
import type { Colors } from "./format.js";
import type {
  PostingRulesSummary,
  PrivacySettingsSnapshot,
  ProviderReadiness,
} from "../shared/onboarding-contracts.js";

export interface RouterSettingsApi {
  loadStatus(): Promise<{
    ok: true;
    hasKey: boolean;
    handle?: string;
    displayName?: string;
    baseUrl: string;
    storageLinked: boolean;
    postingRules: PostingRulesSummary;
    privacy: PrivacySettingsSnapshot;
    providers: ProviderReadiness[];
  } | { ok: false; message: string }>;
  savePostingRules(input: { preset: "ask-group" | "auto-group" | "manual"; groupId?: string }): Promise<
    { ok: true; postingRules: PostingRulesSummary } | { ok: false; message: string }
  >;
  savePrivacy(input: {
    default?: "on" | "read" | "off" | "attended";
    neverSend?: string[];
    checkCredentials?: boolean;
  }): Promise<{ ok: true; privacy: PrivacySettingsSnapshot } | { ok: false; message: string }>;
  exportRecovery(password: string): Promise<
    { ok: true; savedPath: string; filename: string } | { ok: false; message: string }
  >;
  onOpenSetup?(): void;
}

export function RouterSettingsPanel({ api, colors }: { api: RouterSettingsApi; colors: Colors }) {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [handle, setHandle] = useState<string | undefined>();
  const [storageLinked, setStorageLinked] = useState(false);
  const [rules, setRules] = useState<PostingRulesSummary>({ saved: false });
  const [privacy, setPrivacy] = useState<PrivacySettingsSnapshot>({
    default: "attended",
    folders: {},
    neverSend: [],
    checkCredentials: true,
    sensitiveDataAcknowledged: false,
  });
  const [neverSendDraft, setNeverSendDraft] = useState("");
  const [backupPass, setBackupPass] = useState("");
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    const res = await api.loadStatus();
    if (!res.ok) {
      setError(res.message);
      setLoading(false);
      return;
    }
    setHandle(res.handle);
    setStorageLinked(res.storageLinked);
    setRules(res.postingRules);
    setPrivacy(res.privacy);
    setNeverSendDraft(res.privacy.neverSend.join(", "));
    setLoading(false);
  }, [api]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const primaryGroupId = rules.destinations?.[0]?.replace(/^#/, "");

  const setSharingPreset = async (preset: "ask-group" | "auto-group" | "manual") => {
    setBusy(true);
    setError(null);
    setNotice(null);
    const res = await api.savePostingRules({ preset, groupId: primaryGroupId });
    setBusy(false);
    if (!res.ok) {
      setError(res.message);
      return;
    }
    setRules(res.postingRules);
    setNotice("Saved how your agent shares notes.");
  };

  const setPrivacyDefault = async (mode: "attended" | "read" | "off") => {
    setBusy(true);
    setError(null);
    setNotice(null);
    const res = await api.savePrivacy({ default: mode });
    setBusy(false);
    if (!res.ok) {
      setError(res.message);
      return;
    }
    setPrivacy(res.privacy);
    setNotice("Updated local privacy setting.");
  };

  const saveNeverSend = async () => {
    setBusy(true);
    setError(null);
    setNotice(null);
    const words = neverSendDraft
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const res = await api.savePrivacy({ neverSend: words });
    setBusy(false);
    if (!res.ok) {
      setError(res.message);
      return;
    }
    setPrivacy(res.privacy);
    setNotice("Updated never-send words.");
  };

  const toggleCredCheck = async (value: boolean) => {
    const res = await api.savePrivacy({ checkCredentials: value });
    if (res.ok) setPrivacy(res.privacy);
  };

  const runBackup = async () => {
    if (backupPass.length < 12) {
      setError("Choose a recovery password of at least 12 characters.");
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    const res = await api.exportRecovery(backupPass);
    setBusy(false);
    if (!res.ok) {
      setError(res.message);
      return;
    }
    setBackupPass("");
    setNotice(`Saved encrypted recovery backup to ${res.savedPath}`);
  };

  const chip = (label: string, active: boolean, onPress: () => void, testID: string) => (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      disabled={busy}
      onPress={onPress}
      style={{
        paddingHorizontal: 10,
        paddingVertical: 6,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: active ? colors.accent : colors.border,
        backgroundColor: active ? colors.accent : colors.surface1,
        opacity: busy ? 0.6 : 1,
      }}
    >
      <Text
        style={{
          fontSize: 13,
          fontWeight: active ? "600" : "500",
          color: active ? colors.accentForeground : colors.foreground,
        }}
      >
        {label}
      </Text>
    </Pressable>
  );

  if (loading) {
    return (
      <View style={{ padding: 16 }}>
        <Text style={{ fontSize: 13, color: colors.foregroundMuted }}>Loading Router settings…</Text>
      </View>
    );
  }

  return (
    <ScrollView contentContainerStyle={{ padding: 16, gap: 16 }}>
      <View
        style={{
          padding: 12,
          borderRadius: 10,
          borderWidth: 1,
          borderColor: colors.border,
          backgroundColor: colors.surface1,
          gap: 6,
        }}
      >
        <Text style={{ fontSize: 14, fontWeight: "600", color: colors.foreground }}>
          {handle ? `Signed in as @${handle}` : "Router is not set up yet"}
        </Text>
        <Text style={{ fontSize: 12.5, color: colors.foregroundMuted }}>
          {handle
            ? storageLinked
              ? "Encrypted personal note storage is connected."
              : "Connected to Router. Keys are stored privately on this computer."
            : "Run the guided setup to join a group and connect your AI agent."}
        </Text>
        {api.onOpenSetup ? (
          <Pressable
            testID="router-settings-run-setup"
            accessibilityRole="button"
            onPress={api.onOpenSetup}
            style={{
              alignSelf: "flex-start",
              marginTop: 4,
              paddingHorizontal: 12,
              paddingVertical: 6,
              borderRadius: 8,
              backgroundColor: colors.accent,
            }}
          >
            <Text style={{ fontSize: 13, fontWeight: "600", color: colors.accentForeground }}>
              {handle ? "Open Setup & Agent Guide" : "Start Guided Setup"}
            </Text>
          </Pressable>
        ) : null}
      </View>

      {handle ? (
        <View style={{ gap: 8 }}>
          <Text style={{ fontSize: 13.5, fontWeight: "600", color: colors.foreground }}>
            How your agent shares notes
          </Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            {chip("Ask me first", rules.mode === "review", () => void setSharingPreset("ask-group"), "router-mode-ask")}
            {chip(
              "Auto to group (1h undo)",
              rules.mode === "automatic",
              () => void setSharingPreset("auto-group"),
              "router-mode-auto",
            )}
            {chip("Only when I ask", rules.mode === "manual", () => void setSharingPreset("manual"), "router-mode-manual")}
          </View>
          {rules.instructions ? (
            <Text style={{ fontSize: 12.5, lineHeight: 18, color: colors.foregroundMuted }}>
              {rules.instructions}
            </Text>
          ) : null}
        </View>
      ) : null}

      <View style={{ gap: 8 }}>
        <Text style={{ fontSize: 13.5, fontWeight: "600", color: colors.foreground }}>
          Privacy on this computer
        </Text>
        <Text style={{ fontSize: 12.5, color: colors.foregroundMuted }}>
          Controls when Router connects to your agents. These settings stay on this computer.
        </Text>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
          {chip(
            "Only active chats",
            privacy.default === "attended" || privacy.default === "on",
            () => void setPrivacyDefault("attended"),
            "router-privacy-attended",
          )}
          {chip("Read only", privacy.default === "read", () => void setPrivacyDefault("read"), "router-privacy-read")}
          {chip("Paused (Off)", privacy.default === "off", () => void setPrivacyDefault("off"), "router-privacy-off")}
        </View>

        <View style={{ flexDirection: "row", alignItems: "center", gap: 10, marginTop: 4 }}>
          <Text style={{ flex: 1, fontSize: 13, color: colors.foreground }}>
            Block API keys and passwords from leaving this computer
          </Text>
          <Switch value={privacy.checkCredentials} onValueChange={(v) => void toggleCredCheck(v)} />
        </View>

        <View style={{ gap: 6, marginTop: 4 }}>
          <Text style={{ fontSize: 12.5, fontWeight: "500", color: colors.foreground }}>
            Never-send words (comma separated)
          </Text>
          <View style={{ flexDirection: "row", gap: 8 }}>
            <TextInput
              testID="router-privacy-neversend"
              value={neverSendDraft}
              onChangeText={setNeverSendDraft}
              placeholder="e.g. PatientID, confidential project name"
              placeholderTextColor={colors.foregroundMuted}
              style={{
                flex: 1,
                paddingHorizontal: 10,
                paddingVertical: 6,
                borderRadius: 8,
                borderWidth: 1,
                borderColor: colors.border,
                backgroundColor: colors.surface0,
                color: colors.foreground,
                fontSize: 13,
              }}
            />
            <Pressable
              accessibilityRole="button"
              disabled={busy}
              onPress={() => void saveNeverSend()}
              style={{
                paddingHorizontal: 12,
                paddingVertical: 6,
                borderRadius: 8,
                borderWidth: 1,
                borderColor: colors.border,
                backgroundColor: colors.surface2,
                justifyContent: "center",
              }}
            >
              <Text style={{ fontSize: 13, fontWeight: "500", color: colors.foreground }}>Save</Text>
            </Pressable>
          </View>
        </View>
      </View>

      {handle ? (
        <View style={{ gap: 6 }}>
          <Text style={{ fontSize: 13.5, fontWeight: "600", color: colors.foreground }}>
            Save encrypted recovery backup
          </Text>
          <Text style={{ fontSize: 12.5, color: colors.foregroundMuted }}>
            Exports a password-protected recovery file to your Documents folder so you can move your account to another computer.
          </Text>
          <View style={{ flexDirection: "row", gap: 8 }}>
            <TextInput
              testID="router-backup-password"
              value={backupPass}
              onChangeText={setBackupPass}
              secureTextEntry
              placeholder="Recovery password (12+ characters)"
              placeholderTextColor={colors.foregroundMuted}
              style={{
                flex: 1,
                paddingHorizontal: 10,
                paddingVertical: 6,
                borderRadius: 8,
                borderWidth: 1,
                borderColor: colors.border,
                backgroundColor: colors.surface0,
                color: colors.foreground,
                fontSize: 13,
              }}
            />
            <Pressable
              testID="router-backup-export"
              accessibilityRole="button"
              disabled={busy || backupPass.length < 12}
              onPress={() => void runBackup()}
              style={{
                paddingHorizontal: 12,
                paddingVertical: 6,
                borderRadius: 8,
                backgroundColor: colors.accent,
                opacity: busy || backupPass.length < 12 ? 0.5 : 1,
                justifyContent: "center",
              }}
            >
              <Text style={{ fontSize: 13, fontWeight: "600", color: colors.accentForeground }}>Export</Text>
            </Pressable>
          </View>
        </View>
      ) : null}

      {notice ? <Text style={{ fontSize: 13, color: colors.statusSuccess }}>{notice}</Text> : null}
      {error ? <Text style={{ fontSize: 13, color: colors.statusDanger }}>{error}</Text> : null}
    </ScrollView>
  );
}
