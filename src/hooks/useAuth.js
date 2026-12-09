import { useState, useEffect, useCallback } from "react";
import { supabase } from "../lib/supabase";
import { authCallbackUrl, HOME_VIEW } from "../lib/authRedirect";

const SESSION_KEY = "bizarrapp_session";

// Perfil a medio registrar: se guarda cuando Supabase exige confirmar el email
// y todavía no hay sesión para escribir en `profiles`. Se reconcilia cuando el
// cliente vuelve del link del mail. Ver src/views/Auth/AuthCallbackView.jsx.
const PENDING_KEY = "bizarrapp_pending_profile";

const ALREADY_REGISTERED_RE = /already registered|already exists|user_already_exists/i;
const NOT_CONFIRMED_RE      = /email not confirmed|email_not_confirmed/i;

// Supabase Auth devuelve los errores en inglés y crudos. Los pasamos a algo
// que un cliente del bar pueda entender y accionar.
function authErrorMessage(error) {
  const msg = error?.message || "";
  if (ALREADY_REGISTERED_RE.test(msg))
    return "Ese email ya tiene una cuenta. Entrá con tu contraseña desde \"Iniciar sesión\".";
  if (NOT_CONFIRMED_RE.test(msg))
    return "Todavía no confirmaste tu email. Buscá el mail de BizarrApp y tocá el link.";
  if (/password.*(6|short|weak)/i.test(msg))
    return "La contraseña tiene que tener al menos 6 caracteres.";
  if (/invalid.*email|email.*invalid/i.test(msg))
    return "Revisá el email, no parece válido.";
  if (/rate limit|too many|for security purposes/i.test(msg))
    return "Demasiados intentos seguidos. Esperá unos segundos y probá de nuevo.";
  if (/signups? not allowed|signup is disabled/i.test(msg))
    return "El registro está deshabilitado en el servidor. Avisale al staff.";
  if (/same.*password|should be different/i.test(msg))
    return "La contraseña nueva tiene que ser distinta a la anterior.";
  // Error interno de Auth: llega como 500 y con el cuerpo vacío ("{}"). Pasa,
  // por ejemplo, con dos pedidos simultáneos del mismo mail nuevo.
  if (error?.status >= 500 || /^\s*(\{\s*\})?\s*$/.test(msg))
    return "Hubo un problema con el servidor. Esperá unos segundos y probá de nuevo.";
  if (/fetch|network|failed to fetch/i.test(msg))
    return "Sin conexión con el servidor. Revisá tu internet y probá de nuevo.";
  return msg || "No se pudo completar la operación. Probá de nuevo.";
}

// ─── Perfil pendiente de confirmación (localStorage) ──────────────────────────

export function savePendingProfile(profile) {
  try { localStorage.setItem(PENDING_KEY, JSON.stringify(profile)); } catch { /* cuota llena */ }
}
export function readPendingProfile() {
  try { return JSON.parse(localStorage.getItem(PENDING_KEY) || "null"); } catch { return null; }
}
export function clearPendingProfile() {
  try { localStorage.removeItem(PENDING_KEY); } catch { /* noop */ }
}

// ─── Mapeos perfil ⇄ fila de `profiles` ───────────────────────────────────────

/**
 * Datos que viajan en `raw_user_meta_data` del signUp. El trigger
 * `handle_new_user` los usa para crear la fila de `profiles` aunque el cliente
 * confirme el mail desde otro dispositivo.
 *
 * Estas cinco claves son exactamente las que lee el trigger: no agregar acá
 * nada que el trigger no consuma. `registered` y `geo_ok` los decide el
 * servidor a propósito — el primero lo sube el trigger de confirmación del
 * mail, el segundo se revalida físicamente en el bar con el GPS.
 *
 * photo_url queda afuera también: es un data-URI en base64 y la metadata del
 * usuario se embebe en el JWT de cada request. Se reconcilia desde el
 * localStorage del celular con el que se registró.
 */
export function profileToMetadata(profile) {
  return {
    name:         profile.name || "",
    team:         profile.team || "",
    phone:        profile.phone || "",
    avatar_id:    profile.avatarId || "",
    avatar_emoji: profile.avatarEmoji || "",
  };
}

/**
 * Registro «con mail primero»: la cuenta nace al validar el mail, antes del
 * formulario. Hasta que lo completa, la metadata dice `registro_pendiente` y la
 * app lo trata como sin registrar (aunque `profiles.registered` ya sea true
 * por la confirmación del mail), para mandarlo al formulario.
 */
export function registroPendiente(authUser) {
  return authUser?.user_metadata?.registro_pendiente === true;
}

export function rowToProfile(row, authUser) {
  const pendiente = registroPendiente(authUser);
  return {
    registroPendiente: pendiente,
    id:          authUser?.id ?? row.id,
    email:       authUser?.email ?? null,
    name:        row.name,
    team:        row.team,
    phone:       row.phone,
    avatarId:    row.avatar_id,
    avatarEmoji: row.avatar_emoji,
    photoUrl:    row.photo_url,
    geoOk:       row.geo_ok,
    registered:  row.registered && !pendiente,
  };
}

export function profileToRow(profile, userId) {
  return {
    id:           userId,
    name:         profile.name,
    team:         profile.team        || null,
    avatar_id:    profile.avatarId    || null,
    avatar_emoji: profile.avatarEmoji || null,
    photo_url:    profile.photoUrl    || null,
    phone:        profile.phone       || null,
    geo_ok:       profile.geoOk       || false,
    registered:   true,
  };
}

export function persistSession(profile) {
  localStorage.setItem(SESSION_KEY, JSON.stringify(profile));
}

// ─── Sesión única por cliente ─────────────────────────────────────────────────
// Una cuenta abierta en un solo dispositivo: gana el último login. Ver la
// migración 20261105120000_sesion_unica_por_usuario.sql. El staff y los
// invitados quedan afuera (lo decide el server).

const SESSION_CHECK_INTERVAL = 30_000;

/**
 * Cierra las sesiones de este usuario en los otros dispositivos. Se llama
 * sólo justo después de un login nuevo — nunca al restaurar la sesión, o un
 * celular viejo que vuelve a abrir la app echaría al nuevo.
 *
 * Si falla no bloquea el login: la regla es de seguridad, no un requisito
 * para entrar.
 */
export async function claimSingleSession() {
  try {
    const { error } = await supabase.rpc("claim_single_session");
    if (error) console.warn("[useAuth] No se pudieron cerrar las otras sesiones:", error);
  } catch (e) {
    console.warn("[useAuth] No se pudieron cerrar las otras sesiones:", e);
  }
}

/**
 * Perfil mínimo de invitado, para cuando el trigger `handle_new_user` no dejó
 * fila en `profiles`. Es un fallback, no el camino normal: el trigger corre en
 * la misma transacción que el alta del usuario, así que para cuando
 * `signInAnonymously()` responde la fila ya está.
 *
 * `registered` queda en false porque es la verdad: el invitado no tiene cuenta.
 * Quien decide que igual puede entrar es `isLoggedIn`, no este campo.
 */
export function guestProfile(userId) {
  return {
    id:         userId,
    email:      null,
    name:       "Invitado",
    team:       null,
    phone:      null,
    avatarId:   null,
    avatarEmoji:null,
    photoUrl:   null,
    geoOk:      false,
    registered: false,
  };
}

/**
 * Trae la fila de `profiles` del usuario logueado y, si quedó un perfil
 * pendiente en este dispositivo (registro con confirmación de email), completa
 * lo que el trigger no pudo traer — típicamente la foto.
 *
 * Se exporta porque el callback del mail la usa apenas canjea la sesión.
 */
export async function hydrateProfile(authUser) {
  const { data: row } = await supabase
    .from("profiles").select("*").eq("id", authUser.id).maybeSingle();

  const pending = readPendingProfile();
  const pendingIsMine =
    !!pending && (!pending.email || pending.email.toLowerCase() === (authUser.email || "").toLowerCase());

  // Sin fila: el trigger no corrió (proyecto sin la migración aplicada). La
  // creamos con lo que tengamos a mano en vez de dejar la cuenta inservible.
  if (!row) {
    if (!pendingIsMine) return null;
    const { error } = await supabase.from("profiles").upsert(profileToRow(pending, authUser.id));
    if (error) {
      console.error("[useAuth] No se pudo crear el perfil tras confirmar:", error);
      return null;
    }
    clearPendingProfile();
    const profile = { ...pending, id: authUser.id, email: authUser.email, registered: true };
    persistSession(profile);
    return profile;
  }

  // Reconciliación de lo que el trigger no pudo dejar listo.
  const patch = {};

  // `registered` es lo que la app usa como "tiene cuenta" (isLoggedIn). El
  // trigger crea el perfil en false y lo sube a true recién cuando confirma el
  // mail. Si el mail ya está confirmado y la fila todavía dice false — porque
  // la leímos antes de que el trigger commitee, o porque el proyecto no tiene
  // la migración aplicada — lo subimos desde acá. Sin esto el cliente confirma
  // el mail y vuelve a caer en la pantalla de login, en loop.
  const emailConfirmed = !!(authUser.email_confirmed_at || authUser.confirmed_at);
  if (emailConfirmed && row.registered !== true) patch.registered = true;

  // La foto quedó en este celular: el data-URI no viaja en la metadata.
  if (pendingIsMine && pending.photoUrl && !row.photo_url) patch.photo_url = pending.photoUrl;

  if (Object.keys(patch).length > 0) {
    const { error } = await supabase.from("profiles").update(patch).eq("id", authUser.id);
    if (error) console.error("[useAuth] No se pudo reconciliar el perfil:", error);
    else Object.assign(row, patch);
  }

  if (pendingIsMine) clearPendingProfile();

  const profile = rowToProfile(row, authUser);
  persistSession(profile);
  return profile;
}

export function useAuth() {
  const [user,    setUser]    = useState(() => {
    try { return JSON.parse(localStorage.getItem(SESSION_KEY) || "null"); }
    catch { return null; }
  });
  const [regStep, setRegStep] = useState(1);
  const [loading, setLoading] = useState(false);
  // Sesión anónima (acceso de invitado). Se deriva de `session.user.is_anonymous`
  // y no del perfil: el invitado nunca llega a `registered = true`, así que el
  // perfil no puede distinguirlo de una cuenta a medio confirmar.
  const [isGuest, setIsGuest] = useState(false);
  // Sesión anónima nacida del Acceso rápido (alias + team, verificado en el
  // bar). Es un isGuest, pero con identidad real: la app la trata como cliente.
  const [esAccesoRapido, setEsAccesoRapido] = useState(false);
  // false hasta que termina restoreSession: sin esto, al reabrir la app el
  // invitado parece deslogueado un instante (isGuest arranca en false).
  const [authListo, setAuthListo] = useState(false);
  // true cuando este dispositivo quedó afuera porque la cuenta se abrió en
  // otro. App lo muestra como aviso.
  const [sessionReplaced, setSessionReplaced] = useState(false);

  // ── Restaurar sesión al recargar ────────────────────────────────────────────
  useEffect(() => {
    const restoreSession = async () => {
      const { data: { session }, error: sessionError } = await supabase.auth.getSession();
      // Sin red (el celular volvió de segundo plano sin señal, o el refresh del
      // token falló por conexión): no es un logout. Se conserva lo que hay en
      // este dispositivo y supabase-js reintenta el refresh solo.
      if (!session && sessionError && /fetch|network|timeout/i.test(sessionError.message || "")) {
        console.warn("[useAuth] Sin conexión al restaurar la sesión — se mantiene la local");
        const cached = (() => { try { return JSON.parse(localStorage.getItem(SESSION_KEY) || "null"); } catch { return null; } })();
        if (cached?.accesoRapido) { setIsGuest(true); setEsAccesoRapido(true); setRegStep(5); }
        return;
      }
      if (!session) {
        // No hay sesión activa en Supabase → limpiar localStorage
        localStorage.removeItem(SESSION_KEY);
        setUser(null);
        setRegStep(1);
        setIsGuest(false);
        setEsAccesoRapido(false);
        return;
      }

      const guest = !!session.user.is_anonymous;
      setIsGuest(guest);
      setEsAccesoRapido(guest && session.user.user_metadata?.acceso_rapido === true);

      const hydrated = await hydrateProfile(session.user);
      // La marca viaja en el perfil cacheado: si al reabrir no hay red, alcanza
      // con ella para saber que es un cliente de acceso rápido (ver arriba).
      const profile = hydrated && session.user.user_metadata?.acceso_rapido === true && guest
        ? { ...hydrated, accesoRapido: true } : hydrated;
      if (profile !== hydrated) persistSession(profile);

      if (profile) {
        setUser(profile);
        // El invitado va derecho al paso 5: su perfil queda en `registered =
        // false` para siempre (no tiene mail que confirmar) y sin esto la
        // recarga lo devolvería al wizard de registro.
        setRegStep(guest || profile.registered ? 5 : 1);
      } else if (guest) {
        // El trigger no dejó fila. No lo deslogueamos: para un invitado el
        // perfil es descartable, alcanza con lo que tenemos en memoria.
        const fallback = guestProfile(session.user.id);
        persistSession(fallback);
        setUser(fallback);
        setRegStep(5);
      } else {
        // Sesión válida pero sin perfil ni datos para reconstruirlo.
        // No tiramos error: limpiamos sesión y tratamos al user como deslogueado.
        console.warn("[useAuth] Sesión sin perfil asociado — limpiando sesión");
        localStorage.removeItem(SESSION_KEY);
        setUser(null);
        setRegStep(1);
      }
    };

    restoreSession()
      .catch((e) => console.error("[useAuth] restoreSession:", e))
      .finally(() => setAuthListo(true));

    // Escuchar cambios de sesión
    const { data: { subscription } } = supabase.auth.onAuthStateChange(
      async (event) => {
        if (event === "SIGNED_OUT") {
          localStorage.removeItem(SESSION_KEY);
          setUser(null);
          setRegStep(1);
          setIsGuest(false);
          setEsAccesoRapido(false);
        }
      }
    );

    return () => subscription.unsubscribe();
  }, []);

  // ── Sesión única: ¿la cuenta se abrió en otro dispositivo? ────────────────
  // Cada 30 s y al volver a la app. Sólo un `false` explícito desloguea: un
  // error de red no saca a nadie.
  const loggedUserId = user?.id;
  useEffect(() => {
    if (!loggedUserId || isGuest) return;
    let cancelled = false;

    const check = async () => {
      if (document.visibilityState === "hidden") return;
      const { data: { session } } = await supabase.auth.getSession();
      if (!session || session.user.is_anonymous) return;
      const { data, error } = await supabase.rpc("my_session_is_active");
      if (cancelled || error || data !== false) return;

      await supabase.auth.signOut({ scope: "local" });
      localStorage.removeItem(SESSION_KEY);
      setUser(null);
      setRegStep(1);
      setIsGuest(false);
      setEsAccesoRapido(false);
      setSessionReplaced(true);
    };

    check();
    const id = setInterval(check, SESSION_CHECK_INTERVAL);
    const onVisible = () => { if (document.visibilityState === "visible") check(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      cancelled = true;
      clearInterval(id);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [loggedUserId, isGuest]);

  // ── Registro ────────────────────────────────────────────────────────────────
  const register = useCallback(async (profile, password) => {
    setLoading(true);
    try {
      const email = profile.email.toLowerCase().trim();

      // 1. Crear usuario en Supabase Auth.
      //    - emailRedirectTo: adónde vuelve el link del mail de confirmación.
      //    - data: el perfil viaja en la metadata para que el trigger
      //      `handle_new_user` cree la fila de `profiles` del lado del server,
      //      aunque el cliente confirme desde otro dispositivo.
      let { data, error } = await supabase.auth.signUp({
        email,
        password,
        options: {
          emailRedirectTo: authCallbackUrl(HOME_VIEW),
          data:            profileToMetadata(profile),
        },
      });

      // El email ya existe en Auth. Puede ser el mismo cliente reintentando
      // porque el guardado del perfil falló la vez anterior: probamos login con
      // la contraseña que acaba de tipear. Si coincide, seguimos el registro
      // normalmente; si no, es otra persona y avisamos.
      if (error && ALREADY_REGISTERED_RE.test(error.message)) {
        const retry = await supabase.auth.signInWithPassword({ email, password });
        if (retry.error) {
          // Credenciales correctas pero falta confirmar: no es "email ocupado".
          if (NOT_CONFIRMED_RE.test(retry.error.message)) {
            savePendingProfile({ ...profile, email });
            return { ok: true, pendingConfirmation: true, email, error: null };
          }
          return { ok: false, error: authErrorMessage(error) };
        }
        data  = retry.data;
        error = null;
      }

      if (error) return { ok: false, error: authErrorMessage(error) };

      const userId = data.user?.id;
      if (!userId) return { ok: false, error: "No se pudo crear la cuenta. Probá de nuevo." };

      // Sin sesión = el proyecto exige confirmar el email. No es un error: el
      // perfil ya viajó en la metadata y guardamos una copia local (con foto)
      // para completar la fila cuando vuelva del link.
      if (!data.session) {
        savePendingProfile({ ...profile, email });
        return { ok: true, pendingConfirmation: true, email, error: null };
      }

      // Hay sesión nueva: cerramos la cuenta en los otros dispositivos.
      await claimSingleSession();

      // 2. Upsert perfil en tabla profiles (id = userId, no user_id)
      const { error: profileError } = await supabase
        .from("profiles")
        .upsert(profileToRow(profile, userId));

      // Sin fila en profiles el usuario queda inservible: restoreSession lo
      // desloguea en la próxima recarga. Es un fallo de registro, no un aviso.
      if (profileError) {
        console.error("[useAuth] Error guardando perfil:", profileError);
        return {
          ok: false,
          error: `No pudimos guardar tu perfil (${profileError.message}). Tocá "Crear mi cuenta" de nuevo.`,
        };
      }

      // 3. Guardar sesión local
      const fullProfile = { ...profile, id: userId, registered: true };
      clearPendingProfile();
      persistSession(fullProfile);
      setUser(fullProfile);
      setRegStep(5);

      return { ok: true, pendingConfirmation: false, user: fullProfile, error: null };
    } catch (e) {
      return { ok: false, error: e.message };
    } finally {
      setLoading(false);
    }
  }, []);

  // ── Registro con mail primero: paso 1, sólo el mail ─────────────────────────
  // signInWithOtp crea la cuenta (sin contraseña) y manda el mail de
  // validación. El link vuelve a /auth/callback?next=registro, que abre el
  // formulario con el mail fijo. Si el mail ya tenía cuenta, el link sólo la
  // inicia (la metadata `registro_pendiente` se aplica únicamente al crearla).
  const requestEmailSignup = useCallback(async (email) => {
    try {
      const { error } = await supabase.auth.signInWithOtp({
        email: email.toLowerCase().trim(),
        options: {
          shouldCreateUser: true,
          emailRedirectTo:  authCallbackUrl("registro"),
          data:             { registro_pendiente: true },
        },
      });
      // Doble toque con un mail nuevo: uno de los dos pedidos crea la cuenta y
      // manda el mail, el otro choca dentro de Auth y vuelve 500. El mail salió.
      if (error?.status >= 500)
        return { ok: false, error: "No pudimos confirmar el envío. Revisá tu correo: si no te llegó el mail en un minuto, probá de nuevo." };
      if (error) return { ok: false, error: authErrorMessage(error) };
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  }, []);

  // ── Registro con mail primero: paso 2, el formulario ────────────────────────
  // Ya hay sesión (la del link). Primero el perfil y después la contraseña con
  // la marca de pendiente apagada: si falla la contraseña, el cliente sigue en
  // el formulario y puede reintentar sin perder nada.
  const completeEmailSignup = useCallback(async (profile, password) => {
    setLoading(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session?.user)
        return { ok: false, error: "Tu sesión venció. Volvé a pedir el mail de registro." };
      const authUser = session.user;

      const { error: profileError } = await supabase
        .from("profiles").upsert(profileToRow(profile, authUser.id));
      if (profileError) {
        console.error("[useAuth] Error guardando perfil:", profileError);
        return { ok: false, error: `No pudimos guardar tu perfil (${profileError.message}). Probá de nuevo.` };
      }

      const { error: authError } = await supabase.auth.updateUser({
        password,
        data: { ...profileToMetadata(profile), registro_pendiente: false },
      });
      if (authError) return { ok: false, error: authErrorMessage(authError) };

      const fullProfile = {
        ...profile, id: authUser.id, email: authUser.email, registered: true, registroPendiente: false,
      };
      clearPendingProfile();
      persistSession(fullProfile);
      setUser(fullProfile);
      setRegStep(5);
      return { ok: true, pendingConfirmation: false, user: fullProfile, error: null };
    } catch (e) {
      return { ok: false, error: e.message };
    } finally {
      setLoading(false);
    }
  }, []);

  // ── Reenviar el mail de confirmación ────────────────────────────────────────
  const resendConfirmation = useCallback(async (email) => {
    const { error } = await supabase.auth.resend({
      type:    "signup",
      email:   email.toLowerCase().trim(),
      options: { emailRedirectTo: authCallbackUrl(HOME_VIEW) },
    });
    if (error) return { ok: false, error: authErrorMessage(error) };
    return { ok: true };
  }, []);

  // ── Olvidé mi contraseña: dispara el mail de recuperación ───────────────────
  const requestPasswordReset = useCallback(async (email) => {
    setLoading(true);
    try {
      const { error } = await supabase.auth.resetPasswordForEmail(
        email.toLowerCase().trim(),
        { redirectTo: authCallbackUrl("reset") },
      );
      // Supabase responde ok aunque el email no exista (evita que alguien
      // averigüe qué emails están registrados). El mensaje al cliente es el
      // mismo en los dos casos, a propósito.
      if (error) return { ok: false, error: authErrorMessage(error) };
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e.message };
    } finally {
      setLoading(false);
    }
  }, []);

  // ── Fijar contraseña nueva (requiere sesión: la del link de recuperación) ────
  const updatePassword = useCallback(async (newPassword) => {
    setLoading(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session)
        return { ok: false, error: "El link venció. Pedí uno nuevo desde \"Olvidé mi contraseña\"." };

      const { error } = await supabase.auth.updateUser({ password: newPassword });
      if (error) return { ok: false, error: authErrorMessage(error) };
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e.message };
    } finally {
      setLoading(false);
    }
  }, []);

  // ── Cambiar contraseña desde el perfil (verifica la actual) ─────────────────
  const changePassword = useCallback(async (currentPassword, newPassword) => {
    setLoading(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session?.user?.email)
        return { ok: false, error: "Tu sesión venció. Volvé a iniciar sesión." };

      // Reautenticamos antes de cambiarla: si el celular quedó abierto en la
      // mesa, un tercero no puede secuestrar la cuenta sin saber la actual.
      const { error: reauthError } = await supabase.auth.signInWithPassword({
        email:    session.user.email,
        password: currentPassword,
      });
      if (reauthError) return { ok: false, error: "La contraseña actual no es correcta." };

      const { error } = await supabase.auth.updateUser({ password: newPassword });
      if (error) return { ok: false, error: authErrorMessage(error) };
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e.message };
    } finally {
      setLoading(false);
    }
  }, []);

  // ── Eliminar la cuenta (verifica la contraseña) ─────────────────────────────
  // El borrado lo hace la RPC `delete_my_account` (security definer, siempre
  // sobre auth.uid()): desde el navegador no se puede borrar de auth.users.
  // Pide la contraseña por lo mismo que el cambio de contraseña: el celular
  // puede quedar abierto sobre la mesa.
  const deleteAccount = useCallback(async (password) => {
    setLoading(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session?.user?.email)
        return { ok: false, error: "Tu sesión venció. Volvé a iniciar sesión." };

      const { error: reauthError } = await supabase.auth.signInWithPassword({
        email:    session.user.email,
        password,
      });
      if (reauthError) return { ok: false, error: "La contraseña no es correcta." };

      const { error } = await supabase.rpc("delete_my_account");
      if (error) {
        if (/admin_account/.test(error.message))
          return { ok: false, error: "Las cuentas del staff no se eliminan desde la app." };
        if (/could not find the function|PGRST202/i.test(`${error.code} ${error.message}`))
          return { ok: false, error: "Eliminar la cuenta todavía no está habilitado en el servidor." };
        return { ok: false, error: authErrorMessage(error) };
      }

      // El usuario ya no existe: el signOut global fallaría. Alcanza con
      // tirar la sesión de este dispositivo.
      await supabase.auth.signOut({ scope: "local" });
      localStorage.removeItem(SESSION_KEY);
      clearPendingProfile();
      setUser(null);
      setRegStep(1);
      setIsGuest(false);
      setEsAccesoRapido(false);
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e.message };
    } finally {
      setLoading(false);
    }
  }, []);

  // ── Login ───────────────────────────────────────────────────────────────────
  const login = useCallback(async (email, password) => {
    setLoading(true);
    try {
      const { data, error } = await supabase.auth.signInWithPassword({
        email: email.toLowerCase().trim(),
        password,
      });

      if (error) {
        // Un fallo de red no es una credencial mala: no lo disfracemos.
        if (/fetch|network/i.test(error.message))
          return { ok: false, error: "Sin conexión con el servidor. Revisá tu internet." };
        // Falta confirmar el email: es accionable, no es "contraseña mala".
        if (NOT_CONFIRMED_RE.test(error.message))
          return { ok: false, needsConfirmation: true, error: authErrorMessage(error) };
        return { ok: false, error: "Email o contraseña incorrectos." };
      }

      await claimSingleSession();
      setSessionReplaced(false);

      const profile = await hydrateProfile(data.user);
      const fullProfile = profile ?? {
        id:         data.user.id,
        email:      email.toLowerCase().trim(),
        registered: false,
      };

      persistSession(fullProfile);
      setUser(fullProfile);
      setRegStep(fullProfile.registered ? 5 : 1);
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e.message };
    } finally {
      setLoading(false);
    }
  }, []);

  // ── Acceso de invitado (provisorio) ─────────────────────────────────────────
  /**
   * Sesión anónima para probar juegos y secciones sin registro ni GPS.
   *
   * Lo prende Admin → Ajustes → General → Modo invitado (`general_config()`).
   * Apagado, el botón no se renderiza y esta función tampoco hace nada. El
   * chequeo va duplicado acá a propósito, contra el valor vigente en la base y
   * no el que cargó la pantalla: la UI puede cambiar, pero el bypass no
   * debería poder dispararse desde ningún otro lado.
   *
   * El perfil se manda en `options.data` y lo crea el trigger `handle_new_user`
   * del lado del server, igual que en el signUp normal: no insertamos en
   * `profiles` a mano. Requiere "Anonymous sign-ins" habilitado en el proyecto
   * de Supabase (ver supabase/AUTH_SETUP.md); si no lo está, devuelve 422.
   */
  const loginAsGuest = useCallback(async () => {
    setLoading(true);
    try {
      const { data: general } = await supabase.rpc("general_config");
      if (general?.modoInvitado !== true)
        return { ok: false, error: "El acceso de invitado no está habilitado." };

      const { data, error } = await supabase.auth.signInAnonymously({
        options: { data: { name: "Invitado", team: null } },
      });

      if (error) {
        // El caso más probable en un proyecto recién configurado.
        if (/anonymous.*(disabled|not enabled)|422/i.test(error.message))
          return { ok: false, error: "El modo invitado no está habilitado en el servidor." };
        return { ok: false, error: authErrorMessage(error) };
      }

      setIsGuest(true);
      setEsAccesoRapido(false);
      const profile = (await hydrateProfile(data.user)) ?? guestProfile(data.user.id);
      persistSession(profile);
      setUser(profile);
      setRegStep(5);
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e.message };
    } finally {
      setLoading(false);
    }
  }, []);

  // ── Acceso rápido: alias + team, dentro del bar ─────────────────────────────
  /**
   * Admin → Ajustes → Registro de clientes → Acceso rápido. Sin mail ni
   * contraseña: una sesión anónima de Supabase con el alias y el team.
   *
   *   1. Se relee la config: el acceso rápido tiene que estar activo AHORA.
   *   2. signInAnonymously() con { name, team, acceso_rapido } en la metadata
   *      (el trigger handle_new_user crea la fila de profiles con eso).
   *   3. acceso_rapido_entrar() valida en el server alias, team y que las
   *      coordenadas caigan dentro del bar, y deja geo_ok = true.
   *   Si el paso 3 falla, la sesión anónima se descarta: no queda nadie a
   *   medio entrar.
   *
   * La sesión queda en localStorage (persistSession de supabase-js) con su
   * refresh token: sobrevive a cerrar la pestaña y a la app en segundo plano.
   * La sesión única no aplica a anónimos (cada alias es una cuenta distinta).
   */
  const loginAlias = useCallback(async ({ name, team, coords }) => {
    setLoading(true);
    try {
      const alias = (name || "").trim().slice(0, 24);
      if (!alias) return { ok: false, error: "Poné un alias o tu nombre." };
      if (!team)  return { ok: false, error: "Elegí tu team." };
      if (!coords) return { ok: false, error: "Primero verificá que estás en el bar." };

      const { data: registro } = await supabase.rpc("registro_config");
      if (registro?.accesoRapido !== true)
        return { ok: false, error: "El acceso rápido no está habilitado. Avisale al staff." };

      const { data, error } = await supabase.auth.signInAnonymously({
        options: { data: { name: alias, team, acceso_rapido: true } },
      });
      if (error) {
        if (/anonymous.*(disabled|not enabled)|422/i.test(error.message))
          return { ok: false, error: "El acceso rápido no está habilitado en el servidor. Avisale al staff." };
        return { ok: false, error: authErrorMessage(error) };
      }

      const { error: rpcError } = await supabase.rpc("acceso_rapido_entrar", {
        p_name: alias, p_team: team, p_lat: coords.lat, p_lng: coords.lng,
      });
      if (rpcError) {
        await supabase.auth.signOut({ scope: "local" });
        const msg = rpcError.message || "";
        const lejos = msg.match(/fuera_del_bar:(\d+)/);
        if (lejos) return { ok: false, error: `Estás a ${lejos[1]} m del bar. Tenés que estar adentro para entrar.` };
        if (/acceso_rapido_inactivo/.test(msg)) return { ok: false, error: "El acceso rápido se acaba de desactivar. Avisale al staff." };
        if (/alias_invalido/.test(msg)) return { ok: false, error: "El alias tiene que tener entre 1 y 24 caracteres." };
        if (/team_invalido/.test(msg))  return { ok: false, error: "Elegí tu team." };
        if (/sin_ubicacion/.test(msg))  return { ok: false, error: "No pudimos leer tu ubicación. Probá de nuevo." };
        return { ok: false, error: authErrorMessage(rpcError) };
      }

      setIsGuest(true);
      setEsAccesoRapido(true);
      setSessionReplaced(false);
      const hydrated = await hydrateProfile(data.user);
      const profile = {
        ...(hydrated ?? guestProfile(data.user.id)),
        name: alias, team, geoOk: true, accesoRapido: true,
      };
      persistSession(profile);
      setUser(profile);
      setRegStep(5);
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e.message };
    } finally {
      setLoading(false);
    }
  }, []);

  // ── Actualizar perfil ───────────────────────────────────────────────────────
  // Optimista: la pantalla cambia al instante y, si la base rechaza el cambio,
  // vuelve a los valores anteriores. Devuelve { ok, error } para que la
  // edición del perfil pueda avisar; el resto de los llamados lo ignora.
  const updateUser = useCallback(async (updates) => {
    let previous = null;
    setUser((prev) => {
      previous = prev;
      const next = { ...prev, ...updates };
      persistSession(next);
      return next;
    });

    if (user?.id) {
      const dbUpdates = {};
      if (updates.name         !== undefined) dbUpdates.name         = updates.name;
      if (updates.team         !== undefined) dbUpdates.team         = updates.team;
      if (updates.avatarId     !== undefined) dbUpdates.avatar_id    = updates.avatarId;
      if (updates.avatarEmoji  !== undefined) dbUpdates.avatar_emoji = updates.avatarEmoji;
      if (updates.photoUrl     !== undefined) dbUpdates.photo_url    = updates.photoUrl;
      if (updates.phone        !== undefined) dbUpdates.phone        = updates.phone;
      if (updates.geoOk        !== undefined) dbUpdates.geo_ok       = updates.geoOk;
      if (updates.registered   !== undefined) dbUpdates.registered   = updates.registered;

      if (Object.keys(dbUpdates).length > 0) {
        // Clave es id, no user_id
        const { error } = await supabase.from("profiles").update(dbUpdates).eq("id", user.id);
        if (error) {
          console.error("[useAuth] No se pudo actualizar el perfil:", error);
          if (previous) { persistSession(previous); setUser(previous); }
          return { ok: false, error: authErrorMessage(error) };
        }
      }
    }
    return { ok: true };
  }, [user?.id]);

  // ── Logout ──────────────────────────────────────────────────────────────────
  const logout = useCallback(async () => {
    await supabase.auth.signOut();
    localStorage.removeItem(SESSION_KEY);
    clearPendingProfile();
    setUser(null);
    setRegStep(1);
    setIsGuest(false);
    setEsAccesoRapido(false);
  }, []);

  return {
    user,
    regStep,
    setRegStep,
    register,
    requestEmailSignup,
    completeEmailSignup,
    login,
    loginAsGuest,
    loginAlias,
    updateUser,
    logout,
    resendConfirmation,
    requestPasswordReset,
    updatePassword,
    changePassword,
    deleteAccount,
    loading,
    isGuest,
    esAccesoRapido,
    authListo,
    sessionReplaced,
    clearSessionReplaced: () => setSessionReplaced(false),
    // El invitado entra sin `registered`: su perfil nunca llega a true porque no
    // tiene mail que confirmar. Sin este OR quedaría rebotando al login.
    isLoggedIn: !!user?.registered || isGuest,
  };
}
