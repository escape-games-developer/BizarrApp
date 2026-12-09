import { useState, useCallback, useEffect } from "react";
import { BAR_LAT, BAR_LNG, GEO_RADIUS } from "../constants/theme";

// ─── Distancia Haversine en metros ────────────────────────────────────────────
function haversineMeters(lat1, lng1, lat2, lng2) {
  const R = 6_371_000;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

/**
 * useGeoGate
 * Verifica que el usuario esté dentro del radio del bar.
 *
 * Estados posibles:
 *   "idle"        → no se ha pedido permiso todavía
 *   "checking"    → solicitando ubicación
 *   "ok"          → dentro del radio → acceso completo
 *   "far"         → fuera del radio → solo carta
 *   "denied"      → permiso rechazado → solo carta
 *   "unavailable" → GPS no disponible → solo carta
 *   "error"       → timeout u otro error → solo carta
 *
 * `isGuest` llega por parámetro y no de un `useAuth()` interno a propósito:
 * cada `useAuth()` monta su propio `restoreSession` y su propio listener de
 * `onAuthStateChange` — no hay contexto compartido —, así que llamarlo acá
 * duplicaría la suscripción de auth. Lo pasa el que ya tiene la sesión.
 */
export function useGeoGate(isGuest = false, { real = false } = {}) {
  const [geoState,   setGeoState]   = useState("idle");
  const [distMeters, setDistMeters] = useState(null);
  const [loading,    setLoading]    = useState(false);
  // Última posición leída. El acceso rápido se la manda al server, que
  // recalcula la distancia por su cuenta (no confía en el "ok" del cliente).
  const [coords,     setCoords]     = useState(null);

  const check = useCallback(() => {
    if (!navigator.geolocation) {
      setGeoState("unavailable");
      return;
    }
    setLoading(true);
    setGeoState("checking");

    navigator.geolocation.getCurrentPosition(
      (pos) => {
        const dist = haversineMeters(
          pos.coords.latitude,
          pos.coords.longitude,
          BAR_LAT,
          BAR_LNG
        );
        setDistMeters(Math.round(dist));
        setCoords({ lat: pos.coords.latitude, lng: pos.coords.longitude });
        setGeoState(dist <= GEO_RADIUS ? "ok" : "far");
        setLoading(false);
      },
      (err) => {
        setGeoState(err.code === err.PERMISSION_DENIED ? "denied" : "error");
        setLoading(false);
      },
      { enableHighAccuracy: true, timeout: 10_000, maximumAge: 0 }
    );
  }, []);

  useEffect(() => {
    // `real` (acceso rápido): la ubicación se pide sólo cuando el cliente toca
    // "Entrar", nunca sola en segundo plano — si no, el permiso del navegador
    // aparece sin que haya hecho nada y el botón queda trabado esperándolo.
    if (isGuest || real) return;
    if (geoState === "ok" || geoState === "checking" || geoState === "denied" || geoState === "unavailable") return;
    const id = setInterval(check, 10_000);
    return () => clearInterval(id);
  }, [isGuest, real, geoState, check]);

  // Sesión anónima: el gate se abre sin pedir ubicación. El modo invitado es el
  // único interruptor — no se combina con VITE_SKIP_GEO, que sigue siendo el
  // escape hatch de desarrollo, independiente de esto.
  // `real`: el acceso rápido necesita la posición de verdad (el server la
  // valida), así que no toma estos atajos.
  if (!real && (isGuest || import.meta.env.VITE_SKIP_GEO === "true")) {
    return { geoState: "ok", distMeters: 0, coords: null, isRestricted: false,
             isChecking: false, loading: false, retry: () => {} };
  }

  const isRestricted = geoState !== "ok";
  const isChecking   = geoState === "checking";

  return { geoState, distMeters, coords, isRestricted, isChecking, loading, retry: check };
}
