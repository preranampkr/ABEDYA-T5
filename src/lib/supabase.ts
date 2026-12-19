import { createClient } from '@supabase/supabase-js'

const env = (import.meta as { env?: Record<string, string | undefined> }).env
const supabaseUrl = env?.VITE_SUPABASE_URL?.trim()
const supabaseKey = (
  env?.VITE_SUPABASE_ANON_KEY ?? env?.VITE_SUPABASE_PUBLISHABLE_KEY
)?.trim()

export const isSupabaseConfigured = Boolean(supabaseUrl && supabaseKey)
export const supabase = isSupabaseConfigured ? createClient(supabaseUrl!, supabaseKey!) : null
/**
 * The public Victim companion's own client. Its anonymous session is stored under a
 * separate key, so reporting without an account never signs anyone into the main
 * ABHEDYA app, and the main sign-in is never used for public reports.
 */
export const publicReporterClient = isSupabaseConfigured
  ? createClient(supabaseUrl!, supabaseKey!, {
      auth: { storageKey: 'abhedya-public-reporter', persistSession: true, autoRefreshToken: true, detectSessionInUrl: false },
    })
  : null
