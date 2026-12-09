# Configuración de Auth en Supabase — registro y recuperación de contraseña

El código ya está listo. Falta cargar el enrutamiento en el dashboard de
Supabase, si no los mails salen apuntando a cualquier lado.

Proyecto: `zkltjvgbpzelwzsphurg`

---

## 1. Aplicar la migración

```bash
supabase db push
```

O, si trabajás desde el dashboard: pegar el contenido de
`migrations/20260827120000_auth_signup_profile_trigger.sql` en
**SQL Editor → New query → Run**.

Qué hace:

- Reemplaza el trigger `on_auth_user_created` sobre `auth.users`, que arma la
  fila de `public.profiles` en el momento del alta usando la metadata del
  signUp. El perfil nace con `registered = false`.
- Crea el trigger `on_auth_user_confirmed`, que pasa `registered` a `true`
  cuando el cliente confirma el mail. Es el que cierra el circuito: la app usa
  ese campo como "tiene cuenta", así que sin él el cliente confirma y la app lo
  sigue tratando como no registrado.
- **Backfill** de cuentas sin fila en `profiles`. Es idempotente y hoy no toca
  nada (verificado contra la base remota: 0 huérfanos); queda como red por si
  un alta futura falla dentro del `exception` del trigger.
- Limpia dos policies duplicadas y deja el `WITH CHECK` escrito explícitamente
  en la de `UPDATE`. No arregla ningún agujero — Postgres reusa `USING` como
  check cuando falta `WITH CHECK` — es sólo para que no se lea como un
  descuido en la próxima revisión.

Verificación rápida:

```sql
-- Los dos triggers, presentes
select tgname from pg_trigger
where tgrelid = 'auth.users'::regclass and not tgisinternal;

-- Debe devolver 0 (perfiles huérfanos)
select count(*) from auth.users u
left join public.profiles p on p.id = u.id
where p.id is null;

-- Debe devolver 0: mail confirmado pero perfil sin validar
select count(*) from auth.users u
join public.profiles p on p.id = u.id
where u.email_confirmed_at is not null and p.registered is not true;
```

---

## 2. Authentication → Providers → Email

| Opción | Valor |
|---|---|
| Enable Email provider | **ON** |
| **Confirm email** | **ON** ← esto es lo que dispara el mail de validación |
| Secure email change | ON |
| Minimum password length | **6** (el formulario de la app pide 6) |

> Si `Confirm email` está en OFF, el cliente entra directo sin mail. El código
> soporta las dos configuraciones, pero el pedido es que llegue el mail: dejalo
> en ON.

---

## 3. Authentication → URL Configuration

**Site URL** — el dominio de producción de la WebApp:

```
https://app.bizarrenbar.com.ar
```

**Redirect URLs** — hay que agregar las cuatro. Sin esto Supabase ignora el
`redirectTo` y manda todo al Site URL, y el link "no hace nada":

```
https://app.bizarrenbar.com.ar/auth/callback
https://app.bizarrenbar.com.ar/auth/**
http://localhost:5173/auth/callback
http://localhost:5173/auth/callback?next=reset
```

El comodín `/auth/**` cubre todas las variantes de `?next=`.

---

## 4. Authentication → Email Templates

Las plantillas por defecto funcionan tal cual: `{{ .ConfirmationURL }}` ya
respeta el `redirectTo` que manda la app. Solo conviene traducirlas.

### Confirm signup

Asunto: `Confirmá tu cuenta de BizarrApp 🎉`

```html
<h2>¡Bienvenido a BizarrApp!</h2>
<p>Tocá el botón para confirmar tu cuenta y entrar a jugar:</p>
<p><a href="{{ .ConfirmationURL }}">Confirmar mi cuenta</a></p>
<p>Si no fuiste vos, ignorá este mail.</p>
```

### Reset password

Asunto: `Recuperá tu contraseña de BizarrApp 🔑`

```html
<h2>¿Te olvidaste la contraseña?</h2>
<p>Tocá el botón para elegir una nueva. El link vence en 1 hora.</p>
<p><a href="{{ .ConfirmationURL }}">Elegir contraseña nueva</a></p>
<p>Si no lo pediste vos, ignorá este mail: tu contraseña no cambia.</p>
```

### Invite user (altas desde el Admin)

Lo manda la Edge Function `admin-create-user` cuando un administrador (o un
operador con la sección Clientes) da de alta un usuario. El link vuelve a
`/auth/callback?next=invite`: la persona elige su contraseña y entra al panel
(operador/administrador) o a la app (cliente). Hace falta que
`…/auth/callback?next=invite` esté en **Redirect URLs** (o el comodín
`/auth/**`).

Asunto: `Te invitaron a BizarrApp 🎉`

```html
<h2>¡Te sumaron a BizarrApp!</h2>
<p>Tocá el botón para validar tu mail y elegir tu contraseña:</p>
<p><a href="{{ .ConfirmationURL }}">Activar mi cuenta</a></p>
<p>Si no esperabas este mail, ignoralo.</p>
```

Deploy de la función: `supabase functions deploy admin-create-user`.

### Variante opcional, más robusta

Algunos clientes de correo (Outlook, antivirus corporativos) **abren los links
automáticamente** para escanearlos y queman el token de un solo uso: el cliente
toca el botón y le dice "link vencido". Para evitarlo se puede usar la variante
con `token_hash`, que la app también soporta:

```html
<a href="{{ .SiteURL }}/auth/callback?next=novedades&token_hash={{ .TokenHash }}&type=signup">
  Confirmar mi cuenta
</a>
```

```html
<a href="{{ .SiteURL }}/auth/callback?next=reset&token_hash={{ .TokenHash }}&type=recovery">
  Elegir contraseña nueva
</a>
```

No hace falta tocar nada del código para cambiar de una a otra.

---

## 5. SMTP propio (importante para el bar)

**Authentication → Emails → SMTP Settings**

El SMTP de prueba de Supabase manda **~2 mails por hora** y solo a miembros del
proyecto. Con eso el registro de clientes no funciona en la práctica: la mayoría
nunca recibe el mail.

Configurá un SMTP real (Resend, SendGrid, Brevo, Postmark…) con el dominio del
bar y un remitente tipo `hola@bizarren.app`. Después subí los límites en
**Authentication → Rate Limits** (por defecto son 30 mails/hora).

---

## 6. Deploy

Cloudflare Workers (`wrangler.jsonc`, `not_found_handling: single-page-application`)
sirve `index.html` para toda ruta desconocida, así que `/auth/callback`
funciona sin configuración extra.

---

## Circuito completo, de punta a punta

**Registro**

1. Paso 4 del registro → `signUp()` con `emailRedirectTo=/auth/callback?next=novedades`
   y el perfil en `options.data` (claves: `name`, `team`, `phone`, `avatar_id`,
   `avatar_emoji` — las mismas cinco que lee el trigger).
2. El trigger `handle_new_user` crea la fila de `profiles` con `registered=false`.
3. La app muestra "📬 Confirmá tu cuenta" con botón de reenvío.
4. Llega el mail → el cliente toca el link → cae en `/auth/callback`.
5. Supabase marca `email_confirmed_at` → el trigger `handle_user_confirmed`
   pasa `registered` a `true`.
6. `AuthCallbackView` canjea la sesión y llama a `hydrateProfile`, que sube la
   foto que quedó en el celular y, si la fila todavía dice `registered=false`
   (lectura anticipada o migración sin aplicar), la corrige. Redirige a
   `/?view=novedades&confirmed=1`.
7. **La app abre en el menú Noti** con el cartel "🎉 ¡Cuenta confirmada!".

> Los pasos 5 y 6 hacen lo mismo a propósito. El trigger es el que manda —
> cubre al cliente que confirma en la compu y vuelve desde el celular, sin
> pasar nunca por el callback. El chequeo del cliente sólo evita la ventana en
> la que el callback lee la fila antes de que el trigger commitee.

**Recuperar contraseña**

1. Login → "Olvidé mi contraseña" → email → `resetPasswordForEmail()` con
   `redirectTo=/auth/callback?next=reset`.
2. Llega el mail → el cliente toca el link → cae en `/auth/callback`.
3. `AuthCallbackView` detecta `next=reset` y muestra el formulario
   **contraseña + repetir contraseña**.
4. Guarda → `updateUser({ password })` → redirige a
   `/?view=novedades&passwordChanged=1`, ya con la sesión iniciada.

**Cambio de contraseña estando logueado**

Perfil (paso 5) → tarjeta "🔑 Contraseña" → contraseña actual + nueva + repetir.
Pide la actual a propósito: el celular suele quedar abierto sobre la mesa.

---

## Acceso de invitado (provisorio)

Sesión anónima para probar juegos y secciones sin registrarse ni estar
físicamente en el bar. Se prende y apaga desde **Admin → Ajustes → General →
Modo invitado** (`admin_ui_config` key `general`, migración
`20261021150000_ajustes_general`). Reemplazó a la variable de build
`VITE_GUEST_LOGIN`, que ya no se lee.

**Es un bypass real del gate de geo y del de registro.** Dejarlo apagado en
las noches en que la participación tenga que ser sólo en el bar.

En la misma sección, **Localización obligatoria** apagada abre Juegos,
Escenario y Pantalla a cualquier cliente logueado, sin verificar ubicación.

### Habilitarlo

1. **En Supabase** — Authentication → Sign In / Providers → **Anonymous
   sign-ins** → activar. Sin esto el botón aparece pero `signInAnonymously()`
   devuelve 422 y la app muestra "El modo invitado no está habilitado en el
   servidor".
2. **En el Admin** — Ajustes → General → Modo invitado: activo.

### Cómo funciona

1. En el login aparece el botón secundario **"Entrar como invitado"**, separado
   del alta por una línea. Sólo se renderiza con el modo invitado activo;
   `loginAsGuest()` repite el chequeo, así que el bypass no se puede disparar
   desde otro lado aunque cambie la UI.
2. `supabase.auth.signInAnonymously()` con
   `options.data = { name: 'Invitado', team: null }`. El perfil lo crea el
   trigger `handle_new_user` del lado del servidor, igual que en el signUp
   normal — el cliente **no** inserta en `profiles`.
3. Mientras dure la sesión, la app muestra un cartel fijo
   **"⚠ Modo invitado — datos de prueba"** entre el header y el contenido. No
   scrollea y no se puede cerrar, a propósito.

### Detalles que no son obvios

- **`registered` se queda en `false` para siempre.** El invitado no tiene mail
  que confirmar, así que el trigger `on_auth_user_confirmed` nunca dispara.
  Quien lo deja entrar es `isLoggedIn = !!user.registered || isGuest`, no el
  campo. Sin ese OR el invitado rebota al login en loop.
- **El gate de geo NO es `useGeoGate`.** Juegos, Escenario y Pantalla leen
  `isRestricted`, que en `App.jsx` sale de `user.geoOk` — el campo guardado en
  el perfil. `useGeoGate` sólo corre dentro del wizard de registro. Por eso al
  invitado lo destraba `!user?.geoOk && !isGuest` en `App.jsx`; abrir el hook
  solo no alcanzaba.
- **No le persistimos `geo_ok = true`.** Sería un permiso falso guardado en la
  base que sobrevive a apagar la variable. `ProfileView` saltea ese `onSave`
  cuando la sesión es anónima.
- **`VITE_SKIP_GEO` sigue siendo otra cosa.** Es el escape hatch de desarrollo
  y abre el gate para todos los usuarios; el modo invitado no lo usa ni lo
  necesita. Son dos interruptores independientes.
- **RLS no se tocó.** El usuario anónimo recibe un JWT con rol `authenticated`
  y un `auth.uid()` normal, así que las policies existentes de `profiles` lo
  cubren tal cual.

### Pendiente si esto deja de ser provisorio

Los usuarios anónimos se acumulan en `auth.users` y no se limpian solos.
Conviene una tarea de borrado periódico (`is_anonymous = true` y
`created_at < now() - interval '1 day'`) antes de dejarlo prendido mucho tiempo.

---

## Acceso rápido (alias + team)

Admin → Ajustes → Registro de clientes → **⚡ Acceso rápido**. Migración
`20261208120000_acceso_rapido.sql`.

- **Excluyente con el registro.** Prenderlo apaga "Registro completo" y
  "Registro con mail primero", y al revés. Lo garantiza el CHECK
  `admin_ui_registro_valido` de la base, no sólo la UI.
- **Flujo del cliente.** Sin sesión, la app abre directo el formulario de alias
  + team (por ejemplo, desde el QR de la pantalla). "Entrar" pide la ubicación,
  hace `signInAnonymously()` con `{ name, team, acceso_rapido: true }` en la
  metadata y llama a `acceso_rapido_entrar(alias, team, lat, lng)`. Después de
  entrar vuelve a la sección a la que apuntaba el QR.
- **La ubicación la valida el server.** `acceso_rapido_entrar` recalcula la
  distancia al bar (Haversine, 100 m, mismas coordenadas que
  `src/constants/theme.js`) y rechaza con `fuera_del_bar:<metros>`. También
  exige sesión anónima y el modo activo en ese momento. Deja `geo_ok = true`.
  Si cambian las coordenadas del bar, hay que cambiarlas en los dos lados.
- **Sesión persistente.** Es una sesión de Supabase Auth guardada en
  localStorage con refresh token: sobrevive a cerrar la pestaña y a la app en
  segundo plano. El plan Free no tiene time-box ni timeout por inactividad. La
  sesión única no aplica a anónimos.
- **Clientes con cuenta.** Siguen entrando con mail desde "Ya tengo cuenta".
- **Modo invitado.** Mientras el acceso rápido esté activo, el botón
  «Entrar como invitado» (que no pide ubicación) no se muestra.
- **Requisitos en Supabase.** "Allow anonymous sign-ins" habilitado y un límite
  de altas anónimas por IP acorde al bar (Auth → Rate Limits): mucha gente
  comparte el WiFi del bar, o sea la misma IP.
- **Admin → Usuarios** no lista anónimos (filtra `is_anonymous`): los clientes
  de acceso rápido no aparecen ahí, pero sí en presencia, juegos y sorteos.
