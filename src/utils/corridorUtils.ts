import { TrafficSegment, NaturalCorridorPackage } from '../types/traffic';
import { downloadFile } from './exportUtils';

/**
 * Length of a segment in miles: the stored length, else the milepoint span, else the length of its drawn line.
 * Real sections are often a few hundredths of a mile, so there is no minimum and no rounding here.
 */
export function segmentMiles(s: Pick<TrafficSegment, 'mileageLength' | 'logmileStart' | 'logmileEnd' | 'coordinates'>): number {
  const stored = Number(s.mileageLength); // Parquet files hold this column as text
  if (stored > 0) return stored;
  const span = Math.abs((Number(s.logmileEnd) || 0) - (Number(s.logmileStart) || 0));
  if (span > 0) return span;
  const rad = Math.PI / 180;
  let miles = 0;
  for (let i = 1; i < (s.coordinates?.length ?? 0); i++) {
    const [x1, y1] = s.coordinates[i - 1], [x2, y2] = s.coordinates[i];
    miles += 3958.8 * Math.hypot((x2 - x1) * rad * Math.cos(((y1 + y2) / 2) * rad), (y2 - y1) * rad);
  }
  return miles;
}

/**
 * Finds all adjacent and connected surrounding segments along a travelway
 */
export function findSurroundingSegments(
  rootSegment: TrafficSegment, 
  allSegments: TrafficSegment[], 
  hops: number = 2
): TrafficSegment[] {
  const visited = new Set<string>([rootSegment.id]);
  const queue: { segment: TrafficSegment; depth: number }[] = [{ segment: rootSegment, depth: 0 }];
  const results: TrafficSegment[] = [rootSegment];

  while (queue.length > 0) {
    const { segment, depth } = queue.shift()!;
    if (depth >= hops) continue;

    // 1. Direct topology links (connectedSegmentIds)
    const connectedIds = segment.connectedSegmentIds || [];
    for (const cid of connectedIds) {
      if (!visited.has(cid)) {
        visited.add(cid);
        const nextSeg = allSegments.find((s) => s.id === cid);
        if (nextSeg) {
          results.push(nextSeg);
          queue.push({ segment: nextSeg, depth: depth + 1 });
        }
      }
    }

    // 2. Route & milepost proximity (same route within 15 miles)
    const sameRouteSegments = allSegments.filter(
      (s) => s.route === segment.route && 
             s.stateCode === segment.stateCode && 
             !visited.has(s.id) &&
             (Math.abs(s.logmileStart - segment.logmileEnd) < 15 || Math.abs(s.logmileEnd - segment.logmileStart) < 15)
    );

    for (const s of sameRouteSegments) {
      visited.add(s.id);
      results.push(s);
      queue.push({ segment: s, depth: depth + 1 });
    }
  }

  // Sort sequentially by logmileStart if available
  return results.sort((a, b) => a.logmileStart - b.logmileStart);
}

/**
 * Builds a comprehensive Natural Corridor Package with weighted AADT and VMT metrics
 */
export function buildNaturalCorridorPackage(
  selectedSegments: TrafficSegment[],
  stateCode: string
): NaturalCorridorPackage {
  if (selectedSegments.length === 0) {
    throw new Error('No segments selected for corridor package.');
  }

  const routeName = selectedSegments[0].route;
  const isMultiRoute = selectedSegments.some((s) => s.route !== routeName);
  const corridorName = isMultiRoute 
    ? `Linked Multi-Route Regional Network (${selectedSegments.length} Segments)` 
    : `${routeName} Continuous Highway Corridor`;

  const totalMileage = selectedSegments.reduce((sum, s) => {
    const len = segmentMiles(s);
    return sum + len;
  }, 0);

  const totalDailyVmt = selectedSegments.reduce((sum, s) => {
    const len = segmentMiles(s);
    return sum + (s.aadtCurrent * len);
  }, 0);

  const weightedAadt = totalMileage > 0 ? Math.round(totalDailyVmt / totalMileage) : 0;

  const totalTruckVmt = selectedSegments.reduce((sum, s) => {
    const len = segmentMiles(s);
    return sum + (s.commercialAadt * len);
  }, 0);

  const avgTruckPercent = totalDailyVmt > 0 
    ? Math.round((totalTruckVmt / totalDailyVmt) * 1000) / 10 
    : 0;

  const startMilepost = Math.min(...selectedSegments.map((s) => s.logmileStart));
  const endMilepost = Math.max(...selectedSegments.map((s) => s.logmileEnd));
  const primaryCounties = Array.from(new Set(selectedSegments.map((s) => s.county)));

  return {
    id: `corridor-${routeName.replace(/[^a-zA-Z0-9]/g, '')}-${Date.now()}`,
    corridorName,
    stateCode,
    segments: selectedSegments,
    totalMileage: Math.round(totalMileage * 100) / 100,
    weightedAadt,
    totalDailyVmt: Math.round(totalDailyVmt),
    avgTruckPercent,
    startMilepost,
    endMilepost,
    primaryCounties,
    timestamp: new Date().toISOString()
  };
}

/**
 * Exports Natural Corridor Package as GeoJSON FeatureCollection
 */
export function exportCorridorToGeoJSON(pkg: NaturalCorridorPackage): string {
  const geojson = {
    type: 'FeatureCollection',
    corridorMetadata: {
      corridorName: pkg.corridorName,
      stateCode: pkg.stateCode,
      totalMileageMiles: pkg.totalMileage,
      weightedAverageAadt: pkg.weightedAadt,
      dailyVehicleMilesTraveledVMT: pkg.totalDailyVmt,
      averageTruckPercent: pkg.avgTruckPercent,
      segmentCount: pkg.segments.length,
      countiesTraversed: pkg.primaryCounties,
      exportedAt: pkg.timestamp
    },
    features: pkg.segments.map((s, idx) => ({
      type: 'Feature',
      id: s.id,
      geometry: {
        type: 'LineString',
        coordinates: s.coordinates
      },
      properties: {
        sequenceIndex: idx + 1,
        route: s.route,
        county: s.county,
        description: s.description,
        aadtCurrent: s.aadtCurrent,
        commercialAadt: s.commercialAadt,
        commercialPercent: s.commercialPercent,
        mileageLength: Math.round(segmentMiles(s) * 1000) / 1000,
        segmentVmt: Math.round(s.aadtCurrent * segmentMiles(s)),
        logmileStart: s.logmileStart,
        logmileEnd: s.logmileEnd,
        lanes: s.lanes,
        functionalClass: s.functionalClass
      }
    }))
  };

  return JSON.stringify(geojson, null, 2);
}

/**
 * Exports Natural Corridor Package as CSV
 */
export function exportCorridorToCSV(pkg: NaturalCorridorPackage): string {
  const metaLines = [
    `# CORRIDOR NAME: ${pkg.corridorName}`,
    `# STATE: ${pkg.stateCode}`,
    `# TOTAL CORRIDOR LENGTH: ${pkg.totalMileage} miles`,
    `# WEIGHTED AVERAGE AADT: ${pkg.weightedAadt} vpd`,
    `# DAILY VEHICLE MILES TRAVELED (VMT): ${pkg.totalDailyVmt.toLocaleString()}`,
    `# AVERAGE TRUCK PERCENT: ${pkg.avgTruckPercent}%`,
    `# COUNTIES: ${pkg.primaryCounties.join(', ')}`,
    `# EXPORTED AT: ${pkg.timestamp}`,
    ''
  ];

  const headers = [
    'Seq',
    'Segment ID',
    'Route',
    'County',
    'Description',
    'Length (mi)',
    '2024 AADT',
    'Commercial AADT',
    'Truck %',
    'Segment Daily VMT',
    'Lanes',
    'Speed Limit',
    'Logmile Start',
    'Logmile End'
  ];

  const rows = pkg.segments.map((s, i) => [
    i + 1,
    `"${s.id}"`,
    `"${s.route}"`,
    `"${s.county}"`,
    `"${s.description.replace(/"/g, '""')}"`,
    Math.round(segmentMiles(s) * 1000) / 1000,
    s.aadtCurrent,
    s.commercialAadt,
    s.commercialPercent,
    Math.round(s.aadtCurrent * segmentMiles(s)),
    s.lanes,
    s.speedLimit,
    s.logmileStart,
    s.logmileEnd
  ]);

  return [...metaLines, headers.join(','), ...rows.map((r) => r.join(','))].join('\n');
}
