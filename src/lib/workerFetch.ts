import { supabase } from '@/lib/supabase';

/** Calls a quote Worker endpoint that answers only signed-in users. */
export async function signedInFetch(url: string, init: RequestInit = {}): Promise<Response> {
  const { data } = await supabase.auth.getSession();
  return fetch(url, { ...init, headers: { Authorization: `Bearer ${data.session?.access_token ?? ''}` } });
}
