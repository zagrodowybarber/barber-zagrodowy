-- Apply in the Barber Zagrodowy Supabase SQL editor before publishing these changes.
-- Customers may keep up to three active future bookings; cancelled and completed
-- bookings do not count. The advisory lock serializes each customer's requests.

drop index if exists public.barber_one_active_booking_per_customer_idx;
create index if not exists barber_active_bookings_per_customer_idx
  on public.barber_bookings (customer_user_id)
  where status in ('pending', 'confirmed');

update public.barber_services
set duration_minutes = 5
where id = 'wash' and duration_minutes is distinct from 5;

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
