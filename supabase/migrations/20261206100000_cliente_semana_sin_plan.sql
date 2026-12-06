-- Agenda > Planificación semanal: marcar que un cliente (activo) no tiene nada que
-- preparar esa semana. Va por semana: la siguiente vuelve a salir normal.
alter table public.cliente_semana add column if not exists sin_plan boolean not null default false;
comment on column public.cliente_semana.sin_plan is 'Esta semana el cliente no tiene nada que preparar (sigue activo). Se marca desde Agenda > Planificación semanal.';
