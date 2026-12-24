-- =====================================================================
--  Mis Finanzas — tablas en Supabase (proyecto "gastos", esquema aparte "finanzas")
--  Cómo usarlo: Supabase > SQL Editor > pegar TODO esto > Run. Se puede volver a correr.
--
--  Idea: el celular deja acá los movimientos que cargaste ("pendientes"); la compu
--  los pasa a Finanzas.xlsm y los marca como "pasados" (se borran a los 7 días).
--  La compu también sube un "catálogo" (cómo anotás: categorías, razones, lugares,
--  cuentas; solo el último monto de cada combinación, para los atajos) para que la IA escriba igual que vos.
--
--  Seguridad:
--  - El esquema "finanzas" NO está expuesto a la API: nadie puede leer sus tablas directo.
--  - Todo pasa por las funciones fin_* de abajo, que solo responden al dueño
--    (tabla finanzas.duenio) o a la compu (con su token, guardado solo en la compu).
--  - Las tablas de la app de gastos (esquema public) no se tocan.
-- =====================================================================

create schema if not exists finanzas;
revoke all on schema finanzas from public, anon, authenticated;

-- Quién es el dueño (una sola cuenta). Se carga a mano, ver ÚLTIMO PASO.
create table if not exists finanzas.duenio (
  user_id uuid primary key references auth.users on delete cascade
);

-- Movimientos cargados desde el celular. El monto va siempre positivo:
-- el signo lo pone la compu al pasarlo al Excel (ingreso negativo, transferencia en dos filas).
create table if not exists finanzas.movimientos (
  id              text primary key,
  user_id         uuid not null references auth.users on delete cascade,
  fecha           date not null,
  tipo            text not null check (tipo in ('Gasto','Ingreso','Transferencia')),
  categoria       text not null default '',
  razon           text not null default '',
  donde           text not null default '',
  donde2          text not null default '',
  localidad       text not null default '',
  monto           numeric(16,2) not null check (monto > 0),
  moneda          text not null default 'ARS' check (moneda in ('ARS','USD')),
  cuenta          text not null default '',
  cuenta_destino  text not null default '',
  nota            text not null default '',
  devolucion      boolean not null default false, -- te devolvieron plata de un gasto: va al Excel como la misma fila en negativo
  dictado         text not null default '',      -- lo que dijiste, si vino de la IA (para mejorarla)
  estado          text not null default 'pendiente' check (estado in ('pendiente','pasado')),
  pasado_el       timestamptz,
  creado          timestamptz not null default now(),
  actualizado     timestamptz not null default now()
);
alter table finanzas.movimientos add column if not exists devolucion boolean not null default false;
-- Préstamos: Ingreso · Préstamo · Persona. sale = salió plata tuya (va en positivo); si no, entró (negativo)
alter table finanzas.movimientos add column if not exists sale boolean not null default false;
alter table finanzas.movimientos add column if not exists cuotas int not null default 0;         -- cuotas sin interés (0 = un pago)
alter table finanzas.movimientos add column if not exists revisar boolean not null default false; -- la nota es algo para revisar más adelante
create index if not exists fin_mov_estado on finanzas.movimientos (user_id, estado, fecha);

-- Catálogo de cómo anotás (lo arma la compu desde Finanzas.xlsm). Solo el último monto de cada combinación.
create table if not exists finanzas.catalogo (
  user_id      uuid primary key references auth.users on delete cascade,
  datos        jsonb not null default '{}',
  actualizado  timestamptz not null default now()
);

-- Usos de la IA (para el tope por día y por mes)
create table if not exists finanzas.uso_ia (
  id       bigserial primary key,
  user_id  uuid not null,
  creado   timestamptz not null default now()
);

-- Token de la compu (se guarda solo el hash; el token vive en un archivo de la compu)
create table if not exists finanzas.token_pc (
  hash    text primary key,
  creado  timestamptz not null default now()
);

alter table finanzas.duenio      enable row level security;
alter table finanzas.movimientos enable row level security;
alter table finanzas.catalogo    enable row level security;
alter table finanzas.uso_ia      enable row level security;
alter table finanzas.token_pc    enable row level security;
revoke all on all tables in schema finanzas from public, anon, authenticated;
revoke all on all sequences in schema finanzas from public, anon, authenticated;

-- ---------- Funciones para la app (cuenta del dueño) ----------

create or replace function finanzas.es_duenio() returns boolean
language sql stable security definer set search_path = finanzas, public as $$
  select auth.uid() is not null and exists (select 1 from finanzas.duenio where user_id = auth.uid());
$$;

create or replace function public.fin_es_duenio() returns boolean
language sql stable security definer set search_path = finanzas, public as $$
  select finanzas.es_duenio();
$$;

-- Pendientes + los pasados de los últimos 7 días (para ver qué ya llegó al Excel)
create or replace function public.fin_listar() returns jsonb
language plpgsql stable security definer set search_path = finanzas, public as $$
begin
  if not finanzas.es_duenio() then raise exception 'NO_AUTORIZADO'; end if;
  return coalesce((select jsonb_agg(to_jsonb(m) order by m.fecha desc, m.creado desc) from finanzas.movimientos m
    where m.user_id = auth.uid() and (m.estado = 'pendiente' or m.pasado_el > now() - interval '7 days')), '[]'::jsonb);
end $$;

-- Guarda (crea o cambia) movimientos. Los que ya pasaron al Excel no se tocan.
create or replace function public.fin_guardar(filas jsonb) returns int
language plpgsql security definer set search_path = finanzas, public as $$
declare f jsonb; n int := 0;
begin
  if not finanzas.es_duenio() then raise exception 'NO_AUTORIZADO'; end if;
  if jsonb_typeof(filas) <> 'array' or jsonb_array_length(filas) > 50 then raise exception 'FILAS_INVALIDAS'; end if;
  for f in select * from jsonb_array_elements(filas) loop
    insert into finanzas.movimientos as m (id, user_id, fecha, tipo, categoria, razon, donde, donde2, localidad,
        monto, moneda, cuenta, cuenta_destino, nota, dictado, devolucion, sale, cuotas, revisar)
    values (left(f->>'id', 60), auth.uid(), (f->>'fecha')::date, f->>'tipo',
        left(coalesce(f->>'categoria',''),80), left(coalesce(f->>'razon',''),80), left(coalesce(f->>'donde',''),80),
        left(coalesce(f->>'donde2',''),80), left(coalesce(f->>'localidad',''),80),
        (f->>'monto')::numeric, coalesce(f->>'moneda','ARS'), left(coalesce(f->>'cuenta',''),60),
        left(coalesce(f->>'cuenta_destino',''),60), left(coalesce(f->>'nota',''),300), left(coalesce(f->>'dictado',''),2000),
        coalesce((f->>'devolucion')::boolean, false) and f->>'tipo' = 'Gasto',
        coalesce((f->>'sale')::boolean, false) and f->>'tipo' = 'Ingreso',
        least(greatest(coalesce(nullif(f->>'cuotas','')::int, 0), 0), 60), coalesce((f->>'revisar')::boolean, false))
    on conflict (id) do update set
        fecha = excluded.fecha, tipo = excluded.tipo, categoria = excluded.categoria, razon = excluded.razon,
        donde = excluded.donde, donde2 = excluded.donde2, localidad = excluded.localidad, monto = excluded.monto,
        moneda = excluded.moneda, cuenta = excluded.cuenta, cuenta_destino = excluded.cuenta_destino,
        nota = excluded.nota, devolucion = excluded.devolucion, sale = excluded.sale,
        cuotas = excluded.cuotas, revisar = excluded.revisar, actualizado = now()
      where m.user_id = auth.uid() and m.estado = 'pendiente';
    n := n + 1;
  end loop;
  return n;
end $$;

-- Borra pendientes (los pasados ya están en el Excel: se borran allá)
create or replace function public.fin_borrar(ids text[]) returns int
language plpgsql security definer set search_path = finanzas, public as $$
declare n int;
begin
  if not finanzas.es_duenio() then raise exception 'NO_AUTORIZADO'; end if;
  delete from finanzas.movimientos where user_id = auth.uid() and estado = 'pendiente' and id = any(ids);
  get diagnostics n = row_count;
  return n;
end $$;

create or replace function public.fin_catalogo() returns jsonb
language plpgsql stable security definer set search_path = finanzas, public as $$
declare d jsonb;
begin
  if not finanzas.es_duenio() then raise exception 'NO_AUTORIZADO'; end if;
  select jsonb_set(datos, '{actualizado}', to_jsonb(actualizado)) || jsonb_build_object('estado_pc', estado_pc) into d
    from finanzas.catalogo where user_id = auth.uid();
  return coalesce(d, '{}'::jsonb);
end $$;

-- Tope de la IA. La llama la función finanzas-ia antes de usar OpenAI.
create or replace function public.fin_usar_ia(max_dia int, max_mes int) returns text
language plpgsql security definer set search_path = finanzas, public as $$
declare n_dia int; n_mes int;
begin
  if auth.uid() is null then return 'sin_usuario'; end if;
  if not finanzas.es_duenio() then return 'no_autorizado'; end if;
  perform pg_advisory_xact_lock(hashtext('fin' || auth.uid()::text));
  select count(*) into n_dia from finanzas.uso_ia where user_id = auth.uid() and creado > now() - interval '24 hours';
  select count(*) into n_mes from finanzas.uso_ia where user_id = auth.uid()
    and creado >= (date_trunc('month', now() at time zone 'America/Argentina/Buenos_Aires') at time zone 'America/Argentina/Buenos_Aires');
  if n_dia >= max_dia then return 'dia'; end if;
  if n_mes >= max_mes then return 'mes'; end if;
  insert into finanzas.uso_ia (user_id) values (auth.uid());
  return 'ok';
end $$;

-- Cuánto costó cada uso de la IA (lo anota la función finanzas-ia con lo que informa OpenAI)
alter table finanzas.uso_ia add column if not exists tokens int;
alter table finanzas.uso_ia add column if not exists usd numeric(12,8);
create or replace function public.fin_ia_costo(p_tokens int, p_usd numeric) returns boolean
language plpgsql security definer set search_path = finanzas, public as $$
begin
  if not finanzas.es_duenio() then raise exception 'NO_AUTORIZADO'; end if;
  update finanzas.uso_ia set tokens = greatest(p_tokens, 0), usd = greatest(p_usd, 0)
    where id = (select id from finanzas.uso_ia where user_id = auth.uid() and usd is null
                and creado > now() - interval '5 minutes' order by id desc limit 1);
  return found;
end $$;
-- Gasto del mes: usos, cuántos tienen el costo anotado y total en dólares
create or replace function public.fin_ia_gasto() returns jsonb
language plpgsql stable security definer set search_path = finanzas, public as $$
begin
  if not finanzas.es_duenio() then raise exception 'NO_AUTORIZADO'; end if;
  return (select jsonb_build_object('usos', count(*), 'con_costo', count(usd), 'usd', coalesce(sum(usd), 0))
    from finanzas.uso_ia where user_id = auth.uid()
      and creado >= (date_trunc('month', now() at time zone 'America/Argentina/Buenos_Aires') at time zone 'America/Argentina/Buenos_Aires'));
end $$;
revoke all on function public.fin_ia_costo(int,numeric), public.fin_ia_gasto() from public, anon;
grant execute on function public.fin_ia_costo(int,numeric), public.fin_ia_gasto() to authenticated;

-- ---------- Funciones para la compu (con token) ----------

create or replace function finanzas.token_ok(token text) returns boolean
language sql stable security definer set search_path = finanzas, extensions, public as $$
  select length(coalesce(token,'')) >= 32
     and exists (select 1 from finanzas.token_pc where hash = encode(extensions.digest(token, 'sha256'), 'hex'));
$$;

create or replace function public.fin_pc_bajar(token text) returns jsonb
language plpgsql stable security definer set search_path = finanzas, public as $$
begin
  if not finanzas.token_ok(token) then raise exception 'TOKEN_INVALIDO'; end if;
  return coalesce((select jsonb_agg(to_jsonb(m) order by m.fecha, m.creado)
                   from finanzas.movimientos m where m.estado = 'pendiente'), '[]'::jsonb);
end $$;

create or replace function public.fin_pc_marcar(token text, ids text[]) returns int
language plpgsql security definer set search_path = finanzas, public as $$
declare n int;
begin
  if not finanzas.token_ok(token) then raise exception 'TOKEN_INVALIDO'; end if;
  update finanzas.movimientos set estado = 'pasado', pasado_el = now(), actualizado = now()
    where estado = 'pendiente' and id = any(ids);
  get diagnostics n = row_count;
  -- limpieza: lo que ya está en el Excel hace más de 7 días se borra de la nube
  delete from finanzas.movimientos where estado = 'pasado' and pasado_el < now() - interval '7 days';
  delete from finanzas.uso_ia where creado < now() - interval '40 days';
  return n;
end $$;

create or replace function public.fin_pc_catalogo(token text, datos jsonb) returns boolean
language plpgsql security definer set search_path = finanzas, public as $$
begin
  if not finanzas.token_ok(token) then raise exception 'TOKEN_INVALIDO'; end if;
  insert into finanzas.catalogo (user_id, datos)
    select user_id, datos from finanzas.duenio
    on conflict (user_id) do update set datos = excluded.datos, actualizado = now();
  return true;
end $$;

-- Permisos de las funciones
revoke all on function public.fin_es_duenio(), public.fin_listar(), public.fin_guardar(jsonb), public.fin_borrar(text[]),
  public.fin_catalogo(), public.fin_usar_ia(int,int) from public, anon;
grant execute on function public.fin_es_duenio(), public.fin_listar(), public.fin_guardar(jsonb), public.fin_borrar(text[]),
  public.fin_catalogo(), public.fin_usar_ia(int,int) to authenticated;
-- ---------------------------------------------------------------------
-- Aviso a la compu (Supabase Realtime): cuando el celular guarda algo pendiente, la base manda
-- un aviso SIN DATOS ("hay algo nuevo") por un canal de nombre secreto que solo conoce la compu.
-- La compu mantiene abierta la conexión (la inicia ella) y al recibirlo baja los movimientos con su token.
-- ---------------------------------------------------------------------
create table if not exists finanzas.aviso (
  id     int primary key default 1 check (id = 1),
  topic  text not null                 -- nombre secreto del canal (se carga a mano, ver ÚLTIMO PASO)
);
alter table finanzas.aviso enable row level security;
revoke all on finanzas.aviso from public, anon, authenticated;

create or replace function finanzas.avisar_pc() returns trigger
language plpgsql security definer set search_path = finanzas, public as $$
declare t text;
begin
  select topic into t from finanzas.aviso where id = 1;
  if t is not null then
    begin
      perform realtime.send('{}'::jsonb, 'nuevo', t, false);
    exception when others then null;   -- si Realtime falla, guardar igual (la compu revisa cada 15 min)
    end;
  end if;
  return null;
end $$;
drop trigger if exists fin_mov_avisar on finanzas.movimientos;
create trigger fin_mov_avisar after insert or update on finanzas.movimientos
  for each row when (new.estado = 'pendiente') execute function finanzas.avisar_pc();

-- Estado de la compu (para que la app muestre si está conectada y si algo falló)
alter table finanzas.catalogo add column if not exists estado_pc jsonb;
create or replace function public.fin_pc_estado(token text, estado jsonb) returns boolean
language plpgsql security definer set search_path = finanzas, public as $$
begin
  if not finanzas.token_ok(token) then raise exception 'TOKEN_INVALIDO'; end if;
  insert into finanzas.catalogo (user_id, estado_pc)
    select user_id, estado || jsonb_build_object('visto', now()) from finanzas.duenio
    on conflict (user_id) do update set estado_pc = excluded.estado_pc;
  return true;
end $$;

revoke all on function public.fin_pc_bajar(text), public.fin_pc_marcar(text,text[]), public.fin_pc_catalogo(text,jsonb), public.fin_pc_estado(text,jsonb) from public;
grant execute on function public.fin_pc_bajar(text), public.fin_pc_marcar(text,text[]), public.fin_pc_catalogo(text,jsonb), public.fin_pc_estado(text,jsonb) to anon, authenticated;
revoke all on function finanzas.es_duenio(), finanzas.token_ok(text) from public;

-- =====================================================================
--  ÚLTIMO PASO (no va al repo con datos): marcar al dueño y cargar el token de la compu.
--  insert into finanzas.duenio (user_id)
--    select id from auth.users where lower(email) = lower('TU_EMAIL@gmail.com') on conflict do nothing;
--  insert into finanzas.token_pc (hash) values (encode(extensions.digest('EL_TOKEN', 'sha256'), 'hex'));
--  insert into finanzas.aviso (id, topic) values (1, 'NOMBRE_SECRETO_DEL_CANAL') on conflict (id) do update set topic = excluded.topic;
-- =====================================================================
