create or replace function public.trg_restaurant_bookings_arrive_needs_table()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if lower(coalesce(new.status, '')) = 'completed'
     and lower(coalesce(old.status, '')) <> 'completed'
     and new.seated_order_id is null
     and exists (select 1 from public.restaurant_table_layouts l where l.restaurant_id = new.restaurant_id)
  then
    raise exception 'Seat the guests at a table to mark them as arrived.' using errcode = 'P0001';
  end if;
  return new;
end;
$$;

drop trigger if exists trg_restaurant_bookings_arrive_needs_table on public.restaurant_bookings;
create trigger trg_restaurant_bookings_arrive_needs_table
  before update of status on public.restaurant_bookings
  for each row execute function public.trg_restaurant_bookings_arrive_needs_table();

create unique index if not exists restaurant_table_bookings_one_open_bill_uidx
  on public.restaurant_table_bookings (restaurant_id, table_no)
  where table_no is not null
    and table_no > 0
    and upper(coalesce(payment_status, '')) not in ('PAID', 'COMPLETED')
    and upper(coalesce(booking_status, '')) not in ('PAID', 'CANCELLED');
