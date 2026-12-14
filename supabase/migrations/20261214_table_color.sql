alter table public.restaurant_table_layouts add column if not exists color text;
alter table public.restaurant_table_layouts drop constraint if exists restaurant_table_layouts_color_check;
alter table public.restaurant_table_layouts add constraint restaurant_table_layouts_color_check check (color is null or color ~ '^#[0-9A-F]{6}$');
