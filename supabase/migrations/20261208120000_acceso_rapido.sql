-- ─── Ajustes → Registro de clientes: Acceso rápido (alias + team) ────────────
--
-- Tercera modalidad de la fila admin_ui_config key='registro':
--   { version: 1, completo: bool, mailPrimero: bool, accesoRapido?: bool }
--
--   accesoRapido → el cliente entra sólo con un alias y un team, sin mail ni
--                  contraseña (sesión anónima de Supabase Auth), y sólo si está
--                  dentro del bar.
--
-- Es EXCLUYENTE con el registro: con accesoRapido = true, completo y
-- mailPrimero tienen que estar en false. Lo garantiza el CHECK de la tabla, no
-- sólo la UI del Admin: no hay forma de dejar las dos cosas prendidas.
--
-- `accesoRapido` es opcional en el JSON: si falta vale false (las filas
-- guardadas antes de esta migración siguen siendo válidas).

create or replace function public.admin_ui_registro_valido(v jsonb)
returns boolean
language sql
immutable
set search_path = pg_catalog
as $$
  select jsonb_typeof(v) is not distinct from 'object'
     and jsonb_typeof(v->'version') is not distinct from 'number'
     and (v->>'version') ~ '^[1-9][0-9]*$'
     and jsonb_typeof(v->'completo') is not distinct from 'boolean'
     and jsonb_typeof(v->'mailPrimero') is not distinct from 'boolean'
     and (not (v ? 'accesoRapido') or jsonb_typeof(v->'accesoRapido') = 'boolean')
     and (v - 'version' - 'completo' - 'mailPrimero' - 'accesoRapido') = '{}'::jsonb
     -- Excluyente: acceso rápido prendido ⇒ las dos modalidades de registro apagadas.
     and not (
       coalesce((v->>'accesoRapido')::boolean, false)
       and ((v->>'completo')::boolean or (v->>'mailPrimero')::boolean)
     );
$$;

-- ─── Entrada por acceso rápido ────────────────────────────────────────────────
--
-- La llama la WebApp justo después de signInAnonymously(). Valida todo del
-- lado del server y deja el perfil listo:
--   · la sesión tiene que ser anónima (no pisa perfiles de cuentas reales);
--   · el acceso rápido tiene que estar activo AHORA (no el valor que cargó la
--     pantalla);
--   · alias de 1 a 24 caracteres y team batata | membrillo;
--   · las coordenadas tienen que caer dentro del radio del bar. La distancia la
--     calcula el server (Haversine, mismas coordenadas y radio que
--     src/constants/theme.js), no se confía en un "estoy en el bar" del cliente.
--
-- Deja geo_ok = true: el cliente ya está verificado en el bar, igual que quien
-- se registra y verifica la ubicación en el wizard.

create or replace function public.acceso_rapido_entrar(
  p_name text,
  p_team text,
  p_lat  double precision,
  p_lng  double precision
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  c_bar_lat constant double precision := -34.60927;    -- Av. Hipólito Yrigoyen 851, CABA
  c_bar_lng constant double precision := -58.378576;
  c_radio   constant double precision := 100;          -- metros
  v_uid  uuid := auth.uid();
  v_name text := btrim(coalesce(p_name, ''));
  v_dist double precision;
begin
  if v_uid is null then
    raise exception 'sin_sesion' using errcode = '28000';
  end if;

  if not coalesce((auth.jwt() ->> 'is_anonymous')::boolean, false) then
    raise exception 'solo_acceso_rapido' using errcode = '42501';
  end if;

  if not coalesce(
       (select (value ->> 'accesoRapido')::boolean
          from public.admin_ui_config where key = 'registro'),
       false) then
    raise exception 'acceso_rapido_inactivo' using errcode = '42501';
  end if;

  if char_length(v_name) < 1 or char_length(v_name) > 24 then
    raise exception 'alias_invalido' using errcode = '22023';
  end if;

  if p_team is null or p_team not in ('batata', 'membrillo') then
    raise exception 'team_invalido' using errcode = '22023';
  end if;

  if p_lat is null or p_lng is null
     or p_lat not between -90 and 90 or p_lng not between -180 and 180 then
    raise exception 'sin_ubicacion' using errcode = '22023';
  end if;

  v_dist := 2 * 6371000 * asin(sqrt(
      power(sin(radians(p_lat - c_bar_lat) / 2), 2)
    + cos(radians(c_bar_lat)) * cos(radians(p_lat))
      * power(sin(radians(p_lng - c_bar_lng) / 2), 2)
  ));

  if v_dist > c_radio then
    raise exception 'fuera_del_bar:%', round(v_dist)::int using errcode = '42501';
  end if;

  -- El trigger handle_new_user ya creó la fila con la metadata del alta; acá
  -- se fija lo validado. Si por algún motivo no existe, se crea.
  update public.profiles
     set name = v_name, team = p_team, geo_ok = true, updated_at = now()
   where id = v_uid;
  if not found then
    insert into public.profiles (id, name, team, registered, geo_ok)
    values (v_uid, v_name, p_team, false, true)
    on conflict (id) do update
      set name = excluded.name, team = excluded.team, geo_ok = true, updated_at = now();
  end if;

  return jsonb_build_object('distancia', round(v_dist)::int);
end;
$$;

revoke all on function public.acceso_rapido_entrar(text, text, double precision, double precision) from public;
-- Los privilegios por defecto de Supabase le dan EXECUTE a anon: se saca aparte.
revoke execute on function public.acceso_rapido_entrar(text, text, double precision, double precision) from anon;
grant execute on function public.acceso_rapido_entrar(text, text, double precision, double precision) to authenticated;
