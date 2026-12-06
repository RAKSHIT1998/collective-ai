'use client';
// The network globe: relays that publish a location glow on a dotted
// Earth, linked to each other, with a pulse when new public activity
// arrives. Everything comes from what relays report about themselves;
// people's locations are never collected or shown.
import createGlobe from 'cobe';
import { useEffect, useRef } from 'react';

export interface GlobeNode { lat: number; lon: number; label: string; size?: number }

export function Globe({ nodes, pulse, light = false }: { nodes: GlobeNode[]; pulse: number; light?: boolean }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const state = useRef({ nodes, pulse, bump: 0 });
  state.current.nodes = nodes;
  useEffect(() => {
    state.current.bump = 1;
  }, [pulse]);

  useEffect(() => {
    const cv = ref.current!;
    const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    let phi = 0.6, raf = 0, width = cv.offsetWidth;
    let drag: { x: number; phi: number } | null = null;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const markers = () => state.current.nodes.map((n) => ({ location: [n.lat, n.lon] as [number, number], size: (n.size ?? 0.06) * (1 + state.current.bump * 0.8) }));
    const arcs = () => {
      const ns = state.current.nodes;
      const out: { from: [number, number]; to: [number, number] }[] = [];
      for (let i = 0; i < ns.length; i++) for (let j = i + 1; j < ns.length; j++) out.push({ from: [ns[i].lat, ns[i].lon], to: [ns[j].lat, ns[j].lon] });
      return out;
    };
    const globe = createGlobe(cv, {
      devicePixelRatio: dpr, width: width * dpr, height: width * dpr, phi, theta: 0.28, dark: light ? 0 : 1, diffuse: light ? 1.6 : 1.25,
      mapSamples: 20000, mapBrightness: light ? 2.2 : 5.5, mapBaseBrightness: light ? 0 : 0.04,
      baseColor: light ? [0.97, 0.97, 1] : [0.16, 0.2, 0.36], markerColor: light ? [0, 0.58, 0.96] : [0.3, 0.95, 1], glowColor: light ? [0.88, 0.86, 1] : [0.42, 0.32, 0.9],
      markers: markers(), arcs: arcs(), arcColor: [1, 0.37, 0.82], arcWidth: 0.6, arcHeight: 0.35, markerElevation: 0.02,
      opacity: 0.92,
    });
    const frame = () => {
      if (!drag && !still) phi += 0.0028;
      state.current.bump = Math.max(0, state.current.bump - 0.02);
      globe.update({ phi, width: width * dpr, height: width * dpr, markers: markers(), arcs: arcs() });
      raf = requestAnimationFrame(frame);
    };
    frame();
    const onResize = () => { width = cv.offsetWidth; };
    const down = (e: PointerEvent) => { drag = { x: e.clientX, phi }; cv.setPointerCapture(e.pointerId); };
    const move = (e: PointerEvent) => { if (drag) phi = drag.phi + (e.clientX - drag.x) / 200; };
    const up = () => { drag = null; };
    window.addEventListener('resize', onResize);
    cv.addEventListener('pointerdown', down);
    cv.addEventListener('pointermove', move);
    cv.addEventListener('pointerup', up);
    requestAnimationFrame(() => { cv.style.opacity = '1'; });
    return () => {
      cancelAnimationFrame(raf);
      globe.destroy();
      window.removeEventListener('resize', onResize);
    };
  }, [light]);

  return (
    <canvas ref={ref} aria-label="Globe showing the relays that publish a location"
      style={{ width: '100%', aspectRatio: '1', cursor: 'grab', opacity: 0, transition: 'opacity 1.2s ease', touchAction: 'pan-y' }} />
  );
}
