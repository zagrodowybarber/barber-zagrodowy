create or replace function public.admin_list_customers()
returns table (
  full_name text,
  phone text,
  email text
)
language plpgsql
stable
security definer
set search_path = ''
as $function$
begin
  if not coalesce(public.is_barber_admin(), false) then
    raise exception 'Not authorized to view customers'
      using errcode = '42501';
  end if;

  return query
  select
    nullif(btrim(coalesce(u.raw_user_meta_data ->> 'full_name', '')), '')::text,
    coalesce(
      nullif(btrim(u.raw_user_meta_data ->> 'phone'), ''),
      nullif(btrim(u.phone), '')
    )::text,
    u.email::text
  from auth.users as u
  where u.deleted_at is null
    and u.is_anonymous is false
    and not exists (
      select 1
      from public.barber_admin_allowlist as allowlist
      where allowlist.email = lower(coalesce(u.email, ''))
    )
  order by u.created_at desc;
end;
$function$;

revoke all on function public.admin_list_customers() from public, anon;
grant execute on function public.admin_list_customers() to authenticated;
