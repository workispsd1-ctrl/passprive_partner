create table if not exists public.restaurant_booking_blocks (
  id uuid primary key default gen_random_uuid(),
  restaurant_id uuid not null references public.restaurants(id) on delete cascade,
  block_date date not null,
  start_time time,
  end_time time,
  reason text,
  booking_id uuid references public.restaurant_bookings(id) on delete cascade,
  created_by uuid,
  created_at timestamptz not null default now(),
  constraint restaurant_booking_blocks_window check ((start_time is null and end_time is null) or (start_time is not null and end_time is not null and start_time < end_time))
);
create index if not exists restaurant_booking_blocks_day on public.restaurant_booking_blocks (restaurant_id, block_date);
create index if not exists restaurant_booking_blocks_booking on public.restaurant_booking_blocks (booking_id) where booking_id is not null;
alter table public.restaurant_booking_blocks enable row level security;

create or replace function public.booking_slot_blocked(p_restaurant_id uuid, p_date date, p_time time, p_exclude_booking uuid default null)
returns table (block_id uuid, all_day boolean, start_time time, end_time time)
language sql stable security definer set search_path = public as $$
  select b.id, b.start_time is null, b.start_time, b.end_time
  from public.restaurant_booking_blocks b
  where b.restaurant_id = p_restaurant_id
    and b.block_date = p_date
    and (b.start_time is null or (p_time >= b.start_time and p_time < b.end_time))
    and (p_exclude_booking is null or b.booking_id is distinct from p_exclude_booking)
  limit 1;
$$;
revoke all on function public.booking_slot_blocked(uuid, date, time, uuid) from public, anon, authenticated;
grant execute on function public.booking_slot_blocked(uuid, date, time, uuid) to service_role;
