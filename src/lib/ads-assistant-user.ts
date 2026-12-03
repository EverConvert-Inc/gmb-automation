import { getSupabaseServerClient } from "./supabase/server";

// The signed-in user's id for the assistant's saved chats, or null. Taken
// from the Supabase session cookie, never from the request.
export async function currentUserId(): Promise<string | null> {
  try {
    const { data } = await (await getSupabaseServerClient()).auth.getUser();
    return data.user?.id ?? null;
  } catch {
    return null;
  }
}
