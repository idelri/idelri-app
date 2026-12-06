-- Una sola planificación por cliente: lo que antes eran «planes» distintos pasan a ser
-- periodos (bloques) dentro de esa planificación, y los planes específicos (con sus
-- contenidos) cuelgan de la planificación.
--
-- 1) Tabla planes: planes específicos dentro de una planificación (trabajo de ritmos,
--    base aeróbica…), cada uno con sus fechas y sus contenidos.
create table if not exists public.planes (
  id               uuid primary key default gen_random_uuid(),
  planificacion_id uuid not null references public.planificaciones(id) on delete cascade,
  nombre           text not null,
  fecha_inicio     date not null,
  fecha_fin        date not null,
  notas            text,
  tipo             text,
  orden            integer not null default 0,
  created_at       timestamptz not null default now()
);
create index if not exists planes_planificacion_idx on public.planes(planificacion_id);
alter table public.planes enable row level security;
drop policy if exists "Auth planes" on public.planes;
create policy "Auth planes" on public.planes for all
  using (auth.role() = 'authenticated') with check (auth.role() = 'authenticated');

alter table public.planificacion_contenidos add column if not exists plan_id uuid references public.planes(id) on delete cascade;
create index if not exists planificacion_contenidos_plan_idx on public.planificacion_contenidos(plan_id);

-- 2) Las planificaciones que ya tenían contenidos pasan a tener un plan con su nombre y
--    fechas, y los contenidos cuelgan de él (en el timeline se ve igual que antes).
insert into public.planes (planificacion_id, nombre, fecha_inicio, fecha_fin, tipo)
select p.id, p.nombre, p.fecha_inicio, p.fecha_fin, p.tipo
from public.planificaciones p
where exists (select 1 from public.planificacion_contenidos pc where pc.planificacion_id = p.id and pc.plan_id is null)
  and not exists (select 1 from public.planes x where x.planificacion_id = p.id);
update public.planificacion_contenidos pc set plan_id = pl.id
from public.planes pl
where pl.planificacion_id = pc.planificacion_id and pc.plan_id is null;

-- 3) Clientes con dos planificaciones: la segunda (sin periodos, semanas ni contenidos)
--    pasa a ser un periodo de la primera. La planificación principal toma el nombre del
--    cliente y cubre las fechas de las dos.
do $$
declare r record; v_bloque uuid; v_ini date; v_sem int; v_orden int;
begin
  for r in
    select o.id, o.cliente_id, o.nombre, o.fecha_inicio, o.fecha_fin, o.notas,
           (select p.id from public.planificaciones p where p.cliente_id = o.cliente_id order by p.created_at limit 1) as principal
    from public.planificaciones o
    where o.id <> (select p.id from public.planificaciones p where p.cliente_id = o.cliente_id order by p.created_at limit 1)
  loop
    if exists (select 1 from public.bloques where planificacion_id = r.id)
       or exists (select 1 from public.semanas where planificacion_id = r.id)
       or exists (select 1 from public.planificacion_contenidos where planificacion_id = r.id) then
      raise exception 'La planificación % tiene contenido: revisar a mano', r.nombre;
    end if;
    v_ini := date_trunc('week', r.fecha_inicio)::date;
    v_sem := greatest(1, ceil((r.fecha_fin - v_ini + 1) / 7.0)::int);
    -- si se solapa con un periodo anterior, ese periodo acaba la semana de antes
    update public.bloques b set semanas = greatest(1, ((v_ini - b.fecha_inicio) / 7))
    where b.planificacion_id = r.principal and b.fecha_inicio < v_ini
      and b.fecha_inicio + b.semanas * 7 > v_ini;
    select coalesce(max(orden) + 1, 0) into v_orden from public.bloques where planificacion_id = r.principal;
    insert into public.bloques (planificacion_id, nombre, fase, carga, semanas, fecha_inicio, objetivo, orden, color)
    values (r.principal,
            case
              when r.nombre ilike 'Preparación Cursa de Bombers%' then 'Preparación Cursa de Bombers'
              else r.nombre
            end,
            case when r.nombre ilike 'Preparación%' then 'competicion' else 'recuperacion' end,
            'media', v_sem, v_ini,
            case
              when r.nombre ilike 'Preparación Cursa de Bombers%' then 'Llegar en las mejores condiciones, sin objetivo de competir.'
              else r.notas
            end,
            v_orden,
            case when r.nombre ilike 'Preparación%' then '#c2410c' else '#7c3aed' end)
    returning id into v_bloque;
    update public.semanas set bloque_id = v_bloque
    where planificacion_id = r.principal and fecha_inicio_semana >= v_ini and fecha_inicio_semana < v_ini + v_sem * 7;
    update public.planificaciones p set
      fecha_inicio = least(p.fecha_inicio, r.fecha_inicio),
      fecha_fin    = greatest(p.fecha_fin, r.fecha_fin),
      nombre       = (select c.nombre from public.clientes c where c.id = r.cliente_id)
    where p.id = r.principal;
  end loop;
end $$;

-- 4) Vista del cliente: siempre la planificación principal (la primera que se creó), y
--    en lugar del nombre del plan, el nombre del cliente.
create or replace function public.get_plan_activo_por_token_cliente(p_token text)
 returns table(nombre text, fecha_inicio date, fecha_fin date, notas text)
 language sql stable security definer set search_path to ''
as $function$
  select c.nombre, p.fecha_inicio, p.fecha_fin, p.notas
  from   public.planificaciones p
  join   public.clientes        c on c.id = p.cliente_id
  where  c.token_cliente = p_token
  order  by p.created_at
  limit  1;
$function$;

create or replace function public.get_bloques_por_token_cliente(p_token text)
 returns table(id uuid, nombre text, semanas integer, fecha_inicio date, color text, objetivo text, orden integer)
 language sql stable security definer set search_path to ''
as $function$
  with plan as (
    select p.id from public.planificaciones p join public.clientes c on c.id = p.cliente_id
    where c.token_cliente = p_token order by p.created_at limit 1
  )
  select b.id, b.nombre, b.semanas, b.fecha_inicio, b.color, b.objetivo, b.orden
  from public.bloques b join plan on b.planificacion_id = plan.id
  order by b.fecha_inicio nulls last, b.orden;
$function$;

create or replace function public.get_subbloques_por_token_cliente(p_token text)
 returns table(id uuid, bloque_id uuid, nombre text, semana_inicio integer, semana_fin integer, objetivo text, zona1_2 integer, zona3_4 integer, zona5 integer)
 language sql stable security definer set search_path to ''
as $function$
  with plan as (
    select p.id from public.planificaciones p join public.clientes c on c.id = p.cliente_id
    where c.token_cliente = p_token order by p.created_at limit 1
  )
  select sub.id, sub.bloque_id, sub.nombre, sub.semana_inicio, sub.semana_fin, sub.objetivo, sub.zona1_2, sub.zona3_4, sub.zona5
  from public.subbloques sub join public.bloques b on b.id = sub.bloque_id join plan on b.planificacion_id = plan.id
  order by b.orden, sub.semana_inicio;
$function$;

create or replace function public.get_semanas_por_token_cliente(p_token text)
 returns table(bloque_id uuid, numero integer, numero_cliente integer, fecha_inicio_semana date, objetivo text, nota_cliente text, dias_disponibles text[], estado_agenda text, carga text, km_objetivo integer, km_real integer, zona1_2_real integer, zona3_4_real integer, zona5_real integer)
 language sql stable security definer set search_path to ''
as $function$
  with plan as (
    select p.id from public.planificaciones p join public.clientes c on c.id = p.cliente_id
    where c.token_cliente = p_token order by p.created_at limit 1
  )
  select s.bloque_id, s.numero, s.numero_cliente, s.fecha_inicio_semana, s.objetivo, s.nota_cliente, s.dias_disponibles, s.estado_agenda,
         s.carga, s.km_objetivo, s.km_real, s.zona1_2_real, s.zona3_4_real, s.zona5_real
  from public.semanas s join plan on s.planificacion_id = plan.id
  order by s.fecha_inicio_semana;
$function$;
