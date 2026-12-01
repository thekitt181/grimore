import {
  computeVisibilityPolygon,
  computeVisibilityPolygonDirectional,
  rayHitSegment,
  type Point,
  type WallSegment as LosWall,
} from '@grimoire/fog-engine';
import type { Item, MapItem, TokenItem, WallSegment } from '@/systems/scene/types';
import { cellKey } from './store/mapStore';
import { getWalkPose, WALK_POSE_FRESH_MS } from '@/systems/scene/token/walkPoseBus';
import { isModularMap } from './library/modularKits';
import {
  collectSceneLights,
  itemLightSpec,
  type SceneLight,
} from '@/systems/scene/sceneLights';

export const DEFAULT_VISION_CELLS = 12;
export const DEFAULT_VISION_FT = DEFAULT_VISION_CELLS * 5;
/** Total vision cone width in degrees (centered on token facing). */
export const DEFAULT_VISION_ARC_DEG = 90;
/** 5e torch bright radius (20 ft) when the token has no darkvision. */
export const TORCH_VISION_CELLS = 4;
export const TORCH_VISION_FT = TORCH_VISION_CELLS * 5;

/** Explicit darkvision / special sight (visionRadius > 0). */
export function hasDarkvision(token: TokenItem): boolean {
  return (token.visionRadius ?? 0) > 0;
}

/**
 * First-person light/LOS radius in grid cells.
 * Darkvision uses the token’s visionRadius (e.g. 6 cells = 30 ft);
 * otherwise torch (20 ft / 4 cells).
 */
export function fpVisionCells(token: TokenItem): number {
  let cells = 1;
  if (hasDarkvision(token)) cells = Math.max(cells, token.visionRadius ?? DEFAULT_VISION_CELLS);
  const carried = itemLightSpec(token);
  if (carried) cells = Math.max(cells, Math.ceil(carried.totalFt / 5));
  return cells;
}

/** Sight range in feet — 30 ft darkvision → 30, torch → 20. */
export function fpVisionFeet(token: TokenItem): number {
  return fpVisionCells(token) * 5;
}

/** Exact map-pixel radius for FP full-light / pitch-black cutoff. */
export function fpVisionRadiusPx(token: TokenItem, gridSize: number): number {
  const grid = Math.max(1, gridSize || 96);
  return fpVisionCells(token) * grid;
}

/** Ignore hits closer than this so a token standing against a wall is not blinded. */
const WALL_HIT_EPSILON = 1.25;

export interface LosOptions {
  /** When true, vision is a forward arc based on token rotation (players). */
  directional?: boolean;
  /** Override wall list (e.g. visionWalls with gate openings punched). */
  walls?: LosWall[];
}

export function visionArcRad(token: TokenItem): number {
  const deg = token.visionArc ?? DEFAULT_VISION_ARC_DEG;
  return (Math.max(15, Math.min(360, deg)) * Math.PI) / 180;
}

function visionCells(token: TokenItem): number {
  return token.visionRadius ?? DEFAULT_VISION_CELLS;
}

export function visionFeet(token: TokenItem): number {
  return visionCells(token) * 5;
}

export function visionRadiusFromFeet(feet: number): number {
  return Math.max(0, feet) / 5;
}

/** Facing angle in map-local radians — matches rotate-handle math (0° = north/up). */
export function tokenFacingRad(token: TokenItem, map: MapItem): number {
  const deg = token.rotation - map.rotation;
  return (deg * Math.PI) / 180 - Math.PI / 2;
}

/** Mid-walk / look yaw so the cone matches the sprite, not a stale store heading. */
function withWalkVisionPose(token: TokenItem): TokenItem {
  const walk = getWalkPose(token.id);
  if (!walk || performance.now() - walk.at >= WALK_POSE_FRESH_MS) return token;
  return {
    ...token,
    x: walk.x,
    y: walk.y,
    rotation: walk.rotation ?? token.rotation,
  };
}

export function mapBoundaryWalls(width: number, height: number): WallSegment[] {
  return [
    { a: { x: 0, y: 0 }, b: { x: width, y: 0 } },
    { a: { x: width, y: 0 }, b: { x: width, y: height } },
    { a: { x: width, y: height }, b: { x: 0, y: height } },
    { a: { x: 0, y: height }, b: { x: 0, y: 0 } },
  ];
}

/** World center → map-local pixels (accounts for map rotation). */
export function worldToMapLocal(wx: number, wy: number, map: MapItem): Point {
  const cx = map.x + map.width / 2;
  const cy = map.y + map.height / 2;
  const rad = (-map.rotation * Math.PI) / 180;
  const dx = wx - cx;
  const dy = wy - cy;
  return {
    x: dx * Math.cos(rad) - dy * Math.sin(rad) + map.width / 2,
    y: dx * Math.sin(rad) + dy * Math.cos(rad) + map.height / 2,
  };
}

/** Map-local center → world pixels. */
export function mapLocalToWorld(localX: number, localY: number, map: MapItem): Point {
  const cx = map.x + map.width / 2;
  const cy = map.y + map.height / 2;
  const rad = (map.rotation * Math.PI) / 180;
  const lx = localX - map.width / 2;
  const ly = localY - map.height / 2;
  return {
    x: lx * Math.cos(rad) - ly * Math.sin(rad) + cx,
    y: lx * Math.sin(rad) + ly * Math.cos(rad) + cy,
  };
}

/**
 * Keep a token's footprint on the map IMAGE (artwork = map.width×height).
 * Grid offset only shifts drawn lines — this never uses grid cells as the rim.
 * `feetX/Y` are world top-left; returns clamped top-left.
 */
export function clampTokenFeetToMap(
  map: MapItem,
  feetX: number,
  feetY: number,
  tokenW: number,
  tokenH: number,
  inset = 0,
): { x: number; y: number } {
  const halfW = Math.max(1, tokenW / 2);
  const halfH = Math.max(1, tokenH / 2);
  const pad = Math.max(0, inset);
  const local = worldToMapLocal(feetX + halfW, feetY + halfH, map);
  // Image rect in map-local pixels (0,0)–(width,height).
  const imgW = map.width;
  const imgH = map.height;
  // Kit halls: clamp the *center*, not the token disc — Huge still walks a 4 m corridor.
  const keepX = isModularMap(map) ? kitWalkKeepPx(map) : halfW;
  const keepY = isModularMap(map) ? kitWalkKeepPx(map) : halfH;
  const minX = keepX + pad;
  const maxX = imgW - keepX - pad;
  const minY = keepY + pad;
  const maxY = imgH - keepY - pad;
  const cx = maxX < minX ? imgW / 2 : Math.min(maxX, Math.max(minX, local.x));
  const cy = maxY < minY ? imgH / 2 : Math.min(maxY, Math.max(minY, local.y));
  if (Math.abs(cx - local.x) < 1e-4 && Math.abs(cy - local.y) < 1e-4) {
    return { x: feetX, y: feetY };
  }
  const world = mapLocalToWorld(cx, cy, map);
  return { x: world.x - halfW, y: world.y - halfH };
}

export function allMapWalls(map: MapItem): WallSegment[] {
  return [...(map.walls ?? []), ...mapBoundaryWalls(map.width, map.height)];
}

/** Kenney/KayKit pieces share one revealed-cell set — keys are world grid, not per-AABB. */
export function usesWorldFogGrid(map: Pick<MapItem, 'modelUrl'>): boolean {
  return isModularMap(map);
}

export function worldFogCell(worldX: number, worldY: number, gridSize: number): { x: number; y: number } {
  const g = Math.max(1, gridSize);
  return { x: Math.floor(worldX / g), y: Math.floor(worldY / g) };
}

/** Token center in map-local pixels (accounts for map rotation). */
export function tokenMapOrigin(token: TokenItem, map: MapItem): Point {
  return worldToMapLocal(token.x + token.width / 2, token.y + token.height / 2, map);
}

export function tokenOnMap(token: TokenItem, map: MapItem): boolean {
  const { x, y } = tokenMapOrigin(token, map);
  return x >= -token.width && y >= -token.height && x <= map.width + token.width && y <= map.height + token.height;
}

/** Grid-aligned square footprint — used for legacy helpers only. */
export function visionBounds(
  token: TokenItem,
  map: MapItem,
  gridSize: number,
): { minX: number; minY: number; maxX: number; maxY: number } {
  const { x: cx, y: cy } = tokenMapOrigin(token, map);
  const cells = visionCells(token);
  const radiusPx = Math.max(1, cells) * gridSize;
  return {
    minX: Math.max(0, cx - radiusPx),
    minY: Math.max(0, cy - radiusPx),
    maxX: Math.min(map.width, cx + radiusPx),
    maxY: Math.min(map.height, cy + radiusPx),
  };
}

/** Lengthen a segment so fog rays cannot slip through a corner joint. */
function extendWall(wall: WallSegment, pad: number): WallSegment {
  const dx = wall.b.x - wall.a.x;
  const dy = wall.b.y - wall.a.y;
  const len = Math.hypot(dx, dy);
  if (len < 1e-6) return wall;
  const ux = (dx / len) * pad;
  const uy = (dy / len) * pad;
  return {
    a: { x: wall.a.x - ux, y: wall.a.y - uy },
    b: { x: wall.b.x + ux, y: wall.b.y + uy },
  };
}

export function losWalls(map: MapItem): LosWall[] {
  const drawn = map.dungeon
    ? (map.walls ?? []).map((wall) => extendWall(wall, 2))
    : (map.walls ?? []);
  // Kit pieces share open joins. The image box is not a wall — it was cutting the cone off at the seam.
  if (isModularMap(map)) return drawn;
  return [...drawn, ...mapBoundaryWalls(map.width, map.height)];
}

/** Other kit pieces' real walls, in this map's local space, so the cone still stops on stone. */
export function modularNeighborLosWalls(
  map: MapItem,
  items: Record<string, Item> | Item[],
): LosWall[] {
  if (!isModularMap(map)) return [];
  const list = Array.isArray(items) ? items : Object.values(items);
  const out: LosWall[] = [];
  for (const other of list) {
    if (other.type !== 'map' || other.id === map.id || !isModularMap(other)) continue;
    for (const wall of other.walls ?? []) {
      const aW = mapLocalToWorld(wall.a.x, wall.a.y, other);
      const bW = mapLocalToWorld(wall.b.x, wall.b.y, other);
      out.push({
        a: worldToMapLocal(aW.x, aW.y, map),
        b: worldToMapLocal(bW.x, bW.y, map),
      });
    }
  }
  return out;
}

export function sceneLosWalls(map: MapItem, items: Record<string, Item> | Item[]): LosWall[] {
  return [...losWalls(map), ...modularNeighborLosWalls(map, items)];
}

function modularVisionReaches(token: TokenItem, map: MapItem): boolean {
  const origin = tokenMapOrigin(token, map);
  const radius = Math.max(map.gridSize, visionCells(token) * map.gridSize);
  const cx = Math.min(map.width, Math.max(0, origin.x));
  const cy = Math.min(map.height, Math.max(0, origin.y));
  return Math.hypot(origin.x - cx, origin.y - cy) <= radius;
}

function parseCellKey(key: string): { x: number; y: number } | null {
  const comma = key.indexOf(',');
  if (comma <= 0) return null;
  const x = Number(key.slice(0, comma));
  const y = Number(key.slice(comma + 1));
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return { x, y };
}

/**
 * On a generated dungeon, explored squares stay fogged when a red wall
 * sits between them and every vision token. Other maps are unchanged.
 */
export function revealedCellsPastDungeonWalls(
  map: MapItem,
  revealedCells: Set<string>,
  tokens: TokenItem[],
  gridSize: number,
  wallsOverride?: LosWall[],
): Set<string> {
  if (!map.dungeon || tokens.length === 0 || revealedCells.size === 0 || gridSize <= 0) {
    return revealedCells;
  }
  const walls = wallsOverride ?? losWalls(map);
  const origins = tokens.map((token) => tokenMapOrigin(token, map));
  const kept = new Set<string>();
  const worldGrid = usesWorldFogGrid(map);
  for (const key of revealedCells) {
    const cell = parseCellKey(key);
    if (!cell) continue;
    let px = (cell.x + 0.5) * gridSize;
    let py = (cell.y + 0.5) * gridSize;
    if (worldGrid) {
      const local = worldToMapLocal(px, py, map);
      px = local.x;
      py = local.y;
    }
    if (origins.some((origin) => !wallBlocksPoint(origin, px, py, walls))) kept.add(key);
  }
  return kept;
}

/** True when a drawn wall (or the map edge) sits between the origin and the point. */
export function wallBlocksPoint(origin: Point, px: number, py: number, walls: LosWall[]): boolean {
  const dx = px - origin.x;
  const dy = py - origin.y;
  const dist = Math.hypot(dx, dy);
  if (dist < 1e-6) return false;
  const dirX = dx / dist;
  const dirY = dy / dist;
  for (const wall of walls) {
    const t = rayHitSegment(origin, dirX, dirY, wall);
    if (t !== null && t > WALL_HIT_EPSILON && t < dist - 0.5) return true;
  }
  return false;
}

/** Distance from point to a finite wall segment. */
export function distPointToWallSegment(p: Point, wall: LosWall): number {
  const abx = wall.b.x - wall.a.x;
  const aby = wall.b.y - wall.a.y;
  const len2 = abx * abx + aby * aby;
  if (len2 < 1e-8) return Math.hypot(p.x - wall.a.x, p.y - wall.a.y);
  let t = ((p.x - wall.a.x) * abx + (p.y - wall.a.y) * aby) / len2;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(p.x - (wall.a.x + t * abx), p.y - (wall.a.y + t * aby));
}

/**
 * FP capsule vs red walls / closed doors.
 * Sized like a Medium creature (~¼ cell) so Large+ tokens still fit 5 ft corridors,
 * while centerline hits still stop clipping through solid walls and shut doors.
 */
export function fpWallBodyRadius(map: MapItem): number {
  const cell = Math.max(8, map.gridSize || 96);
  // Keep under half a cell so a 1-square corridor stays walkable at the centerline.
  return Math.min(cell * 0.22, 20) + Math.max(2, cell * 0.04);
}

/** Kenney/KayKit keep — token art size does not fill the hall. */
export function kitWalkKeepPx(map: MapItem): number {
  const cell = Math.max(8, map.gridSize || 96);
  return Math.min(cell * 0.18, 16);
}

/**
 * Solid FP / movement collision against red walls (and map edges).
 * Unlike wallBlocksPoint (LOS), this uses a body radius and no large near-hit epsilon,
 * so you cannot slip through on small steps while hugging a wall.
 */
export function wallBlocksMovement(
  from: Point,
  to: Point,
  walls: LosWall[],
  radius: number,
): boolean {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const dist = Math.hypot(dx, dy);
  const r = Math.max(0, radius);

  // Crossing the wall centerline (tiny epsilon only — LOS epsilon lets FP clip through).
  if (dist > 1e-6) {
    const dirX = dx / dist;
    const dirY = dy / dist;
    for (const wall of walls) {
      const t = rayHitSegment(from, dirX, dirY, wall);
      if (t !== null && t >= 0.02 && t <= dist - 0.02) return true;
    }
  }

  // Body radius: block when the destination presses deeper into a wall than the start.
  for (const wall of walls) {
    const d0 = distPointToWallSegment(from, wall);
    const d1 = distPointToWallSegment(to, wall);
    if (d1 < r && d1 < d0 - 0.05) return true;
  }

  return false;
}

/** Tokens on this map that contribute line-of-sight. */
export function getVisionTokens(
  items: Record<string, Item>,
  selectedIds: string[],
  isGM: boolean,
  userId: string | null,
  map: MapItem,
): TokenItem[] {
  const visibleOnMap = (t: TokenItem) =>
    t.type === 'token' && t.visible !== false && (
      tokenOnMap(t, map) || (isModularMap(map) && modularVisionReaches(t, map))
    );

  if (isGM) {
    if (selectedIds.length === 0) return [];
    return selectedIds
      .map((id) => items[id])
      .filter((i): i is TokenItem => i?.type === 'token' && visibleOnMap(i))
      .map(withWalkVisionPose);
  }

  const uid = userId?.trim() ?? '';
  const selectedTokens = selectedIds
    .map((id) => items[id])
    .filter((i): i is TokenItem => {
      if (i?.type !== 'token' || !visibleOnMap(i)) return false;
      const owner = i.ownerId?.trim() ?? '';
      return !owner || owner === uid;
    });

  // Explicit selection wins over assignment (pick which PC drives vision).
  if (selectedTokens.length > 0) return selectedTokens.map(withWalkVisionPose);

  if (!uid) return [];

  return Object.values(items)
    .filter((i): i is TokenItem => i.type === 'token' && visibleOnMap(i) && i.ownerId?.trim() === uid)
    .map(withWalkVisionPose);
}

export function viewerCanSeeLight(
  origin: Point,
  light: SceneLight,
  map: MapItem,
  walls: LosWall[],
): boolean {
  const lo = worldToMapLocal(light.wx, light.wy, map);
  return !wallBlocksPoint(origin, lo.x, lo.y, walls);
}

export function lightsVisibleToViewers(
  map: MapItem,
  items: Record<string, Item>,
  viewers: TokenItem[],
  walls: LosWall[],
  punchAll = false,
): SceneLight[] {
  const lights = collectSceneLights(items, map);
  if (punchAll) return lights;
  if (viewers.length === 0) return [];
  return lights.filter((light) =>
    viewers.some((token) => viewerCanSeeLight(tokenMapOrigin(token, map), light, map, walls)),
  );
}

export function lightLosPolygons(
  map: MapItem,
  items: Record<string, Item>,
  viewers: TokenItem[],
  walls: LosWall[],
  punchAll = false,
): { bright: Point[][]; dim: Point[][] } {
  const grid = Math.max(1, map.gridSize);
  const bright: Point[][] = [];
  const dim: Point[][] = [];
  for (const light of lightsVisibleToViewers(map, items, viewers, walls, punchAll)) {
    const origin = worldToMapLocal(light.wx, light.wy, map);
    const brightR = Math.max(grid * 0.5, (light.brightFt / 5) * grid);
    const totalR = Math.max(brightR, (light.totalFt / 5) * grid);
    bright.push(computeVisibilityPolygon(origin, walls, brightR));
    if (totalR > brightR + 1) {
      dim.push(computeVisibilityPolygon(origin, walls, totalR));
    }
  }
  return { bright, dim };
}

export function addLightVisibleCells(
  cells: Set<string>,
  map: MapItem,
  items: Record<string, Item>,
  viewers: TokenItem[],
  gridSize: number,
  walls: LosWall[],
): void {
  const lights = lightsVisibleToViewers(map, items, viewers, walls, false);
  if (lights.length === 0) return;
  const cols = Math.ceil(map.width / gridSize);
  const rows = Math.ceil(map.height / gridSize);
  for (const light of lights) {
    const origin = worldToMapLocal(light.wx, light.wy, map);
    const radiusPx = Math.max(gridSize, (light.totalFt / 5) * gridSize);
    if (usesWorldFogGrid(map)) {
      const originW = mapLocalToWorld(origin.x, origin.y, map);
      const x0 = Math.floor((originW.x - radiusPx) / gridSize);
      const y0 = Math.floor((originW.y - radiusPx) / gridSize);
      const x1 = Math.ceil((originW.x + radiusPx) / gridSize) - 1;
      const y1 = Math.ceil((originW.y + radiusPx) / gridSize) - 1;
      for (let cx = x0; cx <= x1; cx++) {
        for (let cy = y0; cy <= y1; cy++) {
          const samples = cellSamplePoints(cx, cy, gridSize).map((p) =>
            worldToMapLocal(p.x, p.y, map),
          );
          if (samples.every((p) => p.x < 0 || p.y < 0 || p.x > map.width || p.y > map.height)) {
            continue;
          }
          if (samples.some((p) => pointVisibleFromOrigin(origin, p.x, p.y, radiusPx, 0, Math.PI, false, walls))) {
            cells.add(cellKey(cx, cy));
          }
        }
      }
      continue;
    }
    const x0 = Math.max(0, Math.floor((origin.x - radiusPx) / gridSize));
    const y0 = Math.max(0, Math.floor((origin.y - radiusPx) / gridSize));
    const x1 = Math.min(cols - 1, Math.ceil((origin.x + radiusPx) / gridSize) - 1);
    const y1 = Math.min(rows - 1, Math.ceil((origin.y + radiusPx) / gridSize) - 1);
    for (let cx = x0; cx <= x1; cx++) {
      for (let cy = y0; cy <= y1; cy++) {
        const samples = cellSamplePoints(cx, cy, gridSize);
        if (samples.some((p) => pointVisibleFromOrigin(origin, p.x, p.y, radiusPx, 0, Math.PI, false, walls))) {
          cells.add(cellKey(cx, cy));
        }
      }
    }
  }
}

/** Vision polygons clipped by drawn walls and the map boundary. */
export function losPolygons(
  map: MapItem,
  tokens: TokenItem[],
  gridSize: number,
  options: LosOptions = {},
): Point[][] {
  if (tokens.length === 0) return [];
  const directional = options.directional ?? false;
  const walls = options.walls ?? losWalls(map);

  return tokens.map((token) => {
    const origin = tokenMapOrigin(token, map);
    const radius = Math.max(gridSize, visionCells(token) * gridSize);
    const arc = visionArcRad(token);
    if (directional && arc < Math.PI * 2 - 0.01) {
      return computeVisibilityPolygonDirectional(
        origin,
        walls,
        radius,
        tokenFacingRad(token, map),
        arc,
      );
    }
    return computeVisibilityPolygon(origin, walls, radius);
  });
}

function normalizeAngle(a: number): number {
  let n = a % (2 * Math.PI);
  if (n <= -Math.PI) n += 2 * Math.PI;
  if (n > Math.PI) n -= 2 * Math.PI;
  return n;
}

function angleInArc(angle: number, facing: number, halfArc: number): boolean {
  return Math.abs(normalizeAngle(angle - facing)) <= halfArc + 1e-9;
}

function pointVisibleFromOrigin(
  origin: Point,
  px: number,
  py: number,
  radiusPx: number,
  facing: number,
  halfArc: number,
  directional: boolean,
  walls: LosWall[],
): boolean {
  const dx = px - origin.x;
  const dy = py - origin.y;
  const dist = Math.hypot(dx, dy);
  if (dist < 1e-6) return true;
  if (dist > radiusPx + 1e-6) return false;
  if (directional && !angleInArc(Math.atan2(dy, dx), facing, halfArc)) return false;
  if (wallBlocksPoint(origin, px, py, walls)) return false;
  return true;
}

function cellSamplePoints(cx: number, cy: number, gridSize: number): Point[] {
  const x = cx * gridSize;
  const y = cy * gridSize;
  const g = gridSize;
  return [
    { x: x + g / 2, y: y + g / 2 },
    { x: x + g * 0.25, y: y + g * 0.25 },
    { x: x + g * 0.75, y: y + g * 0.25 },
    { x: x + g * 0.75, y: y + g * 0.75 },
    { x: x + g * 0.25, y: y + g * 0.75 },
  ];
}

/** Rasterize vision to grid cells, stopping at drawn walls. */
function computeLosVisibleCellKeys(
  map: MapItem,
  tokens: TokenItem[],
  gridSize: number,
  options: LosOptions = {},
): Set<string> {
  if (tokens.length === 0) return new Set();

  const cells = new Set<string>();
  const cols = Math.ceil(map.width / gridSize);
  const rows = Math.ceil(map.height / gridSize);
  const directional = options.directional ?? false;
  const walls = options.walls ?? losWalls(map);

  for (const token of tokens) {
    const origin = tokenMapOrigin(token, map);
    const radiusPx = Math.max(gridSize, visionCells(token) * gridSize);
    const facing = tokenFacingRad(token, map);
    const halfArc = visionArcRad(token) / 2;

    if (usesWorldFogGrid(map)) {
      const originW = mapLocalToWorld(origin.x, origin.y, map);
      const x0 = Math.floor((originW.x - radiusPx) / gridSize);
      const y0 = Math.floor((originW.y - radiusPx) / gridSize);
      const x1 = Math.ceil((originW.x + radiusPx) / gridSize) - 1;
      const y1 = Math.ceil((originW.y + radiusPx) / gridSize) - 1;
      for (let cx = x0; cx <= x1; cx++) {
        for (let cy = y0; cy <= y1; cy++) {
          const samples = cellSamplePoints(cx, cy, gridSize).map((p) =>
            worldToMapLocal(p.x, p.y, map),
          );
          if (samples.every((p) => p.x < 0 || p.y < 0 || p.x > map.width || p.y > map.height)) {
            continue;
          }
          const visible = samples.some((p) =>
            pointVisibleFromOrigin(
              origin,
              p.x,
              p.y,
              radiusPx,
              facing,
              halfArc,
              directional,
              walls,
            ),
          );
          if (visible) cells.add(cellKey(cx, cy));
        }
      }
      continue;
    }

    const x0 = Math.max(0, Math.floor((origin.x - radiusPx) / gridSize));
    const y0 = Math.max(0, Math.floor((origin.y - radiusPx) / gridSize));
    const x1 = Math.min(cols - 1, Math.ceil((origin.x + radiusPx) / gridSize) - 1);
    const y1 = Math.min(rows - 1, Math.ceil((origin.y + radiusPx) / gridSize) - 1);

    for (let cx = x0; cx <= x1; cx++) {
      for (let cy = y0; cy <= y1; cy++) {
        const samples = cellSamplePoints(cx, cy, gridSize);
        const visible = samples.some((p) =>
          pointVisibleFromOrigin(
            origin,
            p.x,
            p.y,
            radiusPx,
            facing,
            halfArc,
            directional,
            walls,
          ),
        );
        if (visible) cells.add(cellKey(cx, cy));
      }
    }
  }
  return cells;
}

const losCellCache = new Map<string, Set<string>>();
const LOS_CACHE_MAX = 64;

function wallsSignature(map: MapItem): string {
  return (map.walls ?? [])
    .map((w) => `${w.a.x.toFixed(0)},${w.a.y.toFixed(0)}>${w.b.x.toFixed(0)},${w.b.y.toFixed(0)}`)
    .join('|');
}

function tokensSignature(map: MapItem, tokens: TokenItem[]): string {
  return tokens.map((t) => {
    const o = tokenMapOrigin(t, map);
    return `${t.id}:${o.x.toFixed(1)}:${o.y.toFixed(1)}:${t.rotation.toFixed(1)}:${visionCells(t)}:${t.visionArc ?? DEFAULT_VISION_ARC_DEG}`;
  }).join(';');
}

function trimLosCache(): void {
  while (losCellCache.size > LOS_CACHE_MAX) {
    const first = losCellCache.keys().next().value;
    if (first == null) break;
    losCellCache.delete(first);
  }
}

/** Cached LOS raster — keyed by map geometry + token positions (safe across drag frames). */
export function losVisibleCellKeys(
  map: MapItem,
  tokens: TokenItem[],
  gridSize: number,
  options: LosOptions = {},
): Set<string> {
  const directional = options.directional ?? false;
  const wallKey = options.walls
    ? options.walls.map((w) => `${w.a.x.toFixed(0)},${w.a.y.toFixed(0)}>${w.b.x.toFixed(0)},${w.b.y.toFixed(0)}`).join('|')
    : wallsSignature(map);
  const key = `${map.id}|${gridSize}|${directional ? 1 : 0}|${wallKey}|${tokensSignature(map, tokens)}`;
  const hit = losCellCache.get(key);
  if (hit) return hit;

  const cells = computeLosVisibleCellKeys(map, tokens, gridSize, options);
  losCellCache.set(key, cells);
  trimLosCache();
  return cells;
}

export function clearLosCellCache(): void {
  losCellCache.clear();
}

/** Grid cells a token overlaps on a map (map-local coordinates). */
export function tokenOccupiedCellKeys(
  token: TokenItem,
  map: MapItem,
  gridSize: number,
): Set<string> {
  const { x: cx, y: cy } = tokenMapOrigin(token, map);
  const minX = cx - token.width / 2;
  const maxX = cx + token.width / 2;
  const minY = cy - token.height / 2;
  const maxY = cy + token.height / 2;
  const keys = new Set<string>();
  if (usesWorldFogGrid(map)) {
    const a = mapLocalToWorld(minX, minY, map);
    const b = mapLocalToWorld(maxX, maxY, map);
    const x0 = Math.floor(Math.min(a.x, b.x) / gridSize);
    const y0 = Math.floor(Math.min(a.y, b.y) / gridSize);
    const x1 = Math.floor(Math.max(a.x, b.x) / gridSize);
    const y1 = Math.floor(Math.max(a.y, b.y) / gridSize);
    for (let x = x0; x <= x1; x++) {
      for (let y = y0; y <= y1; y++) keys.add(cellKey(x, y));
    }
    return keys;
  }
  const cols = Math.ceil(map.width / gridSize);
  const rows = Math.ceil(map.height / gridSize);
  const x0 = Math.max(0, Math.floor(minX / gridSize));
  const y0 = Math.max(0, Math.floor(minY / gridSize));
  const x1 = Math.min(cols - 1, Math.floor(maxX / gridSize));
  const y1 = Math.min(rows - 1, Math.floor(maxY / gridSize));
  for (let x = x0; x <= x1; x++) {
    for (let y = y0; y <= y1; y++) {
      keys.add(cellKey(x, y));
    }
  }
  return keys;
}

/** True when this player has an assigned or selected token driving vision. */
export function playerHasVisionSource(
  items: Record<string, Item>,
  userId: string | null,
  selectedIds: string[],
  map: MapItem,
): boolean {
  return getVisionTokens(items, selectedIds, false, userId, map).length > 0;
}

/** Cells currently visible via assigned/selected token LOS (for token visibility). */
export function playerTokenLosCells(
  map: MapItem,
  items: Record<string, Item>,
  userId: string | null,
  selectedIds: string[],
  gridSize: number,
): Set<string> {
  const tokens = getVisionTokens(items, selectedIds, false, userId, map);
  if (tokens.length === 0) return new Set();
  const walls = sceneLosWalls(map, items);
  const cells = losVisibleCellKeys(map, tokens, gridSize, { directional: true, walls });
  addLightVisibleCells(cells, map, items, tokens, gridSize, walls);
  return cells;
}

/** Cells a player can see — only when they have a vision source (assigned or selected token). */
export function playerSeenCellKeys(
  revealedCells: Set<string>,
  map: MapItem,
  items: Record<string, Item>,
  userId: string | null,
  selectedIds: string[],
  gridSize: number,
): Set<string> {
  if (!playerHasVisionSource(items, userId, selectedIds, map)) {
    return new Set();
  }
  return playerVisibleCells(revealedCells, map, items, userId, selectedIds, gridSize);
}

/** Whether a player may render this token while fog is active. */
export function isTokenVisibleToPlayer(
  token: TokenItem,
  map: MapItem,
  seenCells: Set<string>,
): boolean {
  if (seenCells.size === 0 || !tokenOnMap(token, map)) return false;
  for (const key of tokenOccupiedCellKeys(token, map, map.gridSize)) {
    if (seenCells.has(key)) return true;
  }
  return false;
}

/** Cells a player can see: live token LOS plus GM-revealed (explored) cells. */
export function playerVisibleCells(
  revealedCells: Set<string>,
  map: MapItem,
  items: Record<string, Item>,
  userId: string | null,
  selectedIds: string[],
  gridSize: number,
): Set<string> {
  const tokens = getVisionTokens(items, selectedIds, false, userId, map);
  const walls = sceneLosWalls(map, items);
  const los = losVisibleCellKeys(map, tokens, gridSize, { directional: true, walls });
  const visible = new Set(revealedCellsPastDungeonWalls(map, revealedCells, tokens, gridSize));
  for (const k of los) visible.add(k);
  addLightVisibleCells(visible, map, items, tokens, gridSize, walls);
  return visible;
}

/** GM fog preview: revealed cells + optional LOS from selected tokens. */
export function gmVisibleCells(
  revealedCells: Set<string>,
  map: MapItem,
  items: Record<string, Item>,
  selectedIds: string[],
  gridSize: number,
): Set<string> {
  const tokens = getVisionTokens(items, selectedIds, true, null, map);
  const walls = sceneLosWalls(map, items);
  const visible = new Set(revealedCellsPastDungeonWalls(map, revealedCells, tokens, gridSize));
  for (const k of losVisibleCellKeys(map, tokens, gridSize, { directional: true, walls })) {
    visible.add(k);
  }
  addLightVisibleCells(visible, map, items, tokens, gridSize, walls);
  return visible;
}
