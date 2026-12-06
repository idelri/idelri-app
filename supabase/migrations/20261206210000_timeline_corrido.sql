-- La planificación de cada cliente es un timeline corrido: empieza en la fecha de alta
-- del cliente (editable) y no tiene fecha de fin, nombre propio ni tipo. Todos los
-- clientes siguen la misma lógica (periodos, subperiodos, planes…), con más o menos
-- información según haga falta.

-- 1) Sin fecha de fin ni tipo
alter table public.planificaciones alter column fecha_fin drop not null;
alter table public.planificaciones alter column tipo drop default;

-- 2) Fecha de alta de los clientes que no la tenían: inicio de su planificación, su
--    primera sesión o el día en que se dieron de alta en la app
update public.clientes c set fecha_inicio = coalesce(
  (select p.fecha_inicio from public.planificaciones p where p.cliente_id = c.id order by p.created_at limit 1),
  (select min(s.fecha) from public.sesiones s where s.cliente_id = c.id),
  c.created_at::date)
where c.fecha_inicio is null;

-- 3) Todos los clientes tienen su planificación
insert into public.planificaciones (cliente_id, nombre, fecha_inicio, fecha_fin, tipo)
select c.id, c.nombre, coalesce(c.fecha_inicio, current_date), null, null
from public.clientes c
where not exists (select 1 from public.planificaciones p where p.cliente_id = c.id);

-- 4) La planificación principal: nombre del cliente, sin fin y sin tipo, y empieza en la fecha de alta (o antes, si ya hay periodos anteriores)
update public.planificaciones p set
  nombre       = c.nombre,
  fecha_fin    = null,
  tipo         = null,
  fecha_inicio = least(c.fecha_inicio,
                       coalesce((select min(b.fecha_inicio) from public.bloques b where b.planificacion_id = p.id), c.fecha_inicio))
from public.clientes c
where c.id = p.cliente_id
  and p.id = (select x.id from public.planificaciones x where x.cliente_id = c.id order by x.created_at limit 1);

-- 5) Al cambiar la fecha de alta del cliente, cambia el inicio de su timeline
create or replace function public.sync_inicio_planificacion()
 returns trigger language plpgsql security definer set search_path to ''
as $$
begin
  if new.fecha_inicio is distinct from old.fecha_inicio and new.fecha_inicio is not null then
    update public.planificaciones p set fecha_inicio =
      least(new.fecha_inicio, coalesce((select min(b.fecha_inicio) from public.bloques b where b.planificacion_id = p.id), new.fecha_inicio))
    where p.cliente_id = new.id;
  end if;
  if new.nombre is distinct from old.nombre then
    update public.planificaciones set nombre = new.nombre where cliente_id = new.id;
  end if;
  return new;
end $$;
drop trigger if exists trg_sync_inicio_planificacion on public.clientes;
create trigger trg_sync_inicio_planificacion after update of fecha_inicio, nombre on public.clientes
  for each row execute function public.sync_inicio_planificacion();

-- 6) Cliente nuevo → su planificación
create or replace function public.crear_planificacion_cliente()
 returns trigger language plpgsql security definer set search_path to ''
as $$
begin
  insert into public.planificaciones (cliente_id, nombre, fecha_inicio, fecha_fin, tipo)
  values (new.id, new.nombre, coalesce(new.fecha_inicio, current_date), null, null);
  return new;
end $$;
drop trigger if exists trg_crear_planificacion_cliente on public.clientes;
create trigger trg_crear_planificacion_cliente after insert on public.clientes
  for each row execute function public.crear_planificacion_cliente();

-- 7) Portal: sin texto general del plan (el texto se conserva en la tabla, pero no se muestra)
create or replace function public.get_plan_activo_por_token_cliente(p_token text)
 returns table(nombre text, fecha_inicio date, fecha_fin date, notas text)
 language sql stable security definer set search_path to ''
as $function$
  select c.nombre, p.fecha_inicio, p.fecha_fin, null::text
  from   public.planificaciones p
  join   public.clientes        c on c.id = p.cliente_id
  where  c.token_cliente = p_token
  order  by p.created_at
  limit  1;
$function$;

revoke execute on function public.sync_inicio_planificacion() from public, anon, authenticated;
revoke execute on function public.crear_planificacion_cliente() from public, anon, authenticated;
