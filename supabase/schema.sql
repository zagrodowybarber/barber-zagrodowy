-- Barber Zagrodowy account-based bookings.
-- Apply only to a dedicated Barber Zagrodowy Supabase project.

create table if not exists public.barber_services (
  id text primary key,
  name text not null,
  duration_minutes integer not null check (duration_minutes >= 0),
  price_pln numeric(8,2) check (price_pln is null or price_pln >= 0),
  active boolean not null default true
);

insert into public.barber_services (id, name, duration_minutes, price_pln, active)
values
  ('haircut', 'Strzyżenie włosów', 40, 70, true),
  ('beard', 'Strzyżenie brody', 25, 50, true),
  ('combo', 'Strzyżenie combo', 60, 120, true),
  ('brows', 'Regulacja brwi', 5, 10, true),
  ('shave', 'Golenie', 10, 40, true),
  ('wash', 'Mycie głowy', 5, 10, true),
  ('nose-wax', 'Depilacja nosa woskiem', 5, 10, true),
  ('wax', 'Depilacja woskiem', 5, null, false)
on conflict (id) do update set
  name = excluded.name,
  duration_minutes = excluded.duration_minutes,
  price_pln = excluded.price_pln,
  active = excluded.active;

create table if not exists public.barber_bookings (
  id uuid primary key default gen_random_uuid(),
  customer_user_id uuid not null references auth.users(id) on delete cascade,
  guest_name text not null check (length(trim(guest_name)) between 2 and 100),
  guest_phone text not null check (length(trim(guest_phone)) between 7 and 30),
  booking_date date not null,
  booking_time time not null,
  duration_minutes integer not null check (duration_minutes >= 0),
  price_pln numeric(8,2) check (price_pln is null or price_pln >= 0),
  services jsonb not null check (jsonb_typeof(services) = 'array' and jsonb_array_length(services) > 0),
  status text not null default 'pending' check (status in ('pending', 'confirmed', 'cancelled', 'completed')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists barber_bookings_date_idx
  on public.barber_bookings (booking_date, booking_time)
  where status in ('pending', 'confirmed');

drop index if exists public.barber_one_active_booking_per_customer_idx;
create index if not exists barber_active_bookings_per_customer_idx
  on public.barber_bookings (customer_user_id)
  where status in ('pending', 'confirmed');

alter table public.barber_services enable row level security;
alter table public.barber_bookings enable row level security;

drop policy if exists "Anyone can view active barber services" on public.barber_services;
create policy "Anyone can view active barber services"
  on public.barber_services for select to anon, authenticated using (active);

drop policy if exists "Customers can view their own barber bookings" on public.barber_bookings;
create policy "Customers can view their own barber bookings"
  on public.barber_bookings for select to authenticated
  using ((select auth.uid()) = customer_user_id);

grant select on public.barber_services to anon, authenticated;
grant select on public.barber_bookings to authenticated;
revoke insert, update, delete on public.barber_bookings from anon, authenticated;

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
  from public.barber_bookings as b
  where b.booking_date = p_date
    and b.status in ('pending', 'confirmed')
    and (b.booking_date + b.booking_time + make_interval(mins => b.duration_minutes)) >
        (now() at time zone 'Europe/Warsaw')::timestamp
  order by b.booking_time;
end;
$$;

create or replace function public.create_barber_booking(
  p_guest_name text,
  p_guest_phone text,
  p_booking_date date,
  p_booking_time time,
  p_service_ids text[]
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user_id uuid := auth.uid();
  v_email_confirmed_at timestamptz;
  v_local_now timestamp := now() at time zone 'Europe/Warsaw';
  v_open time;
  v_close time;
  v_duration integer;
  v_block_duration integer;
  v_price numeric(8,2);
  v_services jsonb;
  v_start timestamp;
  v_end timestamp;
  v_id uuid;
begin
  if v_user_id is null then
    raise exception 'Zaloguj się lub załóż konto, aby zarezerwować termin.' using errcode = '28000';
  end if;

  select u.email_confirmed_at into v_email_confirmed_at
  from auth.users as u where u.id = v_user_id;
  if v_email_confirmed_at is null then
    raise exception 'Potwierdź adres e-mail, zanim zarezerwujesz wizytę.' using errcode = '28000';
  end if;

  if p_guest_name is null or length(trim(p_guest_name)) not between 2 and 100 then
    raise exception 'Podaj prawidłowe imię i nazwisko.' using errcode = '22023';
  end if;
  if p_guest_phone is null or length(trim(p_guest_phone)) not between 7 and 30 then
    raise exception 'Podaj prawidłowy numer telefonu.' using errcode = '22023';
  end if;
  if p_service_ids is null or cardinality(p_service_ids) not between 1 and 8 then
    raise exception 'Wybierz od jednej do ośmiu usług.' using errcode = '22023';
  end if;
  if cardinality(p_service_ids) <> (select count(distinct chosen.service_id) from unnest(p_service_ids) as chosen(service_id)) then
    raise exception 'Usługi zawierają powtórzenia.' using errcode = '22023';
  end if;

  -- Serialize attempts by customer, then by date, so parallel requests cannot bypass the limit or double-book.
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(v_user_id::text, 0));
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_booking_date::text, 1));

  update public.barber_bookings as b
  set status = 'completed', updated_at = now()
  where b.customer_user_id = v_user_id
    and b.status in ('pending', 'confirmed')
    and (b.booking_date + b.booking_time + make_interval(mins => b.duration_minutes)) <= v_local_now;

  if (
    select count(*) from public.barber_bookings as b
    where b.customer_user_id = v_user_id and b.status in ('pending', 'confirmed')
  ) >= 3 then
    raise exception 'Możesz mieć maksymalnie 3 aktywne przyszłe rezerwacje. Anuluj jedną, aby wybrać kolejny termin.' using errcode = '23505';
  end if;

  if p_booking_date < v_local_now::date then
    raise exception 'Wybrany dzień już minął.' using errcode = '22023';
  end if;
  if p_booking_date >= (date_trunc('month', v_local_now)::date + interval '2 months')::date then
    raise exception 'Można rezerwować tylko w bieżącym i następnym miesiącu.' using errcode = '22023';
  end if;
  if extract(dow from p_booking_date) = 0 then
    raise exception 'Salon jest zamknięty w niedzielę.' using errcode = '22023';
  end if;

  if extract(dow from p_booking_date) = 6 then
    v_open := time '10:00';
    v_close := time '16:30';
  else
    v_open := time '10:00';
    v_close := time '19:00';
  end if;

  select sum(s.duration_minutes)::integer,
         case when bool_or(s.price_pln is null) then null else sum(s.price_pln)::numeric(8,2) end,
         jsonb_agg(jsonb_build_object('id', s.id, 'name', s.name, 'duration_minutes', s.duration_minutes, 'price_pln', s.price_pln) order by s.id)
  into v_duration, v_price, v_services
  from public.barber_services as s
  where s.active and s.id = any(p_service_ids);

  if v_services is null or jsonb_array_length(v_services) <> cardinality(p_service_ids) then
    raise exception 'Jedna z wybranych usług nie jest już dostępna.' using errcode = '22023';
  end if;

  -- The schedule uses 30-minute blocks up to 35 minutes and 60-minute blocks up to 65 minutes.
  v_block_duration := case
    when v_duration <= 35 then 30
    when v_duration <= 65 then 60
    else ceil((v_duration - 5)::numeric / 30)::integer * 30
  end;

  if extract(second from p_booking_time) <> 0
    or (v_block_duration <= 30 and extract(minute from p_booking_time)::integer not in (0, 30))
    or (v_block_duration > 30 and extract(minute from p_booking_time)::integer <> 0) then
    raise exception 'Wybierz godzinę pełną albo połówkową, zależnie od czasu wizyty.' using errcode = '22023';
  end if;

  v_start := p_booking_date + p_booking_time;
  v_end := v_start + make_interval(mins => v_block_duration);
  if p_booking_time < v_open or v_end > p_booking_date + v_close then
    raise exception 'Wybrana usługa nie mieści się w godzinach otwarcia salonu.' using errcode = '22023';
  end if;
  if v_start <= v_local_now then
    raise exception 'Wybierz przyszłą godzinę.' using errcode = '22023';
  end if;

  if exists (
    select 1 from public.barber_bookings as b
    where b.booking_date = p_booking_date and b.status in ('pending', 'confirmed')
      and v_start < b.booking_date + b.booking_time + make_interval(mins => b.duration_minutes)
      and b.booking_date + b.booking_time < v_end
  ) then
    raise exception 'Ten termin jest już zajęty. Wybierz inną godzinę.' using errcode = '23505';
  end if;

  insert into public.barber_bookings (customer_user_id, guest_name, guest_phone, booking_date, booking_time, duration_minutes, price_pln, services)
  values (v_user_id, trim(p_guest_name), trim(p_guest_phone), p_booking_date, p_booking_time, v_block_duration, v_price, v_services)
  returning id into v_id;

  return v_id;
end;
$$;

create or replace function public.cancel_barber_booking(p_booking_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user_id uuid := auth.uid();
begin
  if v_user_id is null then
    raise exception 'Zaloguj się, aby anulować wizytę.' using errcode = '28000';
  end if;

  update public.barber_bookings as b
  set status = 'cancelled', updated_at = now()
  where b.id = p_booking_id
    and b.customer_user_id = v_user_id
    and b.status in ('pending', 'confirmed')
    and b.booking_date + b.booking_time > (now() at time zone 'Europe/Warsaw')::timestamp;

  if not found then
    raise exception 'Nie znaleziono aktywnej rezerwacji do anulowania.' using errcode = 'P0002';
  end if;
end;
$$;

revoke all on function public.get_barber_busy_slots(date) from public, anon;
revoke all on function public.create_barber_booking(text, text, date, time, text[]) from public, anon;
revoke all on function public.cancel_barber_booking(uuid) from public, anon;
grant execute on function public.get_barber_busy_slots(date) to authenticated;
grant execute on function public.create_barber_booking(text, text, date, time, text[]) to authenticated;
grant execute on function public.cancel_barber_booking(uuid) to authenticated;
