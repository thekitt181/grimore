import type { RecapLine, SessionRecapDoc } from '../sessionRecap';
import type { SessionUser } from './user';
import type { DdbCharacterSyncPayload, DdbHpUpdatePayload, DdbRollBridgePayload } from './ddb';
import type { CatalogRebuildProgress } from './compendium';
import type { HandoutItemMeta, HandoutType } from './handout';
import type { SpellEffectSyncPayload, SpellEffectReminderPayload } from './spellEffect';

// ─── Map events ───────────────────────────────────────────────────────────────

export interface FogUpdatePayload {
  sessionId: string;
  /** Full snapshot — used on join / GM flush. */
  fogData?: string;
  /** Incremental reveal (smaller than full snapshot during play). */
  added?: string[];
  /** Incremental hide. */
  removed?: string[];
}

/** Full fog state pushed to joining clients or on GM sync. */
export interface FogSyncPayload {
  sessionId: string;
  fogData: string;
}

/** GM toggles whether fog-of-war is active for the whole session. */
export interface FogActivePayload {
  sessionId: string;
  active: boolean;
}

/** GM toggles whether players may take corpse loot themselves (else view only). */
export interface LootPlayerTakePayload {
  sessionId: string;
  playersCanLoot: boolean;
  /** Blank / omit = any level. */
  lootLevel?: number | null;
  lootMin?: number;
  lootMax?: number;
  /** When true, rolls are book items only — no flavor scraps or coins. */
  lootBookOnly?: boolean;
}

/** GM 3D wall extrude settings — players need these to see extruded walls. */
export interface WallExtrudePayload {
  sessionId: string;
  autoExtrudeWalls: boolean;
  wallHeightCells: number;
  scanImageWalls: boolean;
  /** Extruded / scanned wall look (motif id). */
  wallStyleId?: string;
  /** Blank floor look when map has no background image. */
  floorStyleId?: string;
  /** Door / gate prop palette (3D + 2D dungeon doors). */
  doorStyleId?: string;
}

export interface GridUpdatePayload {
  sessionId: string;
  gridSize: number;
  gridType: 'square' | 'hex';
}

export interface MapMovePayload {
  sessionId: string;
  mapId: string;
  canvasX: number;
  canvasY: number;
}

export interface MapResizePayload {
  sessionId: string;
  mapId: string;
  width: number;
  height: number;
  canvasX: number;
  canvasY: number;
  newGridSize?: number;
}

export interface MapLockPayload {
  sessionId: string;
  mapId: string;
  locked: boolean;
}

export interface MapHidePayload {
  sessionId: string;
  mapId: string;
  hidden: boolean;
}

export interface MapDeletePayload {
  sessionId: string;
  mapId: string;
}

export interface MapGridStylePayload {
  sessionId: string;
  mapId: string;
  gridColor: number;
  gridOpacity: number;
}

export interface MapGridOffsetPayload {
  sessionId: string;
  mapId: string;
  offsetX: number;
  offsetY: number;
}

/** GM pushes active map + camera to players (select map / reset view). */
export interface MapFocusPayload {
  sessionId: string;
  mapId: string;
  viewport: { x: number; y: number; scale: number };
  view3dOrbit: { azimuth: number; polar: number };
  viewMode: '2d' | '3d';
  /** When true, clients fit the map to screen (Reset View / map select). */
  fitToMap?: boolean;
}

/** Ephemeral table ping — pulse at map world x/y; not persisted. */
export interface MapPingPayload {
  sessionId: string;
  pingId: string;
  x: number;
  y: number;
  userId: string;
  userName: string;
  /** Floating “Look here” callout on the pulse. */
  lookHere: boolean;
}

// ─── Generic scene-item events (unified editor) ─────────────────────────────────

export interface ItemAddPayload {
  sessionId: string;
  item: unknown; // client-side Item shape
}

export interface ItemUpdatePayload {
  sessionId: string;
  patches: Array<{ id: string; patch: Record<string, unknown> }>;
  /** High-rate transform stream (FP walk / prop drag) — relay + cache, skip DB persist. */
  live?: boolean;
}

export interface ItemRemovePayload {
  sessionId: string;
  ids: string[];
}

export interface ItemsSyncPayload {
  sessionId: string;
  items: unknown[];
  /** GM's active map — players use this instead of guessing from item order. */
  activeMapId?: string | null;
}

// ─── Token events (PROJECT.md) ────────────────────────────────────────────────

export interface TokenPlacePayload {
  sessionId: string;
  token: Record<string, unknown>;
}

export interface TokenMovePayload {
  sessionId: string;
  tokenId: string;
  gridCol: number;
  gridRow: number;
  x: number;
  y: number;
}

/** Ephemeral high-rate pose — relay only, not persisted. */
export interface TokenLivePayload {
  sessionId: string;
  tokenId: string;
  x: number;
  y: number;
  rotation: number;
  gridCol?: number;
  gridRow?: number;
}

/** First-person walk pose — dedicated relay channel (not persisted). */
export interface FpPosePayload {
  sessionId: string;
  tokenId: string;
  x: number;
  y: number;
  rotation: number;
  gridCol: number;
  gridRow: number;
}

export interface TokenHpPayload {
  sessionId: string;
  tokenId: string;
  hp: number;
  maxHp: number;
}

export interface TokenTypePayload {
  sessionId: string;
  tokenId: string;
  type: '2d' | '3d';
}

export interface TokenRotatePayload {
  sessionId: string;
  tokenId: string;
  rotation: number;
  /** When set with y — FP walk pose piggybacked on the look-around channel. */
  x?: number;
  y?: number;
}

export interface TokenHidePayload {
  sessionId: string;
  tokenId: string;
  hidden: boolean;
}

export interface TokenDeletePayload {
  sessionId: string;
  tokenId: string;
}

export interface TokenConditionPayload {
  sessionId: string;
  tokenId: string;
  conditions: string[];
}

/** GM approval for player FP prop interact (door / lever / etc.). */
export type PropInteractResolveAction = 'deny' | 'use' | 'roll-vtt' | 'roll-ddb';

export interface PropInteractRequestPayload {
  sessionId: string;
  requestId: string;
  propItemId: string;
  actorTokenId: string;
  requesterUserId: string;
  requesterName: string;
  propName: string;
  at: number;
}

export interface PropInteractResolvePayload {
  sessionId: string;
  requestId: string;
  action: PropInteractResolveAction;
}

/** Relay adventure-stat mutations so DM + player local docs stay aligned. */
export type StatsEventKind =
  | 'object'
  | 'creature'
  | 'downed'
  | 'round';

export interface StatsEventPayload {
  sessionId: string;
  eventId: string;
  kind: StatsEventKind;
  userId: string;
  userName: string;
  at: number;
  /** object */
  propItemId?: string;
  propName?: string;
  action?: string;
  /** creature */
  combatantId?: string;
  creatureName?: string;
  round?: number;
}

/** Full player stats doc snapshot — merges on peers by player name. */
export interface StatsDocSyncPayload {
  sessionId: string;
  userId: string;
  userName: string;
  /** When true, overwrite the peer doc instead of merging (used for Clear). */
  replace?: boolean;
  /** Serialized PlayerStatDoc fields (client-shaped). */
  doc: {
    userName: string;
    userId: string;
    createdAt: number;
    updatedAt: number;
    objectsInteracted: Array<{
      id: string;
      name: string;
      action: string;
      at: number;
      sessionId?: string;
    }>;
    creaturesDefeated: Array<{
      id: string;
      name: string;
      at: number;
      round?: number;
      sessionId?: string;
    }>;
    timesDowned: number;
    combatRounds: number;
    sessionsTouched: string[];
  };
}

/** Ask peers to push their stats docs (or acknowledge a session-wide clear). */
export interface StatsSyncRequestPayload {
  sessionId: string;
  /** clear-all = wipe every player doc on every client. */
  mode?: 'push' | 'clear-all';
}

// ─── Drawing events ───────────────────────────────────────────────────────────

export interface DrawingAddPayload {
  sessionId: string;
  drawing: {
    id: string;
    type: string;
    points: number[];
    color: string;
    stroke: number;
    text?: string;
    userId: string;
  };
}

export interface DrawingRemovePayload {
  sessionId: string;
  drawingId: string;
}

export interface DrawingClearPayload {
  sessionId: string;
}

// ─── Token extra events ───────────────────────────────────────────────────────

export interface TokenConditionsPayload {
  sessionId: string;
  tokenId: string;
  conditions: string[];
}

export interface TokenAuraPayload {
  sessionId: string;
  tokenId: string;
  auraRadius?: number;
  auraColor?: string;
}

// ─── Initiative extended sync ─────────────────────────────────────────────────

export interface QuestEntry {
  id: string;
  title: string;
  location: string;
  done: boolean;
  notes: QuestNote[];
}

export interface QuestNote {
  id: string;
  text: string;
  author: string;
  at: number;
}

export interface QuestSyncPayload {
  sessionId: string;
  quests: QuestEntry[];
  locations: string[];
}

export interface InitiativeSyncPayload {
  sessionId: string;
  combatants: Array<{
    id: string;
    name: string;
    initiative: number;
    hp: number;
    maxHp: number;
    tempHp: number;
    conditions: string[];
    /** Remaining rounds per condition name; omitted = until removed. */
    conditionRounds?: Record<string, number>;
    tokenId?: string;
    isPlayer: boolean;
    hideHpFromPlayers?: boolean;
  }>;
  currentIndex: number;
  round: number;
  isActive: boolean;
  /** Monotonic sync id — clients ignore older revisions (stops turn springboard). */
  revision?: number;
}

export type { SpellEffectSyncPayload, SpellEffectReminderPayload };

// ─── Combat events ────────────────────────────────────────────────────────────

export interface InitiativePayload {
  sessionId: string;
  order: Array<{ tokenId: string; initiative: number; name: string }>;
  round: number;
  currentTurnIndex: number;
}

export interface HpUpdatePayload {
  sessionId: string;
  tokenId: string;
  currentHp: number;
  maxHp: number;
  tempHp: number;
}

// ─── Dice events ──────────────────────────────────────────────────────────────

export type DiceRollMode = 'normal' | 'advantage' | 'disadvantage';

export interface DiceRollPayload {
  sessionId: string;
  rollerId: string;
  rollerName: string;
  notation: string;
  results: number[];
  /** Values that counted toward total (advantage/disadvantage). */
  usedResults?: number[];
  /** Discarded d20 faces for advantage/disadvantage. */
  droppedResults?: number[];
  total: number;
  isSecret: boolean;
  /** Non-GMs receive this instead of numeric results for GM secret rolls. */
  secretHidden?: boolean;
  isCrit: boolean;
  isCritFail: boolean;
  rollMode?: DiceRollMode;
  timestamp: number;
}

// ─── Scene events ─────────────────────────────────────────────────────────────

export interface SceneChangePayload {
  sessionId: string;
  sceneId: string;
  transition: 'fade' | 'fire' | 'page-turn' | 'none';
  /** Full scene bundle for media engine + map hydration. */
  scene?: import('./scene').SceneRecord;
}

// ─── Handout events ───────────────────────────────────────────────────────────

export interface HandoutRevealPayload {
  sessionId: string;
  handoutId: string;
  receiptId?: string;
  title: string;
  content: string;
  imageUrl?: string;
  type?: HandoutType;
  itemMeta?: HandoutItemMeta;
  targetUserIds: string[] | 'all';
  /** Play reveal animation on player clients. */
  animate?: boolean;
}

// ─── Chat events ──────────────────────────────────────────────────────────────

export type ChatMessageType = 'text' | 'roll' | 'whisper' | 'system';

export interface ChatMessagePayload {
  sessionId: string;
  id: string;
  type: ChatMessageType;
  senderId: string;
  senderName: string;
  content: string;
  roll?: DiceRollPayload;
  whisperToId?: string;
  timestamp: number;
}

// ─── Session lifecycle ────────────────────────────────────────────────────────

export interface ModelAssetRequestPayload {
  sessionId: string;
  itemId: string;
  modelUrl: string;
  requesterId: string;
}

export interface ModelAssetChunkPayload {
  sessionId: string;
  itemId: string;
  format: 'glb' | 'gltf' | 'stl';
  chunkIndex: number;
  totalChunks: number;
  /** Base64-encoded binary chunk. */
  data: string;
  /** When set, only this socket user should apply the chunk. */
  targetUserId?: string;
}

export interface UserJoinedPayload {
  sessionId: string;
  user: SessionUser;
}

export interface UserLeftPayload {
  sessionId: string;
  userId: string;
}

/** In-session voice (WebRTC mesh, Socket.io signaling). */
export interface VoicePeerInfo {
  socketId: string;
  userId: string;
  username: string;
  muted: boolean;
}

export interface VoiceIceServer {
  urls: string | string[];
  username?: string;
  credential?: string;
}

export type VoiceSignalData =
  | { kind: 'offer'; sdp: string }
  | { kind: 'answer'; sdp: string }
  | { kind: 'ice'; candidate: string; sdpMid: string | null; sdpMLineIndex: number | null };

export interface VoiceJoinPayload {
  sessionId: string;
}

export interface VoiceLeavePayload {
  sessionId: string;
}

export interface VoicePeersPayload {
  sessionId: string;
  selfSocketId: string;
  peers: VoicePeerInfo[];
  iceServers: VoiceIceServer[];
}

export interface VoicePeerJoinedPayload {
  sessionId: string;
  peer: VoicePeerInfo;
}

export interface VoicePeerLeftPayload {
  sessionId: string;
  socketId: string;
}

export interface VoiceSignalOutPayload {
  sessionId: string;
  toSocketId: string;
  data: VoiceSignalData;
}

export interface VoiceSignalPayload extends VoiceSignalOutPayload {
  fromSocketId: string;
}

export interface VoiceMutePayload {
  sessionId: string;
  socketId: string;
  muted: boolean;
}

export interface VoiceSpeakingPayload {
  sessionId: string;
  userId: string;
  speaking: boolean;
}

export interface VoiceTranscriptOutPayload {
  sessionId: string;
  text: string;
  characterName?: string;
}

export interface VoiceTranscriptPayload {
  sessionId: string;
  line: RecapLine;
}

export interface RecapSyncPayload {
  sessionId: string;
  recap: SessionRecapDoc;
  lines: RecapLine[];
}

// ─── Typed socket event map ───────────────────────────────────────────────────

export interface CompendiumUpdatedPayload {
  lastUpdated: string;
}

export type CompendiumCatalogRebuildPayload = CatalogRebuildProgress;

// ─── D&D Beyond events ────────────────────────────────────────────────────────

export type { DdbRollBridgePayload, DdbCharacterSyncPayload, DdbHpUpdatePayload };

export interface ServerToClientEvents {
  'item:add':             (payload: ItemAddPayload)           => void;
  'item:update':          (payload: ItemUpdatePayload)        => void;
  'item:remove':          (payload: ItemRemovePayload)        => void;
  'items:sync':           (payload: ItemsSyncPayload)         => void;
  'token:place':          (payload: TokenPlacePayload)         => void;
  'token:move':           (payload: TokenMovePayload)          => void;
  'token:live':           (payload: TokenLivePayload)          => void;
  'fp:pose':              (payload: FpPosePayload)             => void;
  'token:hp':             (payload: TokenHpPayload)            => void;
  'token:type':           (payload: TokenTypePayload)          => void;
  'token:rotate':         (payload: TokenRotatePayload)        => void;
  'token:hide':           (payload: TokenHidePayload)          => void;
  'token:delete':         (payload: TokenDeletePayload)        => void;
  'token:condition':      (payload: TokenConditionPayload)     => void;
  'prop:interactRequest': (payload: PropInteractRequestPayload) => void;
  'prop:interactResolve': (payload: PropInteractResolvePayload) => void;
  'stats:event':          (payload: StatsEventPayload)        => void;
  'stats:doc':            (payload: StatsDocSyncPayload)      => void;
  'stats:syncRequest':    (payload: StatsSyncRequestPayload)  => void;
  'map:tokenMove':        (payload: TokenMovePayload)         => void;
  'map:fogUpdate':        (payload: FogUpdatePayload)         => void;
  'fog:sync':             (payload: FogSyncPayload)          => void;
  'fog:active':           (payload: FogActivePayload)         => void;
  'loot:player-take':     (payload: LootPlayerTakePayload)    => void;
  'map:wallExtrude':      (payload: WallExtrudePayload)       => void;
  'map:gridUpdate':       (payload: GridUpdatePayload)        => void;
  'map:mapMove':          (payload: MapMovePayload)           => void;
  'map:mapResize':        (payload: MapResizePayload)         => void;
  'map:mapLock':          (payload: MapLockPayload)           => void;
  'map:mapHide':          (payload: MapHidePayload)           => void;
  'map:mapDelete':        (payload: MapDeletePayload)         => void;
  'map:gridStyle':        (payload: MapGridStylePayload)      => void;
  'map:gridOffset':       (payload: MapGridOffsetPayload)     => void;
  'map:focus':            (payload: MapFocusPayload)          => void;
  'map:ping':             (payload: MapPingPayload)           => void;
  'map:tokenConditions':  (payload: TokenConditionsPayload)   => void;
  'map:tokenAura':        (payload: TokenAuraPayload)         => void;
  'drawing:add':          (payload: DrawingAddPayload)        => void;
  'drawing:remove':       (payload: DrawingRemovePayload)     => void;
  'drawing:clear':        (payload: DrawingClearPayload)      => void;
  'initiative:sync':      (payload: InitiativeSyncPayload)    => void;
  'quest:sync':           (payload: QuestSyncPayload)         => void;
  'effect:sync':          (payload: SpellEffectSyncPayload)   => void;
  'effect:remind':        (payload: SpellEffectReminderPayload) => void;
  'combat:initiative':    (payload: InitiativePayload)        => void;
  'combat:hpUpdate':      (payload: HpUpdatePayload)          => void;
  'dice:roll':            (payload: DiceRollPayload)          => void;
  'scene:change':         (payload: SceneChangePayload)       => void;
  'handout:reveal':       (payload: HandoutRevealPayload)     => void;
  'chat:message':         (payload: ChatMessagePayload)       => void;
  'session:userJoined':   (payload: UserJoinedPayload)        => void;
  'session:userLeft':     (payload: UserLeftPayload)          => void;
  'model:request':        (payload: ModelAssetRequestPayload) => void;
  'model:chunk':          (payload: ModelAssetChunkPayload)   => void;
  'session:roomState':    (payload: { users: SessionUser[]; fogActive?: boolean }) => void;
  'voice:peers':          (payload: VoicePeersPayload) => void;
  'voice:peer-joined':    (payload: VoicePeerJoinedPayload) => void;
  'voice:peer-left':      (payload: VoicePeerLeftPayload) => void;
  'voice:signal':         (payload: VoiceSignalPayload) => void;
  'voice:mute':           (payload: VoiceMutePayload) => void;
  'voice:speaking':       (payload: VoiceSpeakingPayload) => void;
  'voice:transcript':     (payload: VoiceTranscriptPayload) => void;
  'recap:sync':           (payload: RecapSyncPayload) => void;
  'compendium:updated':   (payload: CompendiumUpdatedPayload) => void;
  'compendium:catalog-rebuild': (payload: CompendiumCatalogRebuildPayload) => void;
  'ddb:roll':             (payload: DdbRollBridgePayload) => void;
  'ddb:rollBridge:status': (payload: {
    sessionId: string;
    connected: boolean;
    ddbCampaignId?: number;
    error?: string;
  }) => void;
  'ddb:characterSync':    (payload: DdbCharacterSyncPayload) => void;
  'character:hpUpdate':   (payload: DdbHpUpdatePayload) => void;
  error: (payload: { message: string }) => void;
}

export interface ClientToServerEvents {
  'session:join':         (payload: { sessionId: string; campaignId: string }) => void;
  'session:leave':        (payload: { sessionId: string }) => void;
  'session:requestHydrate': (payload: { sessionId: string }) => void;
  'voice:join':           (payload: VoiceJoinPayload) => void;
  'voice:leave':          (payload: VoiceLeavePayload) => void;
  'voice:signal':         (payload: VoiceSignalOutPayload) => void;
  'voice:mute':           (payload: { sessionId: string; muted: boolean }) => void;
  'voice:speaking':       (payload: { sessionId: string; speaking: boolean }) => void;
  'voice:transcript':     (payload: VoiceTranscriptOutPayload) => void;
  'recap:request':        (payload: { sessionId: string }) => void;
  'recap:publish':        (payload: { sessionId: string; published: boolean }) => void;
  'recap:clear':          (payload: { sessionId: string }) => void;
  'model:request':        (payload: ModelAssetRequestPayload) => void;
  'model:chunk':          (payload: ModelAssetChunkPayload)   => void;
  'item:add':             (payload: ItemAddPayload)           => void;
  'item:update':          (payload: ItemUpdatePayload)        => void;
  'item:remove':          (payload: ItemRemovePayload)        => void;
  'items:sync':           (payload: ItemsSyncPayload)         => void;
  'token:place':          (payload: TokenPlacePayload)         => void;
  'token:move':           (payload: TokenMovePayload)          => void;
  'token:live':           (payload: TokenLivePayload)          => void;
  'fp:pose':              (payload: FpPosePayload)             => void;
  'token:hp':             (payload: TokenHpPayload)            => void;
  'token:type':           (payload: TokenTypePayload)          => void;
  'token:rotate':         (payload: TokenRotatePayload)        => void;
  'token:hide':           (payload: TokenHidePayload)          => void;
  'token:delete':         (payload: TokenDeletePayload)        => void;
  'token:condition':      (payload: TokenConditionPayload)     => void;
  'prop:interactRequest': (payload: PropInteractRequestPayload) => void;
  'prop:interactResolve': (payload: PropInteractResolvePayload) => void;
  'stats:event':          (payload: StatsEventPayload)        => void;
  'stats:doc':            (payload: StatsDocSyncPayload)      => void;
  'stats:syncRequest':    (payload: StatsSyncRequestPayload)  => void;
  'map:tokenMove':        (payload: TokenMovePayload)         => void;
  'map:fogUpdate':        (payload: FogUpdatePayload)         => void;
  'fog:sync':             (payload: FogSyncPayload)          => void;
  'fog:active':           (payload: FogActivePayload)         => void;
  'loot:player-take':     (payload: LootPlayerTakePayload)    => void;
  'map:wallExtrude':      (payload: WallExtrudePayload)       => void;
  'map:gridUpdate':       (payload: GridUpdatePayload)        => void;
  'map:mapMove':          (payload: MapMovePayload)           => void;
  'map:mapResize':        (payload: MapResizePayload)         => void;
  'map:mapLock':          (payload: MapLockPayload)           => void;
  'map:mapHide':          (payload: MapHidePayload)           => void;
  'map:mapDelete':        (payload: MapDeletePayload)         => void;
  'map:gridStyle':        (payload: MapGridStylePayload)      => void;
  'map:gridOffset':       (payload: MapGridOffsetPayload)     => void;
  'map:focus':            (payload: MapFocusPayload)          => void;
  'map:ping':             (payload: MapPingPayload)           => void;
  'map:tokenConditions':  (payload: TokenConditionsPayload)   => void;
  'map:tokenAura':        (payload: TokenAuraPayload)         => void;
  'drawing:add':          (payload: DrawingAddPayload)        => void;
  'drawing:remove':       (payload: DrawingRemovePayload)     => void;
  'drawing:clear':        (payload: DrawingClearPayload)      => void;
  'initiative:sync':      (payload: InitiativeSyncPayload)    => void;
  'quest:sync':           (payload: QuestSyncPayload)         => void;
  'effect:sync':          (payload: SpellEffectSyncPayload)   => void;
  'effect:remind':        (payload: SpellEffectReminderPayload) => void;
  'combat:initiative':    (payload: InitiativePayload)        => void;
  'combat:hpUpdate':      (payload: HpUpdatePayload)          => void;
  'dice:roll':            (payload: DiceRollPayload)          => void;
  'scene:change':         (payload: SceneChangePayload)       => void;
  'handout:reveal':       (payload: HandoutRevealPayload)     => void;
  'chat:message':         (payload: ChatMessagePayload)       => void;
  'ddb:rollBridge:start': (payload: { sessionId: string; ddbCampaignId?: number }) => void;
  'ddb:rollBridge:stop':  (payload: { sessionId: string }) => void;
}
