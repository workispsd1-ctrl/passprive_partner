create or replace function public.table_bill_requires_open_day() returns trigger language plpgsql set search_path = public as $$
declare
  last_day record;
begin
  select opened_at, closed_at into last_day
  from public.restaurant_business_days
  where restaurant_id = new.restaurant_id
  order by opened_at desc
  limit 1;
  if found and last_day.closed_at is not null then
    raise exception 'The day is closed. Open the day before opening a table.' using errcode = 'P0001';
  end if;
  return new;
end;
$$;
drop trigger if exists table_bill_requires_open_day on public.restaurant_table_bookings;
create trigger table_bill_requires_open_day before insert on public.restaurant_table_bookings
for each row execute function public.table_bill_requires_open_day();
