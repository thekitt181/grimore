import type { Server as HttpServer } from 'http';
import type { Socket } from 'socket.io';
import { Server } from 'socket.io';
import { sanitizeSceneMediaUrls } from '../services/sessionMediaStorage';
import { getAuthUserIdFromRequest } from '../lib/sessionAuth';
import { resolveAuthUser } from '../lib/authUserCache';
import { prisma, readPrisma } from '../lib/prisma';
import type { Prisma } from '@prisma/client';
import {
  setRoomUsers,
  getRoomUsers,
  getSessionFog,
  getSessionItems,
  parseSessionItemsCache,
  getSessionMapFocus,
  getSessionSpellEffects,
  getSessionQuests,
  setSessionItems,
  setSessionMapFocus,
  setSessionSpellEffects,
  setSessionQuests,
} from '../lib/redis';
import {
  dedupeSessionUsers,
  type ServerToClientEvents,
  type ClientToServerEvents,
  type SessionUser,
  TokenMovePayload,
  TokenPlacePayload,
  TokenHpPayload,
  TokenTypePayload,
  TokenRotatePayload,
  TokenHidePayload,
  TokenDeletePayload,
  TokenConditionPayload,
  FogUpdatePayload,
  FogSyncPayload,
  FogActivePayload,
  LootPlayerTakePayload,
  WallExtrudePayload,
  MapMovePayload,
  MapResizePayload,
  MapLockPayload,
  MapHidePayload,
  MapDeletePayload,
  MapGridStylePayload,
  MapGridOffsetPayload,
  MapFocusPayload,
  MapPingPayload,
  ItemAddPayload,
  ItemUpdatePayload,
  ItemRemovePayload,
  ItemsSyncPayload,
  ModelAssetChunkPayload,
  ModelAssetRequestPayload,
  TokenConditionsPayload,
  TokenAuraPayload,
  DrawingAddPayload,
  DrawingRemovePayload,
  DrawingClearPayload,
  InitiativeSyncPayload,
  QuestSyncPayload,
  QuestEntry,
  QuestNote,
  InitiativePayload,
  HpUpdatePayload,
  DiceRollPayload,
  SceneChangePayload,
  HandoutRevealPayload,
  ChatMessagePayload,
  SpellEffectSyncPayload,
  SpellEffectReminderPayload,
  PropInteractRequestPayload,
  PropInteractResolvePayload,
  StatsEventPayload,
  StatsDocSyncPayload,
  StatsSyncRequestPayload,
} from '@grimoire/shared';
import { setCompendiumSocketServer } from '../services/compendiumBroadcast';
import { startRollBridge, stopRollBridge, isRollBridgeActive, resolveRollBridgeUserId } from '../services/ddb/ddbRollBridge';
import { persistSessionFogCache } from '../lib/fogSessionCache';
import { isClientOriginAllowed } from '../lib/clientOrigins';
import { cacheItemAdd, cacheItemRemove, cacheItemUpdate } from '../lib/sessionItemsCache';
import { bindVoiceSocketHandlers, dropSocketFromVoice } from './voiceChat';
import { bindSessionRecapHandlers } from './sessionRecap';

/** Last quest board, so a player tick cannot add or rename quests. */
interface QuestBoard {
  quests: QuestEntry[];
  locations: string[];
}

const sessionQuests = new Map<string, QuestBoard>();

/** Last initiative board — GM owns turn clock; players may only patch HP/conditions. */
const sessionInitiative = new Map<string, InitiativeSyncPayload>();

function mergePlayerInitiativeHp(
  prev: InitiativeSyncPayload,
  incoming: InitiativeSyncPayload,
): InitiativeSyncPayload {
  const byId = new Map(incoming.combatants.map((c) => [c.id, c]));
  return {
    ...prev,
    sessionId: incoming.sessionId,
    combatants: prev.combatants.map((c) => {
      const patch = byId.get(c.id);
      if (!patch) return c;
      return {
        ...c,
        hp: patch.hp,
        maxHp: patch.maxHp,
        tempHp: patch.tempHp,
        conditions: patch.conditions,
        hideHpFromPlayers: patch.hideHpFromPlayers,
      };
    }),
  };
}

function sanitizeQuestBoard(rawQuests: QuestEntry[], rawLocations: unknown): QuestBoard {
  const seenIds = new Set<string>();
  const draft: QuestEntry[] = [];
  for (const quest of rawQuests.slice(0, 40)) {
    if (!quest || typeof quest.id !== 'string' || typeof quest.title !== 'string') continue;
    const id = quest.id.trim().slice(0, 80);
    const title = quest.title.trim().slice(0, 120);
    const location = (typeof quest.location === 'string' ? quest.location : 'General').trim().slice(0, 40) || 'General';
    if (!id || !title || seenIds.has(id)) continue;
    seenIds.add(id);
    draft.push({ id, title, location, done: Boolean(quest.done), notes: sanitizeNotes(quest.notes).slice(0, 20) });
  }

  const locations: string[] = [];
  const seenNames = new Set<string>();
  const pushLocation = (name: string) => {
    const trimmed = name.trim().slice(0, 40);
    const key = trimmed.toLowerCase();
    if (!trimmed || seenNames.has(key)) return;
    seenNames.add(key);
    locations.push(trimmed);
  };
  if (Array.isArray(rawLocations)) {
    for (const name of rawLocations.slice(0, 24)) {
      if (typeof name === 'string') pushLocation(name);
    }
  }
  for (const quest of draft) pushLocation(quest.location);

  const quests = draft.map((quest) => {
    const location = locations.find((name) => name.toLowerCase() === quest.location.toLowerCase()) ?? quest.location;
    return location === quest.location ? quest : { ...quest, location };
  });
  return { quests, locations };
}

function sanitizeNotes(raw: unknown): QuestNote[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const notes: QuestNote[] = [];
  for (const note of raw.slice(0, 80)) {
    if (!note || typeof note !== 'object') continue;
    const row = note as { id?: unknown; text?: unknown; author?: unknown; at?: unknown };
    if (typeof row.id !== 'string' || typeof row.text !== 'string') continue;
    const id = row.id.trim().slice(0, 80);
    const text = row.text.trim().slice(0, 280);
    if (!id || !text || seen.has(id)) continue;
    seen.add(id);
    const author = (typeof row.author === 'string' ? row.author : 'Player').trim().slice(0, 40) || 'Player';
    const at = typeof row.at === 'number' && Number.isFinite(row.at) ? row.at : Date.now();
    notes.push({ id, text, author, at });
  }
  return notes;
}

function mergeQuestNotes(previous: QuestNote[], incoming: QuestNote[]): QuestNote[] {
  const incomingIds = new Set(incoming.map((note) => note.id));
  const kept = previous.filter((note) => incomingIds.has(note.id));
  const known = new Set(previous.map((note) => note.id));
  const added = incoming.filter((note) => !known.has(note.id));
  return [...kept, ...added].slice(0, 20);
}

function mergePlayerQuestTicks(previous: QuestBoard, incoming: QuestEntry[]): QuestBoard {
  const byId = new Map(incoming.map((quest) => [quest.id, quest]));
  return {
    locations: previous.locations,
    quests: previous.quests.map((quest) => {
      const next = byId.get(quest.id);
      if (!next) return quest;
      return {
        ...quest,
        done: Boolean(next.done),
        notes: mergeQuestNotes(quest.notes ?? [], next.notes ?? []),
      };
    }),
  };
}
/** Per-session fog active flag (GM toggles off during prep). */
const sessionFogActive = new Map<string, boolean>();
type SessionLootPolicy = {
  playersCanLoot: boolean;
  lootLevel: number | null;
  lootMin: number;
  lootMax: number;
  lootBookOnly: boolean;
};
const sessionLootPolicy = new Map<string, SessionLootPolicy>();
const DEFAULT_LOOT_POLICY: SessionLootPolicy = {
  playersCanLoot: false,
  lootLevel: null,
  lootMin: 1,
  lootMax: 6,
  lootBookOnly: false,
};

function clampLootInt(value: number, fallback: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

function mergeLootPolicy(payload: LootPlayerTakePayload, prev?: SessionLootPolicy): SessionLootPolicy {
  const base = prev ?? DEFAULT_LOOT_POLICY;
  const lootMin = payload.lootMin != null ? clampLootInt(payload.lootMin, base.lootMin, 1, 20) : base.lootMin;
  const lootMax = payload.lootMax != null ? clampLootInt(payload.lootMax, base.lootMax, 1, 20) : base.lootMax;
  let lootLevel = base.lootLevel;
  if (payload.lootLevel !== undefined) {
    lootLevel = payload.lootLevel == null ? null : clampLootInt(payload.lootLevel, 1, 1, 20);
  }
  return {
    playersCanLoot: Boolean(payload.playersCanLoot),
    lootLevel,
    lootMin: Math.min(lootMin, lootMax),
    lootMax: Math.max(lootMin, lootMax),
    lootBookOnly: payload.lootBookOnly !== undefined ? Boolean(payload.lootBookOnly) : base.lootBookOnly,
  };
}
/** Per-session 3D wall extrude settings (so players see the same walls as the GM). */
const sessionWallExtrude = new Map<string, Omit<WallExtrudePayload, 'sessionId'>>();
/** Last GM map focus (active map + viewport) for joining players. */
const sessionMapFocus = new Map<string, MapFocusPayload>();

function isJoinedSession(socket: Socket, sessionId: string): boolean {
  return socket.data['sessionId'] === sessionId;
}

function isSessionGM(socket: Socket): boolean {
  return socket.data['role'] === 'GM';
}

function stripCastVfxTriggers(payload: SpellEffectSyncPayload): SpellEffectSyncPayload {
  return {
    ...payload,
    effects: payload.effects.map(({ triggerCastVfx: _t, ...effect }) => effect),
  };
}

async function hydrateSessionFromCache(socket: Socket, sessionId: string): Promise<void> {
  // First check if there's an active scene for the session
  const gameSession = await readPrisma.gameSession.findUnique({
    where: { id: sessionId },
    include: { campaign: true },
  });
  
  let sceneItems: unknown[] | undefined;
  let sceneFogData: unknown;
  let sceneActiveMapId: string | null | undefined;
  let sceneUpdatedAt = 0;

  if (gameSession?.activeSceneId) {
    const activeScene = await readPrisma.scene.findUnique({
      where: { id: gameSession.activeSceneId },
    });
    if (activeScene) {
      sceneItems = Array.isArray(activeScene.items) ? activeScene.items : [];
      sceneFogData = activeScene.fogData;
      sceneActiveMapId = activeScene.activeMapId;
      sceneUpdatedAt = activeScene.updatedAt?.getTime?.() ?? 0;
    }
  }

  // Then get cache as fallback
  const [cachedFog, cachedItemsRaw, cachedFocusRaw, cachedEffectsRaw, cachedQuestsRaw] = await Promise.all([
    getSessionFog(sessionId),
    getSessionItems(sessionId),
    getSessionMapFocus(sessionId),
    getSessionSpellEffects(sessionId),
    getSessionQuests(sessionId),
  ]);

  // Use scene data if available, else cache
  const fogData = sceneFogData ?? cachedFog ?? '[]';
  socket.emit('fog:sync', { sessionId, fogData });

  let mapFocus: MapFocusPayload | undefined;
  if (cachedFocusRaw) {
    try {
      mapFocus = JSON.parse(cachedFocusRaw) as MapFocusPayload;
      sessionMapFocus.set(sessionId, mapFocus);
    } catch {
      /* ignore */
    }
  }
  if (!mapFocus) {
    mapFocus = sessionMapFocus.get(sessionId);
  }

  const emitMapFocus = () => {
    if (mapFocus) socket.emit('map:focus', mapFocus);
  };

  const cached = parseSessionItemsCache(cachedItemsRaw);

  const sceneList = Array.isArray(sceneItems) ? sceneItems : null;
  const sceneLen = sceneList?.length ?? 0;
  const cacheItems = cached.items;
  const cacheLen = cacheItems?.length ?? 0;
  const cacheAt = cached.at;
  // Prefer the newer snapshot. Untimestamped Redis (at=0) loses to a saved scene so
  // a deleted dungeon sitting in cache cannot beat the DB table the GM already cleaned.
  const items: unknown[] =
    cacheLen > 0 && cacheAt >= sceneUpdatedAt
      ? cacheItems!
      : sceneLen > 0
        ? sceneList!
        : (cacheItems ?? sceneList ?? []);

  const activeMapId = sceneActiveMapId ?? mapFocus?.mapId ?? null;

  socket.emit('items:sync', { sessionId, items, activeMapId });
  emitMapFocus();

  if (cachedEffectsRaw) {
    try {
      const payload = JSON.parse(cachedEffectsRaw) as SpellEffectSyncPayload;
      socket.emit('effect:sync', { ...payload, sessionId });
    } catch {
      /* ignore corrupt cache */
    }
  }

  if (cachedQuestsRaw) {
    try {
      const payload = JSON.parse(cachedQuestsRaw) as QuestSyncPayload;
      const board = sanitizeQuestBoard(payload.quests ?? [], payload.locations);
      sessionQuests.set(sessionId, board);
      socket.emit('quest:sync', { sessionId, ...board });
    } catch {
      /* ignore corrupt cache */
    }
  }

  const initiative = sessionInitiative.get(sessionId);
  if (initiative) {
    socket.emit('initiative:sync', initiative);
  }
}

function cacheSessionFog(
  sessionId: string,
  payload: { fogData?: string; added?: string[]; removed?: string[] },
): void {
  void persistSessionFogCache(sessionId, payload);
}

function cacheSessionItems(sessionId: string, items: unknown[]): void {
  void setSessionItems(sessionId, JSON.stringify(items));
}

function userHasOtherSocketInRoom(
  io: Server,
  sessionId: string,
  userId: string,
  exceptSocketId: string,
): boolean {
  const room = io.sockets.adapter.rooms.get(sessionId);
  if (!room) return false;
  for (const socketId of room) {
    if (socketId === exceptSocketId) continue;
    const peer = io.sockets.sockets.get(socketId);
    if (peer?.data['userId'] === userId) return true;
  }
  return false;
}

export function initSocket(httpServer: HttpServer): Server {
  const io = new Server<ClientToServerEvents, ServerToClientEvents>(httpServer, {
    cors: {
      origin: (origin, callback) => {
        if (isClientOriginAllowed(origin)) {
          callback(null, true);
        } else {
          console.warn(`[Socket] CORS blocked origin: ${origin ?? '(none)'}`);
          callback(new Error('CORS blocked'));
        }
      },
      credentials: true,
    },
    transports: ['polling', 'websocket'],
    pingTimeout: 120_000,
    pingInterval: 25_000,
    connectTimeout: 90_000,
    maxHttpBufferSize: 1e7,
  });

  // ─── Auth middleware ─────────────────────────────────────────────────────────
  io.use(async (socket, next) => {
    try {
      const token = socket.handshake.auth['token'] as string | undefined;
      const authUserId = await getAuthUserIdFromRequest(socket.request.headers, token);
      if (!authUserId) return next(new Error('Missing auth token'));

      const user = await resolveAuthUser(authUserId);

      socket.data['userId'] = user.id;
      socket.data['username'] = user.username;
      socket.data['avatarUrl'] = user.avatarUrl ?? undefined;

      next();
    } catch (err) {
      next(new Error('Authentication failed'));
    }
  });

  // ─── Connection handler ──────────────────────────────────────────────────────
  io.on('connection', (socket) => {
    const userId = socket.data['userId'] as string;
    const username = socket.data['username'] as string;

    console.log(`[Socket] User ${username} (${userId}) connected`);
    bindVoiceSocketHandlers(io, socket);
    bindSessionRecapHandlers(io, socket);

    // ── Join session room ────────────────────────────────────────────────────
    socket.on('session:join', async ({ sessionId, campaignId }) => {
      try {
        const member = await readPrisma.campaignMember.findFirst({
          where: { campaignId, userId },
          include: { campaign: { select: { gmId: true } } },
        });

        if (!member) {
          socket.emit('error', { message: 'Not a member of this campaign' });
          return;
        }

        const gameSession = await readPrisma.gameSession.findFirst({
          where: { id: sessionId, campaignId },
        });
        if (!gameSession) {
          socket.emit('error', { message: 'Session not found in this campaign' });
          return;
        }

        const prevSessionId = socket.data['sessionId'] as string | undefined;
        if (prevSessionId && prevSessionId !== sessionId) {
          socket.leave(prevSessionId);
        }

        const role: 'GM' | 'PLAYER' = member.campaign.gmId === userId ? 'GM' : 'PLAYER';
        const avatarUrl = socket.data['avatarUrl'] as string | undefined;
        const sessionUser: SessionUser = { id: userId, username, avatarUrl, role };

        socket.join(sessionId);
        socket.data['sessionId'] = sessionId;
        socket.data['role'] = role;

        const fogActive = sessionFogActive.get(sessionId) ?? false;
        const lootPolicy = sessionLootPolicy.get(sessionId) ?? DEFAULT_LOOT_POLICY;
        const wallExtrude = sessionWallExtrude.get(sessionId);

        // Fast ack — client shows Live before slower roster / DDB work.
        socket.emit('session:roomState', { users: [sessionUser], fogActive });
        socket.emit('fog:active', { sessionId, active: fogActive });
        socket.emit('loot:player-take', { sessionId, ...lootPolicy });
        if (wallExtrude) {
          socket.emit('map:wallExtrude', { sessionId, ...wallExtrude });
        }
        void hydrateSessionFromCache(socket, sessionId);

        void getRoomUsers(sessionId)
          .then((currentUsers) => setRoomUsers(sessionId, [...new Set([...currentUsers, userId])]))
          .catch((redisErr) => console.warn('[Socket] Redis room tracking skipped:', redisErr));

        if (!userHasOtherSocketInRoom(io, sessionId, userId, socket.id)) {
          socket.to(sessionId).emit('session:userJoined', { sessionId, user: sessionUser });
        }

        // Refresh full online roster (non-blocking for join ack).
        try {
          const allSocketIds = io.sockets.adapter.rooms.get(sessionId);
          const connectedUsers: SessionUser[] = [];

          if (allSocketIds) {
            const uidBySocket = new Map<string, string>();
            const uniqueUserIds = new Set<string>();
            for (const socketId of allSocketIds) {
              const s = io.sockets.sockets.get(socketId);
              const uid = s?.data['userId'] as string | undefined;
              if (!uid) continue;
              uidBySocket.set(socketId, uid);
              uniqueUserIds.add(uid);
            }

            if (uniqueUserIds.size > 0) {
              const memberRecords = await readPrisma.campaignMember.findMany({
                where: { campaignId, userId: { in: [...uniqueUserIds] } },
                include: { campaign: { select: { gmId: true } } },
              });
              const memberByUserId = new Map(memberRecords.map((m) => [m.userId, m]));

              for (const socketId of allSocketIds) {
                const s = io.sockets.sockets.get(socketId);
                const uid = uidBySocket.get(socketId);
                if (!s || !uid) continue;
                const memberRecord = memberByUserId.get(uid);
                if (memberRecord) {
                  connectedUsers.push({
                    id: uid,
                    username: s.data['username'] as string,
                    avatarUrl: s.data['avatarUrl'] as string | undefined,
                    role: memberRecord.campaign.gmId === uid ? 'GM' : 'PLAYER',
                  });
                }
              }
            }
          }

          const roster = dedupeSessionUsers(
            connectedUsers.length > 0 ? connectedUsers : [sessionUser],
          );
          socket.emit('session:roomState', { users: roster, fogActive });
        } catch (rosterErr) {
          console.warn('[Socket] room roster refresh failed:', rosterErr);
        }

        void (async () => {
          try {
            const ddbLink = await readPrisma.ddbCampaignLink.findUnique({ where: { campaignId } });
            if (!ddbLink) return;
            const bridgeUserId = await resolveRollBridgeUserId(campaignId);
            if (bridgeUserId) {
              void startRollBridge(io, sessionId, bridgeUserId, ddbLink.ddbCampaignId);
            } else {
              console.warn(
                '[DDB] roll bridge: campaign linked to DDB but GM has no linked account or roll bridge is off',
              );
            }
          } catch (ddbErr) {
            console.warn('[Socket] DDB bridge setup failed:', ddbErr);
          }
        })();
      } catch (err) {
        console.error('[Socket] session:join error:', err);
        socket.emit('error', { message: 'Failed to join session' });
      }
    });

    socket.on('session:leave', ({ sessionId }) => {
      dropSocketFromVoice(io, socket);
      socket.leave(sessionId);
      socket.to(sessionId).emit('session:userLeft', { sessionId, userId });
    });

    socket.on('session:requestHydrate', ({ sessionId }) => {
      if (!isJoinedSession(socket, sessionId)) return;
      void hydrateSessionFromCache(socket, sessionId);
    });

    // ── Generic scene items (unified editor) — relay only; clients persist locally ──
    socket.on('item:add', async (payload: ItemAddPayload) => {
      if (!isJoinedSession(socket, payload.sessionId)) return;
      void cacheItemAdd(payload);
      socket.to(payload.sessionId).emit('item:add', payload);

      // Save to active scene if it exists
      try {
        const session = await readPrisma.gameSession.findUnique({
          where: { id: payload.sessionId }
        });
        if (session?.activeSceneId) {
          const scene = await readPrisma.scene.findUnique({
            where: { id: session.activeSceneId }
          });
          if (scene) {
            let items: any[] = Array.isArray(scene.items) ? [...scene.items] : [];
            // Check if item exists and replace, else add
            const idx = items.findIndex((i: any) => (i as any).id === (payload.item as any).id);
            if (idx >= 0) {
              items[idx] = payload.item as any;
            } else {
              items.push(payload.item as any);
            }
            await prisma.scene.update({
              where: { id: session.activeSceneId },
              data: { items: items as Prisma.InputJsonValue }
            });
          }
        }
      } catch (err) {
        console.error('[Socket] Failed to save item add to scene:', err);
      }
    });
    socket.on('item:update', async (payload: ItemUpdatePayload) => {
      if (!isJoinedSession(socket, payload.sessionId)) return;
      // Live FP / prop streams: relay only — never touch Redis (was starving the room).
      socket.to(payload.sessionId).emit('item:update', payload);
      if (payload.live) return;
      void cacheItemUpdate(payload);
      const isLiveWalkPose = payload.patches.every(({ patch }) => {
        const p = patch as Record<string, unknown>;
        const keys = Object.keys(p);
        const hasPos = keys.includes('x') || keys.includes('y');
        return hasPos && keys.every((k) =>
          k === 'x' || k === 'y' || k === 'rotation' || k === 'gridCol' || k === 'gridRow'
        );
      });
      if (isLiveWalkPose) return;

      // Save to active scene if it exists
      try {
        const session = await readPrisma.gameSession.findUnique({
          where: { id: payload.sessionId }
        });
        if (session?.activeSceneId) {
          const scene = await readPrisma.scene.findUnique({
            where: { id: session.activeSceneId }
          });
          if (scene) {
            let items = Array.isArray(scene.items) ? [...scene.items] : [];
            for (const { id, patch } of payload.patches) {
              const idx = items.findIndex((i: any) => (i as any).id === id);
              if (idx >= 0) {
                items[idx] = { ...(items[idx] as any), ...(patch as any) };
              }
            }
            await prisma.scene.update({
              where: { id: session.activeSceneId },
              data: { items: items as Prisma.InputJsonValue }
            });
          }
        }
      } catch (err) {
        console.error('[Socket] Failed to save item updates to scene:', err);
      }
    });
    socket.on('item:remove', async (payload: ItemRemovePayload) => {
      if (!isJoinedSession(socket, payload.sessionId)) return;
      void cacheItemRemove(payload);
      socket.to(payload.sessionId).emit('item:remove', payload);

      // Save to active scene if it exists
      try {
        const session = await readPrisma.gameSession.findUnique({
          where: { id: payload.sessionId }
        });
        if (session?.activeSceneId) {
          const scene = await readPrisma.scene.findUnique({
            where: { id: session.activeSceneId }
          });
          if (scene) {
            let items = Array.isArray(scene.items) ? [...scene.items] : [];
            const removeSet = new Set(payload.ids);
            items = items.filter((i: any) => !removeSet.has(i.id));
            await prisma.scene.update({
              where: { id: session.activeSceneId },
              data: { items: items as Prisma.InputJsonValue }
            });
          }
        }
      } catch (err) {
        console.error('[Socket] Failed to save item remove to scene:', err);
      }
    });
    socket.on('items:sync', async (payload: ItemsSyncPayload) => {
      if (!isJoinedSession(socket, payload.sessionId)) return;
      if (!isSessionGM(socket)) return;
      cacheSessionItems(payload.sessionId, payload.items);
      socket.to(payload.sessionId).emit('items:sync', payload);
      
      // Save to active scene if it exists
      try {
        const session = await readPrisma.gameSession.findUnique({
        where: { id: payload.sessionId }
      });
      if (session?.activeSceneId) {
        await prisma.scene.update({
          where: { id: session.activeSceneId },
          data: { 
            items: payload.items as Prisma.InputJsonValue,
            activeMapId: payload.activeMapId
          }
        });
      }
      } catch (err) {
        console.error('[Socket] Failed to save items to scene:', err);
      }
    });

    socket.on('model:request', (payload: ModelAssetRequestPayload) => {
      if (!isJoinedSession(socket, payload.sessionId)) return;
      socket.to(payload.sessionId).emit('model:request', payload);
    });

    socket.on('model:chunk', (payload: ModelAssetChunkPayload) => {
      if (!isJoinedSession(socket, payload.sessionId)) return;
      if (!isSessionGM(socket)) return;
      socket.to(payload.sessionId).emit('model:chunk', payload);
    });

    const relayToken = <T extends { sessionId: string }>(event: string) => {
      socket.on(event as any, (payload: T) => {
        if (!isJoinedSession(socket, payload.sessionId)) return;
        socket.to(payload.sessionId).emit(event as any, payload);
      });
    };
    relayToken<TokenPlacePayload>('token:place');
    socket.on('token:move', (payload: TokenMovePayload) => {
      if (!isJoinedSession(socket, payload.sessionId)) return;
      void cacheItemUpdate({
        sessionId: payload.sessionId,
        patches: [{
          id: payload.tokenId,
          patch: {
            gridCol: payload.gridCol,
            gridRow: payload.gridRow,
            x: payload.x,
            y: payload.y,
          },
        }],
      });
      socket.to(payload.sessionId).emit('token:move', payload);
    });
    // High-rate FP / drag pose — relay only (no scene cache / DB write).
    socket.on('token:live', (payload: {
      sessionId: string;
      tokenId: string;
      x: number;
      y: number;
      rotation: number;
    }) => {
      if (!isJoinedSession(socket, payload.sessionId)) return;
      socket.to(payload.sessionId).emit('token:live', payload);
    });
    // Dedicated FP walk channel — relay only (look-around-class realtime for feet).
    relayToken<{
      sessionId: string;
      tokenId: string;
      x: number;
      y: number;
      rotation: number;
      gridCol: number;
      gridRow: number;
    }>('fp:pose');
    relayToken<TokenHpPayload>('token:hp');
    relayToken<TokenTypePayload>('token:type');
    // Look-around + FP walk (optional x/y on same event).
    socket.on('token:rotate', (payload: TokenRotatePayload) => {
      if (!isJoinedSession(socket, payload.sessionId)) return;
      socket.to(payload.sessionId).emit('token:rotate', payload);
    });
    relayToken<TokenHidePayload>('token:hide');
    relayToken<TokenDeletePayload>('token:delete');
    relayToken<TokenConditionPayload>('token:condition');

    socket.on('prop:interactRequest', (payload: PropInteractRequestPayload) => {
      if (!isJoinedSession(socket, payload.sessionId)) return;
      socket.to(payload.sessionId).emit('prop:interactRequest', payload);
    });

    socket.on('prop:interactResolve', (payload: PropInteractResolvePayload) => {
      if (!isJoinedSession(socket, payload.sessionId)) return;
      if (!isSessionGM(socket)) return;
      socket.to(payload.sessionId).emit('prop:interactResolve', payload);
    });

    socket.on('stats:event', (payload: StatsEventPayload) => {
      if (!isJoinedSession(socket, payload.sessionId)) return;
      // Relay to everyone else in the room (sender already applied locally).
      socket.to(payload.sessionId).emit('stats:event', payload);
    });

    socket.on('stats:doc', (payload: StatsDocSyncPayload) => {
      if (!isJoinedSession(socket, payload.sessionId)) return;
      socket.to(payload.sessionId).emit('stats:doc', payload);
    });

    socket.on('stats:syncRequest', (payload: StatsSyncRequestPayload) => {
      if (!isJoinedSession(socket, payload.sessionId)) return;
      socket.to(payload.sessionId).emit('stats:syncRequest', payload);
    });

    // ── Map ──────────────────────────────────────────────────────────────────
    socket.on('map:tokenMove', (payload: TokenMovePayload) => {
      if (!isJoinedSession(socket, payload.sessionId)) return;
      socket.to(payload.sessionId).emit('map:tokenMove', payload);
    });

    socket.on('map:fogUpdate', async (payload: FogUpdatePayload) => {
      if (!isJoinedSession(socket, payload.sessionId)) return;
      if (!isSessionGM(socket)) return;
      cacheSessionFog(payload.sessionId, payload);
      socket.to(payload.sessionId).emit('map:fogUpdate', payload);

      // Save to active scene if it exists
      try {
        const session = await readPrisma.gameSession.findUnique({
          where: { id: payload.sessionId }
        });
        if (session?.activeSceneId) {
          // For fogUpdate, we need to get current fog and apply the changes
          // Since we don't have the full logic here, let's just rely on fog:sync for full updates
          // But if we have fogData in payload, use that
          if (payload.fogData) {
            await prisma.scene.update({
              where: { id: session.activeSceneId },
              data: { fogData: payload.fogData as Prisma.InputJsonValue }
            });
          }
        }
      } catch (err) {
        console.error('[Socket] Failed to save fog update to scene:', err);
      }
    });

    socket.on('fog:sync', async (payload: FogSyncPayload) => {
      if (!isJoinedSession(socket, payload.sessionId)) return;
      if (!isSessionGM(socket)) return;
      cacheSessionFog(payload.sessionId, { fogData: payload.fogData });
      socket.to(payload.sessionId).emit('fog:sync', payload);

      // Save to active scene if it exists
      try {
        const session = await readPrisma.gameSession.findUnique({
          where: { id: payload.sessionId }
        });
        if (session?.activeSceneId) {
          await prisma.scene.update({
            where: { id: session.activeSceneId },
            data: { fogData: payload.fogData as Prisma.InputJsonValue }
          });
        }
      } catch (err) {
        console.error('[Socket] Failed to save fog sync to scene:', err);
      }
    });

    socket.on('fog:active', (payload: FogActivePayload) => {
      if (socket.data['role'] !== 'GM') return;
      sessionFogActive.set(payload.sessionId, payload.active);
      socket.to(payload.sessionId).emit('fog:active', payload);
      socket.emit('fog:active', payload);
    });

    socket.on('loot:player-take', (payload: LootPlayerTakePayload) => {
      if (socket.data['role'] !== 'GM') return;
      const next = mergeLootPolicy(payload, sessionLootPolicy.get(payload.sessionId));
      sessionLootPolicy.set(payload.sessionId, next);
      const out: LootPlayerTakePayload = { sessionId: payload.sessionId, ...next };
      socket.to(payload.sessionId).emit('loot:player-take', out);
      socket.emit('loot:player-take', out);
    });

    socket.on('map:wallExtrude', (payload: WallExtrudePayload) => {
      if (socket.data['role'] !== 'GM') return;
      if (!isJoinedSession(socket, payload.sessionId)) return;
      sessionWallExtrude.set(payload.sessionId, {
        autoExtrudeWalls: Boolean(payload.autoExtrudeWalls),
        wallHeightCells: typeof payload.wallHeightCells === 'number' ? payload.wallHeightCells : 1.8,
        scanImageWalls: Boolean(payload.scanImageWalls),
      });
      socket.to(payload.sessionId).emit('map:wallExtrude', payload);
      socket.emit('map:wallExtrude', payload);
    });

    socket.on('map:gridUpdate', (payload) => {
      const sessionId = (payload as { sessionId: string }).sessionId;
      if (!isJoinedSession(socket, sessionId)) return;
      socket.to(sessionId).emit('map:gridUpdate', payload);
    });

    socket.on('map:mapMove', (payload: MapMovePayload) => {
      if (!isJoinedSession(socket, payload.sessionId)) return;
      socket.to(payload.sessionId).emit('map:mapMove', payload);
    });
    socket.on('map:mapResize', (payload: MapResizePayload) => {
      if (!isJoinedSession(socket, payload.sessionId)) return;
      socket.to(payload.sessionId).emit('map:mapResize', payload);
    });
    socket.on('map:mapLock', (payload: MapLockPayload) => {
      if (!isJoinedSession(socket, payload.sessionId)) return;
      socket.to(payload.sessionId).emit('map:mapLock', payload);
    });
    socket.on('map:mapHide', (payload: MapHidePayload) => {
      if (!isJoinedSession(socket, payload.sessionId)) return;
      socket.to(payload.sessionId).emit('map:mapHide', payload);
    });
    socket.on('map:mapDelete', (payload: MapDeletePayload) => {
      if (!isJoinedSession(socket, payload.sessionId)) return;
      socket.to(payload.sessionId).emit('map:mapDelete', payload);
    });
    socket.on('map:gridStyle', (payload: MapGridStylePayload) => {
      if (!isJoinedSession(socket, payload.sessionId)) return;
      socket.to(payload.sessionId).emit('map:gridStyle', payload);
    });
    socket.on('map:gridOffset', (payload: MapGridOffsetPayload) => {
      if (!isJoinedSession(socket, payload.sessionId)) return;
      socket.to(payload.sessionId).emit('map:gridOffset', payload);
    });

    socket.on('map:focus', (payload: MapFocusPayload) => {
      if (!isJoinedSession(socket, payload.sessionId)) return;
      if (!isSessionGM(socket)) return;
      sessionMapFocus.set(payload.sessionId, payload);
      void setSessionMapFocus(payload.sessionId, JSON.stringify(payload));
      socket.to(payload.sessionId).emit('map:focus', payload);
    });

    socket.on('map:ping', (payload: MapPingPayload) => {
      if (!isJoinedSession(socket, payload.sessionId)) return;
      const x = Number(payload.x);
      const y = Number(payload.y);
      if (!Number.isFinite(x) || !Number.isFinite(y)) return;
      const ping: MapPingPayload = {
        sessionId: payload.sessionId,
        pingId: String(payload.pingId || '').slice(0, 64) || `${Date.now()}`,
        x,
        y,
        userId: String(socket.data['userId'] ?? payload.userId ?? '').slice(0, 64),
        userName: String(socket.data['username'] ?? payload.userName ?? 'Player').slice(0, 48),
        lookHere: Boolean(payload.lookHere),
      };
      socket.to(payload.sessionId).emit('map:ping', ping);
    });

    socket.on('map:tokenConditions', (payload: TokenConditionsPayload) => {
      if (!isJoinedSession(socket, payload.sessionId)) return;
      socket.to(payload.sessionId).emit('map:tokenConditions', payload);
    });
    socket.on('map:tokenAura', (payload: TokenAuraPayload) => {
      if (!isJoinedSession(socket, payload.sessionId)) return;
      socket.to(payload.sessionId).emit('map:tokenAura', payload);
    });

    // ── Drawing ──────────────────────────────────────────────────────────────
    socket.on('drawing:add', (payload: DrawingAddPayload) => {
      if (!isJoinedSession(socket, payload.sessionId)) return;
      socket.to(payload.sessionId).emit('drawing:add', payload);
    });
    socket.on('drawing:remove', (payload: DrawingRemovePayload) => {
      if (!isJoinedSession(socket, payload.sessionId)) return;
      socket.to(payload.sessionId).emit('drawing:remove', payload);
    });
    socket.on('drawing:clear', (payload: DrawingClearPayload) => {
      if (!isJoinedSession(socket, payload.sessionId)) return;
      socket.to(payload.sessionId).emit('drawing:clear', payload);
    });

    // ── Initiative sync ──────────────────────────────────────────────────────
    socket.on('initiative:sync', (payload: InitiativeSyncPayload) => {
      if (!isJoinedSession(socket, payload.sessionId)) return;
      const prev = sessionInitiative.get(payload.sessionId);
      const gm = isSessionGM(socket);
      let next: InitiativeSyncPayload;
      if (gm || !prev) {
        next = {
          ...payload,
          revision: Math.max(payload.revision ?? 0, (prev?.revision ?? 0) + 1),
        };
      } else {
        // Player HP/condition patches must not rewind the turn clock.
        next = {
          ...mergePlayerInitiativeHp(prev, payload),
          revision: (prev.revision ?? 0) + 1,
        };
      }
      sessionInitiative.set(payload.sessionId, next);
      // Exclude sender — applying our own echo was springboarding the DM highlighter.
      socket.to(payload.sessionId).emit('initiative:sync', next);
      // Players still need the merged board back so their turn index matches the GM.
      if (!gm) socket.emit('initiative:sync', next);
    });

    socket.on('quest:sync', (payload: QuestSyncPayload) => {
      if (!isJoinedSession(socket, payload.sessionId)) return;
      const previous = sessionQuests.get(payload.sessionId) ?? { quests: [], locations: [] };
      const incoming = sanitizeQuestBoard(payload.quests ?? [], payload.locations);
      const board = isSessionGM(socket)
        ? incoming
        : mergePlayerQuestTicks(previous, incoming.quests);
      sessionQuests.set(payload.sessionId, board);
      const next: QuestSyncPayload = { sessionId: payload.sessionId, ...board };
      void setSessionQuests(payload.sessionId, JSON.stringify(next));
      io.to(payload.sessionId).emit('quest:sync', next);
    });

    // ── Spell effects (duration, concentration, VFX) ─────────────────────────
    socket.on('effect:sync', (payload: SpellEffectSyncPayload) => {
      if (!isJoinedSession(socket, payload.sessionId)) return;
      const toPersist = stripCastVfxTriggers(payload);
      void setSessionSpellEffects(payload.sessionId, JSON.stringify(toPersist));
      io.to(payload.sessionId).emit('effect:sync', payload);
    });

    socket.on('effect:remind', (payload: SpellEffectReminderPayload) => {
      if (!isJoinedSession(socket, payload.sessionId)) return;
      io.to(payload.sessionId).emit('effect:remind', payload);
    });

    // ── Combat ───────────────────────────────────────────────────────────────
    socket.on('combat:initiative', (payload: InitiativePayload) => {
      if (!isJoinedSession(socket, payload.sessionId)) return;
      io.to(payload.sessionId).emit('combat:initiative', payload);
    });

    socket.on('combat:hpUpdate', (payload: HpUpdatePayload) => {
      if (!isJoinedSession(socket, payload.sessionId)) return;
      io.to(payload.sessionId).emit('combat:hpUpdate', payload);
    });

    // ── Dice ─────────────────────────────────────────────────────────────────
    socket.on('dice:roll', async (payload: DiceRollPayload) => {
      if (!isJoinedSession(socket, payload.sessionId)) return;
      if (payload.isSecret) {
        const room = io.sockets.adapter.rooms.get(payload.sessionId);
        if (room) {
          for (const socketId of room) {
            const s = io.sockets.sockets.get(socketId);
            if (s?.data['role'] === 'GM') {
              s.emit('dice:roll', payload);
            } else if (s) {
              s.emit('dice:roll', {
                ...payload,
                secretHidden: true,
                results: [],
                usedResults: [],
                droppedResults: [],
                total: 0,
                isCrit: false,
                isCritFail: false,
                notation: payload.notation,
              });
            }
          }
        }
      } else {
        io.to(payload.sessionId).emit('dice:roll', payload);
      }

      try {
        await prisma.sessionLog.create({
          data: {
            sessionId: payload.sessionId,
            userId: payload.rollerId || undefined,
            type: 'DICE_ROLL',
            // Prisma Json field requires casting through unknown
            data: payload as unknown as Prisma.InputJsonValue,
          },
        });
      } catch {
        // Non-critical — log silently
      }
    });

    // ── Scene ────────────────────────────────────────────────────────────────
    socket.on('scene:change', (payload: SceneChangePayload) => {
      if (!isJoinedSession(socket, payload.sessionId)) return;
      const safe = payload.scene
        ? { ...payload, scene: sanitizeSceneMediaUrls(payload.scene) }
        : payload;
      io.to(payload.sessionId).emit('scene:change', safe);
    });

    // ── Handout ──────────────────────────────────────────────────────────────
    socket.on('handout:reveal', (payload: HandoutRevealPayload) => {
      if (!isJoinedSession(socket, payload.sessionId)) return;
      if (payload.targetUserIds === 'all') {
        io.to(payload.sessionId).emit('handout:reveal', payload);
      } else {
        const room = io.sockets.adapter.rooms.get(payload.sessionId);
        const targets = payload.targetUserIds as string[];
        if (room) {
          for (const socketId of room) {
            const s = io.sockets.sockets.get(socketId);
            if (s && targets.includes(s.data['userId'] as string)) {
              s.emit('handout:reveal', payload);
            }
          }
        }
      }
    });

    // ── D&D Beyond roll bridge ───────────────────────────────────────────────
    socket.on('ddb:rollBridge:start', async ({ sessionId, ddbCampaignId }) => {
      try {
        const gameSession = await readPrisma.gameSession.findUnique({
          where: { id: sessionId },
          select: { campaignId: true },
        });
        const bridgeUserId = gameSession
          ? (await resolveRollBridgeUserId(gameSession.campaignId)) ?? userId
          : userId;
        await startRollBridge(io, sessionId, bridgeUserId, ddbCampaignId);
        socket.emit('ddb:rollBridge:status', {
          sessionId,
          connected: isRollBridgeActive(sessionId),
          ddbCampaignId,
        });
      } catch (err) {
        console.error('[DDB] roll bridge start failed:', err);
        socket.emit('ddb:rollBridge:status', {
          sessionId,
          connected: false,
          error: err instanceof Error ? err.message : 'Start failed',
        });
      }
    });

    socket.on('ddb:rollBridge:stop', ({ sessionId }) => {
      stopRollBridge(sessionId, userId);
    });

    // ── Chat ─────────────────────────────────────────────────────────────────
    socket.on('chat:message', async (payload: ChatMessagePayload) => {
      if (!isJoinedSession(socket, payload.sessionId)) return;
      if (payload.whisperToId) {
        const room = io.sockets.adapter.rooms.get(payload.sessionId);
        if (room) {
          for (const socketId of room) {
            const s = io.sockets.sockets.get(socketId);
            if (
              s &&
              (s.data['userId'] === payload.whisperToId ||
                s.data['userId'] === payload.senderId)
            ) {
              s.emit('chat:message', payload);
            }
          }
        }
      } else {
        io.to(payload.sessionId).emit('chat:message', payload);
      }

      try {
        await prisma.chatMessage.create({
          data: {
            id: payload.id,
            sessionId: payload.sessionId,
            senderId: payload.senderId,
            type: payload.type,
            content: payload.content,
            rollData: payload.roll ? (payload.roll as unknown as Prisma.InputJsonValue) : undefined,
            whisperToId: payload.whisperToId ?? null,
            timestamp: new Date(payload.timestamp),
          },
        });
      } catch {
        // Non-critical
      }
    });

    // ── Disconnect ───────────────────────────────────────────────────────────
    socket.on('disconnect', () => {
      dropSocketFromVoice(io, socket);
      const sessionId = socket.data['sessionId'] as string | undefined;
      if (sessionId) {
        if (!userHasOtherSocketInRoom(io, sessionId, userId, socket.id)) {
          socket.to(sessionId).emit('session:userLeft', { sessionId, userId });
        }
        // Keep roll bridge alive while anyone is still in the session.
        setTimeout(() => {
          const room = io.sockets.adapter.rooms.get(sessionId);
          if (!room || room.size === 0) stopRollBridge(sessionId);
        }, 250);
      }
      console.log(`[Socket] User ${username} disconnected`);
    });
  });

  setCompendiumSocketServer(io);
  socketServer = io;
  return io;
}

let socketServer: Server<ClientToServerEvents, ServerToClientEvents> | null = null;

export function getSocketServer(): Server<ClientToServerEvents, ServerToClientEvents> | null {
  return socketServer;
}
