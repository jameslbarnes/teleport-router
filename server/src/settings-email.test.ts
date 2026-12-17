import { describe, it, expect } from 'vitest';
import { settingsEmailNote } from './settings-email.js';

// router_settings promised a verification email and never sent one. These pin when one goes out and what the
// reply says, so the reply cannot again claim more than happened.
const sender = (result: boolean) => {
  const calls: string[] = [];
  return { calls, send: async (email: string) => { calls.push(email); return result; } };
};

describe('settingsEmailNote', () => {
  it('sends to a new address and says so', async () => {
    const s = sender(true);
    const note = await settingsEmailNote('new@example.com', {}, s.send);
    expect(s.calls).toEqual(['new@example.com']);
    expect(note).toContain('verification email sent');
    expect(note).toContain('unverified until its link is opened');
  });

  it('sends to a changed address even when the old one was verified', async () => {
    const s = sender(true);
    await settingsEmailNote('next@example.com', { email: 'old@example.com', emailVerified: true }, s.send);
    expect(s.calls).toEqual(['next@example.com']);
  });

  it('sends again to the same address while it is still unverified', async () => {
    const s = sender(true);
    await settingsEmailNote('same@example.com', { email: 'same@example.com', emailVerified: false }, s.send);
    expect(s.calls).toEqual(['same@example.com']);
  });

  it('does not send to an address that is unchanged and already verified', async () => {
    const s = sender(true);
    const note = await settingsEmailNote('same@example.com', { email: 'same@example.com', emailVerified: true }, s.send);
    expect(s.calls).toEqual([]);
    expect(note).toBe(' (already verified)');
  });

  it('says plainly when the email could not be sent, and never that it will be', async () => {
    const s = sender(false);
    const note = await settingsEmailNote('new@example.com', {}, s.send);
    expect(s.calls).toEqual(['new@example.com']);
    expect(note).toContain('could not be sent');
    expect(note).not.toMatch(/will be sent|email sent;/);
  });

  it('sends nothing when the address is cleared or not given', async () => {
    const s = sender(true);
    expect(await settingsEmailNote('', { email: 'old@example.com', emailVerified: true }, s.send)).toBe('');
    expect(await settingsEmailNote(undefined, { email: 'old@example.com' }, s.send)).toBe('');
    expect(s.calls).toEqual([]);
  });
});
