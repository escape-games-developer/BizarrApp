import { useEffect, useRef, useState } from "react";
import { saveEventFields } from "../../services/pantallaDj";

/**
 * Volumen general del DJ — el que maneja Producción desde el celular.
 *
 * Se guarda en `pantalla_events.dj_volumen` (0-100) y la TV lo recibe por
 * Realtime: escala el volumen propio de cada canción y el de las tandas
 * (una canción a 70 con el general a 50 suena a 35). Como el de cada canción,
 * sólo BAJA: el reproductor de YouTube no amplifica más allá de 100, así que
 * para más fuerte está la consola del bar.
 *
 * Mientras se arrastra el deslizador se guarda con un pequeño retardo, para no
 * mandar un cambio a la base (y a Realtime) por cada píxel.
 */

const PASO = 5;
const ESPERA_MS = 180;
const CLAVE_PREVIO = "bizarr_dj_volumen_previo";

const acotar = (n) => Math.min(100, Math.max(0, Math.round(Number(n) || 0)));

export default function VolumenDj({ event, onError }) {
  const enBase = acotar(event.dj_volumen ?? 100);
  const [valor, setValor] = useState(enBase);
  const pendienteRef = useRef(null);   // timer del guardado diferido
  const guardandoRef = useRef(false);
  const ultimoToqueRef = useRef(0);

  // Lo que llega por Realtime (otro celular, el panel completo) manda, salvo
  // mientras este control se está moviendo: los ecos de los guardados
  // intermedios de un arrastre llegan atrasados y harían saltar el tirador.
  useEffect(() => {
    if (pendienteRef.current || guardandoRef.current) return;
    if (Date.now() - ultimoToqueRef.current < 1500) return;
    setValor(enBase);
  }, [enBase]);

  useEffect(() => () => clearTimeout(pendienteRef.current), []);

  const guardar = async (v) => {
    guardandoRef.current = true;
    try {
      await saveEventFields(event.id, { dj_volumen: v });
    } catch (err) {
      onError?.(err);
      setValor(enBase);
    } finally {
      guardandoRef.current = false;
    }
  };

  const cambiar = (n, { yaMismo = false } = {}) => {
    const v = acotar(n);
    ultimoToqueRef.current = Date.now();
    setValor(v);
    if (v > 0) { try { localStorage.setItem(CLAVE_PREVIO, String(v)); } catch { /* sin storage */ } }
    clearTimeout(pendienteRef.current);
    if (yaMismo) { pendienteRef.current = null; guardar(v); return; }
    pendienteRef.current = setTimeout(() => { pendienteRef.current = null; guardar(v); }, ESPERA_MS);
  };

  const silenciado = valor === 0;
  const alternarSilencio = () => {
    if (!silenciado) { cambiar(0, { yaMismo: true }); return; }
    let previo = 100;
    try { previo = acotar(localStorage.getItem(CLAVE_PREVIO) ?? 100) || 100; } catch { /* sin storage */ }
    cambiar(previo, { yaMismo: true });
  };

  return (
    <div className="pdj-card pdj-vol">
      <style>{CSS}</style>
      <div className="pdj-vol-cab">
        <span className="pdj-vol-tit">🔊 Volumen general</span>
        <span className={`pdj-vol-num${silenciado ? " off" : ""}`}>{silenciado ? "MUDO" : valor}</span>
      </div>

      <div className="pdj-vol-fila">
        <button type="button" className="pdj-vol-paso" aria-label="Bajar volumen"
          disabled={valor <= 0} onClick={() => cambiar(valor - PASO, { yaMismo: true })}>−</button>
        <input type="range" className="pdj-vol-rango" min={0} max={100} step={1} value={valor}
          aria-label="Volumen general del DJ"
          style={{ "--vol": `${valor}%` }}
          onChange={(e) => cambiar(e.target.value)}/>
        <button type="button" className="pdj-vol-paso" aria-label="Subir volumen"
          disabled={valor >= 100} onClick={() => cambiar(valor + PASO, { yaMismo: true })}>+</button>
      </div>

      <button type="button" className={`pdj-vol-mudo${silenciado ? " on" : ""}`} onClick={alternarSilencio}>
        {silenciado ? "🔊 Activar sonido" : "🔇 Silenciar"}
      </button>

      <div className="pdj-campo-hint">
        Escala el volumen de cada canción y de las tandas en la TV. Sólo baja: para que suene
        más fuerte, subí la consola del bar.
      </div>
    </div>
  );
}

// Táctil: botones de 52 px y un deslizador con un tirador grande, para usarlo
// con el dedo desde el celular.
const CSS = `
  .pdj-vol{padding:14px 16px;}
  .pdj-vol-cab{display:flex;align-items:baseline;justify-content:space-between;margin-bottom:10px;}
  .pdj-vol-tit{font-size:13px;font-weight:800;letter-spacing:.4px;color:#F0E8FF;}
  .pdj-vol-num{font-size:26px;font-weight:900;color:#00E5FF;font-variant-numeric:tabular-nums;}
  .pdj-vol-num.off{font-size:16px;color:#FF2D78;letter-spacing:1px;}
  .pdj-vol-fila{display:flex;align-items:center;gap:12px;}
  .pdj-vol-paso{flex-shrink:0;width:52px;height:52px;border-radius:14px;cursor:pointer;
    font:900 26px/1 'DM Sans',sans-serif;color:#F0E8FF;background:rgba(240,232,255,.06);
    border:1.5px solid rgba(240,232,255,.15);touch-action:manipulation;}
  .pdj-vol-paso:active:not(:disabled){transform:scale(.95);}
  .pdj-vol-paso:disabled{opacity:.3;cursor:default;}
  .pdj-vol-rango{flex:1;min-width:0;height:44px;margin:0;background:transparent;cursor:pointer;
    -webkit-appearance:none;appearance:none;touch-action:pan-y;}
  .pdj-vol-rango::-webkit-slider-runnable-track{height:10px;border-radius:999px;
    background:linear-gradient(90deg,#00E5FF var(--vol),rgba(240,232,255,.12) var(--vol));}
  .pdj-vol-rango::-moz-range-track{height:10px;border-radius:999px;background:rgba(240,232,255,.12);}
  .pdj-vol-rango::-moz-range-progress{height:10px;border-radius:999px;background:#00E5FF;}
  .pdj-vol-rango::-webkit-slider-thumb{-webkit-appearance:none;width:30px;height:30px;margin-top:-10px;
    border-radius:50%;background:#F0E8FF;border:3px solid #00E5FF;box-shadow:0 2px 10px rgba(0,229,255,.45);}
  .pdj-vol-rango::-moz-range-thumb{width:26px;height:26px;border-radius:50%;background:#F0E8FF;
    border:3px solid #00E5FF;box-shadow:0 2px 10px rgba(0,229,255,.45);}
  .pdj-vol-mudo{display:block;width:100%;margin-top:12px;min-height:48px;border-radius:14px;cursor:pointer;
    font:800 15px 'DM Sans',sans-serif;color:rgba(240,232,255,.8);background:rgba(240,232,255,.05);
    border:1.5px solid rgba(240,232,255,.15);touch-action:manipulation;}
  .pdj-vol-mudo.on{color:#FF2D78;background:rgba(255,45,120,.1);border-color:rgba(255,45,120,.5);}
`;
