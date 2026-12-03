import { useCallback, useEffect, useRef, useState } from "react";
import { tvReport, tvSongEnded } from "../services/pantallaDj";
import { loadYouTubeApi, safeDuration, safeState, safeTime, YT_STATE } from "./youtubeApi";

/**
 * MOTOR DE REPRODUCCIÓN DE LA TV — dos players de YouTube y una máquina de
 * estados explícita.
 *
 * Regla central: la canción actual sólo deja de serlo por una CAUSA VÁLIDA de
 * avance, y esa causa siempre nace del player que realmente está reproduciendo
 * `pantalla_events.current_item_id`. Cualquier otro evento (error del standby,
 * timeout técnico, ENDED atrasado, PAUSED, CUED, BUFFERING, un rerender, un
 * postgres_changes, una reacción o un voto) es ruido y se descarta.
 *
 * Toda decisión de avanzar pasa por `requestAdvance()`, que es idempotente por
 * item y deja traza en consola (`[TV ADVANCE]`) tanto cuando avanza como
 * cuando bloquea: mirando la consola se sabe exactamente quién pidió el cambio.
 */

export const TV_PLAYER_IDS = ["pantalla-tv-player-a", "pantalla-tv-player-b"];

const WATCH_MS        = 400;
const REPORT_MS       = 4000;
const LOAD_TIMEOUT_MS = 12000;   // sólo detecta "este player no arrancó nunca"
const ADVANCE_RETRY_MS = 3000;   // espera antes de reintentar un avance rechazado
const FADE_STEP_MS    = 50;      // ~20 muestras por segundo en cada rampa
const CONFIRM_TICKS   = 2;       // muestras seguidas antes de creerle al reloj
const MAX_SKIPS_IN_A_ROW = 5;    // corta el loop si nada se puede reproducir

/**
 * Causas por las que la canción actual PUEDE terminar desde la TV.
 * Todo lo que no está en ADVANCE_REASONS se registra pero nunca avanza.
 */
const REASON = {
  NATURAL_ENDED:   "natural-ended",            // PLAYBACK_ENDED
  CROSSFADE:       "crossfade-6s",             // fin efectivo a 6 s
  CURRENT_LOAD:    "current-load-failed",      // LOAD_FAILED de la canción CURRENT
  CURRENT_TIMEOUT: "current-load-timeout",     // TRANSITION_TIMEOUT de la CURRENT
  CURRENT_PLAY:    "current-playback-failed",  // PLAYBACK_FAILED de la CURRENT
  // — los de abajo NUNCA avanzan —
  STANDBY_FAILED:  "standby-error",            // STANDBY_FAILED
  STANDBY_TIMEOUT: "standby-timeout",
  STALE_ENDED:     "stale-ended",
  INACTIVE_PLAYER: "inactive-player-event",
  EXTERNAL:        "external-advance",         // MANUAL_SKIP / KICK_SKIP: los ordenó el servidor
};

const ADVANCE_REASONS = new Set([
  REASON.NATURAL_ENDED, REASON.CROSSFADE,
  REASON.CURRENT_LOAD, REASON.CURRENT_TIMEOUT, REASON.CURRENT_PLAY,
]);

/** Motivo que se archiva en el historial del evento. */
const SERVER_REASON = {
  [REASON.NATURAL_ENDED]:   "advance",
  [REASON.CROSSFADE]:       "advance",
  [REASON.CURRENT_LOAD]:    "error-skip",
  [REASON.CURRENT_TIMEOUT]: "error-skip",
  [REASON.CURRENT_PLAY]:    "error-skip",
};

const PHASES = ["IDLE", "LOADING_CURRENT", "PLAYING", "PREPARING_NEXT", "TRANSITIONING", "WAITING_NEXT", "ERROR"];

const DEV = import.meta.env.DEV;
const debug = (...args) => { if (DEV) console.info("[TV]", ...args); };

/**
 * Los items sintéticos llevan un prefijo en el id — 'ftl:' / 'pt:' (video de
 * un juego de escenario) y 'tanda:' (tanda publicitaria). Los arma PantallaTV,
 * y el prefijo existe justamente para que no puedan confundirse con una fila
 * real de pantalla_playlist_items.
 *
 * Entrar o salir de uno sin una transición en curso es un CORTE SECO, no un
 * cruce de canciones: no llevan GIF de transición ni fundido. Se pausa el
 * saliente, se carga el entrante y se muestra. (Una tanda que entra cuando el
 * tema anterior ya está en su transición la aprovecha: el GIF la tapa igual.)
 * Los cambios entre canciones propias del DJ no pasan por acá.
 */
const PREFIJOS_TEMPORALES = ["ftl:", "pt:", "tanda:"];
const esItemTemporal = (id) =>
  typeof id === "string" && PREFIJOS_TEMPORALES.some((p) => id.startsWith(p));

const emptySlot = () => ({ itemId: null, item: null, role: "idle", timeout: null, started: false, retried: false });

/**
 * Recorte de un item. Hay dos formatos de `trim_end_seconds`:
 *
 *   · Canciones del DJ (filas de pantalla_playlist_items): SEGUNDOS ANTES DEL
 *     FINAL, como en DJ Democracy — 10 corta 10 s antes de que termine. Si
 *     inicio + fin no entran en la duración, el recorte entero se ignora.
 *   · Items sintéticos (videos de Escenario, tandas): segundo EXACTO de corte.
 *
 * `duration` es la del player si ya la tiene; si no, la guardada en la fila.
 */
function recorteDe(item, duration) {
  const inicio = Math.max(0, Number(item?.trim_start_seconds) || 0);
  const fin    = Math.max(0, Number(item?.trim_end_seconds) || 0);
  const real   = Number.isFinite(duration) && duration > 0
    ? duration : Math.max(0, Number(item?.duration_seconds) || 0);

  if (esItemTemporal(item?.id)) {
    return { inicio, corte: fin > 0 && (real === 0 || fin <= real) ? fin : real };
  }
  if (real > 0 && inicio + fin >= real) return { inicio: 0, corte: real };
  return { inicio, corte: real > 0 && fin > 0 ? real - fin : real };
}

const videoOptions = (item) => {
  const { inicio, corte } = recorteDe(item, 0);
  return {
    videoId: item.youtube_id,
    startSeconds: inicio,
    // Sin duración conocida, el corte de una canción del DJ lo hace el reloj
    // del watcher (effectiveEndOf) en cuanto el player informa la duración.
    ...(Number(item.trim_end_seconds) > 0 && corte > 0 ? { endSeconds: corte } : {}),
  };
};

/**
 * Final EFECTIVO de reproducción: el corte del recorte (ver `recorteDe`) o,
 * sin recorte, la duración real del video.
 */
export function effectiveEndOf(item, duration) {
  const real = Number.isFinite(duration) && duration > 0 ? duration : 0;
  if (real === 0 && !esItemTemporal(item?.id)) return 0;
  return recorteDe(item, real).corte;
}

/**
 * Transición entre canciones del DJ (DJ Democracy → Editor → «Transición entre
 * canciones»). La arma PantallaTV con los campos del evento:
 *
 *   activa        → hay GIF de transición. Apagada: corte directo al terminar.
 *   fadeInMs      → el GIF aparece
 *   holdMs        → el GIF se mantiene; el cambio de canción ocurre debajo
 *   fadeOutMs     → el GIF se desvanece y revela el tema nuevo
 *   fundidoAudio  → el tema actual baja a silencio durante el fade in y el
 *                   nuevo sube durante el fade out. Sin él, el audio no se toca.
 *
 * El cruce arranca `fadeInMs + holdMs` antes del final del tema: el GIF termina
 * de aparecer y se mantiene hasta que el tema termina y el nuevo ya suena.
 */
export const TRANSICION_APAGADA = Object.freeze({ activa: false, fadeInMs: 0, holdMs: 0, fadeOutMs: 0, fundidoAudio: false });

export function useContinuousTvPlayers({ current, eventId, token, unlocked, muted = false, volumenGeneral = 100, playing = true, autoAdvance = true, onFuenteTerminada = null, captionsEnabled = false, transicion = TRANSICION_APAGADA, reportar = true, sinTransicion = false }) {
  const [visiblePlayer, setVisiblePlayer] = useState(0);
  // Fase del GIF de transición: 'idle' | 'entering' | 'static' | 'leaving'.
  const [transitionPhase, setTransitionPhase] = useState("idle");
  // Tapa lisa mientras la TV carga sin nada que mostrar (arranque en frío, un
  // video que falló, el evento sin canción). No es una transición: no lleva GIF.
  const [cargando, setCargando] = useState(false);
  // Qué item está realmente en pantalla, no cuál pidió el servidor. Es la señal
  // que necesita quien tape la TV durante un cambio: el GIF se levanta
  // cuando el video del destino ya está puesto, no cuando cambió la fila en la
  // base ni cuando venció un timeout a ciegas.
  const [displayedId, setDisplayedId] = useState(null);
  const [playerError, setPlayerError] = useState(null);
  const [readyCount, setReadyCount] = useState(0);

  const playersRef = useRef([null, null]);
  const readyRef   = useRef([false, false]);
  // Qué item tiene cargado CADA player. Comparar índices no alcanza: hace falta
  // saber qué canción devolvió el evento para poder descartar los atrasados.
  const slotsRef   = useRef([emptySlot(), emptySlot()]);
  const activeIndexRef   = useRef(0);
  const displayedItemRef = useRef(null);
  const latestCurrentRef = useRef(current);
  const phaseRef      = useRef("IDLE");
  const transitionRef = useRef(null);
  // Idempotencia: para un item dado sólo se permite UN avance.
  const advancedRef   = useRef(new Set());
  const unplayableRef = useRef(new Set());
  const skipStreakRef = useRef(0);
  const watchTicksRef = useRef({ itemId: null, hits: 0 });
  const controllerRef = useRef(null);
  const timersRef     = useRef(new Set());
  // Rampa de volumen viva por player: durante el crossfade hay dos a la vez.
  const fadesRef      = useRef([null, null]);
  // Ultimo fallo del RPC de avance por item: evita reintentar 2 veces por segundo.
  const advanceFailRef = useRef(new Map());
  const captionsEnabledRef = useRef(captionsEnabled);
  // La Telepronter usa este mismo motor como espejo: no informa progreso, o
  // pisaría `tv_connected_at` y el Admin vería la TV conectada sin estarlo.
  const reportarRef = useRef(reportar);
  reportarRef.current = reportar;

  latestCurrentRef.current = current;
  // Con `autoAdvance` en false lo que suena NO es la canción del evento —hoy,
  // la performance temporal de Follow the Leader— así que la TV no puede pedirle
  // al servidor que avance: ese item no es `current_item_id` y el avance
  // archivaría la canción del DJ que quedó congelada detrás.
  const autoAdvanceRef = useRef(autoAdvance);
  autoAdvanceRef.current = autoAdvance;
  // Se llama cuando termina un video SIN auto-avance (juego de Escenario).
  const onFuenteTerminadaRef = useRef(onFuenteTerminada);
  onFuenteTerminadaRef.current = onFuenteTerminada;
  const terminadosRef = useRef(new Set());   // items sin auto-avance ya avisados
  captionsEnabledRef.current = captionsEnabled;
  const transicionRef = useRef(transicion);
  transicionRef.current = transicion;
  // Con un juego en pantalla (o recién salido) todo cambio de canción es un
  // CORTE SECO: sin GIF ni fundido. Lo decide PantallaTV; los cambios entre
  // canciones del DJ, con la TV mostrando al DJ, usan la transición configurada.
  const sinTransicionRef = useRef(sinTransicion);
  sinTransicionRef.current = sinTransicion;
  /** ¿Este cambio va sin GIF ni fundido? */
  const esCorteSeco = () => sinTransicionRef.current || !transicionRef.current.activa;
  // Ventana real del cruce en curso, ya acotada al largo del tema (ver `ventanaDeCruce`).
  const crossfadeMsRef = useRef(0);

  useEffect(() => {
    for (const player of playersRef.current) {
      if (!player) continue;
      try {
        if (muted) player.mute();
        else player.unMute();
      } catch { /* el player todavía puede estar inicializando */ }
    }
  }, [muted, readyCount]);

  // Volumen general del DJ (0-100, lo maneja Producción): escala el volumen
  // propio de cada canción. Va por ref porque las rampas y las cargas lo leen
  // en el momento, no en el render. Como el de cada canción, sólo baja: el
  // player de YouTube no amplifica más allá de 100.
  const volumenGeneralRef = useRef(volumenGeneral);
  volumenGeneralRef.current = volumenGeneral;
  /** Volumen real de un item: el suyo (0-100) por el general. */
  const volumenDe = (item) => {
    const general = Math.min(100, Math.max(0, Number(volumenGeneralRef.current) || 0));
    return Math.round(((item?.youtube_volume ?? 100) * general) / 100);
  };

  // Mover el general se aplica ya al player que suena. Con una rampa en curso
  // (fundido entre canciones) se la deja terminar: el cambio de canción
  // siguiente ya sale con el valor nuevo.
  useEffect(() => {
    const index  = activeIndexRef.current;
    const player = playersRef.current[index];
    if (!player || !readyRef.current[index] || fadesRef.current[index] || transitionRef.current) return;
    try { player.setVolume(volumenDe(displayedItemRef.current)); } catch { /* player inicializando */ }
  }, [volumenGeneral, readyCount]);

  const applyCaptions = useCallback((player) => {
    if (!player) return;
    try {
      if (captionsEnabledRef.current) player.loadModule?.("captions");
      else {
        player.setOption?.("captions", "track", {});
        player.unloadModule?.("captions");
      }
    } catch { /* la API no expone el módulo hasta que el video empieza */ }
  }, []);

  useEffect(() => {
    playersRef.current.forEach(applyCaptions);
  }, [captionsEnabled, readyCount, applyCaptions]);

  // Orden remota de la cabina. No cambia de tema ni toca la máquina de
  // transiciones: actúa únicamente sobre el player que está al aire.
  //
  // Sólo se toca al player si su estado REAL lo pide. `playVideo()` sobre un
  // player en ENDED no lo "sigue reproduciendo": lo rebobina y lo relanza. Como
  // este efecto también corre cuando cambia `current.id`, un final natural
  // terminaba relanzando el tema recién terminado — el saliente volvía a sonar
  // desde el segundo cero por debajo del entrante durante todo el cruce, con la
  // transición tapando la imagen. Ese era el doble audio de la transición.
  useEffect(() => {
    const player = playersRef.current[activeIndexRef.current];
    if (!player || !current) return;
    const state = safeState(player);
    try {
      if (playing) {
        if (state === YT_STATE.PAUSED || state === YT_STATE.CUED || state === YT_STATE.UNSTARTED) {
          player.playVideo();
        }
      } else if (state === YT_STATE.PLAYING || state === YT_STATE.BUFFERING) {
        player.pauseVideo();
      }
    } catch { /* el iframe todavía puede estar inicializando */ }
  }, [playing, current?.id, readyCount]);

  const later = useCallback((fn, delay) => {
    const timer = setTimeout(() => { timersRef.current.delete(timer); fn(); }, delay);
    timersRef.current.add(timer);
    return timer;
  }, []);

  useEffect(() => {
    if (!unlocked || !eventId) return;
    let cancelled = false;
    const effectTimers = timersRef.current;
    const effectFails  = advanceFailRef.current;

    // ── Diagnóstico ─────────────────────────────────────────────────────────
    const snapshot = (reason, itemId, playerIndex) => {
      const player = playersRef.current[playerIndex] ?? null;
      const item   = slotsRef.current[playerIndex]?.item ?? displayedItemRef.current;
      const duration = safeDuration(player);
      const time     = safeTime(player);
      const effectiveEnd = effectiveEndOf(item, duration);
      return {
        reason,
        itemId,
        currentItemId:   latestCurrentRef.current?.id ?? null,
        displayedItemId: displayedItemRef.current?.id ?? null,
        playerIndex,
        activePlayerIndex: activeIndexRef.current,
        playerItemId: slotsRef.current[playerIndex]?.itemId ?? null,
        playerState:  safeState(player),
        currentTime:  Number(time.toFixed(2)),
        duration:     Number(duration.toFixed(2)),
        effectiveEnd: Number(effectiveEnd.toFixed(2)),
        remaining:    Number((effectiveEnd - time).toFixed(2)),
        phase: phaseRef.current,
        transitionActive: Boolean(transitionRef.current),
        timestamp: new Date().toISOString(),
      };
    };

    const logAdvance = (reason, itemId, playerIndex, extra = {}) => {
      if (!DEV) return;
      console.info("[TV ADVANCE]", { ...snapshot(reason, itemId, playerIndex), ...extra });
    };

    const logBlocked = (reason, itemId, playerIndex, blockedBy, extra = {}) => {
      if (!DEV) return;
      console.info("[TV ADVANCE BLOCKED]", { ...snapshot(reason, itemId, playerIndex), blockedBy, ...extra });
    };

    const setPhase = (next) => {
      if (!PHASES.includes(next) || phaseRef.current === next) return;
      debug(`phase ${phaseRef.current} → ${next}`);
      phaseRef.current = next;
    };

    // ── Utilidades de players ───────────────────────────────────────────────
    const clearSlotTimeout = (index) => {
      const slot = slotsRef.current[index];
      if (!slot?.timeout) return;
      clearTimeout(slot.timeout);
      timersRef.current.delete(slot.timeout);
      slot.timeout = null;
    };

    const cancelFade = (index) => {
      const running = fadesRef.current[index];
      if (!running) return;
      clearInterval(running);
      timersRef.current.delete(running);
      fadesRef.current[index] = null;
    };

    /**
     * Rampa de volumen por player. Un paso cada FADE_STEP_MS (≈20 muestras por
     * segundo) para que se sienta progresiva: con 5 pasos fijos, un fade largo
     * sonaba escalonado.
     *
     * Se guarda por índice y se cancela la anterior: durante el crossfade hay
     * dos rampas vivas a la vez y no pueden pisarse entre sí.
     */
    const fadeVolume = (index, player, from, to, duration, done) => {
      cancelFade(index);
      if (!player) { done?.(); return; }
      const steps = Math.max(1, Math.round(duration / FADE_STEP_MS));
      let step = 0;
      try { player.setVolume(from); } catch { /* player todavía no listo */ }
      const interval = setInterval(() => {
        step += 1;
        try { player.setVolume(Math.round(from + ((to - from) * step) / steps)); } catch { /* noop */ }
        if (step >= steps) {
          cancelFade(index);
          done?.();
        }
      }, FADE_STEP_MS);
      fadesRef.current[index] = interval;
      timersRef.current.add(interval);
    };

    /**
     * ¿Este player es el que tiene que sonar la canción CURRENT?
     * Durante una transición el dueño es el player destino; fuera de ella, el
     * player activo. Sólo el dueño puede terminar la canción actual.
     */
    const ownsCurrent = (index, itemId) => {
      const currentId = latestCurrentRef.current?.id ?? null;
      if (!itemId || !currentId || itemId !== currentId) return false;
      const transition = transitionRef.current;
      if (transition && transition.targetId === itemId) return index === transition.targetIndex;
      return index === activeIndexRef.current && displayedItemRef.current?.id === itemId;
    };

    // ── ÚNICA puerta de avance ──────────────────────────────────────────────
    const requestAdvance = async (reason, itemId, playerIndex, extra = {}) => {
      if (!autoAdvanceRef.current)         { logBlocked(reason, itemId, playerIndex, "auto-advance-disabled", extra); return null; }
      if (!ADVANCE_REASONS.has(reason))    { logBlocked(reason, itemId, playerIndex, "reason-not-allowed", extra); return null; }
      if (!itemId)                         { logBlocked(reason, itemId, playerIndex, "no-item-id", extra); return null; }
      if (advancedRef.current.has(itemId)) { logBlocked(reason, itemId, playerIndex, "already-advanced", extra); return null; }
      if (itemId !== latestCurrentRef.current?.id) { logBlocked(reason, itemId, playerIndex, "not-current-item", extra); return null; }
      if (!ownsCurrent(playerIndex, itemId))       { logBlocked(reason, itemId, playerIndex, "player-does-not-own-current", extra); return null; }

      // Un intento que falló recién no se repite a la velocidad del reloj (cada
      // 400 ms): se espera el cooldown y lo reintenta el tick siguiente, o ENDED.
      const lastFail = advanceFailRef.current.get(itemId) ?? 0;
      if (Date.now() - lastFail < ADVANCE_RETRY_MS) {
        logBlocked(reason, itemId, playerIndex, "advance-retry-cooldown", extra); return null;
      }

      advancedRef.current.add(itemId);
      logAdvance(reason, itemId, playerIndex, extra);
      try {
        await tvSongEnded(eventId, token, itemId, SERVER_REASON[reason] || "advance");
      } catch (error) {
        // El guard server-side rechaza los avances viejos: no es un fallo nuestro.
        //
        // Pero la marca de idempotencia se pone ANTES del await, y si no se
        // revierte el item queda quemado: ni el reloj ni ENDED pueden volver a
        // pedir el avance, y la canción se muere ahí, muda y sin transición. Se
        // revierte y se anota el fallo para no reintentar en bucle.
        advancedRef.current.delete(itemId);
        advanceFailRef.current.set(itemId, Date.now());
        console.error("[TV] el servidor rechazó el avance", { itemId, reason, message: error.message });
        return null;
      }
      advanceFailRef.current.delete(itemId);
      return itemId;
    };

    // ── Transiciones ────────────────────────────────────────────────────────
    /**
     * Ventana real del cruce, en ms: lo que tarda el GIF en aparecer y
     * mantenerse (`fadeInMs + holdMs`). El cruce arranca esa ventana antes del
     * final del tema, así el cambio de canción ocurre con el GIF tapando.
     *
     * La ventana es un TECHO, no un valor fijo. Si el tema dura menos que eso,
     * el cruce arrancaría apenas empieza a sonar y la TV pasaría de canción sola
     * a los pocos segundos de abrirla — el bug que ya tuvimos. Con
     * `effectiveEnd` conocido se limita al 40% del tema; sin él (final natural,
     * avance del servidor) se usa la configuración tal cual.
     */
    const ventanaDeCruce = (effectiveEnd) => {
      const { fadeInMs, holdMs } = transicionRef.current;
      const techo = Math.max(0, fadeInMs + holdMs);
      if (!techo || !(effectiveEnd > 0)) return techo;
      return Math.max(1000, Math.min(techo, effectiveEnd * 400));
    };

    /**
     * El GIF aparece (fade in) y queda puesto hasta el cambio. Con fundido de
     * audio, el tema actual baja a silencio durante el fade in; sin él, sigue
     * sonando entero hasta el cambio (el audio nunca se corta). El saliente NO
     * se pausa acá: lo pausa `finishSwap`, cuando ya hay con qué reemplazarlo.
     */
    const runOutro = (sourceItem) => {
      const { fadeInMs, fundidoAudio } = transicionRef.current;
      setTransitionPhase("entering");
      later(() => setTransitionPhase("static"), fadeInMs);
      if (!fundidoAudio) return;
      const index = activeIndexRef.current;
      const volume = volumenDe(sourceItem);
      debug(`Fundido de audio — player ${index === 0 ? "A" : "B"} ${volume} → 0 en ${fadeInMs}ms`);
      fadeVolume(index, playersRef.current[index], volume, 0, Math.max(1, fadeInMs));
    };

    /**
     * La transición no prosperó (el servidor rechazó el avance). Se devuelve el
     * saliente a su volumen y se lo asegura sonando: sin esto quedaba pausado y
     * mudo con el GIF ya apagado, que es una pantalla congelada en silencio.
     */
    const undoOutro = (sourceItem) => {
      const index  = activeIndexRef.current;
      const player = playersRef.current[index];
      const volume = volumenDe(sourceItem);
      cancelFade(index);
      try {
        player?.setVolume(volume);
        if (safeState(player) !== YT_STATE.PLAYING) player?.playVideo();
      } catch { /* noop */ }
      setTransitionPhase("idle");
      debug(`Transición abortada — player ${index === 0 ? "A" : "B"} vuelve a ${volume}`);
    };

    /**
     * Fin de la canción actual pedido POR LA TV (final natural o anticipado).
     * Idempotente: para un item sólo puede correr una vez.
     */
    const startTransition = async (itemId, reason, extra = {}) => {
      if (transitionRef.current)           { logBlocked(reason, itemId, activeIndexRef.current, "transition-already-active", extra); return; }
      if (advancedRef.current.has(itemId)) { logBlocked(reason, itemId, activeIndexRef.current, "already-advanced", extra); return; }
      if (itemId !== displayedItemRef.current?.id) { logBlocked(reason, itemId, activeIndexRef.current, "not-displayed-item", extra); return; }

      const sourceItem = displayedItemRef.current;
      // Sin transición configurada, o con un juego en pantalla (el DJ suena
      // mudo debajo): corte seco, sin GIF ni fundido.
      const corteSeco = esCorteSeco();
      const transition = {
        sourceId: itemId, targetId: null, targetIndex: null, startedAt: Date.now(), reason, corteSeco,
      };
      transitionRef.current = transition;
      setPhase("TRANSITIONING");
      // La ventana se fija ACÁ y no se vuelve a leer: si el DJ cambia los
      // tiempos en mitad de un cruce, este cruce termina con los que empezó.
      crossfadeMsRef.current = corteSeco ? 0 : ventanaDeCruce(extra.effectiveEnd);
      if (corteSeco) debug("Corte seco — sin GIF ni fundido", itemId);
      else runOutro(sourceItem);

      const ok = await requestAdvance(reason, itemId, activeIndexRef.current, extra);
      if (!ok && transitionRef.current === transition && !transition.targetId) {
        // No se pudo avanzar: se deshace la transición y sigue mandando el realtime.
        transitionRef.current = null;
        undoOutro(sourceItem);
        setPhase(displayedItemRef.current ? "PLAYING" : "WAITING_NEXT");
      }
    };

    /**
     * El servidor ya cambió de canción (skip del DJ o kick). Sólo acompañamos:
     * con transición, el GIF aparece y el cambio ocurre al terminar su fade in
     * + hold.
     *
     * `corteSeco`: entrar o salir del video de un juego de escenario, un juego
     * en pantalla o la transición apagada. Se pausa el saliente en el acto, sin
     * GIF ni fundido, y el entrante aparece apenas carga.
     */
    const beginExternalTransition = (sourceItemId, corteSeco = false) => {
      transitionRef.current = {
        sourceId: sourceItemId, targetId: null, targetIndex: null,
        startedAt: Date.now(), reason: REASON.EXTERNAL, corteSeco,
      };
      setPhase("TRANSITIONING");
      crossfadeMsRef.current = corteSeco ? 0 : ventanaDeCruce(0);
      logAdvance(REASON.EXTERNAL, sourceItemId, activeIndexRef.current, {
        source: "servidor (manual-admin | kick-threshold)", corteSeco,
      });
      if (corteSeco) {
        // Callar YA al saliente: sin fade y sin GIF que lo tape.
        const index = activeIndexRef.current;
        cancelFade(index);
        try { playersRef.current[index]?.pauseVideo(); } catch { /* noop */ }
        debug("Corte seco — sin GIF ni fundido", sourceItemId);
        return;
      }
      runOutro(displayedItemRef.current);
    };

    /**
     * El entrante ya suena (mudo, en el player de atrás). Se espera a que el GIF
     * termine su fade in + hold y ahí se hace el cambio: se muestra el entrante,
     * se pausa el saliente y el GIF se desvanece (fade out). Con fundido de
     * audio el tema nuevo sube durante ese fade out; sin él, entra entero.
     */
    const finishSwap = (index) => {
      const transition = transitionRef.current;
      const slot = slotsRef.current[index];
      if (!transition || transition.targetIndex !== index) return;
      if (!slot.itemId || transition.targetId !== slot.itemId) return;

      const item      = slot.item;
      const elapsed   = Date.now() - transition.startedAt;
      const remaining = Math.max(0, crossfadeMsRef.current - elapsed);
      const volume    = volumenDe(item);

      later(() => {
        if (transitionRef.current !== transition) return;
        const previousIndex = activeIndexRef.current;
        activeIndexRef.current   = index;
        displayedItemRef.current = item;
        setDisplayedId(item.id);
        slotsRef.current[index].role     = "current";
        slotsRef.current[1 - index].role = "idle";
        setVisiblePlayer(index);
        // Recién ahora se calla el saliente: hasta acá sonó (o bajó con el
        // fundido de audio), así el audio no se corta antes del cambio.
        cancelFade(previousIndex);
        try { playersRef.current[previousIndex]?.pauseVideo(); } catch { /* noop */ }

        const { fadeOutMs, fundidoAudio } = transicionRef.current;
        cancelFade(index);
        if (!transition.corteSeco && fundidoAudio) {
          debug(`Fundido de audio — player ${index === 0 ? "A" : "B"} 0 → ${volume} en ${fadeOutMs}ms`);
          fadeVolume(index, playersRef.current[index], 0, volume, Math.max(1, fadeOutMs));
        } else {
          try { playersRef.current[index]?.setVolume(volume); } catch { /* noop */ }
        }
        // En un corte seco el GIF nunca entró: dispararle la salida lo haría
        // aparecer justo en el cambio que se quería sin transición.
        if (!transition.corteSeco) {
          setTransitionPhase("leaving");
          later(() => setTransitionPhase("idle"), fadeOutMs);
        }
        setCargando(false);
        transitionRef.current = null;
        skipStreakRef.current = 0;
        watchTicksRef.current = { itemId: null, hits: 0 };
        setPlayerError(null);
        setPhase("PLAYING");
        debug(`Switching ${index === 0 ? "B → A" : "A → B"}`, item.id);
      }, remaining);
    };

    // ── Carga de video ──────────────────────────────────────────────────────
    /**
     * Venció el timeout de carga. Un timeout técnico NO es "la canción terminó":
     * primero se comprueba si el player en realidad ya tiene el video.
     */
    const onLoadTimeout = (index, itemId) => {
      const slot   = slotsRef.current[index];
      const player = playersRef.current[index];
      if (!slot || slot.itemId !== itemId) return;   // el player ya está en otra cosa
      slot.timeout = null;

      const state    = safeState(player);
      const duration = safeDuration(player);

      if (state === YT_STATE.PLAYING || state === YT_STATE.BUFFERING) {
        slot.started = true;               // está sonando: acá no pasó nada
        return;
      }
      if (duration > 0 && !slot.retried) {
        // El video cargó pero no arrancó solo (autoplay). Se lo empuja una vez.
        slot.retried = true;
        try { player.playVideo(); } catch { /* noop */ }
        slot.timeout = later(() => onLoadTimeout(index, itemId), LOAD_TIMEOUT_MS);
        return;
      }
      onSlotFailure(index, itemId, "load-timeout");
    };

    /**
     * Un player no pudo reproducir su item. Punto único donde se decide si eso
     * afecta o no a la canción actual.
     */
    const onSlotFailure = (index, itemId, kind) => {
      const slot = slotsRef.current[index];
      if (!slot || slot.itemId !== itemId) return;    // evento de un item viejo
      clearSlotTimeout(index);
      unplayableRef.current.add(itemId);
      console.error("[TV] video no reproducible", { itemId, playerIndex: index, kind });

      if (!ownsCurrent(index, itemId)) {
        // STANDBY_FAILED: el player que no está sonando no puede terminar nada.
        // Se marca sólo ese candidato como no reproducible y la actual sigue.
        logBlocked(kind === "load-timeout" ? REASON.STANDBY_TIMEOUT : REASON.STANDBY_FAILED,
                   itemId, index, "not-the-current-player", { kind });
        slot.itemId = null; slot.item = null; slot.role = "idle"; slot.started = false;
        return;
      }

      skipStreakRef.current += 1;
      if (skipStreakRef.current > MAX_SKIPS_IN_A_ROW) {
        setPhase("ERROR");
        setCargando(true);
        setPlayerError({ code: kind, message: "No se encontraron videos reproducibles después de varios intentos." });
        logBlocked(REASON.CURRENT_LOAD, itemId, index, "max-skips-reached", { kind });
        return;
      }

      setCargando(true);
      const reason = kind === "load-timeout"   ? REASON.CURRENT_TIMEOUT
                   : kind === "playback-error" ? REASON.CURRENT_PLAY
                   : REASON.CURRENT_LOAD;
      requestAdvance(reason, itemId, index, { kind });
    };

    const loadIntoSlot = (index, item, asCurrent) => {
      const player = playersRef.current[index];
      const slot   = slotsRef.current[index];
      if (!player || !readyRef.current[index]) return false;

      clearSlotTimeout(index);
      slot.itemId  = item.id;
      slot.item    = item;
      slot.role    = asCurrent ? "current" : "standby";
      slot.started = false;
      slot.retried = false;

      if (!item.youtube_id) { onSlotFailure(index, item.id, "missing-video-id"); return false; }
      try {
        player.setVolume(asCurrent ? volumenDe(item) : 0);
        player.loadVideoById(videoOptions(item));
      } catch (error) {
        console.error("[TV] fallo al cargar el video", error);
        onSlotFailure(index, item.id, "load-exception");
        return false;
      }
      debug(`Loading Player ${index === 0 ? "A" : "B"} (${slot.role})`, item.id, item.youtube_id);
      slot.timeout = later(() => onLoadTimeout(index, item.id), LOAD_TIMEOUT_MS);
      return true;
    };

    // ── Eventos de YouTube ──────────────────────────────────────────────────
    const onPlayerPlaying = (index) => {
      const slot = slotsRef.current[index];
      if (!slot.itemId) return;                       // player vacío: no significa nada
      clearSlotTimeout(index);
      slot.started = true;
      unplayableRef.current.delete(slot.itemId);

      const transition = transitionRef.current;
      if (transition && transition.targetIndex === index && transition.targetId === slot.itemId) {
        finishSwap(index);
        return;
      }
      if (index === activeIndexRef.current && slot.itemId === displayedItemRef.current?.id) {
        // Arranque en frío de la canción actual.
        skipStreakRef.current = 0;
        setPlayerError(null);
        setPhase("PLAYING");
        setCargando(false);
      }
    };

    /**
     * Final de un video SIN auto-avance (juego de Escenario): se pausa y se
     * avisa una sola vez por item. Lo llaman ENDED y el reloj (recorte de fin).
     */
    const terminarSinCruce = (index, itemId) => {
      if (!itemId || terminadosRef.current.has(itemId)) return;
      terminadosRef.current.add(itemId);
      try { playersRef.current[index]?.pauseVideo(); } catch { /* noop */ }
      debug("Fin de video de escenario — corte directo", itemId);
      onFuenteTerminadaRef.current?.(itemId);
    };

    /**
     * ENDED sólo vale si viene del player ACTIVO **y** el video que terminó es
     * realmente `current_item_id`. Comparar el índice no alcanza.
     */
    const onPlayerEnded = (index) => {
      const slot   = slotsRef.current[index];
      const itemId = slot.itemId;
      if (index !== activeIndexRef.current) {
        logBlocked(REASON.INACTIVE_PLAYER, itemId, index, "not-the-active-player"); return;
      }
      if (!itemId || itemId !== displayedItemRef.current?.id) {
        logBlocked(REASON.STALE_ENDED, itemId, index, "player-item-is-not-displayed"); return;
      }
      if (itemId !== latestCurrentRef.current?.id) {
        logBlocked(REASON.STALE_ENDED, itemId, index, "player-item-is-not-current"); return;
      }
      // Sin auto-avance (video de un juego de Escenario) el final no es un cruce
      // de canciones: nada de transición ni de pedir avance —que lo rechazaría y
      // relanzaría el mismo video—. Se avisa y la pantalla corta directo.
      if (!autoAdvanceRef.current) { terminarSinCruce(index, itemId); return; }
      startTransition(itemId, REASON.NATURAL_ENDED);
    };

    const onPlayerError = (index, code) => {
      const slot = slotsRef.current[index];
      // Un player sin video cargado (el standby recién inicializado) no puede
      // marcar como terminada la canción que está sonando en el otro.
      if (!slot.itemId) {
        logBlocked(REASON.STANDBY_FAILED, null, index, "empty-player", { code }); return;
      }
      onSlotFailure(index, slot.itemId, slot.started ? "playback-error" : `youtube-error-${code}`);
    };

    // ── Reacción al current_item_id de la base ──────────────────────────────
    /**
     * Un item que pasa a ser el actual empieza una ronda NUEVA, aunque ya haya
     * sonado antes en la noche. La marca de idempotencia es por ronda, no por
     * item para siempre: sin este borrado, cuando la playlist daba la vuelta y
     * repetía un tema, `requestAdvance` lo bloqueaba con `already-advanced` y
     * la TV se quedaba clavada en ese video hasta que alguien la reiniciaba.
     */
    const abrirRonda = (item) => {
      advancedRef.current.delete(item.id);
      unplayableRef.current.delete(item.id);
      advanceFailRef.current.delete(item.id);
    };

    const startCurrent = (item) => {
      const index = activeIndexRef.current;
      abrirRonda(item);
      displayedItemRef.current = item;
      setDisplayedId(item.id);
      watchTicksRef.current = { itemId: null, hits: 0 };
      setVisiblePlayer(index);
      // Arranque en frío: tapa lisa hasta que suene; una transición que hubiera
      // quedado a medias (p. ej. la TV se quedó sin tema en pleno cruce) se suelta.
      setTransitionPhase("idle");
      setCargando(true);
      setPhase("LOADING_CURRENT");
      debug("Playing initial item", item.id, item.youtube_id);
      loadIntoSlot(index, item, true);
    };

    const prepareNext = (item) => {
      const index = 1 - activeIndexRef.current;
      const transition = transitionRef.current;
      if (transition) { transition.targetId = item.id; transition.targetIndex = index; }
      if (unplayableRef.current.has(item.id)) debug("reintentando un item ya marcado como no reproducible", item.id);
      setPhase("PREPARING_NEXT");
      loadIntoSlot(index, item, false);
    };

    /**
     * Un cambio REAL de `pantalla_events.current_item_id`. Un refresh de datos,
     * un voto, una reacción o un rerender llegan acá con el mismo id y no hacen
     * absolutamente nada.
     */
    const handleCurrent = (item) => {
      if (!readyRef.current.every(Boolean)) return;

      if (!item) {
        // Se pausan LOS DOS. Si el evento termina o se resetea en mitad de un
        // cruce, el entrante ya está sonando en el player standby: pausando
        // sólo el activo, la pantalla quedaba "sin canción" y con música igual.
        playersRef.current.forEach((player, index) => {
          cancelFade(index);
          clearSlotTimeout(index);
          try { player?.pauseVideo(); } catch { /* noop */ }
        });
        displayedItemRef.current = null;
        setDisplayedId(null);
        transitionRef.current = null;
        setTransitionPhase("idle");
        setCargando(true);
        setPhase("WAITING_NEXT");
        return;
      }

      const displayed = displayedItemRef.current;
      if (!displayed) { startCurrent(item); return; }
      if (item.id === displayed.id) return;   // mismo tema: no es una orden de avanzar

      // El servidor cambió de canción: la anterior ya no puede pedir nada más.
      advancedRef.current.add(displayed.id);
      abrirRonda(item);
      // Entrar o salir del video de un juego de escenario es un corte directo,
      // igual que cualquier cambio con un juego en pantalla (p. ej. el avance
      // del DJ al cerrar FTL / PT). Entre dos canciones del DJ, con la TV
      // mostrando al DJ, se conserva la transición de siempre.
      const corteSeco = esItemTemporal(displayed.id) || esItemTemporal(item.id) || esCorteSeco();
      if (!transitionRef.current) beginExternalTransition(displayed.id, corteSeco);
      prepareNext(item);
    };

    // ── Arranque de los dos players ─────────────────────────────────────────
    loadYouTubeApi().then((YT) => {
      if (cancelled) return;
      TV_PLAYER_IDS.forEach((id, index) => {
        playersRef.current[index] = new YT.Player(id, {
          width: "100%", height: "100%",
          playerVars: { autoplay: 1, controls: 0, modestbranding: 1, rel: 0, iv_load_policy: 3,
            cc_load_policy: captionsEnabledRef.current ? 1 : 0,
            fs: 0, disablekb: 1, playsinline: 1 },
          events: {
            onReady: () => {
              readyRef.current[index] = true;
              setReadyCount(readyRef.current.filter(Boolean).length);
              debug(`Player ${index === 0 ? "A" : "B"} ready`);
              if (readyRef.current.every(Boolean)) handleCurrent(latestCurrentRef.current);
            },
            onStateChange: (event) => {
              // PAUSED / CUED / BUFFERING / UNSTARTED nunca avanzan nada.
              if (event.data === YT.PlayerState.PLAYING) {
                applyCaptions(event.target);
                onPlayerPlaying(index);
              }
              else if (event.data === YT.PlayerState.ENDED) onPlayerEnded(index);
            },
            onError: (event) => onPlayerError(index, event.data),
          },
        });
      });
    }).catch((error) => setPlayerError({ code: "api", message: error.message }));

    // ── Reloj del crossfade ─────────────────────────────────────────────────
    const watcher = setInterval(() => {
      const ticks  = watchTicksRef.current;
      const index  = activeIndexRef.current;
      const item   = displayedItemRef.current;
      const slot   = slotsRef.current[index];
      const player = playersRef.current[index];

      if (phaseRef.current !== "PLAYING" || transitionRef.current || !item || !player) {
        ticks.itemId = null; ticks.hits = 0; return;
      }
      // El reloj sólo vale para el player ACTIVE reproduciendo el current real.
      if (slot.itemId !== item.id || item.id !== latestCurrentRef.current?.id) return;
      if (advancedRef.current.has(item.id)) return;
      if (safeState(player) !== YT_STATE.PLAYING) { ticks.hits = 0; return; }

      const duration = safeDuration(player);
      const time     = safeTime(player);
      if (!(duration > 0) || !(time > 0)) { ticks.hits = 0; return; }

      const effectiveEnd = effectiveEndOf(item, duration);
      if (!(effectiveEnd > time)) { ticks.hits = 0; return; }   // lecturas no confiables

      const remaining = effectiveEnd - time;

      // Video de un juego de Escenario (sin auto-avance): no hay cruce ni
      // transición anticipada. Sólo se detecta el final —incluido un recorte de
      // fin antes del final real del video— y se corta directo.
      if (!autoAdvanceRef.current) {
        if (remaining <= 0.35) terminarSinCruce(index, item.id);
        return;
      }

      // Mismo cálculo que usará el cruce: acotado al largo real del tema, para
      // que un video más corto que la anticipación no dispare el cambio apenas
      // arranca. Sin esto, un short de 20 s con la anticipación en 30 pasaría de
      // tema a los ~800 ms de empezar a sonar.
      if (remaining * 1000 > ventanaDeCruce(effectiveEnd)) { ticks.itemId = item.id; ticks.hits = 0; return; }

      // Dos muestras seguidas antes de creerle: una lectura suelta del player
      // (publicidad, buffering, cambio de video) no puede cortar la canción.
      if (ticks.itemId !== item.id) { ticks.itemId = item.id; ticks.hits = 1; return; }
      ticks.hits += 1;
      if (ticks.hits < CONFIRM_TICKS) return;

      debug(`Remaining ${remaining.toFixed(1)}s — transition start`, item.id);
      startTransition(item.id, REASON.CROSSFADE, { duration, currentTime: time, effectiveEnd, remaining });
    }, WATCH_MS);

    // ── Reporte de progreso (nunca decide nada) ─────────────────────────────
    const reporter = setInterval(() => {
      const index  = activeIndexRef.current;
      const player = playersRef.current[index];
      const item   = displayedItemRef.current;
      if (!reportarRef.current || !player || !item || slotsRef.current[index].itemId !== item.id) return;
      tvReport(eventId, token, safeTime(player), effectiveEndOf(item, safeDuration(player)), item.id).catch(() => {});
    }, REPORT_MS);

    controllerRef.current = { handleCurrent };

    return () => {
      cancelled = true;
      clearInterval(watcher);
      clearInterval(reporter);
      effectTimers.forEach((timer) => { clearTimeout(timer); clearInterval(timer); });
      effectTimers.clear();
      playersRef.current.forEach((player) => { try { player?.destroy(); } catch { /* noop */ } });
      playersRef.current = [null, null];
      readyRef.current   = [false, false];
      slotsRef.current   = [emptySlot(), emptySlot()];
      fadesRef.current   = [null, null];
      effectFails.clear();
      transitionRef.current    = null;
      displayedItemRef.current = null;
      phaseRef.current = "IDLE";
      controllerRef.current = null;
    };
  }, [eventId, later, token, unlocked, applyCaptions]);

  useEffect(() => { controllerRef.current?.handleCurrent(current); }, [current]);

  return { playerIds: TV_PLAYER_IDS, visiblePlayer, transitionPhase, cargando, displayedId, playerError, readyCount };
}
