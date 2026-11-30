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
