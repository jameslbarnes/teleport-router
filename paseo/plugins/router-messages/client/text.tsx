import { Component, Fragment, type ComponentType, type ReactNode } from "react";
import { Linking, Platform, Text, View } from "react-native";
import * as hostUi from "@getpaseo/plugin/client/ui";
import type { Colors } from "./format.js";

/**
 * Note text. Other people's notes are untrusted: they are drawn as text, never as HTML, and pictures
 * they link are shown as links rather than loaded (a loaded picture tells its server who read the note).
 * Paseo's own Markdown renderer draws them where the app has one; otherwise a small renderer does.
 */
const HostMarkdown = (hostUi as { Markdown?: ComponentType<{ children: string }> }).Markdown ?? null;

import { withoutPictures } from "./safe-text.js";
export { withoutPictures };

class Boundary extends Component<{ fallback: ReactNode; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() { return this.state.failed ? this.props.fallback : this.props.children; }
}

export function NoteText({ text, colors, size = 15 }: { text: string; colors: Colors; size?: number }) {
  const safe = withoutPictures(text);
  const fallback = <PlainText text={safe} colors={colors} size={size} />;
  if (!HostMarkdown) return fallback;
  return <Boundary fallback={fallback}><View testID="router-markdown"><HostMarkdown>{safe}</HostMarkdown></View></Boundary>;
}

const mono = Platform.OS === "ios" ? "Menlo" : Platform.OS === "android" ? "monospace" : "ui-monospace, SFMono-Regular, Consolas, monospace";

function Link({ url, children }: { url: string; children: ReactNode }) {
  // RN-web's href renders a real anchor (keyboard, copy link, modifier-click); native opens the URL.
  return <Text accessibilityRole="link" {...(Platform.OS === "web"
    ? { href: url, hrefAttrs: { target: "_blank", rel: "noopener noreferrer" } }
    : { onPress: () => { void Linking.openURL(url).catch(() => {}); } })}
    style={{ textDecorationLine: "underline" }}>{children}</Text>;
}

/** A small, non-HTML renderer: paragraphs, headings, lists, quotes, code, bold, italics and http(s) links. */
export function PlainText({ text, colors, size = 15 }: { text: string; colors: Colors; size?: number }) {
  const inline = (value: string): ReactNode => value.split(/(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\(https?:\/\/[^\s)]+\)|https?:\/\/[^\s<>()]+[^\s<>().,;:!?'"])/g).map((part, i) => {
    const link = part.match(/^\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)$/);
    if (link) return <Link key={i} url={link[2]!}>{link[1]}</Link>;
    if (/^https?:\/\//.test(part)) return <Link key={i} url={part}>{part}</Link>;
    if (part.startsWith("**") && part.endsWith("**") && part.length > 4) return <Text key={i} style={{ fontWeight: "600" }}>{inline(part.slice(2, -2))}</Text>;
    if (part.startsWith("`") && part.endsWith("`") && part.length > 2) return <Text key={i} style={{ fontFamily: mono, fontSize: size - 1.5, backgroundColor: colors.surface2 }}>{part.slice(1, -1)}</Text>;
    return <Fragment key={i}>{part}</Fragment>;
  });
  const blocks = text.split(/(```[\s\S]*?(?:```|$))/g).filter(block => block.trim());
  return <View style={{ gap: 8 }}>{blocks.map((block, index) => {
    if (block.startsWith("```")) return <View key={index} style={{ backgroundColor: colors.surface2, borderRadius: 6, padding: 10 }}>
      <Text selectable style={{ fontFamily: mono, fontSize: 13.5, lineHeight: 20, color: colors.foreground }}>{block.replace(/^```[^\n]*\n?/, "").replace(/```$/, "").trimEnd()}</Text>
    </View>;
    return <Fragment key={index}>{block.trim().split(/\n\s*\n/).filter(Boolean).map((paragraph, j) => {
      const heading = paragraph.match(/^(#{1,6})\s+([^\n]+)$/);
      const quote = /^>\s?/.test(paragraph);
      const body = heading ? heading[2]! : quote ? paragraph.replace(/^>\s?/gm, "") : paragraph.replace(/^\s*[-*+]\s+/gm, "• ");
      return <Text selectable key={`${index}-${j}`} accessibilityRole={heading ? "header" : undefined}
        style={{ fontSize: heading ? size + 1 : size, lineHeight: Math.round(size * 1.5), fontWeight: heading ? "600" : "400", color: quote ? colors.foregroundMuted : colors.foreground, ...(quote ? { borderLeftWidth: 2, borderColor: colors.border, paddingLeft: 8 } : {}) }}>{inline(body)}</Text>;
    })}</Fragment>;
  })}</View>;
}
