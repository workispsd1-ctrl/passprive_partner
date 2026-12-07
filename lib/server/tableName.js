export async function tableName(admin, restaurantId, tableNo) {
  const n = Number(tableNo);
  if (!(n > 0)) return "the table";
  const { data } = await admin
    .from("restaurant_table_layouts")
    .select("label")
    .eq("restaurant_id", restaurantId)
    .eq("table_no", n)
    .maybeSingle();
  return String(data?.label || "").trim() || `T${n}`;
}
