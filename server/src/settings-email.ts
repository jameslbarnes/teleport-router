// What router_settings says about an email address it was just given, and whether a verification email goes out.
//
// The tool's description has always said that a verification email is sent. Before this, the handler only stored
// the address and marked it unverified, and its reply still said one "will be sent": nothing sent it, and the
// address stayed unverified until someone found /api/send-verification. The decision lives here so that it can be
// tested without a mail client.

export interface CurrentEmail { email?: string; emailVerified?: boolean }

/**
 * Sends the verification email when the address still needs proof, and returns the words to put after the address
 * in the tool's reply. `newEmail` is what the caller passed: undefined (not given) and '' (cleared) send nothing.
 * An address that is already verified and unchanged sends nothing. An unchanged address that is still unverified
 * sends again, so setting it a second time is how a person asks for another email.
 */
export async function settingsEmailNote(
  newEmail: string | undefined,
  current: CurrentEmail,
  send: (email: string) => Promise<boolean>,
): Promise<string> {
  if (!newEmail) return '';
  if (newEmail === current.email && current.emailVerified) return ' (already verified)';
  return await send(newEmail)
    ? ' (verification email sent; the address stays unverified until its link is opened)'
    : ' (saved as unverified, but the verification email could not be sent; set it again later)';
}
