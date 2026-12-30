/**
 * The confirmation an administrator sees after adding a member. It is the same whether or not the
 * address already had a SiteSense account, so adding people cannot be used to find out who has one.
 * Steps that only apply to a new account (marking the email confirmed, the invitation email) are
 * described conditionally instead of reported.
 */
export function addMemberNotes(email: string, role: string, o: { confirmed: boolean; sendInvite: boolean; emailReady: boolean }): string {
  const notes = [`Added ${email} as ${role}.`];
  if (o.confirmed) notes.push("If the address had no account yet, its email is marked as confirmed, so Google or GitHub sign-in works for it.");
  if (o.sendInvite) notes.push(o.emailReady ? "If the address had no account yet, an invitation email was sent." : "Email is not set up, so no invitation was sent: tell them how to sign in yourself.");
  return notes.join(" ");
}
