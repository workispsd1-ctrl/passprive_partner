import { supabaseBrowser } from "@/lib/supabaseBrowser";

const STORE_SELECT =
  "id,name,city,is_active,logo_url,cover_image,store_type,owner_user_id,pickup_mode,supports_time_slots,slot_duration_minutes,slot_buffer_minutes,slot_advance_days,slot_max_per_window";

async function attachStoreSubscriptionState(stores) {
  const ids = Array.from(new Set((stores || []).map((store) => store?.id).filter(Boolean)));
  if (!ids.length) return stores || [];

  const { data, error } = await supabaseBrowser
    .from("store_subscriptions")
    .select("store_id, status, pickup_premium_enabled, expires_at, created_at")
    .in("store_id", ids)
    .in("status", ["active", "trial"])
    .order("created_at", { ascending: false });

  if (error) throw error;

  const byStore = new Map();
  (data || []).forEach((row) => {
    const key = String(row.store_id);
    if (!byStore.has(key)) byStore.set(key, row);
  });

  return (stores || []).map((store) => {
    const subscription = byStore.get(String(store.id));
    return {
      ...store,
      pickup_premium_enabled: Boolean(subscription?.pickup_premium_enabled),
      pickup_premium_expires_at: subscription?.expires_at || null,
      subscription_status: subscription?.status || null,
    };
  });
}

/**
 * Ids of the stores the signed-in partner can manage: the stores they own as master,
 * plus any store they were given as a branch login (store_members).
 */
export async function fetchMyStoreIds(userId) {
  const [ownerRes, memberRes] = await Promise.all([
    supabaseBrowser.from("stores").select("id").eq("owner_user_id", userId),
    supabaseBrowser.from("store_members").select("store_id").eq("user_id", userId),
  ]);
  if (ownerRes.error) throw ownerRes.error;
  if (memberRes.error) throw memberRes.error;
  return Array.from(
    new Set([...(ownerRes.data || []).map((r) => r.id), ...(memberRes.data || []).map((r) => r.store_id)].filter(Boolean).map(String))
  );
}

/**
 * Loads stores the current partner can access: owned stores (master) and branch memberships together,
 * so a master who is also a member somewhere never loses sight of their other branches.
 * Falls back to stores.created_by for older self-registered stores.
 */
export async function fetchMyStores() {
  const { data: auth } = await supabaseBrowser.auth.getUser();
  const user = auth?.user;
  if (!user) throw new Error("Not logged in.");

  const ids = await fetchMyStoreIds(user.id);
  if (ids.length) {
    const { data, error } = await supabaseBrowser
      .from("stores")
      .select(STORE_SELECT)
      .in("id", ids)
      .order("created_at", { ascending: false });
    if (error) throw error;
    return attachStoreSubscriptionState(data || []);
  }

  const createdByRes = await supabaseBrowser
    .from("stores")
    .select(STORE_SELECT)
    .eq("created_by", user.id)
    .order("created_at", { ascending: false });

  if (createdByRes.error) throw createdByRes.error;
  return attachStoreSubscriptionState(createdByRes.data || []);
}
