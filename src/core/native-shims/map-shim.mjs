import {
  invokeWxAsync,
  parseAttrNumber,
  walkAstNodes,
  findNodeByTagAndId,
  dispatchNativeNodeEvent,
  resolveRichTagProp
} from './common.mjs';

/**
 * 2. MapContext + Reactive Map State Shim
 */
export function installMapShim(session) {
  const mapRegistry = new Map();
  session.__mpMapRegistry = mapRegistry;

  function computeMapRegion(lat, lng, scale) {
    // Clean-room equirectangular span approximation matching WeChat zoom levels (3..20)
    const clampedScale = Math.max(3, Math.min(20, Number(scale) || 16));
    const latDelta = 180 / Math.pow(2, clampedScale - 1);
    const lngDelta = latDelta * 1.15;
    return {
      southwest: {
        latitude: Math.round((lat - latDelta / 2) * 1e6) / 1e6,
        longitude: Math.round((lng - lngDelta / 2) * 1e6) / 1e6
      },
      northeast: {
        latitude: Math.round((lat + latDelta / 2) * 1e6) / 1e6,
        longitude: Math.round((lng + lngDelta / 2) * 1e6) / 1e6
      }
    };
  }

  function syncMapStateFromDom(mapId) {
    const rendered = session.renderCurrentPage?.();
    const node = rendered?.root ? findNodeByTagAndId(rendered.root, 'map', mapId) : null;
    const attribs = node?.attribs || {};
    let state = mapRegistry.get(mapId);
    const domLat = parseAttrNumber(attribs.latitude);
    const domLng = parseAttrNumber(attribs.longitude);
    const domScale = parseAttrNumber(attribs.scale);

    const domMarkersRaw = node ? resolveRichTagProp(session, node, 'map', 'markers', ['mapMarkers']) : undefined;
    const domPolylineRaw = node ? resolveRichTagProp(session, node, 'map', 'polyline', ['polylines']) : undefined;
    const domCirclesRaw = node ? resolveRichTagProp(session, node, 'map', 'circles') : undefined;
    const domPolygonsRaw = node ? resolveRichTagProp(session, node, 'map', 'polygons') : undefined;

    if (!state) {
      state = {
        mapId,
        latitude: domLat ?? 39.908823,
        longitude: domLng ?? 116.39747,
        scale: domScale ?? 16,
        skew: 0,
        rotate: 0,
        userMoved: false,
        domMarkers: Array.isArray(domMarkersRaw) ? domMarkersRaw : [],
        addedMarkers: [],
        removedMarkerIds: new Set(),
        translatedCoords: new Map(),
        polyline: Array.isArray(domPolylineRaw) ? domPolylineRaw : [],
        circles: Array.isArray(domCirclesRaw) ? domCirclesRaw : [],
        polygons: Array.isArray(domPolygonsRaw) ? domPolygonsRaw : [],
        eventLog: []
      };
      mapRegistry.set(mapId, state);
    } else {
      if (!state.userMoved) {
        if (domLat !== null) state.latitude = domLat;
        if (domLng !== null) state.longitude = domLng;
        if (domScale !== null) state.scale = domScale;
      }
      if (Array.isArray(domMarkersRaw)) state.domMarkers = domMarkersRaw;
      if (Array.isArray(domPolylineRaw)) state.polyline = domPolylineRaw;
      if (Array.isArray(domCirclesRaw)) state.circles = domCirclesRaw;
      if (Array.isArray(domPolygonsRaw)) state.polygons = domPolygonsRaw;
    }
    return { state, node };
  }

  function getEffectiveMarkers(state) {
    const base = state.clearedDomMarkers ? [] : state.domMarkers || [];
    const combined = [...base, ...(state.addedMarkers || [])].filter(
      (m) => m && !state.removedMarkerIds.has(m.id)
    );
    return combined.map((m) => {
      const moved = state.translatedCoords.get(m.id);
      return moved ? { ...m, latitude: moved.latitude, longitude: moved.longitude } : { ...m };
    });
  }

  session.__getMapSnapshot = (mapId) => {
    const { state } = syncMapStateFromDom(mapId);
    return {
      mapId: state.mapId,
      latitude: state.latitude,
      longitude: state.longitude,
      scale: state.scale,
      region: computeMapRegion(state.latitude, state.longitude, state.scale),
      markers: getEffectiveMarkers(state),
      polyline: state.polyline,
      circles: state.circles,
      polygons: state.polygons
    };
  };

  session.__getAllMapSnapshots = () => {
    const rendered = session.renderCurrentPage?.();
    const out = {};
    if (rendered?.root) {
      let autoIdx = 0;
      walkAstNodes(rendered.root, (node) => {
        if (node.type === 'tag' && String(node.name || '').toLowerCase() === 'map') {
          const mapId = node.attribs?.id || `__map_${autoIdx++}`;
          out[mapId] = session.__getMapSnapshot(mapId);
        }
      });
    }
    for (const mapId of mapRegistry.keys()) {
      if (!out[mapId]) out[mapId] = session.__getMapSnapshot(mapId);
    }
    return out;
  };

  const wx = typeof session.getWx === 'function' ? session.getWx() : session.moduleLoader?.wx;
  if (!wx || typeof wx.createMapContext === 'function') return;

  wx.createMapContext = (mapId) => {
    const id = String(mapId || 'map');
    syncMapStateFromDom(id);

    const emitRegionChange = (node, state, causedBy = 'update') => {
      const region = computeMapRegion(state.latitude, state.longitude, state.scale);
      const common = {
        causedBy,
        scale: state.scale,
        centerLocation: { latitude: state.latitude, longitude: state.longitude },
        region
      };
      dispatchNativeNodeEvent(session, node, 'regionchange', { type: 'begin', ...common });
      dispatchNativeNodeEvent(session, node, 'regionchange', { type: 'end', ...common });
      state.eventLog.push({ event: 'regionchange', causedBy, center: common.centerLocation, scale: state.scale });
    };

    return {
      getCenterLocation(option) {
        return invokeWxAsync(
          session,
          'getMapCenterLocation',
          () => {
            const { state } = syncMapStateFromDom(id);
            return { latitude: state.latitude, longitude: state.longitude };
          },
          option
        );
      },
      getRegion(option) {
        return invokeWxAsync(
          session,
          'getMapRegion',
          () => {
            const { state } = syncMapStateFromDom(id);
            return computeMapRegion(state.latitude, state.longitude, state.scale);
          },
          option
        );
      },
      getScale(option) {
        return invokeWxAsync(
          session,
          'getMapScale',
          () => {
            const { state } = syncMapStateFromDom(id);
            return { scale: state.scale };
          },
          option
        );
      },
      getSkew(option) {
        return invokeWxAsync(session, 'getMapSkew', () => ({ skew: syncMapStateFromDom(id).state.skew }), option);
      },
      getRotate(option) {
        return invokeWxAsync(session, 'getMapRotate', () => ({ rotate: syncMapStateFromDom(id).state.rotate }), option);
      },
      moveToLocation(option = {}) {
        return invokeWxAsync(
          session,
          'moveToMapLocation',
          (opt) => {
            const { state, node } = syncMapStateFromDom(id);
            if (typeof opt.latitude === 'number' && Number.isFinite(opt.latitude)) {
              state.latitude = opt.latitude;
              state.userMoved = true;
            }
            if (typeof opt.longitude === 'number' && Number.isFinite(opt.longitude)) {
              state.longitude = opt.longitude;
              state.userMoved = true;
            }
            session.__bumpRenderEpoch?.();
            emitRegionChange(node, state, 'update');
            return {};
          },
          option
        );
      },
      includePoints(option = {}) {
        return invokeWxAsync(
          session,
          'includeMapPoints',
          (opt) => {
            const { state, node } = syncMapStateFromDom(id);
            const pts = Array.isArray(opt.points) ? opt.points.filter((p) => p && Number.isFinite(Number(p.latitude)) && Number.isFinite(Number(p.longitude))) : [];
            if (pts.length > 0) {
              const lats = pts.map((p) => Number(p.latitude));
              const lngs = pts.map((p) => Number(p.longitude));
              const minLat = Math.min(...lats);
              const maxLat = Math.max(...lats);
              const minLng = Math.min(...lngs);
              const maxLng = Math.max(...lngs);
              state.latitude = Math.round(((minLat + maxLat) / 2) * 1e6) / 1e6;
              state.longitude = Math.round(((minLng + maxLng) / 2) * 1e6) / 1e6;
              const span = Math.max(maxLat - minLat, maxLng - minLng, 0.002);
              const computedScale = Math.round(Math.log2(180 / (span * 1.4)) + 1);
              state.scale = Math.max(3, Math.min(20, computedScale));
              state.userMoved = true;
              session.__bumpRenderEpoch?.();
              emitRegionChange(node, state, 'scale');
            }
            return {};
          },
          option
        );
      },
      translateMarker(option = {}) {
        return invokeWxAsync(
          session,
          'translateMapMarker',
          (opt) => {
            const { state } = syncMapStateFromDom(id);
            if (opt.markerId !== undefined && opt.destination) {
              state.translatedCoords.set(opt.markerId, {
                latitude: Number(opt.destination.latitude),
                longitude: Number(opt.destination.longitude)
              });
              session.__bumpRenderEpoch?.();
            }
            if (typeof opt.animationEnd === 'function') {
              queueMicrotask(() => {
                if (!session.isClosed) opt.animationEnd();
              });
            }
            return {};
          },
          option
        );
      },
      addMarkers(option = {}) {
        return invokeWxAsync(
          session,
          'addMapMarkers',
          (opt) => {
            const { state } = syncMapStateFromDom(id);
            if (opt.clear) {
              state.clearedDomMarkers = true;
              state.addedMarkers = [];
              state.removedMarkerIds.clear();
            }
            if (Array.isArray(opt.markers)) {
              for (const m of opt.markers) {
                state.removedMarkerIds.delete(m.id);
                state.addedMarkers.push(m);
              }
            }
            session.__bumpRenderEpoch?.();
            return {};
          },
          option
        );
      },
      removeMarkers(option = {}) {
        return invokeWxAsync(
          session,
          'removeMapMarkers',
          (opt) => {
            const { state } = syncMapStateFromDom(id);
            if (Array.isArray(opt.markerIds)) {
              for (const mid of opt.markerIds) state.removedMarkerIds.add(mid);
            }
            session.__bumpRenderEpoch?.();
            return {};
          },
          option
        );
      },
      setCenterOffset: (option) => invokeWxAsync(session, 'setMapCenterOffset', () => ({}), option),
      setLocMarkerIcon: (option) => invokeWxAsync(session, 'setLocMarkerIcon', () => ({}), option),
      initMarkerCluster: (option) => invokeWxAsync(session, 'initMarkerCluster', () => ({}), option),
      openMapApp: (option) => invokeWxAsync(session, 'openMapApp', () => ({}), option),
      on() {}
    };
  };
}
