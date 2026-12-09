// elevation-worker.js
// Runs entirely off the main thread. Fetches elevation tiles,
// decodes elevation from pixel data, and returns results via postMessage.
// Supports Mapbox Terrain-RGB (high-res) and Mapzen Terrarium (fallback).

const tilePixelCache = new Map();
const inFlightTilePromises = new Map();

async function fetchDemTile(key) {
    if (tilePixelCache.has(key)) {
        return tilePixelCache.get(key);
    }
    if (inFlightTilePromises.has(key)) {
        return inFlightTilePromises.get(key);
    }
    const promise = (async () => {
        let data = null;
        const format = 'terrarium';
        try {
            const mzRes = await fetch(`https://elevation-tiles-prod.s3.amazonaws.com/terrarium/${key}.png`);
            if (mzRes.ok) {
                const blob = await mzRes.blob();
                const img = await createImageBitmap(blob);
                const canvas = new OffscreenCanvas(256, 256);
                const ctx = canvas.getContext('2d', { willReadFrequently: true });
                ctx.drawImage(img, 0, 0);
                data = ctx.getImageData(0, 0, 256, 256).data;
            }
        } catch (_) { }
        if (data) {
            const entry = { data, format };
            tilePixelCache.set(key, entry);
            return entry;
        }
        return null;
    })();
    inFlightTilePromises.set(key, promise);
    try {
        return await promise;
    } finally {
        inFlightTilePromises.delete(key);
    }
}

let gradeMvtDepsPromise = null;
function getGradeMvtDeps() {
    if (!gradeMvtDepsPromise) {
        gradeMvtDepsPromise = Promise.all([
            import('https://cdn.jsdelivr.net/npm/pbf@4.0.1/+esm'),
            import('https://cdn.jsdelivr.net/npm/@mapbox/vector-tile@2.0.3/+esm'),
            import('https://cdn.jsdelivr.net/npm/geojson-vt@3.2.1/+esm'),
            import('https://cdn.jsdelivr.net/npm/vt-pbf@3.1.3/+esm')
        ]).then(([pbfMod, vtMod, gjvtMod, vtpbfMod]) => ({
            Pbf: pbfMod.default || pbfMod,
            VectorTile: vtMod.VectorTile,
            geojsonvt: gjvtMod.default || gjvtMod,
            fromGeojsonVt: vtpbfMod.fromGeojsonVt
        }));
    }
    return gradeMvtDepsPromise;
}

// Pre-warm MVT dependencies immediately when the worker starts
getGradeMvtDeps().catch(() => {
    gradeMvtDepsPromise = null;
});

function isRideableCartoRoad(props) {
    if (!props) return false;
    const cls = props.class || '';
    const sub = props.subclass || '';
    if (['rail', 'transit', 'subway', 'ferry', 'aerialway', 'raceway'].includes(cls) || ['rail', 'subway', 'tram'].includes(sub)) {
        return false;
    }
    const allowedClasses = ['motorway', 'trunk', 'primary', 'secondary', 'tertiary', 'minor', 'residential', 'living_street', 'unclassified'];
    if (allowedClasses.includes(cls)) return true;
    if (sub === 'cycleway') return true;
    if (['yes', 'designated', 'permissive'].includes(props.bicycle)) return true;
    return false;
}

function buildSpatialNameIndex(nameFeatures) {
    const entries = [];
    if (!nameFeatures || nameFeatures.length === 0) return entries;

    for (const f of nameFeatures) {
        const props = f.properties;
        if (!props) continue;
        const name = props.name || props.name_en || '';
        const ref = props.ref || '';
        if (!name && !ref) continue;

        let displayName = name;
        if (ref) {
            if (!displayName) displayName = ref;
            else if (!displayName.includes(ref)) displayName = `${displayName} (${ref})`;
        }

        const geom = f.geometry;
        if (!geom) continue;
        const parts = geom.type === 'LineString' ? [geom.coordinates] : (geom.type === 'MultiLineString' ? geom.coordinates : []);

        for (const part of parts) {
            if (part.length < 2) continue;
            let minLon = Infinity, minLat = Infinity, maxLon = -Infinity, maxLat = -Infinity;
            for (const pt of part) {
                if (pt[0] < minLon) minLon = pt[0];
                if (pt[0] > maxLon) maxLon = pt[0];
                if (pt[1] < minLat) minLat = pt[1];
                if (pt[1] > maxLat) maxLat = pt[1];
            }
            entries.push({
                name: displayName,
                coords: part,
                minLon, minLat, maxLon, maxLat
            });
        }
    }
    return entries;
}

function matchStreetNameInMemory(roadCoords, nameEntries) {
    if (!roadCoords || roadCoords.length < 2 || !nameEntries || nameEntries.length === 0) return '';

    const n = roadCoords.length;
    const sampleIndices = n >= 4
        ? [Math.floor((n - 1) * 0.25), Math.floor((n - 1) * 0.5), Math.floor((n - 1) * 0.75)]
        : [Math.floor((n - 1) * 0.5)];

    const pad = 0.00065;
    let bestScore = Infinity;
    let bestName = '';

    for (const sIdx of sampleIndices) {
        const pt = roadCoords[sIdx];
        if (!pt) continue;
        const pLon = pt[0], pLat = pt[1];

        const tA = roadCoords[Math.max(0, sIdx - 1)];
        const tB = roadCoords[Math.min(n - 1, sIdx + 1)];
        const rdx = tB[0] - tA[0];
        const rdy = (tB[1] - tA[1]) * 1.27;
        const rlen = Math.hypot(rdx, rdy);

        for (const entry of nameEntries) {
            if (pLon < entry.minLon - pad || pLon > entry.maxLon + pad ||
                pLat < entry.minLat - pad || pLat > entry.maxLat + pad) {
                continue;
            }

            const coords = entry.coords;
            for (let i = 0; i < coords.length - 1; i++) {
                const a = coords[i];
                const b = coords[i + 1];
                const cdx = b[0] - a[0];
                const cdy = (b[1] - a[1]) * 1.27;
                const clen = Math.hypot(cdx, cdy);
                const l2 = cdx * cdx + cdy * cdy;

                let distMeters;
                if (l2 === 0) {
                    distMeters = Math.hypot((pLon - a[0]) * 85000, (pLat - a[1]) * 111000);
                } else {
                    let t = ((pLon - a[0]) * cdx + (pLat - a[1]) * 1.27 * cdy) / l2;
                    t = Math.max(0, Math.min(1, t));
                    const projLon = a[0] + t * (b[0] - a[0]);
                    const projLat = a[1] + t * (b[1] - a[1]);
                    distMeters = Math.hypot((pLon - projLon) * 85000, (pLat - projLat) * 111000);
                }

                if (distMeters > 18) continue;

                let alignmentPenalty = 0;
                if (rlen > 0.00002 && clen > 0.00002) {
                    const cosTheta = Math.abs(rdx * cdx + rdy * cdy) / (rlen * clen);
                    if (cosTheta < 0.6) continue;
                    alignmentPenalty = (1 - cosTheta) * 18;
                }

                const score = distMeters + alignmentPenalty;
                if (score < bestScore) {
                    bestScore = score;
                    bestName = entry.name;
                }
            }
        }
    }

    return (bestScore < 20) ? bestName : '';
}

function propagateStreetNames(workerWays, roadNameMap) {
    if (!workerWays || workerWays.length < 2) return;
    const epKey = (pt) => `${pt[0].toFixed(5)},${pt[1].toFixed(5)}`;
    const segDir = (a, b) => {
        const dx = b[0] - a[0];
        const dy = (b[1] - a[1]) * 1.27;
        const len = Math.hypot(dx, dy);
        return len > 0.00001 ? [dx / len, dy / len] : null;
    };
    for (let pass = 0; pass < 2; pass++) {
        const endpointEntries = new Map();
        for (const w of workerWays) {
            const name = roadNameMap.get(w.wayId);
            if (!name) continue;
            const c = w.geomCoords;
            if (!c || c.length < 2) continue;
            const startDir = segDir(c[0], c[1]);
            const endDir = segDir(c[c.length - 2], c[c.length - 1]);
            for (const [k, dir] of [[epKey(c[0]), startDir], [epKey(c[c.length - 1]), endDir]]) {
                if (!dir) continue;
                let list = endpointEntries.get(k);
                if (!list) {
                    list = [];
                    endpointEntries.set(k, list);
                }
                list.push({ name, dir });
            }
        }
        let changed = false;
        for (const w of workerWays) {
            if (roadNameMap.get(w.wayId)) continue;
            const c = w.geomCoords;
            if (!c || c.length < 2) continue;
            const checks = [
                [epKey(c[0]), segDir(c[0], c[1])],
                [epKey(c[c.length - 1]), segDir(c[c.length - 2], c[c.length - 1])]
            ];
            let bestName = '';
            let bestCos = 0.8;
            for (const [k, dir] of checks) {
                if (!dir) continue;
                const list = endpointEntries.get(k);
                if (!list) continue;
                for (const item of list) {
                    const cos = Math.abs(dir[0] * item.dir[0] + dir[1] * item.dir[1]);
                    if (cos > bestCos) {
                        bestCos = cos;
                        bestName = item.name;
                    }
                }
            }
            if (bestName) {
                roadNameMap.set(w.wayId, bestName);
                changed = true;
            }
        }
        if (!changed) break;
    }
}

function lngLatToTilePixel(lng, lat, zoom) {
    const n = Math.pow(2, zoom);
    const tx = (lng + 180) / 360 * n;
    const sinLat = Math.sin(lat * Math.PI / 180);
    const ty = (0.5 - Math.log((1 + sinLat) / (1 - sinLat)) / (4 * Math.PI)) * n;
    const tileX = Math.floor(tx);
    const tileY = Math.floor(ty);
    return { tileX, tileY, pxX: (tx - tileX) * 256, pxY: (ty - tileY) * 256 };
}

function decodePixel(tile, ix, iy) {
    if (!tile || !tile.data) return null;
    const { data, format } = tile;
    const x = Math.min(Math.max(Math.round(ix), 0), 255);
    const y = Math.min(Math.max(Math.round(iy), 0), 255);
    const p = (y * 256 + x) * 4;
    const r = data[p], g = data[p + 1], b = data[p + 2], a = data[p + 3];
    if (a < 128) return null;

    if (format === 'mapbox') {
        // Mapbox Terrain-RGB: (R * 65536 + G * 256 + B) * 0.1 - 10000
        const v = (r * 65536 + g * 256 + b) * 0.1 - 10000;
        // Filter out extreme outliers, specifically the -10,000m no-data value
        return (v < -1000 || v > 9000) ? null : v;
    } else {
        // Mapzen Terrarium: (R * 256 + G + B / 256) - 32768
        const v = (r * 256 + g + b / 256) - 32768;
        return (v < -1000 || v > 9000) ? null : v;
    }
}

// Cross-tile bilinear interpolation — fully synchronous, all tiles pre-fetched.
function sampleElevationSync(tileCache, zoom, tileX, tileY, pxX, pxY) {
    const x0 = Math.floor(pxX), y0 = Math.floor(pxY);
    const x1 = x0 + 1, y1 = y0 + 1;
    const fx = pxX - x0, fy = pxY - y0;

    function resolve(px, py) {
        const dtx = px >= 256 ? 1 : 0;
        const dty = py >= 256 ? 1 : 0;
        const key = `${zoom}/${tileX + dtx}/${tileY + dty}`;
        return { tile: tileCache.get(key) ?? null, ix: px % 256, iy: py % 256 };
    }

    const c00 = resolve(x0, y0), c10 = resolve(x1, y0);
    const c01 = resolve(x0, y1), c11 = resolve(x1, y1);

    const v00 = decodePixel(c00.tile, c00.ix, c00.iy);
    const v10 = decodePixel(c10.tile, c10.ix, c10.iy);
    const v01 = decodePixel(c01.tile, c01.ix, c01.iy);
    const v11 = decodePixel(c11.tile, c11.ix, c11.iy);

    const anyValid = v00 ?? v10 ?? v01 ?? v11;
    if (anyValid === null || anyValid === undefined) return null;
    const safe = v => (v !== null && v !== undefined) ? v : anyValid;
    return safe(v00) * (1 - fx) * (1 - fy) + safe(v10) * fx * (1 - fy) +
        safe(v01) * (1 - fx) * fy + safe(v11) * fx * fy;
}

// Haversine distance formula inside worker
function getDistance(coord1, coord2) {
    const R = 6371000;
    const lat1 = coord1[1] * Math.PI / 180;
    const lat2 = coord2[1] * Math.PI / 180;
    const dLat = (coord2[1] - coord1[1]) * Math.PI / 180;
    const dLon = (coord2[0] - coord1[0]) * Math.PI / 180;
    const a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
        Math.cos(lat1) * Math.cos(lat2) *
        Math.sin(dLon / 2) * Math.sin(dLon / 2);
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    return R * c;
}

function densifyCoords(coords, maxSpacing = 15.0) {
    if (coords.length < 2) return coords;
    const dense = [coords[0]];
    for (let i = 0; i < coords.length - 1; i++) {
        const p1 = coords[i], p2 = coords[i + 1];
        const d = getDistance(p1, p2);
        if (d > maxSpacing) {
            const numDivisions = Math.ceil(d / maxSpacing);
            for (let k = 1; k < numDivisions; k++) {
                const t = k / numDivisions;
                dense.push([
                    p1[0] + t * (p2[0] - p1[0]),
                    p1[1] + t * (p2[1] - p1[1])
                ]);
            }
        }
        dense.push(p2);
    }
    return dense;
}

function smoothElevationsForWay(elevations, coords) {
    if (elevations.length < 2) return elevations;
    const smoothed = [...elevations];

    // Pass 1: Remove single-point spikes where a point jumps relative to both neighbors
    for (let pass = 0; pass < 2; pass++) {
        for (let i = 1; i < smoothed.length - 1; i++) {
            const v = smoothed[i], prev = smoothed[i - 1], next = smoothed[i + 1];
            if (v == null || prev == null || next == null) continue;
            const d1 = getDistance(coords[i - 1], coords[i]);
            const d2 = getDistance(coords[i], coords[i + 1]);
            const rise1 = Math.abs(v - prev);
            const rise2 = Math.abs(v - next);
            if (d1 > 0 && d2 > 0 && (rise1 / d1 > 0.25) && (rise2 / d2 > 0.25)) {
                smoothed[i] = (prev + next) / 2;
            }
        }
    }

    // Pass 2: Clamp single-step cliff artifacts (e.g. edge-of-tile or step jumps where step > 25% gradient)
    for (let i = 1; i < smoothed.length; i++) {
        if (smoothed[i] == null || smoothed[i - 1] == null) continue;
        const d = getDistance(coords[i - 1], coords[i]);
        if (d > 0) {
            const maxDelta = d * 0.25; // max 25% road gradient between consecutive densified points
            const delta = smoothed[i] - smoothed[i - 1];
            if (Math.abs(delta) > maxDelta) {
                smoothed[i] = smoothed[i - 1] + Math.sign(delta) * maxDelta;
            }
        }
    }

    // Pass 3: Windowed moving average
    const result = [];
    for (let i = 0; i < smoothed.length; i++) {
        let sum = 0, count = 0;
        for (let k = -2; k <= 2; k++) {
            const idx = Math.min(Math.max(i + k, 0), smoothed.length - 1);
            if (smoothed[idx] != null) {
                sum += smoothed[idx];
                count++;
            }
        }
        result.push(count > 0 ? sum / count : smoothed[i]);
    }
    return result;
}

function getElevationAtPoint(p, denseCoords, smoothedElevs) {
    if (denseCoords.length < 2) return smoothedElevs[0] ?? null;
    let bestIdx = 0;
    let minD = Infinity;
    for (let i = 0; i < denseCoords.length - 1; i++) {
        const p1 = denseCoords[i], p2 = denseCoords[i + 1];
        const dx = p2[0] - p1[0], dy = p2[1] - p1[1];
        const lenSq = dx * dx + dy * dy;
        if (lenSq === 0) continue;
        let t = ((p[0] - p1[0]) * dx + (p[1] - p1[1]) * dy) / lenSq;
        t = Math.max(0, Math.min(1, t));
        const proj = [p1[0] + t * dx, p1[1] + t * dy];
        const dist = getDistance(p, proj);
        if (dist < minD) {
            minD = dist;
            bestIdx = i;
        }
    }
    const p1 = denseCoords[bestIdx], p2 = denseCoords[bestIdx + 1];
    const dx = p2[0] - p1[0], dy = p2[1] - p1[1];
    const lenSq = dx * dx + dy * dy;
    let t = 0;
    if (lenSq > 0) {
        t = ((p[0] - p1[0]) * dx + (p[1] - p1[1]) * dy) / lenSq;
        t = Math.max(0, Math.min(1, t));
    }
    const e1 = smoothedElevs[bestIdx];
    const e2 = smoothedElevs[bestIdx + 1];
    if (e1 != null && e2 != null) return e1 + t * (e2 - e1);
    return e1 ?? e2 ?? null;
}

function splitWayIntoSegments(coords, wayId, maxLen = 80.0) {
    const segments = [];
    if (coords.length < 2) return segments;
    const cumDists = [0];
    let totalDist = 0;
    for (let i = 0; i < coords.length - 1; i++) {
        totalDist += getDistance(coords[i], coords[i + 1]);
        cumDists.push(totalDist);
    }
    if (totalDist <= 0.1) return segments;
    const numSegs = Math.ceil(totalDist / maxLen);
    const segLen = totalDist / numSegs;

    function getPointAtDist(d) {
        if (d <= 0) return { pt: coords[0], idx: 0 };
        if (d >= totalDist) return { pt: coords[coords.length - 1], idx: coords.length - 2 };
        let lo = 0, hi = cumDists.length - 1;
        while (lo < hi) {
            const mid = (lo + hi) >> 1;
            if (cumDists[mid] < d) lo = mid + 1; else hi = mid;
        }
        const idx = lo - 1;
        const p1 = coords[idx], p2 = coords[idx + 1];
        const segD = cumDists[idx + 1] - cumDists[idx];
        const t = segD > 0 ? (d - cumDists[idx]) / segD : 0;
        return {
            pt: [p1[0] + t * (p2[0] - p1[0]), p1[1] + t * (p2[1] - p1[1])],
            idx: idx
        };
    }

    for (let s = 0; s < numSegs; s++) {
        const startD = s * segLen;
        const endD = (s + 1) * segLen;
        const midD = (startD + endD) / 2;
        const segCoords = [getPointAtDist(startD).pt];
        for (let i = 1; i < coords.length - 1; i++) {
            if (cumDists[i] > startD && cumDists[i] < endD) {
                segCoords.push(coords[i]);
            }
        }
        segCoords.push(getPointAtDist(endD).pt);
        segments.push({
            id: `${wayId}_${s}`,
            coordinates: segCoords,
            distance: segLen,
            centerDist: midD,
            totalWayDist: totalDist
        });
    }
    return segments;
}

async function computeWaysGrades(ways, zoom = 15) {
    const uniqueCoordsMap = new Map();
    const uniqueCoordsArray = [];
    const getCoordKey = (coord) => `${coord[0].toFixed(6)},${coord[1].toFixed(6)}`;

    // Densify coordinates and gather unique coordinates
    for (const wayItem of ways) {
        wayItem.denseCoords = densifyCoords(wayItem.geomCoords, 15.0);
        for (const coord of wayItem.denseCoords) {
            const key = getCoordKey(coord);
            if (!uniqueCoordsMap.has(key)) {
                uniqueCoordsMap.set(key, uniqueCoordsArray.length);
                uniqueCoordsArray.push(coord);
            }
        }
    }

    // Determine tiles needed - ensure both primary tile and all potential bilinear neighbors are pre-fetched
    const tilesNeeded = new Set();
    for (const coord of uniqueCoordsArray) {
        const { tileX, tileY, pxX, pxY } = lngLatToTilePixel(coord[0], coord[1], zoom);
        tilesNeeded.add(`${zoom}/${tileX}/${tileY}`);
        if (pxX >= 254) tilesNeeded.add(`${zoom}/${tileX + 1}/${tileY}`);
        if (pxY >= 254) tilesNeeded.add(`${zoom}/${tileX}/${tileY + 1}`);
        if (pxX >= 254 && pxY >= 254) tilesNeeded.add(`${zoom}/${tileX + 1}/${tileY + 1}`);
    }

    // Fetch tiles and cache (deduplicating concurrent fetches)
    const localCache = new Map();
    await Promise.all([...tilesNeeded].map(async (key) => {
        const entry = await fetchDemTile(key);
        if (entry) {
            localCache.set(key, entry);
        }
    }));

    // Sample unique elevations
    const uniqueElevations = new Array(uniqueCoordsArray.length).fill(null);
    for (let i = 0; i < uniqueCoordsArray.length; i++) {
        const { tileX, tileY, pxX, pxY } = lngLatToTilePixel(uniqueCoordsArray[i][0], uniqueCoordsArray[i][1], zoom);
        uniqueElevations[i] = sampleElevationSync(localCache, zoom, tileX, tileY, pxX, pxY);
        }

        // Process ways and compute segments
        const allProcessedSegments = [];
        for (const wayItem of ways) {
            const denseElevs = wayItem.denseCoords.map(coord => {
                const key = getCoordKey(coord);
                return uniqueElevations[uniqueCoordsMap.get(key)] ?? null;
            });

            const smoothedElevs = smoothElevationsForWay(denseElevs, wayItem.denseCoords);
            const segments = splitWayIntoSegments(wayItem.geomCoords, wayItem.wayId);

            const cumDists = [0];
            let totalDist = 0;
            for (let i = 0; i < wayItem.geomCoords.length - 1; i++) {
                totalDist += getDistance(wayItem.geomCoords[i], wayItem.geomCoords[i + 1]);
                cumDists.push(totalDist);
            }

            function getPointAtDistInWorker(d) {
                const clampedD = Math.max(0, Math.min(totalDist, d));
                let lo = 0, hi = cumDists.length - 1;
                while (lo < hi) {
                    const mid = (lo + hi) >> 1;
                    if (cumDists[mid] < clampedD) lo = mid + 1; else hi = mid;
                }
                const idx = Math.max(0, lo - 1);
                const p1 = wayItem.geomCoords[idx], p2 = wayItem.geomCoords[idx + 1] ?? p1;
                const segD = cumDists[idx + 1] - cumDists[idx];
                const t = segD > 0 ? (clampedD - cumDists[idx]) / segD : 0;
                return [
                    p1[0] + t * (p2[0] - p1[0]),
                    p1[1] + t * (p2[1] - p1[1])
                ];
            }

            for (const seg of segments) {
                const baseline = Math.max(60.0, seg.distance);
                const dStart = Math.max(0, seg.centerDist - baseline / 2);
                const dEnd = Math.min(totalDist, seg.centerDist + baseline / 2);
                const coordStart = getPointAtDistInWorker(dStart);
                const coordEnd = getPointAtDistInWorker(dEnd);

                const elevStart = getElevationAtPoint(coordStart, wayItem.denseCoords, smoothedElevs);
                const elevEnd = getElevationAtPoint(coordEnd, wayItem.denseCoords, smoothedElevs);

                if (elevStart !== null && elevEnd !== null) {
                    const rise = Math.abs(elevEnd - elevStart);
                    const actualRun = Math.max(50.0, dEnd - dStart);
                    seg.gradePercent = (rise / actualRun) * 100;
                } else {
                    seg.gradePercent = 0;
                }
            }

            // Calculate robust overall grade using median of segments
            const validGrades = segments.map(s => s.gradePercent).filter(g => Number.isFinite(g) && g >= 0).sort((a, b) => a - b);
            const medianGrade = validGrades.length > 0 ? validGrades[Math.floor(validGrades.length / 2)] : 0;
            const threshold = Math.max(medianGrade * 2.2 + 2.5, 8.0);

            // Pass 1: Replace any anomalous segments where grade exceeds threshold or is physically improbable (>25%)
            for (let i = 0; i < segments.length; i++) {
                const seg = segments[i];
                if (seg.gradePercent > threshold || seg.gradePercent > 25.0) {
                    let leftGrade = null;
                    if (i > 0 && segments[i - 1].gradePercent <= threshold && segments[i - 1].gradePercent <= 25.0) {
                        leftGrade = segments[i - 1].gradePercent;
                    }
                    let rightGrade = null;
                    if (i < segments.length - 1 && segments[i + 1].gradePercent <= threshold && segments[i + 1].gradePercent <= 25.0) {
                        rightGrade = segments[i + 1].gradePercent;
                    }

                    if (leftGrade !== null && rightGrade !== null) {
                        seg.gradePercent = (leftGrade + rightGrade) / 2;
                    } else if (leftGrade !== null) {
                        seg.gradePercent = leftGrade;
                    } else if (rightGrade !== null) {
                        seg.gradePercent = rightGrade;
                    } else {
                        seg.gradePercent = Math.min(medianGrade, 25.0);
                    }
                }
                // Cap gradePercent to 25% (very steep road maximum)
                seg.gradePercent = Math.min(seg.gradePercent, 25.0);
                seg.grade = Math.min(seg.gradePercent, 15);

                const segElevStart = getElevationAtPoint(seg.coordinates[0], wayItem.denseCoords, smoothedElevs);
                const segElevEnd = getElevationAtPoint(seg.coordinates[seg.coordinates.length - 1], wayItem.denseCoords, smoothedElevs);
                if (segElevStart !== null && segElevEnd !== null && segElevStart > segElevEnd) {
                    seg.coordinates.reverse();
                }
            }
            allProcessedSegments.push({
                wayId: wayItem.wayId,
                segments: segments
            });
        }

        return allProcessedSegments;
}

const cancelledTileIds = new Set();

self.onmessage = async (e) => {
    const { id, type } = e.data;
    const zoom = 15;

    if (type === 'cancel-grade-tile') {
        cancelledTileIds.add(id);
        return;
    }

    if (type === 'build-grade-tile') {
        const { z, x, y } = e.data;
        const isCancelled = () => {
            if (cancelledTileIds.has(id)) {
                cancelledTileIds.delete(id);
                return true;
            }
            return false;
        };
        try {
            if (isCancelled()) return;
            const [{ Pbf, VectorTile, geojsonvt, fromGeojsonVt }, resp] = await Promise.all([
                getGradeMvtDeps(),
                fetch(`https://tiles.basemaps.cartocdn.com/vectortiles/carto.streets/v1/${z}/${x}/${y}.mvt`)
            ]);

            if (isCancelled()) return;
            if (!resp.ok) {
                const empty = new ArrayBuffer(0);
                self.postMessage({ id, type, buffer: empty }, [empty]);
                return;
            }

            const buf = await resp.arrayBuffer();
            if (isCancelled()) return;
            const tile = new VectorTile(new Pbf(buf));
            const transLayer = tile.layers.transportation;
            if (!transLayer || transLayer.length === 0) {
                const empty = new ArrayBuffer(0);
                self.postMessage({ id, type, buffer: empty }, [empty]);
                return;
            }

            const nameFeatures = [];
            const nameLayer = tile.layers.transportation_name;
            if (nameLayer) {
                for (let i = 0; i < nameLayer.length; i++) {
                    nameFeatures.push(nameLayer.feature(i).toGeoJSON(x, y, z));
                }
            }
            const nameEntries = buildSpatialNameIndex(nameFeatures);

            const workerWays = [];
            const roadNameMap = new Map();
            const seenTileRoads = new Set();

            for (let i = 0; i < transLayer.length; i++) {
                const tf = transLayer.feature(i);
                const props = tf.properties || {};
                if (!isRideableCartoRoad(props)) continue;

                const geo = tf.toGeoJSON(x, y, z);
                const geom = geo.geometry;
                if (!geom) continue;

                const parts = geom.type === 'LineString'
                    ? [geom.coordinates]
                    : (geom.type === 'MultiLineString' ? geom.coordinates : []);

                for (let pIdx = 0; pIdx < parts.length; pIdx++) {
                    const coords = parts[pIdx];
                    if (!coords || coords.length < 2) continue;
                    const dedupeKey = `${coords[0][0].toFixed(5)},${coords[0][1].toFixed(5)}_${coords[coords.length - 1][0].toFixed(5)},${coords[coords.length - 1][1].toFixed(5)}`;
                    if (seenTileRoads.has(dedupeKey)) continue;
                    seenTileRoads.add(dedupeKey);

                    const wayId = `${z}_${x}_${y}_${i}_${pIdx}`;
                    const stName = props.name || props.name_en || matchStreetNameInMemory(coords, nameEntries);
                    roadNameMap.set(wayId, stName);
                    workerWays.push({ wayId, geomCoords: coords });
                }
            }

            if (workerWays.length === 0) {
                const empty = new ArrayBuffer(0);
                self.postMessage({ id, type, buffer: empty }, [empty]);
                return;
            }

            propagateStreetNames(workerWays, roadNameMap);
            if (isCancelled()) return;

            const demZoom = Math.min(14, Math.max(12, z + 1));
            const processedWays = await computeWaysGrades(workerWays, demZoom);
            if (isCancelled()) return;

            const features = [];
            let featSeq = 1;
            for (const item of processedWays) {
                const stName = roadNameMap.get(item.wayId) || '';
                for (const seg of item.segments) {
                    const coords = seg.coordinates;
                    if (!coords || coords.length < 2) continue;
                    features.push({
                        type: 'Feature',
                        id: featSeq++,
                        geometry: { type: 'LineString', coordinates: coords },
                        properties: {
                            id: seg.id,
                            grade: seg.grade,
                            gradePercent: seg.gradePercent,
                            name: stName
                        }
                    });
                }
            }

            const tileIndex = geojsonvt(
                { type: 'FeatureCollection', features },
                { maxZoom: 14, indexMaxZoom: 14, indexMaxPoints: 0, extent: 4096, buffer: 64, tolerance: 2 }
            );
            const vtTile = tileIndex.getTile(z, x, y);
            const pbfOut = fromGeojsonVt({ 'grade-roads': vtTile || { features: [] } }, { extent: 4096, version: 2 });
            const outBuffer = pbfOut.buffer.slice(pbfOut.byteOffset, pbfOut.byteOffset + pbfOut.byteLength);
            self.postMessage({ id, type, buffer: outBuffer }, [outBuffer]);
        } catch (err) {
            self.postMessage({ id, type, error: err && err.message ? err.message : 'Tile error' });
        }
        return;
    }

    if (type === 'process-grade-ways') {
        const { ways } = e.data;
        const allProcessedSegments = await computeWaysGrades(ways, zoom);
        self.postMessage({ id, type, processedWays: allProcessedSegments });
        return;
    }

    // Legacy point-elevation query path (used by main route planner)
    const { coords } = e.data;
    const results = new Array(coords.length).fill(null);
    const tilesNeeded = new Set();
    for (const coord of coords) {
        const { tileX, tileY, pxX, pxY } = lngLatToTilePixel(coord[0], coord[1], zoom);
        tilesNeeded.add(`${zoom}/${tileX}/${tileY}`);
        if (pxX >= 254) tilesNeeded.add(`${zoom}/${tileX + 1}/${tileY}`);
        if (pxY >= 254) tilesNeeded.add(`${zoom}/${tileX}/${tileY + 1}`);
        if (pxX >= 254 && pxY >= 254) tilesNeeded.add(`${zoom}/${tileX + 1}/${tileY + 1}`);
    }

    const localCache = new Map();
    await Promise.all([...tilesNeeded].map(async (key) => {
        const entry = await fetchDemTile(key);
        if (entry) {
            localCache.set(key, entry);
        }
    }));

    for (let i = 0; i < coords.length; i++) {
        const { tileX, tileY, pxX, pxY } = lngLatToTilePixel(coords[i][0], coords[i][1], zoom);
        results[i] = sampleElevationSync(localCache, zoom, tileX, tileY, pxX, pxY);
    }

    self.postMessage({ id, elevations: results });
};
