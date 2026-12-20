import { publicReporterClient } from '../../lib/supabase'

// Email-code access for the public Victim screen, using Supabase Auth's own email OTP on the
// same reporter session (no second sign-in system):
// * A reporter who already sent a report from this device (an anonymous session) adds an
//   email: the account and its reports stay the same, now reachable from any device.
// * Someone on a new device signs in with a code sent to that email.
// Supabase sends the email; this code only asks for it. Nothing here confirms that an email
// was delivered, and the screens never say so.

export type EmailAccessState =
  | { kind: 'unavailable' }
  | { kind: 'none' }
  | { kind: 'anonymous' }
  | { kind: 'email'; email: string }

export async function emailAccessState(): Promise<EmailAccessState> {
  if (!publicReporterClient) return { kind: 'unavailable' }
  const { data } = await publicReporterClient.auth.getSession()
  const user = data.session?.user
  if (!user) return { kind: 'none' }
  if (user.is_anonymous || !user.email) return { kind: 'anonymous' }
  return { kind: 'email', email: user.email }
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

function friendly(message: string | undefined): string {
  if (!message) return 'That did not work. Check your connection and try again.'
  if (/rate limit|too many|security purposes/i.test(message)) return 'Too many code requests. Wait a few minutes before asking again.'
  if (/expired|invalid/i.test(message)) return 'That code is wrong or has expired. Ask for a new code.'
  if (/already been registered|already registered|exists/i.test(message)) return 'This email already has an account. Sign in with a code instead.'
  if (/signups not allowed|not allowed/i.test(message)) return 'Email sign-in is not switched on for this server yet.'
  return message
}

/** Asks Supabase to email a 6-digit code. Resolves to the mode the code must be verified in. */
export async function requestEmailCode(email: string): Promise<'link' | 'sign_in'> {
  const address = email.trim().toLowerCase()
  if (!EMAIL.test(address)) throw new Error('Enter a valid email address.')
  if (!publicReporterClient) throw new Error('Email sign-in is not configured on this server.')
  const state = await emailAccessState()
  if (state.kind === 'anonymous') {
    // Adds the email to the existing reporting account (keeps every report it sent).
    const { error } = await publicReporterClient.auth.updateUser({ email: address })
    if (error) throw new Error(friendly(error.message))
    return 'link'
  }
  const { error } = await publicReporterClient.auth.signInWithOtp({ email: address, options: { shouldCreateUser: true } })
  if (error) throw new Error(friendly(error.message))
  return 'sign_in'
}

export async function verifyEmailCode(email: string, code: string, mode: 'link' | 'sign_in'): Promise<void> {
  if (!publicReporterClient) throw new Error('Email sign-in is not configured on this server.')
  const token = code.replace(/\s/g, '')
  if (!/^\d{6,10}$/.test(token)) throw new Error('Enter the code from the email.')
  const { error } = await publicReporterClient.auth.verifyOtp({
    email: email.trim().toLowerCase(), token, type: mode === 'link' ? 'email_change' : 'email',
  })
  if (error) throw new Error(friendly(error.message))
}

export async function signOutPublic(): Promise<void> {
  await publicReporterClient?.auth.signOut()
}
