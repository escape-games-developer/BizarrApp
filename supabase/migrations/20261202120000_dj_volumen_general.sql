-- Volumen general del DJ: lo mueve Producción desde «DJ en vivo» (celular) y
-- la TV lo recibe por Realtime. Escala el volumen propio de cada canción y el
-- de las tandas; como aquel, sólo baja (YouTube no amplifica más allá de 100).
ALTER TABLE public.pantalla_events
  ADD COLUMN IF NOT EXISTS dj_volumen smallint NOT NULL DEFAULT 100;

ALTER TABLE public.pantalla_events
  DROP CONSTRAINT IF EXISTS pantalla_events_dj_volumen_rango;
ALTER TABLE public.pantalla_events
  ADD CONSTRAINT pantalla_events_dj_volumen_rango CHECK (dj_volumen BETWEEN 0 AND 100);

COMMENT ON COLUMN public.pantalla_events.dj_volumen IS
  'Volumen general del DJ (0-100) que la TV aplica sobre el de cada canción y tanda.';
