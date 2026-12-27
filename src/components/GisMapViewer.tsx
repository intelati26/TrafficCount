import { segmentGeometry } from '../utils/exportUtils';
import { travelled, useTravelVersion } from '../services/traveled';
import { laneUtilization } from '../utils/laneUtilization';
import React, { useState, useMemo, useRef, useEffect } from 'react';
import * as maplibregl from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
// bundle the worker with Vite (the package's own worker URL guess breaks under Vite dev and in the offline Android build)
import maplibreWorkerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url';
maplibregl.setWorkerUrl(maplibreWorkerUrl);
import {
  ZoomIn,
  ZoomOut,
  RotateCcw,
  Layers,
  Activity,
  Compass,
  Route,
  Search,
  ChevronDown,
  ChevronUp,
  Waves,
  Map as MapIcon
} from 'lucide-react';
import { TrafficSegment, ContinuousCountStation, StateConfig } from '../types/traffic';
import { DETAILED_STATE_BOUNDARIES, MAJOR_WATERWAYS } from '../data/geographicBoundaries';

export interface MapViewport { bbox: [number, number, number, number]; zoom: number; historical?: boolean } // [minLng, minLat, maxLng, maxLat]

interface GisMapViewerProps {
  /** Called (debounced) when pan/zoom changes, so the host can load only the visible segments. */
  onViewportChange?: (v: MapViewport) => void;
  stateConfig: StateConfig;
  segments: TrafficSegment[];
  stations: ContinuousCountStation[];
  selectedSegments: TrafficSegment[];
  selectedStation: ContinuousCountStation | null;
  onSelectSegment: (segment: TrafficSegment, isMultiSelect?: boolean) => void;
  onSelectStation: (station: ContinuousCountStation) => void;
  onClearSelection: () => void;
  onOpenStateSelector: () => void;
  onSelectState?: (stateCode: string) => void;
}

type GJ = any; // GeoJSON objects (typed loosely: MapLibre accepts them as plain data)
const EMPTY: GJ = { type: 'FeatureCollection', features: [] };
// a source can be missing while React dev mode remounts the map, so never assume it exists
const setSrc = (map: maplibregl.Map, id: string, data: GJ) => { (map.getSource(id) as maplibregl.GeoJSONSource | undefined)?.setData(data); };
const lineFeature = (coords: number[][], props: Record<string, any> = {}): GJ => ({ type: 'Feature', properties: props, geometry: { type: 'LineString', coordinates: coords } });

const segFeature = (s: TrafficSegment, props: Record<string, any>): GJ => ({ type: 'Feature', properties: props, geometry: segmentGeometry(s) });

export const GisMapViewer: React.FC<GisMapViewerProps> = ({
  stateConfig,
  segments,
  onViewportChange,
  stations,
  selectedSegments,
  selectedStation,
  onSelectSegment,
  onSelectStation,
  onClearSelection,
  onOpenStateSelector,
  onSelectState
}) => {
  // `zoom` is relative to the whole-state view (1 = the state fills the screen, 2 = twice as close...), the same scale the data loader uses
  const [zoom, setZoom] = useState<number>(1);
  const [viewTick, setViewTick] = useState(0); // bumps when the camera settles, so camera-dependent overlays (route shields) refresh

  // Layer toggles & simplified filters
  const [districtFilter, setDistrictFilter] = useState<string>('all');
  const [routeTypeFilter, setRouteTypeFilter] = useState<'all' | 'interstate' | 'us_routes'>('all');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [mapStyle, setMapStyle] = useState<'bandwidth' | 'clean'>('bandwidth');

  // Map Feature Visibility
  const [showStations, setShowStations] = useState<boolean>(true);
  const [showRivers, setShowRivers] = useState<boolean>(true);
  const [showNeighbors, setShowNeighbors] = useState<boolean>(true);
  const [showCities, setShowCities] = useState<boolean>(true);
  const [showShields, setShowShields] = useState<boolean>(true);
  // by default the map draws the current network; older-era segments overlap it, so they are an opt-in layer
  const [showHistorical, setShowHistorical] = useState<boolean>(false);
  // colour segments by traffic volume, or by peak-hour lane utilization (peak vph per lane vs ~2,000 capacity)
  const tv = useTravelVersion();
  const [showTravelled, setShowTravelled] = useState<boolean>(true);
  const [colorMode, setColorMode] = useState<'aadt' | 'util'>('aadt');
  const [multiSelectMode, setMultiSelectMode] = useState<boolean>(false);
  // the legend covers a third of a phone screen: start collapsed on narrow screens
  const [isLegendExpanded, setIsLegendExpanded] = useState<boolean>(() => typeof window === 'undefined' || window.innerWidth >= 768);
  const [isLayerMenuOpen, setIsLayerMenuOpen] = useState<boolean>(false);

  const [hoveredItem, setHoveredItem] = useState<{
    type: 'segment' | 'station' | 'neighbor';
    data: any;
    x: number;
    y: number;
  } | null>(null);

  const containerRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<maplibregl.Map | null>(null);
  const [mapReady, setMapReady] = useState(false);
  const baseZoomRef = useRef(5); // MapLibre zoom at which the state fits the screen (zoom === 1)
  const markersRef = useRef<{ cities: maplibregl.Marker[]; neighbors: maplibregl.Marker[]; shields: maplibregl.Marker[] }>({ cities: [], neighbors: [], shields: [] });

  // Everything the map's event handlers need is read through this ref, so the map is created once and never re-bound
  const live = useRef({ onSelectSegment, onSelectStation, onSelectState, onViewportChange, multiSelectMode, segById: new Map<string, TrafficSegment>(), staById: new Map<string, ContinuousCountStation>(), showHistorical, showShields, neighbors: new Map<string, any>() });
  live.current.onSelectSegment = onSelectSegment; live.current.onSelectStation = onSelectStation; live.current.onSelectState = onSelectState;
  live.current.onViewportChange = onViewportChange; live.current.multiSelectMode = multiSelectMode; live.current.showHistorical = showHistorical; live.current.showShields = showShields;

  // Filter segments for active state
  const stateSegments = useMemo(() => {
    return segments.filter((s) => s.stateCode === stateConfig.code || !s.stateCode);
  }, [segments, stateConfig.code]);

  const filteredSegments = useMemo(() => {
    return stateSegments.filter((seg) => {
      if (districtFilter !== 'all' && seg.districtId !== districtFilter) return false;
      if (routeTypeFilter === 'interstate' && seg.routeType !== 'Interstate') return false;
      if (routeTypeFilter === 'us_routes' && seg.routeType !== 'US Highway') return false;
      if (searchQuery.trim()) {
        const query = searchQuery.trim().toLowerCase();
        const matchesRoute = seg.route.toLowerCase().includes(query);
        const matchesDesc = seg.description.toLowerCase().includes(query);
        const matchesCounty = seg.county.toLowerCase().includes(query);
        if (!matchesRoute && !matchesDesc && !matchesCounty) return false;
      }
      return true;
    });
  }, [stateSegments, districtFilter, routeTypeFilter, searchQuery]);

  // Filter stations for active state
  const filteredStations = useMemo(() => {
    if (!showStations) return [];
    return stations.filter((s) => (s.stateCode === stateConfig.code || !s.stateCode) && (districtFilter === 'all' || s.districtId === districtFilter));
  }, [stations, stateConfig.code, showStations, districtFilter]);

  const selectedIds = useMemo(() => new Set(selectedSegments.map((s) => s.id)), [selectedSegments]);

  // ---- create the map once -------------------------------------------------------------------------------------------------------
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const map = new maplibregl.Map({
      container: el,
      // no basemap tiles and no glyph server: the app works offline, so the map is just our own layers on a dark background
      style: { version: 8, sources: {}, layers: [{ id: 'bg', type: 'background', paint: { 'background-color': '#070b14' } }] },
      center: [0, 0], zoom: 1, minZoom: 2, maxZoom: 17, attributionControl: false, dragRotate: false, pitchWithRotate: false, renderWorldCopies: false,
      fadeDuration: 0,
    });
    map.touchZoomRotate.disableRotation();
    mapRef.current = map;

    map.on('load', () => {
      const src = (id: string, extra: object = {}) => map.addSource(id, { type: 'geojson', data: EMPTY, ...extra } as any);
      src('neighbors'); src('state'); src('rivers'); src('seg', { tolerance: 0.4, buffer: 64 }); src('sel'); src('sta'); src('staSel');
      map.addLayer({ id: 'nb-fill', type: 'fill', source: 'neighbors', paint: { 'fill-color': '#0a0f1d', 'fill-outline-color': '#1e293b' } });
      map.addLayer({ id: 'nb-line', type: 'line', source: 'neighbors', paint: { 'line-color': '#1e293b', 'line-width': 1.2 } });
      map.addLayer({ id: 'state-glow', type: 'line', source: 'state', paint: { 'line-color': '#0284c7', 'line-width': 5, 'line-opacity': 0.2, 'line-blur': 2 } });
      map.addLayer({ id: 'state-fill', type: 'fill', source: 'state', paint: { 'fill-color': '#101a2e' } });
      map.addLayer({ id: 'state-line', type: 'line', source: 'state', paint: { 'line-color': '#38bdf8', 'line-width': 1.6 } });
      map.addLayer({ id: 'rivers', type: 'line', source: 'rivers', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#0284c7', 'line-width': 2.2, 'line-opacity': 0.35 } });
      map.addLayer({ id: 'sel-halo', type: 'line', source: 'sel', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#38bdf8', 'line-opacity': 0.45, 'line-width': 10, 'line-blur': 2 } });
      map.addLayer({ id: 'seg', type: 'line', source: 'seg', layout: { 'line-cap': 'round', 'line-join': 'round', 'line-sort-key': ['get', 'aadt'] }, paint: { 'line-color': '#60a5fa', 'line-width': 2, 'line-opacity': 0.92 } });
      map.addLayer({ id: 'sel-line', type: 'line', source: 'sel', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#38bdf8', 'line-width': 6 } });
      map.addLayer({ id: 'sta-pt', type: 'circle', source: 'sta', paint: { 'circle-radius': 5, 'circle-color': '#10b981', 'circle-stroke-color': '#ffffff', 'circle-stroke-width': 1.2 } });
      map.addLayer({ id: 'sta-sel', type: 'circle', source: 'staSel', paint: { 'circle-radius': 7, 'circle-color': '#38bdf8', 'circle-stroke-color': '#ffffff', 'circle-stroke-width': 1.5 } });

      const pt = (e: maplibregl.MapMouseEvent) => e.point;
      const nearSeg = (p: maplibregl.Point) => map.queryRenderedFeatures([[p.x - 7, p.y - 7], [p.x + 7, p.y + 7]], { layers: ['seg'] });
      const hoverAt = (type: 'segment' | 'station' | 'neighbor', data: any, p: maplibregl.Point) => setHoveredItem({ type, data, x: p.x, y: p.y });

      map.on('click', (e) => {
        const p = pt(e);
        const sta = map.queryRenderedFeatures([[p.x - 8, p.y - 8], [p.x + 8, p.y + 8]], { layers: ['sta-pt'] })[0];
        if (sta) { const s = live.current.staById.get(String(sta.properties?.id)); if (s) { live.current.onSelectStation(s); return; } }
        const f = nearSeg(p)[0];
        if (f) {
          const seg = live.current.segById.get(String(f.properties?.id));
          if (seg) { live.current.onSelectSegment(seg, e.originalEvent.shiftKey || live.current.multiSelectMode); return; }
        }
        const nb = map.queryRenderedFeatures(p, { layers: ['nb-fill'] })[0];
        if (nb && live.current.onSelectState) live.current.onSelectState(String(nb.properties?.code));
      });

      map.on('mousemove', (e) => {
        const p = pt(e);
        const sta = map.queryRenderedFeatures([[p.x - 8, p.y - 8], [p.x + 8, p.y + 8]], { layers: ['sta-pt'] })[0];
        if (sta) { const s = live.current.staById.get(String(sta.properties?.id)); if (s) { map.getCanvas().style.cursor = 'pointer'; hoverAt('station', s, p); return; } }
        const f = nearSeg(p)[0];
        const seg = f && live.current.segById.get(String(f.properties?.id));
        if (seg) { map.getCanvas().style.cursor = 'pointer'; hoverAt('segment', seg, p); return; }
        const nb = map.queryRenderedFeatures(p, { layers: ['nb-fill'] })[0];
        if (nb) { map.getCanvas().style.cursor = 'pointer'; hoverAt('neighbor', live.current.neighbors.get(String(nb.properties?.code)) ?? { code: nb.properties?.code, name: nb.properties?.name }, p); return; }
        map.getCanvas().style.cursor = '';
        setHoveredItem(null);
      });
      map.on('mouseout', () => setHoveredItem(null));
      map.on('dragstart', () => setHoveredItem(null));

      // report the visible window once movement settles (the host re-queries by bbox + zoom)
      let t: ReturnType<typeof setTimeout> | null = null;
      const report = () => {
        if (t) clearTimeout(t);
        t = setTimeout(() => {
          const b = map.getBounds();
          const z = Math.pow(2, map.getZoom() - baseZoomRef.current);
          setZoom(z); setViewTick((n) => n + 1);
          const w = b.getEast() - b.getWest(), h = b.getNorth() - b.getSouth();
          live.current.onViewportChange?.({ bbox: [b.getWest() - w * 0.1, b.getSouth() - h * 0.1, b.getEast() + w * 0.1, b.getNorth() + h * 0.1], zoom: z, historical: live.current.showHistorical });
        }, 250);
      };
      map.on('moveend', report);
      (map as any)._report = report;
      setMapReady(true);
    });

    const ro = new ResizeObserver(() => map.resize());
    ro.observe(el);
    return () => {
      ro.disconnect();
      Object.values(markersRef.current).forEach((l) => l.forEach((m) => m.remove()));
      map.remove(); mapRef.current = null; setMapReady(false);
    };
  }, []);

  const fitState = (animate: boolean) => {
    const map = mapRef.current;
    const el = containerRef.current;
    if (!map || !el) return;
    const { minLng, maxLng, minLat, maxLat } = stateConfig.bounds;
    const pad = Math.min(48, el.clientWidth / 8, el.clientHeight / 8);
    map.fitBounds([[minLng, minLat], [maxLng, maxLat]], { padding: pad, animate, duration: 500, maxZoom: 12 });
    // remember the fitted zoom as "zoom 1" for the data loader's thresholds
    const cam = map.cameraForBounds([[minLng, minLat], [maxLng, maxLat]], { padding: pad, maxZoom: 12 });
    if (cam?.zoom != null) baseZoomRef.current = cam.zoom;
  };

  // state change: base layers + camera
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady) return;
    const border = DETAILED_STATE_BOUNDARIES[stateConfig.code]?.polygon || stateConfig.borderPoints;
    const ring = (pts: number[][]) => (pts.length && (pts[0][0] !== pts[pts.length - 1][0] || pts[0][1] !== pts[pts.length - 1][1]) ? [...pts, pts[0]] : pts);
    setSrc(map, 'state', border?.length ? { type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates: [ring(border as number[][])] } } : EMPTY);
    setHoveredItem(null);
    fitState(false);
    (map as any)._report?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stateConfig.code, mapReady]);

  // neighbouring states (fill + clickable) and their code labels
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady) return;
    const codes = showNeighbors ? DETAILED_STATE_BOUNDARIES[stateConfig.code]?.adjacentStateCodes || [] : [];
    const feats: GJ[] = [];
    live.current.neighbors.clear();
    markersRef.current.neighbors.forEach((m) => m.remove()); markersRef.current.neighbors = [];
    for (const code of codes) {
      const b = DETAILED_STATE_BOUNDARIES[code];
      if (!b) continue;
      live.current.neighbors.set(b.code, { code: b.code, name: b.name });
      const poly = b.polygon as number[][];
      feats.push({ type: 'Feature', properties: { code: b.code, name: b.name }, geometry: { type: 'Polygon', coordinates: [ring(poly)] } });
      const el = document.createElement('div');
      el.textContent = b.code; el.style.cssText = 'color:#475569;font:700 13px sans-serif;letter-spacing:.08em;opacity:.7;pointer-events:none';
      markersRef.current.neighbors.push(new maplibregl.Marker({ element: el }).setLngLat(b.labelPoint as [number, number]).addTo(map));
    }
    setSrc(map, 'neighbors', { type: 'FeatureCollection', features: feats });
    function ring(pts: number[][]) { return pts.length && (pts[0][0] !== pts[pts.length - 1][0] || pts[0][1] !== pts[pts.length - 1][1]) ? [...pts, pts[0]] : pts; }
  }, [stateConfig.code, showNeighbors, mapReady]);

  // rivers
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady) return;
    setSrc(map, 'rivers', showRivers
      ? { type: 'FeatureCollection', features: MAJOR_WATERWAYS.filter((r) => r.path.length > 1).map((r) => lineFeature(r.path as number[][], { name: r.name })) }
      : EMPTY);
  }, [showRivers, mapReady]);

  // cities
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady) return;
    markersRef.current.cities.forEach((m) => m.remove()); markersRef.current.cities = [];
    if (!showCities) return;
    for (const c of stateConfig.majorCities) {
      const el = document.createElement('div');
      el.style.cssText = 'pointer-events:none;display:flex;align-items:center;gap:4px;white-space:nowrap;text-shadow:0 0 3px #020617,0 0 3px #020617,0 0 3px #020617;font:600 10px sans-serif';
      const dot = document.createElement('span');
      dot.style.cssText = `width:${c.isCapital ? 8 : 6}px;height:${c.isCapital ? 8 : 6}px;border-radius:50%;background:${c.isCapital ? '#fbbf24' : '#94a3b8'};border:1px solid ${c.isCapital ? '#78350f' : '#0f172a'}`;
      const label = document.createElement('span');
      label.textContent = (c.isCapital ? '★ ' : '') + c.name; label.style.color = c.isCapital ? '#fde047' : '#cbd5e1';
      el.append(dot, label);
      markersRef.current.cities.push(new maplibregl.Marker({ element: el, anchor: 'left' }).setLngLat(c.coordinates as [number, number]).addTo(map));
    }
  }, [stateConfig, showCities, mapReady]);

  // segments: one GeoJSON feature per segment, with everything the style needs as properties (the GPU does the colouring)
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady) return;
    const byId = new Map<string, TrafficSegment>();
    const feats: GJ[] = [];
    for (const s of filteredSegments) {
      if (!s.coordinates || s.coordinates.length < 2) continue;
      byId.set(s.id, s);
      const u = laneUtilization(s)?.utilization;
      feats.push(segFeature(s, { id: s.id, aadt: s.aadtCurrent || 0, util: u ?? -1, trav: showTravelled && travelled.has(s) ? 1 : 0 }));
    }
    live.current.segById = byId;
    setSrc(map, 'seg', { type: 'FeatureCollection', features: feats });
  }, [filteredSegments, showTravelled, tv, mapReady]);

  // colour + width (bandwidth: heavier roads draw wider and on top; widths grow as you zoom in)
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady) return;
    const aadtColor: any = ['step', ['get', 'aadt'], '#3b82f6', 15000, '#10b981', 35000, '#d97706', 70000, '#ea580c', 120000, '#dc2626'];
    const utilColor: any = ['case', ['<', ['get', 'util'], 0], '#475569', ['step', ['get', 'util'], '#3b82f6', 0.4, '#10b981', 0.6, '#d97706', 0.8, '#ea580c', 1, '#dc2626']];
    const base: any = mapStyle === 'clean' ? '#60a5fa' : colorMode === 'util' ? utilColor : aadtColor;
    map.setPaintProperty('seg', 'line-color', ['case', ['==', ['get', 'trav'], 1], '#d946ef', base]);
    const w: any = mapStyle === 'clean' ? 2.8 : ['step', ['get', 'aadt'], 1.8, 15000, 2.4, 35000, 3.4, 70000, 4.6, 120000, 5.8];
    const b = baseZoomRef.current;
    map.setPaintProperty('seg', 'line-width', ['interpolate', ['linear'], ['zoom'], b - 1, ['*', w, 0.5], b + 2, ['*', w, 1.1], b + 6, ['*', w, 2.4]]);
  }, [mapStyle, colorMode, mapReady, stateConfig.code]);

  // selection highlight
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady) return;
    setSrc(map, 'sel', { type: 'FeatureCollection', features: selectedSegments.filter((s) => s.coordinates?.length > 1).map((s) => segFeature(s, { id: s.id })) });
  }, [selectedSegments, mapReady]);

  // count stations
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady) return;
    live.current.staById = new Map(filteredStations.map((s) => [s.id, s]));
    setSrc(map, 'sta', { type: 'FeatureCollection', features: filteredStations.map((s) => ({ type: 'Feature', properties: { id: s.id }, geometry: { type: 'Point', coordinates: s.coordinates } })) });
  }, [filteredStations, mapReady]);
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady) return;
    setSrc(map, 'staSel', selectedStation && showStations ? { type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: selectedStation.coordinates } } : EMPTY);
  }, [selectedStation, showStations, mapReady]);

  // route shields: HTML badges for visible Interstates / US routes, one per route per screen cell, only when zoomed in
  const shieldsOn = showShields && zoom >= 2.2;
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady) return;
    markersRef.current.shields.forEach((m) => m.remove()); markersRef.current.shields = [];
    if (!shieldsOn) return;
    const taken = new Set<string>();
    for (const f of map.queryRenderedFeatures({ layers: ['seg'] })) {
      if (markersRef.current.shields.length >= 80) break;
      const seg = live.current.segById.get(String(f.properties?.id));
      if (!seg || !(seg.route.startsWith('I-') || seg.route.startsWith('US-'))) continue;
      const c = seg.centerPoint ?? seg.coordinates[Math.floor(seg.coordinates.length / 2)];
      const p = map.project(c as [number, number]);
      const key = `${seg.route}|${Math.floor(p.x / 150)}|${Math.floor(p.y / 150)}`;
      if (taken.has(key)) continue;
      taken.add(key);
      const isI = seg.route.startsWith('I-');
      const el = document.createElement('div');
      el.textContent = seg.route.replace(/^(I|US)-/, '');
      el.style.cssText = `pointer-events:none;min-width:22px;padding:1px 3px;text-align:center;font:800 9px monospace;border-radius:3px;border:1px solid ${isI ? '#fff' : '#1e293b'};background:${isI ? '#1e3a8a' : '#fff'};color:${isI ? '#fff' : '#0f172a'};${isI ? 'border-top:4px solid #dc2626;' : ''}`;
      markersRef.current.shields.push(new maplibregl.Marker({ element: el }).setLngLat(c as [number, number]).addTo(map));
    }
  }, [shieldsOn, mapReady, filteredSegments, viewTick]);

  const resetView = () => {
    fitState(true);
    setDistrictFilter('all');
    setRouteTypeFilter('all');
    setSearchQuery('');
    onClearSelection();
  };

  return (
    <div className="flex flex-col h-full bg-[#070b14] text-slate-100 overflow-hidden select-none font-sans">
      {/* Streamlined Top Cartographic Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2.5 px-3.5 py-2 bg-[#0c1220] border-b border-slate-800 text-xs shadow-sm z-20">
        {/* Left: State Switcher Badge */}
        <div className="flex items-center gap-2">
          <button
            onClick={onOpenStateSelector}
            className="flex items-center gap-2 px-3 py-1.5 bg-slate-800/90 hover:bg-slate-700/90 border border-slate-700 text-slate-100 rounded-md font-semibold transition shadow-sm group"
            title="Switch active State DOT"
          >
            <div className="w-5 h-5 rounded bg-emerald-500/20 text-emerald-400 border border-emerald-500/40 flex items-center justify-center text-[10px] font-bold">
              {stateConfig.code}
            </div>
            <div className="text-left">
              <div className="text-[12px] leading-none text-slate-100 font-bold">{stateConfig.name}</div>
              <div className="text-[9px] text-slate-400 font-normal">{stateConfig.agencyAcronym} Portal</div>
            </div>
            <ChevronDown className="w-3.5 h-3.5 text-slate-400 group-hover:text-slate-200 transition-transform" />
          </button>

          <div className="h-5 w-px bg-slate-800 hidden sm:block" />

          {/* Quick Route Search */}
          <div className="relative hidden md:flex items-center">
            <Search className="w-3.5 h-3.5 text-slate-500 absolute left-2.5 pointer-events-none" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search route (e.g. I-70)..."
              className="bg-slate-900 border border-slate-700/80 rounded-md pl-8 pr-2.5 py-1 text-xs text-slate-200 placeholder-slate-500 focus:outline-none focus:border-sky-500 w-44 transition"
            />
            {searchQuery && (
              <button 
                onClick={() => setSearchQuery('')}
                className="absolute right-2 text-slate-500 hover:text-slate-300 text-xs"
              >
                ×
              </button>
            )}
          </div>
        </div>

        {/* Center: Simplified Filters */}
        <div className="flex items-center gap-2 flex-wrap">
          {/* Corridor Category Chips */}
          <div className="flex items-center bg-slate-900 border border-slate-800 rounded-md p-0.5">
            <button
              onClick={() => setRouteTypeFilter('all')}
              className={`px-2 py-0.5 rounded text-[11px] font-medium transition ${
                routeTypeFilter === 'all' 
                  ? 'bg-slate-700 text-white shadow-xs' 
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              All Routes
            </button>
            <button
              onClick={() => setRouteTypeFilter('interstate')}
              className={`px-2 py-0.5 rounded text-[11px] font-medium transition ${
                routeTypeFilter === 'interstate' 
                  ? 'bg-slate-700 text-white shadow-xs' 
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              Interstates
            </button>
            <button
              onClick={() => setRouteTypeFilter('us_routes')}
              className={`px-2 py-0.5 rounded text-[11px] font-medium transition ${
                routeTypeFilter === 'us_routes' 
                  ? 'bg-slate-700 text-white shadow-xs' 
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              US Routes
            </button>
          </div>

          {/* District Filter Dropdown */}
          <select
            value={districtFilter}
            onChange={(e) => setDistrictFilter(e.target.value)}
            className="bg-slate-900 border border-slate-700/80 rounded-md px-2 py-1 text-slate-300 text-xs focus:outline-none focus:border-sky-500"
          >
            <option value="all">All Districts</option>
            {stateConfig.districts.map((d) => (
              <option key={d.id} value={d.id}>{d.name}</option>
            ))}
          </select>

          {/* Multi-Select Corridor Mode Toggle */}
          <button
            onClick={() => setMultiSelectMode(!multiSelectMode)}
            className={`flex items-center gap-1.5 px-2.5 py-1 rounded-md border text-xs transition ${
              multiSelectMode 
                ? 'bg-sky-950/80 border-sky-600 text-sky-300 font-semibold' 
                : 'bg-slate-900 border-slate-800 text-slate-400 hover:text-slate-200'
            }`}
            title="Toggle multi-segment corridor chain selection"
          >
            <Route className="w-3.5 h-3.5" />
            <span>{multiSelectMode ? 'Multi-Select: ON' : 'Corridor Select'}</span>
          </button>
        </div>

        {/* Right: Map Style & Layer Options */}
        <div className="flex items-center gap-1.5">
          {/* Map Style Toggle */}
          <button
            onClick={() => setMapStyle(mapStyle === 'bandwidth' ? 'clean' : 'bandwidth')}
            className="flex items-center gap-1 px-2 py-1 bg-slate-900 hover:bg-slate-800 border border-slate-700 rounded-md text-[11px] text-slate-300 transition"
            title="Toggle between AADT Volume Bandwidth and Clean Corridor view"
          >
            <MapIcon className="w-3 h-3 text-slate-400" />
            <span>{mapStyle === 'bandwidth' ? 'Style: Bandwidth' : 'Style: Clean'}</span>
          </button>

          {/* Layers Dropdown Menu */}
          <div className="relative">
            <button
              onClick={() => setIsLayerMenuOpen(!isLayerMenuOpen)}
              className={`p-1.5 rounded-md border transition ${
                isLayerMenuOpen ? 'bg-slate-700 text-white border-slate-600' : 'bg-slate-900 border-slate-800 text-slate-300 hover:bg-slate-800'
              }`}
              title="Toggle Map Layers"
            >
              <Layers className="w-3.5 h-3.5" />
            </button>

            {isLayerMenuOpen && (
              <div className="absolute right-0 mt-1 w-48 bg-slate-900 border border-slate-700 rounded-lg shadow-xl p-2 z-50 text-xs space-y-1">
                <div className="font-semibold text-slate-300 px-2 py-1 border-b border-slate-800 text-[10px] uppercase tracking-wider">
                  Map Layers
                </div>
                <label className="flex items-center justify-between px-2 py-1 rounded hover:bg-slate-800 cursor-pointer">
                  <span className="text-slate-300 flex items-center gap-1.5">
                    <Activity className="w-3.5 h-3.5 text-emerald-400" />
                    ATR Stations
                  </span>
                  <input
                    type="checkbox"
                    checked={showStations}
                    onChange={(e) => setShowStations(e.target.checked)}
                    className="rounded bg-slate-800 border-slate-700 text-sky-500 focus:ring-0"
                  />
                </label>
                <label className="flex items-center justify-between px-2 py-1 rounded hover:bg-slate-800 cursor-pointer">
                  <span className="text-slate-300 flex items-center gap-1.5">
                    <Waves className="w-3.5 h-3.5 text-sky-400" />
                    Major Rivers
                  </span>
                  <input
                    type="checkbox"
                    checked={showRivers}
                    onChange={(e) => setShowRivers(e.target.checked)}
                    className="rounded bg-slate-800 border-slate-700 text-sky-500 focus:ring-0"
                  />
                </label>
                <label className="flex items-center justify-between px-2 py-1 rounded hover:bg-slate-800 cursor-pointer">
                  <span className="text-slate-300 flex items-center gap-1.5">
                    <Compass className="w-3.5 h-3.5 text-amber-400" />
                    Neighbor States
                  </span>
                  <input
                    type="checkbox"
                    checked={showNeighbors}
                    onChange={(e) => setShowNeighbors(e.target.checked)}
                    className="rounded bg-slate-800 border-slate-700 text-sky-500 focus:ring-0"
                  />
                </label>
                <label className="flex items-center justify-between px-2 py-1 rounded hover:bg-slate-800 cursor-pointer">
                  <span className="text-slate-300 flex items-center gap-1.5">
                    <span className="w-2 h-2 rounded-full bg-slate-300 inline-block ml-0.5 mr-1" />
                    Cities & Capitals
                  </span>
                  <input
                    type="checkbox"
                    checked={showCities}
                    onChange={(e) => setShowCities(e.target.checked)}
                    className="rounded bg-slate-800 border-slate-700 text-sky-500 focus:ring-0"
                  />
                </label>
                <label className="flex items-center justify-between px-2 py-1 rounded hover:bg-slate-800 cursor-pointer">
                  <span className="text-slate-300 flex items-center gap-1.5">
                    <span className="w-3.5 h-2.5 rounded bg-blue-600 inline-block text-[8px] text-center text-white leading-none">I</span>
                    Route Shields
                  </span>
                  <input
                    type="checkbox"
                    checked={showShields}
                    onChange={(e) => setShowShields(e.target.checked)}
                    className="rounded bg-slate-800 border-slate-700 text-sky-500 focus:ring-0"
                  />
                </label>
                <label className="flex items-center justify-between px-2 py-1 rounded hover:bg-slate-800 cursor-pointer" title="Draw segments you marked as travelled in magenta (both directions)">
                  <span className="text-slate-300">Show travelled (magenta)</span>
                  <input type="checkbox" checked={showTravelled} onChange={(e) => setShowTravelled(e.target.checked)} className="rounded bg-slate-800 border-slate-700 text-sky-500 focus:ring-0" />
                </label>
                <label className="flex items-center justify-between px-2 py-1 rounded hover:bg-slate-800 cursor-pointer" title="Colour segments by peak-hour vehicles per lane in the busier direction (AADT x K x D / lanes per direction) instead of by AADT">
                  <span className="text-slate-300">Colour by lane utilization</span>
                  <input
                    type="checkbox"
                    checked={colorMode === 'util'}
                    onChange={(e) => setColorMode(e.target.checked ? 'util' : 'aadt')}
                    className="rounded bg-slate-800 border-slate-700 text-sky-500 focus:ring-0"
                  />
                </label>
                <label className="flex items-center justify-between px-2 py-1 rounded hover:bg-slate-800 cursor-pointer" title="Also draw segments whose newest count is from an earlier year (older road segmentation; overlaps the current network)">
                  <span className="text-slate-300">Counted only in earlier years</span>
                  <input
                    type="checkbox"
                    checked={showHistorical}
                    onChange={(e) => setShowHistorical(e.target.checked)}
                    className="rounded bg-slate-800 border-slate-700 text-sky-500 focus:ring-0"
                  />
                </label>
              </div>
            )}
          </div>

          {/* Reset View */}
          <button
            onClick={resetView}
            className="p-1.5 bg-slate-900 hover:bg-slate-800 text-slate-300 rounded-md border border-slate-800 transition"
            title="Reset to Statewide bounds"
          >
            <RotateCcw className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Main Interactive Map Viewport (MapLibre GL; the children below are overlays) */}
      <div className="relative flex-1 bg-[#070b14] overflow-hidden select-none">
        <div ref={containerRef} style={{ position: "absolute", inset: 0 }} />

        {/* Floating Zoom & Map Controls (Bottom Right) */}
        <div className="absolute bottom-4 right-4 flex flex-col gap-1.5 z-20">
          <div className="bg-slate-900/90 backdrop-blur-md border border-slate-800 rounded-lg p-1 shadow-lg flex flex-col gap-1">
            <button
              onClick={() => mapRef.current?.zoomIn()}
              className="p-2 hover:bg-slate-800 text-slate-300 hover:text-white rounded transition"
              title="Zoom In"
            >
              <ZoomIn className="w-4 h-4" />
            </button>
            <button
              onClick={() => mapRef.current?.zoomOut()}
              className="p-2 hover:bg-slate-800 text-slate-300 hover:text-white rounded transition"
              title="Zoom Out"
            >
              <ZoomOut className="w-4 h-4" />
            </button>
            <div className="h-px bg-slate-800 my-0.5" />
            <button
              onClick={resetView}
              className="p-2 hover:bg-slate-800 text-slate-300 hover:text-white rounded transition"
              title="Reset View"
            >
              <RotateCcw className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Minimalist Collapsible Cartographic Legend (Bottom Left) */}
        <div className="absolute bottom-4 left-4 z-20">
          <div className="bg-slate-900/95 backdrop-blur-md border border-slate-800 rounded-lg shadow-xl text-xs max-w-xs transition-all overflow-hidden">
            {/* Header with collapse button */}
            <div 
              onClick={() => setIsLegendExpanded(!isLegendExpanded)}
              className="flex items-center justify-between px-3 py-2 bg-slate-800/60 cursor-pointer hover:bg-slate-800 transition"
            >
              <div className="flex items-center gap-2">
                <span className="font-semibold text-slate-200">{stateConfig.agencyAcronym} Traffic Flow</span>
                <span className="text-[10px] bg-slate-800 text-slate-400 px-1.5 py-0.5 rounded font-mono font-bold">
                  {stateConfig.code}
                </span>
              </div>
              <button className="text-slate-400 hover:text-slate-200">
                {isLegendExpanded ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronUp className="w-3.5 h-3.5" />}
              </button>
            </div>

            {isLegendExpanded && (
              <div className="p-3 space-y-2 border-t border-slate-800/80">
                {colorMode === 'util' ? (
                  <div className="space-y-1.5 text-[11px]">
                    {[['bg-red-600', '≥ 2,000 vph/lane', 'At capacity'], ['bg-orange-600', '1,600 – 2,000', 'Heavy'], ['bg-amber-600', '1,200 – 1,600', 'Busy'], ['bg-emerald-500', '800 – 1,200', 'Moderate'], ['bg-blue-500', '< 800', 'Light'], ['bg-slate-600', 'no K-factor / lanes', 'Not computable']].map(([c, a, b]) => (
                      <div key={a} className="flex items-center justify-between gap-3">
                        <div className="flex items-center gap-2"><span className={`w-4 h-1.5 rounded-xs ${c}`}></span><span className="text-slate-300">{a}</span></div>
                        <span className="text-slate-500 text-[10px]">{b}</span>
                      </div>
                    ))}
                  </div>
                ) : (
                <div className="space-y-1.5 text-[11px]">
                  <div className="flex items-center justify-between gap-3">
                    <div className="flex items-center gap-2">
                      <span className="w-4 h-1.5 rounded-xs bg-red-600"></span>
                      <span className="text-slate-300">&gt; 120k AADT</span>
                    </div>
                    <span className="text-slate-500 text-[10px]">High Freight</span>
                  </div>
                  <div className="flex items-center justify-between gap-3">
                    <div className="flex items-center gap-2">
                      <span className="w-4 h-1.5 rounded-xs bg-orange-600"></span>
                      <span className="text-slate-300">70k – 120k</span>
                    </div>
                    <span className="text-slate-500 text-[10px]">Primary Artery</span>
                  </div>
                  <div className="flex items-center justify-between gap-3">
                    <div className="flex items-center gap-2">
                      <span className="w-4 h-1.5 rounded-xs bg-amber-600"></span>
                      <span className="text-slate-300">35k – 70k</span>
                    </div>
                    <span className="text-slate-500 text-[10px]">Regional Artery</span>
                  </div>
                  <div className="flex items-center justify-between gap-3">
                    <div className="flex items-center gap-2">
                      <span className="w-4 h-1 rounded-xs bg-emerald-500"></span>
                      <span className="text-slate-300">15k – 35k</span>
                    </div>
                    <span className="text-slate-500 text-[10px]">Moderate Flow</span>
                  </div>
                  <div className="flex items-center justify-between gap-3">
                    <div className="flex items-center gap-2">
                      <span className="w-4 h-0.5 rounded-xs bg-blue-500"></span>
                      <span className="text-slate-300">&lt; 15k AADT</span>
                    </div>
                    <span className="text-slate-500 text-[10px]">Local Highway</span>
                  </div>
                </div>
                )}

                <div className="pt-2 border-t border-slate-800/80 flex items-center justify-between text-[10px] text-slate-400">
                  <div className="flex items-center gap-1.5">
                    <span className="w-2 h-2 rounded-full bg-emerald-400 border border-white" />
                    <span>ATR Station</span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <span className="w-3 h-0.5 bg-sky-400" />
                    <span>Waterway</span>
                  </div>
                </div>

                {/* Scale Bar & North Indicator */}
                <div className="pt-2 border-t border-slate-800/80 flex items-center justify-between text-[10px] text-slate-500">
                  <div className="flex items-center gap-2">
                    <span className="font-mono">0</span>
                    <div className="w-12 h-1 bg-slate-700 relative">
                      <div className="w-6 h-1 bg-slate-400" />
                    </div>
                    <span className="font-mono">50 mi</span>
                  </div>
                  <span className="font-serif font-bold text-slate-400 text-xs">▲ N</span>
                </div>
              </div>
            )}
          </div>
        </div>

        {/* Minimalist Hover Tooltip */}
        {hoveredItem && (
          <div
            className="absolute z-40 pointer-events-none bg-slate-900/95 backdrop-blur-md border border-slate-700 rounded-lg p-3 shadow-2xl text-xs max-w-xs transition-opacity"
            style={{
              left: Math.min(hoveredItem.x + 16, (containerRef.current?.clientWidth || 600) - 260),
              top: Math.max(hoveredItem.y - 45, 12)
            }}
          >
            {hoveredItem.type === 'segment' ? (
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2 border-b border-slate-800 pb-1">
                  <span className="font-bold text-slate-100 flex items-center gap-1.5">
                    <span className="px-1.5 py-0.5 rounded bg-sky-950 border border-sky-800 text-sky-300 font-mono text-[10px]">
                      {hoveredItem.data.route}
                    </span>
                    <span>{hoveredItem.data.county} Co.</span>
                  </span>
                  <span className="text-[10px] text-slate-400 font-mono">
                    MP {hoveredItem.data.logmileStart} - {hoveredItem.data.logmileEnd}
                  </span>
                </div>
                <div className="text-slate-300 text-[11px] leading-tight">
                  {hoveredItem.data.description}
                </div>
                <div className="grid grid-cols-2 gap-2 pt-1 text-[11px] bg-slate-950/60 p-1.5 rounded">
                  <div>
                    <span className="text-slate-500 block text-[10px]">2024 AADT</span>
                    <span className="font-bold text-emerald-400">
                      {hoveredItem.data.aadtCurrent.toLocaleString()}
                    </span>
                  </div>
                  <div>
                    <span className="text-slate-500 block text-[10px]">Truck %</span>
                    <span className="font-bold text-amber-400">
                      {hoveredItem.data.commercialPercent}% ({hoveredItem.data.commercialAadt.toLocaleString()})
                    </span>
                  </div>
                </div>
                <div className="text-[10px] text-sky-400 pt-0.5 flex items-center justify-between">
                  <span>{multiSelectMode ? 'Click to add to natural corridor chain' : 'Click to inspect corridor'}</span>
                  <span className="font-mono text-slate-500">{hoveredItem.data.lanes} lanes · {hoveredItem.data.speedLimit} mph</span>
                </div>
              </div>
            ) : hoveredItem.type === 'station' ? (
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2 border-b border-slate-800 pb-1">
                  <span className="font-bold text-emerald-300">{hoveredItem.data.stationNumber}</span>
                  <span className="text-[10px] bg-emerald-950 border border-emerald-800 text-emerald-400 px-1.5 py-0.5 rounded">
                    ATR Sensor
                  </span>
                </div>
                <div className="text-slate-300 text-[11px]">
                  {hoveredItem.data.locationDescription}
                </div>
                <div className="grid grid-cols-2 gap-2 pt-1 text-[11px] bg-slate-950/60 p-1.5 rounded">
                  <div>
                    <span className="text-slate-500 block text-[10px]">Station AADT</span>
                    <span className="font-bold text-slate-100">
                      {hoveredItem.data.annualAverageDailyTraffic.toLocaleString()}
                    </span>
                  </div>
                  <div>
                    <span className="text-slate-500 block text-[10px]">Peak Hour Flow</span>
                    <span className="font-bold text-slate-100">
                      {hoveredItem.data.peakHourVolume.toLocaleString()} vph
                    </span>
                  </div>
                </div>
                <div className="text-[10px] text-emerald-400 pt-0.5">
                  Click to open continuous telemetry hourly curves
                </div>
              </div>
            ) : (
              <div className="space-y-1">
                <div className="font-bold text-slate-200">
                  {hoveredItem.data.name} ({hoveredItem.data.code})
                </div>
                <div className="text-[11px] text-slate-400">
                  Neighboring State DOT · Click to switch active view
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
