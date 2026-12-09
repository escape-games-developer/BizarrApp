import { useState, useCallback, useMemo, useEffect } from "react";

import globalCss                from "./constants/styles";
import { useAuth }              from "./hooks/useAuth";
import { useRegistroConfig }    from "./hooks/useRegistroConfig";
import { useGeneralConfig }     from "./hooks/useGeneralConfig";
import { useGameState }         from "./hooks/realtime/useGameState";
import { useBanners }           from "./hooks/realtime/useBanners";
import { usePresence }          from "./hooks/realtime/usePresence";
import { PushPermissionBanner } from "./components/PushPermissionBanner";
import { NotificationBell }     from "./components/NotificationBell";
import { DueloTeaserBanner }    from "./components/DueloTeaserBanner";
import ModoApp                  from "./components/ModoApp";
import ClientShell              from "./client/shell/ClientShell";
import { clientNavItems, CLIENT_LOGO_URL } from "./client/shell/clientShellData";

import { useYouTubePlaylistAdmin } from "./hooks/useYouTubePlaylists";
import MenuFrame     from "./views/Carta/MenuFrame";
import NovedadesView from "./views/Novedades/NovedadesView";
import { resolveNovedadesDesign } from "./views/Novedades/designs/registry";
import { useClientDesign } from "./hooks/realtime/useClientDesign";
import JuegosView    from "./views/Juegos/JuegosView";
import EscenarioView from "./views/Escenario/EscenarioView";
import PantallaView  from "./views/Pantalla/PantallaView";
import { prefetchPantalla } from "./views/Pantalla/pantallaPrefetch";
import { escenarioAnunciado } from "./client/anuncios/anunciosCatalog";
import AnuncioDestacado from "./client/anuncios/AnuncioDestacado";
import MensajeCliente from "./client/anuncios/MensajeCliente";
import ProfileView, { LoginView } from "./views/Perfil/ProfileView";
import ForgotPasswordView from "./views/Auth/ForgotPasswordView";
import { RegistroMailView, ElegirRegistroView } from "./views/Auth/RegistroMailView";
import AccesoRapidoView from "./views/Auth/AccesoRapidoView";

const VIEWS            = ["novedades", "menu", "pantalla", "games", "escenario", "profile"];

// El Duelo vive en Escenario. Los links viejos (`?view=games&game=duelo`, de
// notificaciones ya enviadas) se mandan ahí.
const destinoDeLink = (view, params) =>
  view === "games" && params.get("game") === "duelo" ? "escenario" : view;

export default function BizarrApp() {
  const { user, regStep, setRegStep, register, requestEmailSignup, completeEmailSignup, login, loginAsGuest, loginAlias,
          updateUser, logout, resendConfirmation, changePassword, deleteAccount,
          isLoggedIn, isGuest, esAccesoRapido, authListo, sessionReplaced, clearSessionReplaced } = useAuth();

  const [view,     setView]     = useState(() => {
    const params    = new URLSearchParams(window.location.search);
    // `view` es el parámetro público (lo usan el push, el QR y la vuelta del
    // mail de confirmación); `designerView` queda para el modo diseñador.
    const requested = destinoDeLink(params.get("view") || params.get("designerView"), params);
    return VIEWS.includes(requested) ? requested : "novedades";
  });

  // MENÚ se monta recién la primera vez que el usuario entra (no precargamos
  // el WordPress) y después queda montado, oculto, el resto de la sesión: así
  // hay un solo iframe y volver al menú no lo descarga de nuevo.
  const [menuMontado, setMenuMontado] = useState(view === "menu");
  if (view === "menu" && !menuMontado) setMenuMontado(true);

  // PANTALLA (DJ Democracy) igual: se monta la primera vez y queda montada,
  // oculta, el resto de la sesión. Volver es instantáneo y no rehace las
  // consultas ni las suscripciones Realtime de la votación en cada entrada.
  const [pantallaMontada, setPantallaMontada] = useState(view === "pantalla");
  if (view === "pantalla" && !pantallaMontada) setPantallaMontada(true);

  // Cartel de vuelta del mail: /auth/callback nos manda con ?confirmed=1 o
  // ?passwordChanged=1 después de validar el link.
  const [authNotice, setAuthNotice] = useState(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get("confirmed"))       return "confirmed";
    if (params.get("passwordChanged")) return "passwordChanged";
    return null;
  });
  // Configuración de playlists de YouTube (persiste en localStorage)
  const { config: ytConfig } = useYouTubePlaylistAdmin();
  // null (la pantalla de entrada por defecto) | "login" | "elegirRegistro" |
  // "register" | "registroMail" | "forgot"
  const [authModeElegido, setAuthMode] = useState(null);
  // Modalidades de registro activas (Admin → Ajustes → Registro de clientes).
  const { config: registro, cargando: registroCargando } = useRegistroConfig();
  // Con el Acceso rápido activo, la entrada por defecto es alias + team; con
  // el registro, el login de siempre.
  const authMode = authModeElegido ?? (registro.accesoRapido ? "rapido" : "login");
  const modoRegistro = registro.completo && registro.mailPrimero ? "elegirRegistro"
    : registro.mailPrimero ? "registroMail"
    : registro.completo ? "register"
    : null;   // registro cerrado
  // Ajustes → General: ubicación obligatoria y modo invitado.
  const { config: general } = useGeneralConfig();
  const [forgotEmail, setForgotEmail] = useState("");

  // Estado global del juego — sincronizado via Supabase Realtime
  const { session, gameState, loading: stateLoading } = useGameState();

  // Presencia: check-in del usuario en la sesión activa. Sin ubicación
  // obligatoria, cualquier cliente logueado entra al conteo y al sorteo.
  usePresence(session?.id, user, isGuest, !general.geoObligatoria && isLoggedIn);

  // Novedades publicadas por el staff (cards 1440x600)
  const { banners, loading: bannersLoading } = useBanners(session?.id);
  // Diseño activo de Novedades (Diseñador Cliente → client_design_active), en vivo.
  const novedadesDesign = resolveNovedadesDesign(useClientDesign("novedades"));

  // El gate real de Juegos/Escenario/Pantalla es el `geo_ok` guardado en el
  // perfil, no `useGeoGate` — ese hook solo corre dentro del wizard de registro.
  // Por eso el invitado se destraba acá y no allá.
  // Con la ubicación no obligatoria (Ajustes → General) alcanza con estar
  // logueado: cuenta registrada o invitado.
  const isRestricted = general.geoObligatoria ? (!user?.geoOk && !isGuest) : !isLoggedIn;

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    // Deep-link del QR de Pantalla/Escenario: /?pantallaCode=XXXXXX
    if (params.get("pantallaCode")) setView("pantalla");

    // Los avisos de la vuelta del mail son de una sola vez: los sacamos de la
    // URL para que un refresh o un "compartir link" no los repita.
    if (params.has("confirmed") || params.has("passwordChanged")) {
      const url = new URL(window.location.href);
      url.searchParams.delete("confirmed");
      url.searchParams.delete("passwordChanged");
      window.history.replaceState({}, document.title, url.pathname + url.search);
    }
  }, []);

  // Acceso rápido: quien entra sin sesión (típicamente escaneando el QR de la
  // pantalla) va directo al alias + team. Se espera a que la sesión guardada se
  // restaure — si no, un cliente que vuelve a abrir la app parecería sin
  // sesión — y se recuerda la sección a la que apuntaba el QR para llevarlo
  // ahí apenas entre.
  const [vueltaTrasEntrar, setVueltaTrasEntrar] = useState(null);
  const [desvioHecho, setDesvioHecho] = useState(false);
  useEffect(() => {
    if (desvioHecho || !authListo || registroCargando) return;
    setDesvioHecho(true);
    if (!registro.accesoRapido || isLoggedIn) return;
    if (view !== "profile") setVueltaTrasEntrar(view === "menu" ? null : view);
    setView("profile");
  }, [desvioHecho, authListo, registroCargando, registro.accesoRapido, isLoggedIn, view]);

  const entrarConAlias = useCallback(async (datos) => {
    const r = await loginAlias(datos);
    if (r?.ok) {
      setView(vueltaTrasEntrar || "novedades");
      setVueltaTrasEntrar(null);
      setAuthMode(null);
    }
    return r;
  }, [loginAlias, vueltaTrasEntrar]);

  // Precarga de Pantalla en segundo plano, cuando la app ya dibujó y el
  // navegador está libre: la primera visita arranca con datos, sin esperar.
  // Sólo lecturas (ver pantallaPrefetch.js).
  useEffect(() => {
    if (stateLoading || pantallaMontada) return;
    const idle = window.requestIdleCallback ?? ((cb) => setTimeout(cb, 1200));
    const cancel = window.cancelIdleCallback ?? clearTimeout;
    const id = idle(() => prefetchPantalla(), { timeout: 3000 });
    return () => cancel(id);
  }, [stateLoading, pantallaMontada]);

  // Tocar una notificación del navegador con la app ya abierta: el service
  // worker enfoca esta pestaña y manda el destino (mismo deep-link `?view=`,
  // `&game=duelo`) en vez de abrir otra. Ver public/sw.js.
  useEffect(() => {
    const sw = navigator.serviceWorker;
    if (!sw) return undefined;
    const onMessage = (event) => {
      if (event.data?.type !== "bizarren-navigate" || typeof event.data.url !== "string") return;
      const params = new URL(event.data.url, window.location.origin).searchParams;
      const destino = destinoDeLink(params.get("view"), params);
      if (!VIEWS.includes(destino)) return;
      setView(destino);
    };
    sw.addEventListener("message", onMessage);
    return () => sw.removeEventListener("message", onMessage);
  }, []);

  // El cartel de confirmación se va solo: es una felicitación, no una alerta.
  useEffect(() => {
    if (!authNotice) return;
    const t = setTimeout(() => setAuthNotice(null), 9000);
    return () => clearTimeout(t);
  }, [authNotice]);

  const goProfile = useCallback(() => {
    if (user?.registered) setRegStep(5);
    setView("profile");
  }, [user, setRegStep]);

  // Lo que dibuja la navegación del shell: el candado depende del gate de geo.
  const navItems = useMemo(() => clientNavItems({ isLoggedIn, isRestricted }), [isLoggedIn, isRestricted]);
  const navigate = (id) => id==="profile" ? goProfile() : setView(id);
  // Intención (puntero encima o dedo apoyado): adelanta la precarga del destino.
  const navIntent = (id) => { if (id === "pantalla" && !pantallaMontada) prefetchPantalla(); };

  // Perfil recibe las acciones de esta instancia de useAuth(): no monta otra
  // (cada instancia corre su propio restoreSession y su listener de Auth).
  const profileProps = {
    user, onSave: updateUser, onRegister: register, onCompleteRegistration: completeEmailSignup,
    regStep, setRegStep,
    onLogout: logout, onResendConfirmation: resendConfirmation,
    onChangePassword: changePassword, onDeleteAccount: deleteAccount, isGuest, esAccesoRapido,
  };

  const renderContent = () => {
    switch (view) {
      case "menu":       return null; // MenuFrame vive fuera del switch, ver abajo
      case "novedades":  return <NovedadesView banners={banners} loading={bannersLoading} design={novedadesDesign} />;
      case "games":
        return <JuegosView user={user} activeGame={gameState?.active_game ?? null}
                 isRestricted={isRestricted} onGoProfile={goProfile} sessionId={session?.id}
                 gameState={gameState} mostrarCatalogo={general.catalogoJuegos}/>;
      case "escenario":
        return <EscenarioView user={user} activeEscenario={gameState?.active_escenario ?? null}
                 isRestricted={isRestricted} onGoProfile={goProfile} sessionId={session?.id}
                 ytConfig={ytConfig} gameState={gameState} mostrarCatalogo={general.catalogoJuegos}
                 vestuario={{ ftl: general.vestuarioFtl, pt: general.vestuarioPt }}
                 estiloCards={general.estiloCards}/>;
      case "pantalla":   return null; // PantallaView vive fuera del switch, ver abajo
      case "profile":
        // Registro con mail primero: el mail ya está validado, falta el formulario.
        if (user?.registroPendiente) return <ProfileView {...profileProps}/>;
        // Cliente de acceso rápido ya adentro: su perfil (alias + team).
        if (esAccesoRapido && isLoggedIn) return <ProfileView {...profileProps}/>;
        if (!user?.registered) {
          if (authMode === "rapido")
            return <AccesoRapidoView onEntrar={entrarConAlias} onTengoCuenta={() => setAuthMode("login")}/>;
          if (authMode === "elegirRegistro")
            return <ElegirRegistroView onMail={() => setAuthMode("registroMail")}
                     onCompleto={() => setAuthMode("register")} onVolver={() => setAuthMode("login")}/>;
          if (authMode === "registroMail")
            return <RegistroMailView onSolicitar={requestEmailSignup} onVolver={() => setAuthMode("login")}/>;
          if (authMode === "forgot")
            return <ForgotPasswordView initialEmail={forgotEmail}
                     onBack={() => setAuthMode("login")}/>;
          return authMode === "login"
            ? <LoginView onLogin={login}
                onGoRegister={registro.accesoRapido ? () => setAuthMode(null)
                  : modoRegistro ? () => setAuthMode(modoRegistro) : null}
                registerLabel={registro.accesoRapido ? "¿No tenés cuenta? Entrá con un alias" : undefined}
                // El invitado de prueba entra sin ubicación: con el Acceso rápido
                // activo (que exige estar en el bar) no se ofrece.
                onGuestLogin={general.modoInvitado && !registro.accesoRapido ? loginAsGuest : null}
                onGoForgot={(email) => { setForgotEmail(email || ""); setAuthMode("forgot"); }}/>
            : <ProfileView {...profileProps}/>;
        }
        return <ProfileView {...profileProps}/>;
      default: return null; // `view` siempre sale de VIEWS / clientNavItems
    }
  };

  if (stateLoading) return (
    <>
      <style>{globalCss}</style>
      <div className="app-root">
        <div className="phone-shell" style={{alignItems:"center",justifyContent:"center"}}>
          <div style={{textAlign:"center"}}>
            <div style={{fontSize:48,marginBottom:16,animation:"goldGlow 2s ease infinite"}}>🎵</div>
            <div style={{fontFamily:"'DM Sans',sans-serif",fontWeight:700,fontSize:18,color:"#FFD700"}}>BizarrApp</div>
            <div style={{fontSize:12,color:"rgba(255,215,0,.35)",marginTop:8}}>Conectando...</div>
          </div>
        </div>
      </div>
    </>
  );

  return (
    <>
      <style>{globalCss}</style>
      {/* sin-titulos: Ajustes → General → títulos de juegos y secciones apagado. */}
      <div className={general.titulos ? "app-root" : "app-root sin-titulos"}>
        <ClientShell logoSrc={CLIENT_LOGO_URL}notificationSlot={<NotificationBell user={user}/>}
          navItems={navItems} activeNavId={view} onNavigate={navigate} onNavIntent={navIntent}>
            {sessionReplaced && (
              <div style={{ display:"flex",gap:10,alignItems:"flex-start",padding:"12px 14px",
                marginBottom:14,background:"rgba(245,158,11,.1)",
                border:"1px solid rgba(245,158,11,.35)",borderRadius:12 }}>
                <span style={{ fontSize:20,flexShrink:0 }}>📱</span>
                <div style={{ flex:1 }}>
                  <div style={{ fontSize:12.5,fontWeight:700,color:"#FCD34D",marginBottom:2 }}>
                    Cerramos tu sesión en este dispositivo
                  </div>
                  <div style={{ fontSize:11.5,color:"rgba(245,230,192,.55)",lineHeight:1.5 }}>
                    Tu cuenta se abrió en otro dispositivo y sólo puede estar activa en uno a la vez.
                    Si no fuiste vos, entrá de nuevo y cambiá tu contraseña.
                  </div>
                </div>
                <button onClick={clearSessionReplaced} aria-label="Cerrar aviso"
                  style={{ background:"none",border:"none",color:"rgba(245,230,192,.35)",
                    fontSize:16,cursor:"pointer",padding:0,lineHeight:1 }}>×</button>
              </div>
            )}
            {authNotice && (
              <div style={{ display:"flex",gap:10,alignItems:"flex-start",padding:"12px 14px",
                marginBottom:14,background:"rgba(34,197,94,.1)",
                border:"1px solid rgba(34,197,94,.3)",borderRadius:12 }}>
                <span style={{ fontSize:20,flexShrink:0 }}>
                  {authNotice === "confirmed" ? "🎉" : "🔑"}
                </span>
                <div style={{ flex:1 }}>
                  <div style={{ fontSize:12.5,fontWeight:700,color:"#86EFAC",marginBottom:2 }}>
                    {authNotice === "confirmed" ? "¡Cuenta confirmada!" : "Contraseña actualizada"}
                  </div>
                  <div style={{ fontSize:11.5,color:"rgba(245,230,192,.55)",lineHeight:1.5 }}>
                    {authNotice === "confirmed"
                      ? `¡Bienvenido/a a BizarrApp${user?.name ? `, ${user.name}` : ""}! Ya podés jugar, votar y mandar mensajes a la pantalla.`
                      : "Listo, ya podés entrar con tu contraseña nueva."}
                  </div>
                </div>
                <button onClick={() => setAuthNotice(null)} aria-label="Cerrar aviso"
                  style={{ background:"none",border:"none",color:"rgba(245,230,192,.35)",
                    fontSize:16,cursor:"pointer",padding:0,lineHeight:1 }}>×</button>
              </div>
            )}
            {/* Mensaje / promo del operador (Admin → Lanzar), arriba de toda sección. */}
            <MensajeCliente mensaje={gameState?.webapp_banner}/>
            {/* Tipografía de Pantalla en todas las secciones menos Juegos (ver .tipo-pantalla en styles.js). */}
            <div className={view === "games" ? undefined : "tipo-pantalla"} style={{ display: "contents" }}>
              {/* Experiencia de Escenario anunciada, todavía sin convocatoria. */}
              {view === "escenario" && <AnuncioDestacado placa={escenarioAnunciado(gameState)}/>}
              {renderContent()}
            </div>
            {/* display:contents no agrega caja: la vista ocupa .app-content igual que antes. */}
            {pantallaMontada && (
              <div style={{ display: view === "pantalla" ? "contents" : "none" }}>
                {/* key por usuario: al cambiar de sesión se monta de cero, sin
                    votos, poderes ni rol de la sesión anterior. */}
                <PantallaView key={user?.id ?? "sin-sesion"} user={user}
                  isRestricted={isRestricted} isGuest={isGuest} onGoProfile={goProfile}/>
              </div>
            )}
            {menuMontado && <MenuFrame visible={view === "menu"}
              nombreCliente={user?.registered || esAccesoRapido ? user.name : null}/>}
        </ClientShell>
        <PushPermissionBanner user={user} />
        {/* Vertical fija, pantalla completa e instalación (sólo la app del cliente). */}
        <ModoApp />
        <DueloTeaserBanner
          activeEscenario={gameState?.active_escenario ?? null}
          currentView={view}
          onGoDuelo={() => setView("escenario")}
          sessionId={session?.id}
        />
      </div>
    </>
  );
}
