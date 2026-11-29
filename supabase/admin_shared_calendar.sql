-- Shared calendar and protected barber administration for Barber Zagrodowy.
-- The barber email is an explicit allowlist entry; customer accounts do not get admin access.

create table if not exists public.barber_admin_allowlist (
  email text primary key check (email = lower(email))
);
insert into public.barber_admin_allowlist(email)
values ('zagrodowybarber@gmail.com')
on conflict (email) do nothing;
alter table public.barber_admin_allowlist enable row level security;
revoke all on public.barber_admin_allowlist from anon, authenticated;

create or replace function public.is_barber_admin()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select auth.uid() is not null
    and exists (
      select 1
      from auth.users u
      join public.barber_admin_allowlist a on a.email = lower(coalesce(u.email, ''))
      where u.id = auth.uid() and u.email_confirmed_at is not null
    );
$$;
revoke all on function public.is_barber_admin() from public, anon;
grant execute on function public.is_barber_admin() to authenticated;

create table if not exists public.barber_admin_events (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('closure', 'other')),
  title text not null check (length(trim(title)) between 1 and 100),
  event_date date not null,
  end_date date not null,
  start_time time,
  end_time time,
  all_day boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (end_date >= event_date),
  check ((all_day and start_time is null and end_time is null) or
         (not all_day and start_time is not null and end_time is not null and end_time > start_time)),
  check (kind = 'closure' or event_date = end_date)
);
create index if not exists barber_admin_events_date_idx
  on public.barber_admin_events(event_date, end_date);
alter table public.barber_admin_events enable row level security;
drop policy if exists "Barber admins manage calendar events" on public.barber_admin_events;
create policy "Barber admins manage calendar events"
  on public.barber_admin_events for all to authenticated
  using (public.is_barber_admin()) with check (public.is_barber_admin());
grant select, insert, update, delete on public.barber_admin_events to authenticated;

create table if not exists public.barber_admin_activity (
  id uuid primary key default gen_random_uuid(),
  event_id uuid,
  type text not null check (type in ('new', 'cancelled', 'rescheduled', 'closure_added', 'closure_removed', 'other_added', 'other_removed')),
  name text not null,
  event_date date,
  end_date date,
  start_time time,
  end_time time,
  created_at timestamptz not null default now()
);
create index if not exists barber_admin_activity_created_idx
  on public.barber_admin_activity(created_at desc);
alter table public.barber_admin_activity enable row level security;
drop policy if exists "Barber admins view activity" on public.barber_admin_activity;
create policy "Barber admins view activity"
  on public.barber_admin_activity for select to authenticated
  using (public.is_barber_admin());
grant select on public.barber_admin_activity to authenticated;
revoke insert, update, delete on public.barber_admin_activity from anon, authenticated;

alter table public.barber_bookings alter column customer_user_id drop not null;
drop policy if exists "Barber admins view all bookings" on public.barber_bookings;
create policy "Barber admins view all bookings"
  on public.barber_bookings for select to authenticated
  using (public.is_barber_admin());

create or replace function public.log_barber_booking_activity()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_op = 'INSERT' then
    insert into public.barber_admin_activity(event_id, type, name, event_date, start_time, end_time)
    values (new.id, 'new', new.guest_name, new.booking_date, new.booking_time,
            new.booking_time + make_interval(mins => new.duration_minutes));
  elsif new.status = 'cancelled' and old.status <> 'cancelled' then
    insert into public.barber_admin_activity(event_id, type, name, event_date, start_time, end_time)
    values (new.id, 'cancelled', new.guest_name, new.booking_date, new.booking_time,
            new.booking_time + make_interval(mins => new.duration_minutes));
  elsif new.booking_date is distinct from old.booking_date or new.booking_time is distinct from old.booking_time then
    insert into public.barber_admin_activity(event_id, type, name, event_date, start_time, end_time)
    values (new.id, 'rescheduled', new.guest_name, new.booking_date, new.booking_time,
            new.booking_time + make_interval(mins => new.duration_minutes));
  end if;
  return new;
end;
$$;
drop trigger if exists barber_bookings_activity on public.barber_bookings;
create trigger barber_bookings_activity
  after insert or update of status, booking_date, booking_time on public.barber_bookings
  for each row execute function public.log_barber_booking_activity();

create or replace function public.log_barber_admin_event_activity()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_op = 'INSERT' then
    insert into public.barber_admin_activity(event_id, type, name, event_date, end_date, start_time, end_time)
    values (new.id, case when new.kind = 'closure' then 'closure_added' else 'other_added' end,
      new.title, new.event_date, new.end_date, new.start_time, new.end_time);
    return new;
  end if;
  insert into public.barber_admin_activity(event_id, type, name, event_date, end_date, start_time, end_time)
  values (old.id, case when old.kind = 'closure' then 'closure_removed' else 'other_removed' end,
    old.title, old.event_date, old.end_date, old.start_time, old.end_time);
  return old;
end;
$$;
drop trigger if exists barber_admin_events_activity_insert on public.barber_admin_events;
create trigger barber_admin_events_activity_insert
  after insert on public.barber_admin_events for each row
  execute function public.log_barber_admin_event_activity();
drop trigger if exists barber_admin_events_activity_delete on public.barber_admin_events;
create trigger barber_admin_events_activity_delete
  after delete on public.barber_admin_events for each row
  execute function public.log_barber_admin_event_activity();

create or replace function public.block_booking_during_admin_event()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_start timestamp := new.booking_date + new.booking_time;
  v_end timestamp := v_start + make_interval(mins => new.duration_minutes);
begin
  if new.status not in ('pending', 'confirmed') then return new; end if;
  if exists (
    select 1 from public.barber_admin_events e
    where e.event_date <= new.booking_date and e.end_date >= new.booking_date
      and (e.all_day or
        (v_start < new.booking_date + e.end_time and new.booking_date + e.start_time < v_end))
  ) then
    raise exception 'Ten termin jest zablokowany wydarzeniem w kalendarzu.' using errcode = '23505';
  end if;
  return new;
end;
$$;
drop trigger if exists barber_booking_admin_event_guard on public.barber_bookings;
create trigger barber_booking_admin_event_guard
  before insert or update of booking_date, booking_time, duration_minutes, status on public.barber_bookings
  for each row execute function public.block_booking_during_admin_event();

create or replace function public.block_admin_event_during_booking()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare v_day date;
begin
  for v_day in
    select generate_series(new.event_date, new.end_date, interval '1 day')::date
  loop
    perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(v_day::text, 1));
  end loop;
  if exists (
    select 1 from public.barber_bookings b
    where b.booking_date between new.event_date and new.end_date
      and b.status in ('pending','confirmed')
      and (new.all_day or (b.booking_time < new.end_time and
        new.start_time < b.booking_time + make_interval(mins => b.duration_minutes)))
  ) then
    raise exception 'Nie można dodać zamknięcia ani wydarzenia w czasie istniejącej rezerwacji.' using errcode = '23505';
  end if;
  return new;
end;
$$;
drop trigger if exists barber_admin_event_booking_guard on public.barber_admin_events;
create trigger barber_admin_event_booking_guard
  before insert or update of event_date, end_date, start_time, end_time, all_day
  on public.barber_admin_events for each row
  execute function public.block_admin_event_during_booking();

create or replace function public.get_barber_busy_slots(p_date date)
returns table (booking_time time, duration_minutes integer)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if auth.uid() is null then
    raise exception 'Zaloguj się, aby sprawdzić dostępność.' using errcode = '28000';
  end if;
  return query
  select b.booking_time, b.duration_minutes
  from public.barber_bookings b
  where b.booking_date = p_date and b.status in ('pending', 'confirmed')
    and (b.booking_date + b.booking_time + make_interval(mins => b.duration_minutes)) >
        (now() at time zone 'Europe/Warsaw')::timestamp
  union all
  select case when e.all_day then time '00:00' else e.start_time end,
         case when e.all_day then 1440 else (extract(epoch from (e.end_time - e.start_time)) / 60)::integer end
  from public.barber_admin_events e
  where e.event_date <= p_date and e.end_date >= p_date;
end;
$$;
revoke all on function public.get_barber_busy_slots(date) from public, anon;
grant execute on function public.get_barber_busy_slots(date) to authenticated;

create or replace function public.admin_create_barber_booking(
  p_guest_name text, p_guest_phone text, p_booking_date date,
  p_booking_time time, p_duration_minutes integer, p_service_ids text[]
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_id uuid;
  v_price numeric(8,2);
  v_services jsonb;
begin
  if not public.is_barber_admin() then raise exception 'Brak uprawnień.' using errcode = '42501'; end if;
  if p_guest_name is null or length(trim(p_guest_name)) not between 2 and 100 then raise exception 'Podaj imię i nazwisko klienta.' using errcode = '22023'; end if;
  if p_guest_phone is null or length(trim(p_guest_phone)) not between 7 and 30 then raise exception 'Podaj telefon klienta.' using errcode = '22023'; end if;
  if p_booking_date is null or p_booking_time is null or p_duration_minutes is null or p_duration_minutes <= 0 then raise exception 'Sprawdź datę, godzinę i czas wizyty.' using errcode = '22023'; end if;
  if p_service_ids is null or cardinality(p_service_ids) < 1 then raise exception 'Wybierz usługę.' using errcode = '22023'; end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_booking_date::text, 1));
  select case when bool_or(s.price_pln is null) then null else sum(s.price_pln)::numeric(8,2) end,
         jsonb_agg(jsonb_build_object('id',s.id,'name',s.name,'duration_minutes',s.duration_minutes,'price_pln',s.price_pln) order by s.id)
    into v_price, v_services
  from public.barber_services s where s.active and s.id = any(p_service_ids);
  if v_services is null or jsonb_array_length(v_services) <> cardinality(p_service_ids) then raise exception 'Wybrana usługa nie jest dostępna.' using errcode = '22023'; end if;
  if exists (
    select 1 from public.barber_bookings b
    where b.booking_date = p_booking_date and b.status in ('pending','confirmed')
      and p_booking_date + p_booking_time < p_booking_date + b.booking_time + make_interval(mins => b.duration_minutes)
      and p_booking_date + b.booking_time < p_booking_date + p_booking_time + make_interval(mins => p_duration_minutes)
  ) then raise exception 'Ten termin nachodzi na inną wizytę.' using errcode = '23505'; end if;
  insert into public.barber_bookings(customer_user_id,guest_name,guest_phone,booking_date,booking_time,duration_minutes,price_pln,services,status)
  values (null,trim(p_guest_name),trim(p_guest_phone),p_booking_date,p_booking_time,p_duration_minutes,v_price,v_services,'confirmed')
  returning id into v_id;
  return v_id;
end;
$$;

create or replace function public.admin_reschedule_barber_booking(
  p_booking_id uuid, p_booking_date date, p_booking_time time
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare v_duration integer;
begin
  if not public.is_barber_admin() then raise exception 'Brak uprawnień.' using errcode = '42501'; end if;
  select duration_minutes into v_duration from public.barber_bookings where id = p_booking_id and status in ('pending','confirmed');
  if not found then raise exception 'Nie znaleziono aktywnej wizyty.' using errcode = 'P0002'; end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_booking_date::text, 1));
  if exists (
    select 1 from public.barber_bookings b
    where b.id <> p_booking_id and b.booking_date = p_booking_date and b.status in ('pending','confirmed')
      and p_booking_date + p_booking_time < p_booking_date + b.booking_time + make_interval(mins => b.duration_minutes)
      and p_booking_date + b.booking_time < p_booking_date + p_booking_time + make_interval(mins => v_duration)
  ) then raise exception 'Ten termin nachodzi na inną wizytę.' using errcode = '23505'; end if;
  update public.barber_bookings set booking_date = p_booking_date, booking_time = p_booking_time,
    updated_at = now() where id = p_booking_id;
end;
$$;

create or replace function public.admin_cancel_barber_booking(p_booking_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not public.is_barber_admin() then raise exception 'Brak uprawnień.' using errcode = '42501'; end if;
  update public.barber_bookings set status = 'cancelled', updated_at = now()
  where id = p_booking_id and status in ('pending','confirmed');
  if not found then raise exception 'Nie znaleziono aktywnej wizyty.' using errcode = 'P0002'; end if;
end;
$$;
revoke all on function public.admin_create_barber_booking(text,text,date,time,integer,text[]) from public, anon;
revoke all on function public.admin_reschedule_barber_booking(uuid,date,time) from public, anon;
revoke all on function public.admin_cancel_barber_booking(uuid) from public, anon;
grant execute on function public.admin_create_barber_booking(text,text,date,time,integer,text[]) to authenticated;
grant execute on function public.admin_reschedule_barber_booking(uuid,date,time) to authenticated;
grant execute on function public.admin_cancel_barber_booking(uuid) to authenticated;
