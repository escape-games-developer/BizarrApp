import { useState, useEffect, useCallback } from "react";
import { TEAMS, GEO_RADIUS } from "../../constants/theme";
import { useGeoGate } from "../../hooks/useGeoGate";

// ─── Acceso rápido: alias + team ──────────────────────────────────────────────
//
// Lo que ve un cliente sin sesión cuando Admin → Ajustes → Registro de clientes
// → Acceso rápido está activo (excluyente con el registro). Típicamente llega
// escaneando el QR de la pantalla.
//
// Un solo botón: "Entrar" primero pide la ubicación y, si está en el bar, crea
// la sesión. El server vuelve a calcular la distancia con las coordenadas
// (acceso_rapido_entrar), así que el "ok" de acá es sólo para la pantalla.
//
// `onEntrar` es `loginAlias` de la instancia de useAuth() de App.

export default function AccesoRapidoView({ onEntrar, onTengoCuenta }) {
  const [alias,   setAlias]   = useState("");
  const [team,    setTeam]    = useState(null);
  const [error,   setError]   = useState("");
  const [entrando, setEntrando] = useState(false);
  // El cliente tocó "Entrar" y estamos esperando la ubicación para seguir.
  const [esperandoGeo, setEsperandoGeo] = useState(false);

  const { geoState, distMeters, coords, retry: pedirUbicacion } = useGeoGate(false, { real: true });

  const listo = alias.trim().length > 0 && !!team;

  const entrar = useCallback(async (posicion) => {
    setEntrando(true); setError("");
    try {
      const r = await onEntrar({ name: alias, team, coords: posicion });
      if (!r?.ok) setError(r?.error || "No pudimos hacerte entrar. Probá de nuevo.");
    } catch (e) {
      setError(e?.message || "No pudimos hacerte entrar. Probá de nuevo.");
    } finally {
      setEntrando(false);
    }
  }, [onEntrar, alias, team]);

  // Llegó la ubicación después de tocar "Entrar".
  useEffect(() => {
    if (!esperandoGeo) return;
    if (geoState === "ok" && coords) { setEsperandoGeo(false); entrar(coords); }
    else if (["far", "denied", "error", "unavailable"].includes(geoState)) setEsperandoGeo(false);
  }, [esperandoGeo, geoState, coords, entrar]);

  const tocarEntrar = () => {
    if (!listo || entrando) return;
    setError("");
    if (geoState === "ok" && coords) { entrar(coords); return; }
    setEsperandoGeo(true);
    pedirUbicacion();
  };

  const verificando = esperandoGeo || geoState === "checking";
  const geoFalla = !verificando && ["far", "denied", "error", "unavailable"].includes(geoState);

  return (
    <div style={{ display:"flex",flexDirection:"column",alignItems:"center",
      justifyContent:"center",minHeight:"62vh",padding:"0 4px" }}>
      <div style={{ fontSize:40,marginBottom:10 }}>⚡</div>
      <div style={{ fontFamily:"'DM Sans',sans-serif",fontWeight:700,fontSize:22,
        color:"#FFD700",marginBottom:4,textAlign:"center" }}>
        ¡Sumate a la noche!
      </div>
      <div style={{ fontSize:12,color:"rgba(245,230,192,.45)",marginBottom:18,textAlign:"center",lineHeight:1.5 }}>
        Poné cómo querés que te vean, elegí tu team y listo.
      </div>

      <div style={{ width:"100%" }}>
        <div style={{ display:"flex",justifyContent:"space-between",fontSize:11,fontWeight:700,
          letterSpacing:".08em",textTransform:"uppercase",color:"rgba(255,215,0,.55)",marginBottom:5 }}>
          <span>Alias o nombre</span>
          <span style={{ color:"rgba(245,230,192,.25)",letterSpacing:0 }}>{alias.length}/24</span>
        </div>
        <input className="input-field" placeholder="¿Cómo querés que te vean?" autoComplete="nickname"
          value={alias} maxLength={24} enterKeyHint="next"
          onChange={(e) => { setAlias(e.target.value.slice(0, 24)); setError(""); }}/>
      </div>

      <div style={{ width:"100%",marginTop:4 }}>
        <div style={{ fontSize:11,fontWeight:700,letterSpacing:".08em",textTransform:"uppercase",
          color:"rgba(255,215,0,.55)",marginBottom:6 }}>
          Tu team
        </div>
        <div style={{ display:"flex",gap:10,marginBottom:16 }}>
          {Object.values(TEAMS).map((t) => (
            <button key={t.id} type="button" aria-pressed={team === t.id}
              onClick={() => { setTeam(t.id); setError(""); }} style={{
                flex:1,padding:"16px 8px",borderRadius:16,border:"2px solid",cursor:"pointer",
                borderColor:team === t.id ? t.color : t.border,
                background:team === t.id ? t.bg : "rgba(255,255,255,.03)",
                transform:team === t.id ? "scale(1.04)" : "scale(1)",transition:"all .2s",
              }}>
              <div style={{ fontSize:40,marginBottom:6 }}>{t.emoji}</div>
              <div style={{ fontFamily:"'DM Sans',sans-serif",fontWeight:700,fontSize:15,color:t.color }}>
                {t.name}
              </div>
            </button>
          ))}
        </div>
      </div>

      {geoFalla && (
        <div role="alert" style={{ width:"100%",padding:"10px 12px",marginBottom:10,borderRadius:10,
          background:"rgba(239,68,68,.1)",border:"1px solid rgba(239,68,68,.25)" }}>
          <div style={{ fontSize:12,fontWeight:700,color:"#FCA5A5",marginBottom:2 }}>
            {geoState === "far"    ? `Estás a ${distMeters} m del bar`
             : geoState === "denied" ? "No diste permiso de ubicación"
             : "No pudimos leer tu ubicación"}
          </div>
          <div style={{ fontSize:11,color:"rgba(245,230,192,.45)",lineHeight:1.5 }}>
            {geoState === "denied"
              ? "Para entrar tenés que estar en Bizarren. Habilitá la ubicación para este sitio en tu navegador y volvé a tocar Entrar."
              : `Para entrar tenés que estar dentro de Bizarren (hasta ${GEO_RADIUS} m). Si ya estás adentro, probá de nuevo.`}
          </div>
        </div>
      )}

      {error && (
        <div role="alert" style={{ fontSize:11.5,color:"#FCA5A5",marginBottom:8,textAlign:"center",lineHeight:1.5 }}>
          {error}
        </div>
      )}

      <button className="btn-primary" style={{ opacity:(!listo || entrando || verificando) ? .45 : 1 }}
        disabled={!listo || entrando || verificando} onClick={tocarEntrar}>
        {verificando ? "📍 Verificando que estás en el bar…"
          : entrando ? "Entrando…"
          : geoFalla ? "🔄 Reintentar y entrar"
          : "Entrar"}
      </button>
      <div style={{ fontSize:10.5,color:"rgba(245,230,192,.3)",marginTop:8,textAlign:"center",lineHeight:1.5 }}>
        📍 Te vamos a pedir la ubicación: sólo se puede entrar desde el bar.
      </div>

      {onTengoCuenta && (
        <button type="button" onClick={onTengoCuenta} style={{ background:"none",border:"none",
          color:"rgba(255,215,0,.5)",fontSize:12,cursor:"pointer",marginTop:18,textDecoration:"underline" }}>
          Ya tengo cuenta, entrar con mi mail
        </button>
      )}
    </div>
  );
}
