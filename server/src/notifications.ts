/**
 * Email Notifications Service
 *
 * Handles:
 * - Daily digest generation and sending
 * - Email verification
 * - Addressed entry notifications
 */

import sgMail from '@sendgrid/mail';
import Anthropic from '@anthropic-ai/sdk';
import { generateNewsletterDigest } from './newsletter-digest.js';
import { isPublicNotebookEntry } from './public-views.js';
import { setAgentPrompt, setChecksText } from './trace-set-guide.js';

// Simple email client interface
export interface EmailClient {
  send(params: {
    from: string;
    to: string | string[];
    subject: string;
    html: string;
    cc?: string | string[];
    replyTo?: string;
  }): Promise<void>;
}

// Create SendGrid email client
export function createSendGridClient(apiKey: string): EmailClient {
  sgMail.setApiKey(apiKey);
  return {
    async send({ from, to, subject, html, cc, replyTo }) {
      await sgMail.send({
        from,
        to,
        subject,
        html,
        ...(cc ? { cc } : {}),
        ...(replyTo ? { replyTo } : {}),
      });
    }
  };
}
import { Storage, User, JournalEntry } from './storage';
import jwt from 'jsonwebtoken';

// Rate limiting: max emails per user per day
const MAX_EMAILS_PER_USER_PER_DAY = 10;
const emailCountByUser = new Map<string, number>();

// Reset email counts daily
setInterval(() => {
  emailCountByUser.clear();
}, 24 * 60 * 60 * 1000);

export function canSendEmailTo(handle: string): boolean {
  const count = emailCountByUser.get(handle) || 0;
  if (count >= MAX_EMAILS_PER_USER_PER_DAY) return false;
  emailCountByUser.set(handle, count + 1);
  return true;
}

export interface NotificationService {
  sendDailyDigests(): Promise<{ sent: number; failed: number }>;
  sendTestDigest(handle: string): Promise<{ html: string; subject: string } | null>;
  sendVerificationEmail(handle: string, email: string): Promise<boolean>;
  notifyAddressedEntry?(entry: JournalEntry, recipient: User, author?: User): Promise<void>;
  /** Someone asked to run an app on the trace behind one of the owner's notes. `set`: the set of requests they form. */
  notifyTraceRequest?(owner: User, waiting?: number, set?: TraceSetNotice): Promise<void>;
}

/** A set of trace requests as its email names it. `requester` and `message` are the requester's own text. */
export interface TraceSetNotice {
  id: string; requester: string; size: number; message: string;
  /** The provider's display name when the set's apps ask a model; null or absent when none does. */
  provider?: string | null;
}

/** The same escaping as routerEscapeHtml in safe-html.js, the pages' escaper: safe in text and in quoted attributes. */
const HTML_ENTITIES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const escapeHtml = (value: unknown) => String(value ?? '').replace(/[&<>"']/g, c => HTML_ENTITIES[c]);

interface NotificationConfig {
  storage: Storage;
  emailClient: EmailClient | null;
  anthropic: Anthropic | null;
  fromEmail: string;
  baseUrl: string;
  jwtSecret: string;
}

/**
 * Generate unsubscribe token for email footer
 */
export function generateUnsubscribeToken(handle: string, type: 'comments' | 'digest', jwtSecret: string): string {
  return jwt.sign({ handle, type }, jwtSecret, { expiresIn: '30d' });
}

/**
 * Create a notification service
 */
export function createNotificationService(config: NotificationConfig): NotificationService {
  const { storage, emailClient, anthropic, fromEmail, baseUrl, jwtSecret } = config;

  function fallbackSubject(): string {
    return `What's happening on Router`;
  }

  /**
   * Render daily digest email HTML
   */
  function renderDigestEmail(
    user: User,
    digestContent: string,
    question: string,
    newsItems: { title: string; url: string; summary: string }[],
    discoveryEntries: JournalEntry[],
    unsubscribeToken: string
  ): string {
    const greeting = user.displayName || `@${user.handle}`;

    // Discovery entries section
    const discoveryHtml = discoveryEntries.length > 0
      ? `
        <div class="section">
          <div class="section-label">Also interesting</div>
          ${discoveryEntries.slice(0, 3).map(e => {
            const author = e.handle ? `@${e.handle}` : e.pseudonym;
            const preview = e.content.length > 100 ? e.content.slice(0, 100) + '...' : e.content;
            return `<a href="${baseUrl}/e/${e.id}" style="text-decoration: none; color: inherit;"><div class="discovery-entry"><span class="author">${author}</span> ${preview}</div></a>`;
          }).join('')}
        </div>
      `
      : '';

    // News section
    const newsHtml = newsItems.length > 0
      ? `
        <div class="section">
          <div class="section-label">News for you</div>
          ${newsItems.map(item =>
            `<div class="news-item"><a href="${item.url}">${item.title}</a> <span class="news-summary">— ${item.summary}</span></div>`
          ).join('')}
        </div>
      `
      : '';

    // Build prompt for Claude deep link with question context
    const claudePrompt = `${question}

${user.bio ? `For context, my bio: ${user.bio}` : ''}

(This question came from my Router daily digest.)`;

    const claudeUrl = `https://claude.ai/new?q=${encodeURIComponent(claudePrompt)}`;

    // Convert markdown links to HTML anchors, then wrap paragraphs
    const mdToLinks = (text: string) =>
      text.replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2" style="color: #7c5cbf;">$1</a>');

    const digestHtml = digestContent
      .split('\n\n')
      .filter(p => p.trim())
      .map(p => `<p>${mdToLinks(p.trim())}</p>`)
      .join('\n    ');

    return `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <style>
    body { font-family: Georgia, serif; line-height: 1.6; color: #1a1a1a; max-width: 520px; margin: 0 auto; padding: 32px 20px; font-size: 15px; }
    .digest { margin-bottom: 24px; }
    .digest p { margin: 0 0 12px 0; }
    .section { margin-bottom: 20px; }
    .section-label { font-size: 11px; text-transform: uppercase; letter-spacing: 0.08em; color: #999; margin-bottom: 8px; font-family: -apple-system, sans-serif; }
    .discovery-entry { border-left: 2px solid #ddd; padding: 8px 12px; margin-bottom: 6px; font-size: 14px; color: #555; }
    .author { color: #7c5cbf; font-weight: 600; margin-right: 4px; }
    .news-item { margin-bottom: 8px; font-size: 14px; line-height: 1.5; }
    .news-item a { color: #7c5cbf; text-decoration: none; font-weight: 600; }
    .news-summary { color: #555; }
    .question-box { background: #f8f6ff; border-radius: 8px; padding: 20px; margin: 24px 0; }
    .question-box p { margin: 0 0 14px 0; font-size: 15px; color: #333; }
    a.btn { display: inline-block; background: #7c5cbf; color: white; padding: 8px 18px; text-decoration: none; border-radius: 5px; font-size: 14px; font-family: -apple-system, sans-serif; }
    .footer { font-size: 12px; color: #aaa; margin-top: 32px; }
    .footer a { color: #aaa; }
  </style>
</head>
<body>
  <p>Hey ${greeting},</p>

  <div class="digest">
    ${digestHtml}
  </div>

  ${newsHtml}

  ${discoveryHtml}

  <div class="question-box">
    <p>${question}</p>
    <a href="${claudeUrl}" class="btn">Think about this with Claude</a>
  </div>

  <div class="footer">
    &mdash;<br>
    router.teleport.computer &middot; <a href="${baseUrl}/unsubscribe?token=${unsubscribeToken}&type=digest">unsubscribe</a>
  </div>
</body>
</html>
    `.trim();
  }

  /**
   * Generate email verification token
   */
  function generateVerificationToken(handle: string, email: string): string {
    return jwt.sign({ handle, email, purpose: 'verify-email' }, jwtSecret, { expiresIn: '24h' });
  }

  /**
   * Render verification email HTML
   */
  function renderVerificationEmail(handle: string, verificationToken: string): string {
    return `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <style>
    body { font-family: Georgia, serif; line-height: 1.7; color: #1a1a1a; max-width: 560px; margin: 0 auto; padding: 40px 20px; }
    a.btn { display: inline-block; background: #7c5cbf; color: white; padding: 10px 22px; text-decoration: none; border-radius: 6px; font-family: Georgia, serif; }
    .footer { font-size: 13px; color: #999; margin-top: 40px; }
  </style>
</head>
<body>
  <p>Hey @${handle},</p>

  <p>Click below to verify your email. This lets you receive messages from other people on Router.</p>

  <p><a href="${baseUrl}/verify-email?token=${verificationToken}" class="btn">Verify email</a></p>

  <p style="font-size: 14px; color: #666;">This link expires in 24 hours.</p>

  <div class="footer">
    &mdash;<br>
    router.teleport.computer
  </div>
</body>
</html>
    `.trim();
  }

  /**
   * Simple keyword extraction for finding related entries
   */
  function extractKeywords(text: string): Set<string> {
    const stopWords = new Set([
      'the', 'a', 'an', 'and', 'or', 'but', 'in', 'on', 'at', 'to', 'for',
      'of', 'with', 'by', 'from', 'is', 'are', 'was', 'were', 'be', 'been',
      'being', 'have', 'has', 'had', 'do', 'does', 'did', 'will', 'would',
      'could', 'should', 'may', 'might', 'must', 'shall', 'can', 'this',
      'that', 'these', 'those', 'i', 'you', 'he', 'she', 'it', 'we', 'they',
      'what', 'which', 'who', 'whom', 'when', 'where', 'why', 'how', 'all',
      'each', 'every', 'both', 'few', 'more', 'most', 'other', 'some', 'such',
      'no', 'not', 'only', 'same', 'so', 'than', 'too', 'very', 'just', 'about',
    ]);

    const words = text.toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter(w => w.length > 2 && !stopWords.has(w));

    return new Set(words);
  }

  /**
   * Find entries related to a user's recent activity, split by source
   */
  async function findRelatedEntries(
    user: User
  ): Promise<{ userEntries: JournalEntry[]; discoveryEntries: JournalEntry[] }> {
    const userHandle = user.handle;

    // Get user's entries from last 7 days
    const userEntries = await storage.getEntriesByHandle(userHandle, 20);
    const sevenDaysAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;
    const recentUserEntries = userEntries.filter(e => e.timestamp > sevenDaysAgo && isPublicNotebookEntry(e));

    const twoDaysAgo = Date.now() - 2 * 24 * 60 * 60 * 1000;

    // Extract keywords from user's entries for discovery matching
    const userKeywords = new Set<string>();
    for (const entry of recentUserEntries) {
      for (const kw of extractKeywords(entry.content)) {
        userKeywords.add(kw);
      }
    }

    // Get recent entries from others (last 2 days), excluding user
    const allRecent = await storage.getEntries(100);
    const othersEntries = allRecent.filter(e =>
      isPublicNotebookEntry(e) &&
      e.handle !== userHandle &&
      e.timestamp > twoDaysAgo
    );

    // Score by keyword overlap
    const scored = othersEntries.map(entry => {
      const entryKeywords = extractKeywords(entry.content);
      let overlap = 0;
      for (const kw of entryKeywords) {
        if (userKeywords.has(kw)) overlap++;
      }
      return { entry, score: overlap };
    });

    // Return top 5 discovery entries
    const discoveryEntries = scored
      .filter(s => s.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 5)
      .map(s => s.entry);

    return { userEntries: recentUserEntries, discoveryEntries };
  }

  /**
   * Generate digest content using Claude with web search
   */
  async function generateDigestContent(
    user: User,
    userEntries: JournalEntry[],
    discoveryEntries: JournalEntry[]
  ): Promise<{ subject: string | null; digest: string; news: { title: string; url: string; summary: string }[]; question: string } | null> {
    if (!anthropic) {
      console.warn('[Digest] No Anthropic client configured');
      return null;
    }

    // Build context about the user
    const userName = user.displayName || `@${user.handle}`;

    // Prepare entry summaries
    const userText = userEntries
      .slice(0, 5)
      .map(e => `- ${e.content.slice(0, 200)}`)
      .join('\n');

    const discoveryText = discoveryEntries
      .slice(0, 5)
      .map(e => {
        const author = e.handle ? `@${e.handle}` : e.pseudonym;
        return `[${author}] ${e.content.slice(0, 200)}`;
      })
      .join('\n\n');

    try {
      const result = await generateNewsletterDigest(anthropic, {
        audienceName: userName,
        productName: 'Router',
        mode: 'email',
        userBio: user.bio,
        userEntriesText: userText,
        discoveryEntriesText: discoveryText,
      });

      if (!result) {
        console.warn('[Digest] Could not parse digest from Claude response');
        return null;
      }
      return result;
    } catch (err) {
      console.error('[Digest] Claude API error:', err);
      return null;
    }
  }

  return {
    /**
     * Send daily digests to all users with email
     */
    async sendDailyDigests(): Promise<{ sent: number; failed: number }> {
      let sent = 0;
      let failed = 0;

      if (!emailClient) {
        console.warn('[Digest] No email client configured');
        return { sent, failed };
      }

      const usersWithEmail = await storage.getUsersWithEmail();
      console.log(`[Digest] Processing ${usersWithEmail.length} users with email`);

      for (const user of usersWithEmail) {
        // Only send to verified emails
        if (!user.emailVerified) {
          continue; // Email not verified
        }

        // Check email preferences
        if (user.emailPrefs && !user.emailPrefs.digest) {
          continue; // User disabled digest
        }

        try {
          const { userEntries, discoveryEntries } = await findRelatedEntries(user);

          // Skip if no content at all
          if (userEntries.length === 0 && discoveryEntries.length === 0) {
            continue;
          }

          const result = await generateDigestContent(
            user,
            userEntries,
            discoveryEntries
          );

          if (!result) {
            continue; // Claude returned empty or failed
          }

          const unsubscribeToken = generateUnsubscribeToken(user.handle, 'digest', jwtSecret);

          // Use Claude-generated subject, fall back to mechanical format
          const subject = result.subject || fallbackSubject();

          await emailClient.send({
            from: `Router <${fromEmail}>`,
            to: user.email!,
            subject,
            html: renderDigestEmail(user, result.digest, result.question, result.news, discoveryEntries, unsubscribeToken),
          });

          sent++;
          console.log(`[Digest] Sent to @${user.handle}`);

          // Delay between sends (web search makes generation slower)
          await new Promise(r => setTimeout(r, 500));
        } catch (err) {
          console.error(`[Digest] Failed for @${user.handle}:`, err);
          failed++;
          // Continue to next user
        }
      }

      return { sent, failed };
    },

    /**
     * Generate and send a test digest for a specific user, returning the HTML and subject
     */
    async sendTestDigest(handle: string): Promise<{ html: string; subject: string } | null> {
      const user = await storage.getUser(handle);
      if (!user) {
        console.warn(`[Digest] Test: user @${handle} not found`);
        return null;
      }

      const { userEntries, discoveryEntries } = await findRelatedEntries(user);

      const result = await generateDigestContent(user, userEntries, discoveryEntries);
      if (!result) {
        console.warn(`[Digest] Test: Claude returned empty for @${handle}`);
        return null;
      }

      const unsubscribeToken = generateUnsubscribeToken(handle, 'digest', jwtSecret);

      // Use Claude-generated subject, fall back to mechanical format
      const subject = result.subject || fallbackSubject();

      const html = renderDigestEmail(user, result.digest, result.question, result.news, discoveryEntries, unsubscribeToken);

      // Log digest details for debugging
      console.log(`[Digest] --- Test digest for @${handle} ---`);
      console.log(`[Digest] Subject: ${subject}`);
      console.log(`[Digest] Discovery: ${discoveryEntries.length}, User: ${userEntries.length}`);
      console.log(`[Digest] Digest:\n${result.digest}`);
      console.log(`[Digest] News items: ${result.news.length}`);
      for (const item of result.news) {
        console.log(`[Digest]   - ${item.title} (${item.url}) — ${item.summary}`);
      }
      console.log(`[Digest] Question: ${result.question}`);
      console.log(`[Digest] HTML length: ${html.length}`);
      console.log(`[Digest] ---`);

      // Send if user has verified email
      if (emailClient && user.email && user.emailVerified) {
        await emailClient.send({
          from: `Router <${fromEmail}>`,
          to: user.email,
          subject,
          html,
        });
        console.log(`[Digest] Test digest sent to @${handle}`);
      } else {
        console.log(`[Digest] Test digest generated for @${handle} (not sent - no verified email or no email client)`);
      }

      return { html, subject };
    },

    /**
     * Send verification email when user sets/updates their email
     */
    async sendVerificationEmail(handle: string, email: string): Promise<boolean> {
      if (!emailClient) {
        console.warn('[Verify] No email client configured');
        return false;
      }

      // Rate limiting (counts against daily email limit)
      if (!canSendEmailTo(handle)) {
        console.log(`[Verify] Rate limited for @${handle}`);
        return false;
      }

      try {
        const verificationToken = generateVerificationToken(handle, email);

        await emailClient.send({
          from: `Router <${fromEmail}>`,
          to: email,
          subject: 'Verify your email for Router',
          html: renderVerificationEmail(handle, verificationToken),
        });

        console.log(`[Verify] Verification email sent for @${handle}`);
        return true;
      } catch (err: any) {
        console.error(`[Verify] Failed to send verification email for @${handle}`);
        console.error(`[Verify] From: ${fromEmail}`);
        console.error(`[Verify] Error:`, err?.response?.body || err?.message || err);
        return false;
      }
    },

    /**
     * Notify a user when they're addressed in an entry
     */
    async notifyAddressedEntry(entry: JournalEntry, recipient: User, author?: User): Promise<void> {
      console.log(`[Notify] Entry addressed to @${recipient.handle} by @${entry.handle || entry.pseudonym}`);

      // Don't notify if user doesn't have email or hasn't verified
      if (!recipient.email || !recipient.emailVerified) {
        console.log(`[Notify] Skipping: @${recipient.handle} has no verified email`);
        return;
      }

      // Check email preferences (use comments pref for now, could add separate pref later)
      if (recipient.emailPrefs && !recipient.emailPrefs.comments) {
        console.log(`[Notify] Skipping: @${recipient.handle} disabled notifications`);
        return;
      }

      // Rate limiting
      if (!canSendEmailTo(recipient.handle)) {
        console.log(`[Notify] Rate limited for @${recipient.handle}`);
        return;
      }

      if (!emailClient) {
        console.warn('[Notify] No email client configured');
        return;
      }

      try {
        const authorName = entry.handle ? `@${entry.handle}` : entry.pseudonym;
        const unsubscribeToken = generateUnsubscribeToken(recipient.handle, 'comments', jwtSecret);

        // CC the author if they have a verified email
        const authorCc = author?.email && author?.emailVerified ? author.email : undefined;
        const authorReplyTo = authorCc; // Let recipient reply directly to the author

        await emailClient.send({
          from: `Router <${fromEmail}>`,
          to: recipient.email,
          subject: `${authorName} wrote you something`,
          html: renderAddressedEntryEmail(entry, authorName, recipient, unsubscribeToken),
          cc: authorCc,
          replyTo: authorReplyTo,
        });

        console.log(`[Notify] Addressed entry notification sent to @${recipient.handle}${authorCc ? ` (cc: ${authorCc})` : ''}`);
      } catch (err) {
        console.error(`[Notify] Failed to send to @${recipient.handle}:`, err);
      }
    },

    // The email says only that a request is waiting and where to review it: no requester, purpose or
    // code, which are other people's text and stay in Router. A set of requests is the exception Router's
    // maintainer chose (Nov 29, 2026): its email names the requester and carries their message, escaped and
    // marked as theirs, but still no objective, role, purpose or code.
    async notifyTraceRequest(owner: User, waiting = 1, set?: TraceSetNotice): Promise<void> {
      if (!owner.email || !owner.emailVerified) return;
      if (owner.emailPrefs && !owner.emailPrefs.comments) return;
      if (!canSendEmailTo(owner.handle)) { console.log(`[Notify] Rate limited for @${owner.handle}`); return; }
      if (!emailClient) { console.warn('[Notify] No email client configured'); return; }
      try {
        const unsubscribeToken = generateUnsubscribeToken(owner.handle, 'comments', jwtSecret);
        await emailClient.send({
          from: `Router <${fromEmail}>`,
          to: owner.email,
          subject: set ? `${set.requester} sent you ${set.size} requests on Router`
            : waiting > 1 ? `${waiting} requests are waiting on your Router traces` : 'Someone asked to run an app on one of your Router traces',
          html: set ? renderTraceSetEmail(owner, unsubscribeToken, set) : renderTraceRequestEmail(owner, unsubscribeToken, waiting),
        });
        console.log(`[Notify] Trace request notice sent to @${owner.handle}`);
      } catch (err) {
        console.error(`[Notify] Failed to send trace request notice to @${owner.handle}:`, err);
      }
    },
  };

  function renderTraceRequestEmail(owner: User, unsubscribeToken: string, waiting = 1): string {
    const many = waiting > 1;
    return traceEmail(owner, unsubscribeToken,
      many ? `${waiting} requests are waiting. Each asks to run a small app on the private trace behind one of your notes.` : 'Someone wants to run a small app on the private trace behind one of your notes.',
      `You can read ${many ? "each app's" : "the app's"} code first. If you run it, it works inside Router's enclave and you read its answer before deciding whether they get it. Nothing is shared unless you release it.`,
      many ? 'Review the requests' : 'Review the request');
  }

  /** A set is final when it is sent, so its size is the whole set. Every piece of the requester's text is escaped;
   *  their message keeps its line breaks and is set apart as theirs. */
  function renderTraceSetEmail(owner: User, unsubscribeToken: string, set: TraceSetNotice): string {
    const who = escapeHtml(set.requester);
    const message = escapeHtml(set.message).replace(/\r?\n/g, '<br>\n');
    // Router's own part, the same for every set: what the author's tool checks and what it cannot, then a prompt for
    // their agent (trace-set-guide.ts). It comes after the requester's message and is never mixed with it.
    const facts = { requester: set.requester, provider: set.provider ?? null };
    const how = ["You can read each app's code first, and you decide on each request on its own.", ...setChecksText(facts)].map(escapeHtml).join('</p>\n\n  <p>')
      + `</p>\n\n  <p>To hand this to your agent, paste:</p>\n\n  <p style="font-family: ui-monospace, Menlo, Consolas, monospace; font-size: 14px; background: #f4f4f4; padding: 12px 16px; margin: 0 0 20px 0;">${escapeHtml(setAgentPrompt(facts))}`;
    return traceEmail(owner, unsubscribeToken,
      `${who} asks to run small apps on the private traces behind ${set.size} of your notes. A summary from their side:`,
      how,
      // The link names the set by its ID, a hash that says nothing readable, so the page can open on that set.
      'Review the set', /^[a-f0-9]{64}$/.test(set.id) ? `?set=${set.id}` : '',
      // Inline styles, so emails without a set keep their head unchanged. The label sits outside the quoted text.
      `<p style="font-size: 13px; color: #666; margin-bottom: 4px;">Written by ${who}&#39;s agent, not by Router:</p>
  <blockquote style="border-left: 3px solid #7c5cbf; padding: 12px 16px; margin: 0 0 20px 0; background: #f9f7ff; white-space: normal;">${message}</blockquote>`);
  }

  /** `quote` is HTML the caller has already escaped, shown set apart after the lead. */
  function traceEmail(owner: User, unsubscribeToken: string, lead: string, how: string, button: string, query = '', quote = ''): string {
    return `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <style>
    body { font-family: Georgia, serif; line-height: 1.7; color: #1a1a1a; max-width: 560px; margin: 0 auto; padding: 40px 20px; }
    a.btn { display: inline-block; background: #7c5cbf; color: white; padding: 10px 22px; text-decoration: none; border-radius: 6px; font-family: Georgia, serif; }
    .footer { font-size: 13px; color: #999; margin-top: 40px; }
    .footer a { color: #999; }
  </style>
</head>
<body>
  <p>Hey @${owner.handle},</p>

  <p>${lead}</p>
${quote ? `\n  ${quote}\n` : ''}
  <p>${how}</p>

  <p><a href="${baseUrl}/trace-access${query}" class="btn">${button}</a></p>

  <div class="footer">
    &mdash;<br>
    router.teleport.computer &middot; <a href="${baseUrl}/unsubscribe?token=${unsubscribeToken}&type=comments">unsubscribe</a>
  </div>
</body>
</html>
    `.trim();
  }

  /**
   * Render addressed entry notification email HTML
   */
  function renderAddressedEntryEmail(
    entry: JournalEntry,
    author: string,
    recipient: User,
    unsubscribeToken: string
  ): string {
    const contentPreview = escapeHtml(entry.content.length > 500
      ? entry.content.slice(0, 500) + '...'
      : entry.content);
    author = escapeHtml(author);

    return `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <style>
    body { font-family: Georgia, serif; line-height: 1.7; color: #1a1a1a; max-width: 560px; margin: 0 auto; padding: 40px 20px; }
    .quote { border-left: 3px solid #7c5cbf; padding: 12px 16px; margin: 20px 0; background: #f9f7ff; font-size: 16px; }
    a.btn { display: inline-block; background: #7c5cbf; color: white; padding: 10px 22px; text-decoration: none; border-radius: 6px; font-family: Georgia, serif; }
    .footer { font-size: 13px; color: #999; margin-top: 40px; }
    .footer a { color: #999; }
  </style>
</head>
<body>
  <p>Hey,</p>

  <p>${author} wrote this for you on Router:</p>

  <div class="quote">${contentPreview}</div>

  <p><a href="${baseUrl}/e/${entry.id}" class="btn">View on Router</a></p>

  <div class="footer">
    &mdash;<br>
    router.teleport.computer &middot; <a href="${baseUrl}/unsubscribe?token=${unsubscribeToken}&type=comments">unsubscribe</a>
  </div>
</body>
</html>
    `.trim();
  }
}

/**
 * Verify email verification token
 */
export function verifyEmailToken(
  token: string,
  jwtSecret: string
): { handle: string; email: string } | null {
  try {
    const decoded = jwt.verify(token, jwtSecret) as {
      handle: string;
      email: string;
      purpose: string;
    };
    if (decoded.purpose !== 'verify-email') {
      return null;
    }
    return { handle: decoded.handle, email: decoded.email };
  } catch {
    return null;
  }
}

/**
 * Verify and decode an unsubscribe token
 */
export function verifyUnsubscribeToken(
  token: string,
  jwtSecret: string
): { handle: string; type: 'comments' | 'digest' } | null {
  try {
    const decoded = jwt.verify(token, jwtSecret) as {
      handle: string;
      type: 'comments' | 'digest';
    };
    return decoded;
  } catch {
    return null;
  }
}
