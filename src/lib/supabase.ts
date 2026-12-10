import { createClient, type SupabaseClient } from '@supabase/supabase-js'

const url = import.meta.env.VITE_SUPABASE_URL as string | undefined
const key = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY as string | undefined

const configured = !!url && !!key && !url.includes('YOUR-PROJECT') && !key.endsWith('_xxx')

/** null when .env.local is not filled in: the app then runs on the bundled seed cases. */
export const supabase: SupabaseClient | null = configured ? createClient(url!, key!) : null
