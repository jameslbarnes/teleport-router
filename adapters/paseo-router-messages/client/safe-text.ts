/**
 * Nothing in a note may make the client fetch from a server the note's author chose. Every Markdown image
 * form (inline `![a](u)`, reference `![a][r]`, collapsed `![a][]`, shortcut `![a]`) becomes a plain link,
 * and HTML media tags are written out as text (`&lt;img …`), whichever renderer draws the note.
 */
export const withoutPictures = (text: string) => text
  .replace(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, (_, alt: string, url: string) => `[${alt.trim() ? `Picture: ${alt.trim()}` : "Picture"}](${url})`)
  .replace(/!\[/g, "[")
  .replace(/<(?=\s*\/?\s*(img|picture|source|video|audio|iframe|object|embed|image|svg|link|meta|style|script)\b)/gi, "&lt;");
