create or replace function public.table_bill_requires_open_day() returns trigger language plpgsql set search_path = public as $$
begin
  if not exists (
    select 1 from public.restaurant_business_days
    where restaurant_id = new.restaurant_id and closed_at is null
  ) then
    raise exception 'The day is closed. Open the day before opening a table.' using errcode = 'P0001';
  end if;
  return new;
end;
$$;
