import type { PluginTheme } from "@getpaseo/plugin";

export type Colors = PluginTheme["colors"];

const DAY = 24 * 60 * 60 * 1000;
const startOfDay = (ms: number) => { const d = new Date(ms); d.setHours(0, 0, 0, 0); return d.getTime(); };

/** "2:14 PM". */
export const clock = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

/** For a list row: "2:14 PM" today, "Yesterday", "Tue", or "Nov 28". */
export function shortWhen(ms: number, now: number) {
  const today = startOfDay(now);
  if (ms >= today) return clock(ms);
  if (ms >= today - DAY) return "Yesterday";
  if (ms >= today - 6 * DAY) return new Date(ms).toLocaleDateString([], { weekday: "short" });
  return new Date(ms).toLocaleDateString([], { month: "short", day: "numeric", ...(new Date(ms).getFullYear() !== new Date(now).getFullYear() ? { year: "numeric" } : {}) });
}

/** A day divider: "Today", "Yesterday", "Tuesday, December 1". */
export function dayLabel(ms: number, now: number) {
  const today = startOfDay(now);
  if (ms >= today) return "Today";
  if (ms >= today - DAY) return "Yesterday";
  return new Date(ms).toLocaleDateString([], { weekday: "long", month: "long", day: "numeric", ...(new Date(ms).getFullYear() !== new Date(now).getFullYear() ? { year: "numeric" } : {}) });
}
export const sameDay = (a: number, b: number) => startOfDay(a) === startOfDay(b);

/** "in 41 min", "in 1 h 5 min", "any moment". */
export function untilText(ms: number, now: number) {
  const left = ms - now;
  if (left < 60_000) return "any moment";
  const minutes = Math.round(left / 60_000);
  return minutes < 60 ? `in ${minutes} min` : `in ${Math.floor(minutes / 60)} h${minutes % 60 ? ` ${minutes % 60} min` : ""}`;
}

/** "Opus 5.5" from "claude-opus-5-5"; other model names as written. */
export function modelName(model: string) {
  const claude = model.match(/^claude-(opus|sonnet|haiku|fable)-(\d+)(?:-(\d+))?/i);
  if (claude) return `${claude[1]![0]!.toUpperCase()}${claude[1]!.slice(1)} ${claude[2]}${claude[3] ? `.${claude[3]}` : ""}`;
  return model.length > 24 ? `${model.slice(0, 23)}…` : model;
}

/** Whether the theme is dark, from its background. */
export function isDark(colors: Colors) {
  const rgb = toRgb(colors.surface0);
  return rgb ? (0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]) / 255 < 0.5 : false;
}

function toRgb(color: string): [number, number, number] | null {
  const hex = color.trim().match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
  if (hex) {
    const h = hex[1]!.length === 3 ? hex[1]!.split("").map(c => c + c).join("") : hex[1]!;
    return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
  }
  const rgb = color.trim().match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
  return rgb ? [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])] : null;
}

/** The color at this opacity, or `fallback` when the color isn't one we can read. */
export function alpha(color: string, opacity: number, fallback: string) {
  const rgb = toRgb(color);
  return rgb ? `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${opacity})` : fallback;
}

/** A steady color for a person or group, readable on the theme. */
export function tint(seed: string, colors: Colors) {
  let hash = 0;
  for (let i = 0; i < seed.length; i++) hash = (hash * 31 + seed.charCodeAt(i)) | 0;
  const hue = Math.abs(hash) % 360;
  return isDark(colors) ? { background: `hsl(${hue}, 32%, 30%)`, foreground: `hsl(${hue}, 60%, 86%)` } : { background: `hsl(${hue}, 48%, 90%)`, foreground: `hsl(${hue}, 45%, 32%)` };
}

/** One or two letters for an avatar. */
export function initials(label: string) {
  const words = label.replace(/^[@#~]/, "").split(/[\s_.-]+/).filter(Boolean);
  if (!words.length) return "?";
  return (words.length > 1 && !label.startsWith("@") ? `${words[0]![0]}${words[1]![0]}` : words[0]!.slice(0, 1)).toUpperCase();
}
