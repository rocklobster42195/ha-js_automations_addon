/**
 * JS AUTOMATIONS - Worker Manager (v2.16.x)
 * Handles lifecycle, message routing, and event subscriptions.
 */
import { Worker } from 'worker_threads';
import * as path from 'path';
import * as os from 'os';
import { EventEmitter } from 'events';
import * as fs from 'fs';
import ScriptHeaderParser from './script-header-parser';
import type HAConnector from './ha-connection';
import type MqttManager from './mqtt-manager';
import type WebhookManager from './webhook-manager';
import type StoreManager from './store-manager';
import type CardManager from './card-manager';

interface WorkerManagerSettings {
  restart_protection_count: number;
  restart_protection_time: number;
  node_memory: number;
  ui_language: string;
  default_throttle: number;
  capability_enforcement?: boolean;
  filesystem_enabled?: boolean;
  quota_internal?: number;
  quota_shared?: number;
  quota_media?: number;
}

interface EntityConflict {
  expected: string;
  actual: string;
}

interface ScriptStats {
  ram_usage: number;
  rss: number;
}

interface ActiveBreakpoint {
  flag: Int32Array;
  label: string;
  vars: unknown;
}

interface PendingActionCall {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  worker: Worker;
}

class WorkerManager extends EventEmitter {
  workers: Map<string, Worker>;
  stopReasons: Map<string, string>;
  lastExitState: Map<string, string>;
  stats: Map<string, ScriptStats>;
  restartTracker: Map<string, number[]>;
  startTimes: Map<string, number>;
  private _activeBreakpoints: Map<string, ActiveBreakpoint>;
  dirtyStore: Map<string, Map<string, number>>;
  haConnector: HAConnector | null;
  mqttManager: MqttManager | null;
  webhookManager: WebhookManager | null;
  storeManager: StoreManager | null;
  settings: WorkerManagerSettings;
  subscriptions: Map<string, unknown[]>;
  storageDir: string;
  scriptsDir: string;
  distDir: string;
  systemLanguage: string;
  nativeEntities: Map<string, any>;
  lastPublishedEntityState: Map<string, { state: unknown; attributes: any }>;
  activeRunEntities: Map<string, Set<string>>;
  protectedEntities: Map<string, Set<string>>;
  scriptEntityMap: Map<string, Set<string>>;
  entityIdAliases: Map<string, string>;
  entityConflicts: Map<string, EntityConflict[]>;
  registryPath: string;
  saveRegistryTimer: ReturnType<typeof setTimeout> | null;
  pendingAsks: Map<string, Worker>;
  pendingActionCalls: Map<string, PendingActionCall>;
  private _actionCallCounter: number;
  private _notificationListenerActive: boolean;
  cardManager: CardManager | null;
  cachedAreas: unknown[];
  cachedEntityRegistry: unknown[];
  cachedDeviceRegistry: unknown[];
  cachedLabels: unknown[];
  cachedFloors: unknown[];
  eventTypeSubscriptions: Map<string, Set<string>>;

  constructor() {
    super();
    this.workers = new Map();
    this.stopReasons = new Map();
    this.lastExitState = new Map();
    this.stats = new Map();
    this.restartTracker = new Map(); // Tracks start times for loop protection
    this.startTimes = new Map();
    this._activeBreakpoints = new Map(); // filename → { flag: Int32Array, label, vars }
    // Tracks ha.persistent() keys with unsaved in-memory changes per script.
    // Map<filename, Map<storeKey, dirtyAtTimestamp>>
    this.dirtyStore = new Map();
    this.haConnector = null;
    this.mqttManager = null;
    this.webhookManager = null;
    this.storeManager = null;
    this.settings = {
      restart_protection_count: 5,
      restart_protection_time: 60000,
      node_memory: 256,
      ui_language: 'auto',
      default_throttle: 0,
    };
    this.subscriptions = new Map(); // filename -> patterns[]
    this.storageDir = '';
    this.scriptsDir = '';
    this.distDir = '';
    this.systemLanguage = 'en';
    this.nativeEntities = new Map(); // entityId -> Payload (Config)
    // entityId -> the state/attributes we ourselves last sent to MQTT. Tracked separately from
    // haConnector.states (which mirrors what HA has *acknowledged* back over its own WebSocket,
    // arriving after an MQTT round-trip) so republishNativeEntities() can't clobber a just-sent
    // update with a stale echo it read before that round-trip completed. See
    // republishNativeEntities() below for the race this closes.
    this.lastPublishedEntityState = new Map();
    this.activeRunEntities = new Map(); // filename -> Set<entityId> (Mark-and-Sweep for current run)
    this.protectedEntities = new Map(); // filename -> Set<entityId> (from @expose headers)
    this.scriptEntityMap = new Map(); // filename -> Set<entityId> (RAM Cache)
    this.entityIdAliases = new Map(); // haEntityId -> userEntityId (for device: true entities)
    this.entityConflicts = new Map(); // filename -> [{expected, actual}] (for UI warning)
    this.registryPath = '';
    this.saveRegistryTimer = null;
    this.pendingAsks = new Map(); // correlationId -> worker (for ha.ask())
    this.pendingActionCalls = new Map(); // callId -> { resolve, reject } (for ha.action())
    this._actionCallCounter = 0;
    this._notificationListenerActive = false;
    this.cardManager = null; // Set by kernel after boot
    this.cachedAreas = []; // Area registry fetched from HA on connect
    this.cachedEntityRegistry = []; // Entity registry fetched from HA on connect
    this.cachedDeviceRegistry = []; // Device registry fetched from HA on connect
    this.cachedLabels = []; // Label registry fetched from HA on connect
    this.cachedFloors = []; // Floor registry fetched from HA on connect (HA 2024.2+)
    this.eventTypeSubscriptions = new Map(); // eventType -> Set<filename> for ha.onEvent()

    // Request RAM usage statistics from all workers every 5 seconds.
    setInterval(() => this.broadcastToWorkers({ type: 'get_stats' }), 5000);
  }

  /**
   * Subscribes to HA mobile_app_notification_action events (lazy, once).
   * Called automatically on the first ha.ask() from any worker.
   */
  private _ensureNotificationListener(): void {
    if (this._notificationListenerActive || !this.haConnector) return;
    this._notificationListenerActive = true;

    this.haConnector.subscribeToEvents((event) => {
      if (event.event_type !== 'mobile_app_notification_action') return;
      const action = event.data?.action;
      if (!action || !action.includes('__jsa_ask__')) return;

      const sepIdx = action.lastIndexOf('__jsa_ask__');
      const correlationId = action.slice(sepIdx + '__jsa_ask__'.length);
      const originalAction = action.slice(0, sepIdx);

      const worker = this.pendingAsks.get(correlationId);
      if (!worker) return;

      this.pendingAsks.delete(correlationId);
      worker.postMessage({ type: 'ask_response', correlationId, action: originalAction });
    });
  }

  /**
   * Loads the persistent registry of dynamic entities from storage.
   */
  loadRegistry(): void {
    this.registryPath = path.join(this.storageDir, 'entity_registry.json');
    this.emit('log', { source: 'System', message: 'Loading entity registry...', level: 'debug' });
    if (fs.existsSync(this.registryPath)) {
      try {
        const data = JSON.parse(fs.readFileSync(this.registryPath, 'utf8'));
        for (const [file, entitiesObj] of Object.entries(data) as [string, Record<string, any>][]) {
          const entityIds = Object.keys(entitiesObj);
          this.scriptEntityMap.set(file, new Set(entityIds));

          // Restore nativeEntities payloads so we can delete them even after restart
          for (const [entityId, payload] of Object.entries(entitiesObj)) {
            this.nativeEntities.set(entityId, payload);
          }
        }
      } catch (e) {
        this.emit('log', {
          source: 'System',
          message: `Failed to load entity_registry.json: ${(e as Error).message}`,
          level: 'error',
        });
      }
    }
  }

  /**
   * Performs the physical save operation of the registry.
   */
  private _performSaveRegistry(): void {
    if (!this.registryPath) return;
    try {
      const data: Record<string, Record<string, unknown>> = {};
      for (const [file, entityIds] of this.scriptEntityMap.entries()) {
        data[file] = {};
        for (const id of entityIds) {
          const payload = this.nativeEntities.get(id);
          if (payload) {
            data[file][id] = payload;
          }
        }
      }
      fs.writeFileSync(this.registryPath, JSON.stringify(data, null, 2));
    } catch (e) {
      console.error('Failed to save entity_registry.json', e);
    }
  }

  /**
   * Persists the current entity registry to a JSON file.
   */
  saveRegistry(): void {
    if (!this.registryPath) return;

    // Debounce: Cancel existing timer and restart to protect disk
    if (this.saveRegistryTimer) clearTimeout(this.saveRegistryTimer);

    this.saveRegistryTimer = setTimeout(() => {
      this._performSaveRegistry();
      this.saveRegistryTimer = null;
    }, 1000); // Wait 1 second before saving
  }

  setConnector(connector: HAConnector | null): void {
    this.haConnector = connector;
    if (connector) {
      // Automatically sync services once connected
      setTimeout(() => this.syncServiceDefinitions(), 3000);
      // Fetch area + entity registry for ha.getAreas() / ha.getEntitiesInArea()
      setTimeout(() => this._syncAreaAndEntityRegistry(), 4000);
    }
  }

  private async _syncAreaAndEntityRegistry(): Promise<void> {
    if (!this.haConnector || !this.haConnector.isReady) return;
    try {
      const [areas, entityRegistry, deviceRegistry, labels, floors] = await Promise.all([
        this.haConnector.sendCommand('config/area_registry/list'),
        // Without an answer the previous list stays in use.
        this.haConnector.getEntityRegistry().catch(() => this.cachedEntityRegistry),
        this.haConnector.getDeviceRegistry(),
        this.haConnector.sendCommand('config/label_registry/list'),
        this.haConnector.getFloorRegistry(),
      ]);
      this.cachedAreas = Array.isArray(areas) ? areas : [];
      this.cachedEntityRegistry = Array.isArray(entityRegistry) ? entityRegistry : [];
      this.cachedDeviceRegistry = Array.isArray(deviceRegistry) ? deviceRegistry : [];
      this.cachedLabels = Array.isArray(labels) ? labels : [];
      this.cachedFloors = Array.isArray(floors) ? floors : [];
      this.emit('log', {
        source: 'System',
        level: 'debug',
        message: `Registry sync: ${this.cachedAreas.length} areas, ${this.cachedLabels.length} labels, ${this.cachedFloors.length} floors`,
      });
    } catch (e) {
      this.emit('log', { source: 'System', level: 'warn', message: `Registry sync failed: ${(e as Error).message}` });
    }
  }

  setMqttManager(manager: MqttManager): void {
    this.mqttManager = manager;
  }

  /**
   * Permanently purges a script's ha.onWebhook() registrations (token included).
   * Called when the script *file* is deleted — must work regardless of whether
   * the script currently has a running worker (stopScript() is a no-op if not).
   */
  purgeWebhooksForScript(filename: string): void {
    if (this.webhookManager) this.webhookManager.purgeAllForScript(filename);
  }

  /**
   * Wires up the WebhookManager and starts routing incoming webhook requests to the
   * owning script's worker. The manager itself holds the Express server, registry,
   * token persistence, and the pending-request/`res` map; this only bridges IPC.
   */
  setWebhookManager(manager: WebhookManager): void {
    this.webhookManager = manager;
    manager.on('request', ({ scriptFilename, id, correlationId, req }: any) => {
      const worker = this.workers.get(scriptFilename);
      if (!worker) {
        manager.rejectRequest(correlationId, 'Script not running');
        return;
      }
      worker.postMessage({ type: 'webhook_request', id, correlationId, req });
    });
  }

  /**
   * Fetches all available services from HA and generates a services.d.ts for IntelliSense.
   */
  async syncServiceDefinitions(): Promise<void> {
    if (!this.haConnector || !this.haConnector.isReady) return;

    try {
      this.emit('log', { source: 'System', message: 'Syncing HA services...', level: 'debug' });
      const services: Record<string, any> = (await this.haConnector.getServices()) || {};

      // Escapes a value for safe interpolation into a double-quoted TS string literal
      // or a `//` line comment — HA service/field descriptions and names are free-text
      // from integrations and can otherwise break the generated file's syntax (e.g. a
      // stray `"` or newline), which would break Monaco's whole type-checking program
      // via ha-api.d.ts's reference to this file.
      const escStr = (s: unknown): string => String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
      const escComment = (s: unknown): string =>
        String(s)
          .replace(/\*\//g, '* /')
          .replace(/[\r\n]+/g, ' ');

      let dts = '/** AUTO-GENERATED - DO NOT EDIT **/\n\ninterface ServiceMap {\n';

      for (const [domain, domainServices] of Object.entries(services)) {
        dts += `  "${escStr(domain)}": {\n`;
        for (const [service, details] of Object.entries(domainServices as Record<string, any>)) {
          const cleanDesc = escComment((details.description || '').replace(/\*/g, ''));
          dts += `    /** ${cleanDesc} */\n`;
          dts += `    "${escStr(service)}": {\n`;
          if (details.fields) {
            for (const [field, fDetails] of Object.entries(details.fields as Record<string, any>)) {
              const type = this._mapHaTypeToTs(fDetails);
              const fieldDesc = escComment((fDetails.description || '').replace(/\*/g, ''));
              const isOptional = fDetails.required ? '' : '?';
              dts += `      "${escStr(field)}"${isOptional}: ${type}; // ${fieldDesc}\n`;
            }
          }
          dts += `    };\n`;
        }
        dts += `  };\n`;
      }
      dts += '}\n';

      // Atomic write (temp file + rename) — see entities.d.ts generator for why.
      const targetPath = path.join(this.storageDir, 'services.d.ts');
      const tmpPath = `${targetPath}.tmp`;
      fs.writeFileSync(tmpPath, dts);
      fs.renameSync(tmpPath, targetPath);

      this.emit('log', {
        source: 'System',
        message: `ServiceMap generated: ${Object.keys(services).length} domains mapped.`,
        level: 'debug',
      });
    } catch (e) {
      this.emit('log', {
        source: 'System',
        message: `Failed to sync services: ${(e as Error).message}`,
        level: 'error',
      });
    }
  }

  private _mapHaTypeToTs(field: any): string {
    if (field.selector?.boolean !== undefined) return 'boolean';
    if (field.selector?.number !== undefined) return 'number';
    if (field.selector?.select !== undefined) {
      const options = field.selector.select.options;
      if (Array.isArray(options)) {
        // Escaped the same way as the interface body above — an option value
        // containing a stray `'` would otherwise break the generated union type.
        return options
          .map(
            (o: any) =>
              `'${String(o.value ?? o)
                .replace(/\\/g, '\\\\')
                .replace(/'/g, "\\'")}'`
          )
          .join(' | ');
      }
      return 'string';
    }
    // HA's text selector also takes numbers for numeric fields (e.g. number.set_value is declared as text but
    // accepts 22 as well as "22"), so a number must not be flagged as a type error.
    if (field.selector?.text !== undefined) return 'string | number';
    return 'any';
  }

  setStore(store: StoreManager): void {
    this.storeManager = store;
  }

  setSettings(newSettings: Partial<WorkerManagerSettings>): void {
    this.settings = { ...this.settings, ...newSettings };
    this.emit('log', {
      source: 'System',
      message: `Settings updated. Restart protection: ${this.settings.restart_protection_count} starts in ${this.settings.restart_protection_time / 1000}s.`,
      level: 'debug',
    });
  }

  setStorageDir(dir: string): void {
    this.storageDir = dir;
    this.distDir = path.join(dir, 'dist');
    this.loadRegistry();
    this.saveRegistry(); // Ensure file exists even if empty
    this.ensureApiDefinitions();
    this.ensureTsConfig();
  }

  /**
   * Ensures that the ha-api.d.ts entry point exists in the storage directory
   * so that the browser editor can resolve types correctly.
   */
  ensureApiDefinitions(): void {
    if (!this.storageDir) return;
    try {
      const masterPath = path.join(__dirname, 'types', 'ha-api.d.ts');
      const targetPath = path.join(this.storageDir, 'ha-api.d.ts');

      if (fs.existsSync(masterPath)) {
        fs.copyFileSync(masterPath, targetPath);
      }
    } catch (e) {
      this.emit('log', {
        source: 'System',
        message: `Failed to sync ha-api.d.ts: ${(e as Error).message}`,
        level: 'error',
      });
    }
  }

  /**
   * Ensures that a modern tsconfig.json exists in the storage directory
   * to avoid deprecation warnings regarding legacy module resolution.
   */
  ensureTsConfig(): void {
    if (!this.storageDir) return;
    const targetPath = path.join(this.storageDir, 'tsconfig.json');

    if (fs.existsSync(targetPath)) {
      try {
        const config = JSON.parse(fs.readFileSync(targetPath, 'utf8'));
        const resolution = config.compilerOptions?.moduleResolution?.toLowerCase();

        // Automatically upgrade deprecated "node" or "node10" settings
        if (resolution === 'node' || resolution === 'node10') {
          config.compilerOptions.moduleResolution = 'Node16';
          config.compilerOptions.module = 'Node16';
          fs.writeFileSync(targetPath, JSON.stringify(config, null, 2));
          this.emit('log', {
            source: 'System',
            message: 'Upgraded deprecated moduleResolution in tsconfig.json to Node16.',
            level: 'info',
          });
        }
      } catch (e) {
        // Silently skip if the file is invalid; the user might be editing it
      }
      return;
    }

    const defaultConfig = {
      compilerOptions: {
        target: 'ESNext',
        module: 'Node16',
        moduleResolution: 'Node16',
        allowJs: true,
        outDir: 'dist',
        strict: false,
        esModuleInterop: true,
        skipLibCheck: true,
        forceConsistentCasingInFileNames: true,
        sourceMap: true,
      },
      include: ['**/*.ts', 'ha-api.d.ts'],
      exclude: ['node_modules', 'dist'],
    };

    try {
      fs.writeFileSync(targetPath, JSON.stringify(defaultConfig, null, 2));
    } catch (e) {
      this.emit('log', {
        source: 'System',
        message: `Failed to create tsconfig.json: ${(e as Error).message}`,
        level: 'error',
      });
    }
  }

  setScriptsDir(dir: string): void {
    this.scriptsDir = dir;
  }

  setSystemLanguage(lang: string): void {
    this.systemLanguage = lang;
  }

  /**
   * Defines which entities are "protected" (e.g. from @expose header).
   * These will be ignored by the Mark-and-Sweep cleanup.
   */
  setProtectedEntities(filename: string, entityIds: string[]): void {
    this.protectedEntities.set(filename, new Set(entityIds));
  }

  /**
   * Registers an entity in the central registry.
   * Used by EntityManager for exposed entities and internally for dynamic ones.
   */
  registerEntity(filename: string, entityId: string, payload: unknown): void {
    this.nativeEntities.set(entityId, payload);
    if (!this.scriptEntityMap.has(filename)) {
      this.scriptEntityMap.set(filename, new Set());
    }
    this.scriptEntityMap.get(filename)!.add(entityId);
    this.saveRegistry();
  }

  /**
   * Removes a specific entity from HA and the registry.
   */
  async unregisterEntity(filename: string, entityId: string): Promise<void> {
    const payload = this.nativeEntities.get(entityId);
    if (this.mqttManager && this.mqttManager.isConnected) {
      this.emit('log', {
        source: 'System',
        message: `[WorkerManager] Removing entity ${entityId} via MQTT`,
        level: 'debug',
      });

      const domain = entityId.split('.')[0];
      const derivedObjectId = entityId.split('.').slice(1).join('.');
      // One exact topic: object_id for ha.register, unique_id for @expose, derivedObjectId as fallback
      const topicId = payload?.object_id || payload?.unique_id || derivedObjectId;
      this.mqttManager.publish(`${this.mqttManager.discoveryPrefix}/${domain}/${topicId}/config`, '', { retain: true });
      // Clear retained state/attributes topic
      const stateTopic = payload?.state_topic || `jsa/${domain}/${derivedObjectId}/data`;
      this.mqttManager.publish(stateTopic, '', { retain: true });
    }
    this.nativeEntities.delete(entityId);
    if (this.scriptEntityMap.has(filename)) {
      this.scriptEntityMap.get(filename)!.delete(entityId);
    }
    this.saveRegistry();
    const scriptName = path.basename(filename, path.extname(filename));
    this.emit('request_device_cleanup', scriptName);

    // Notify EntityManager to also remove from HA's WebSocket entity registry.
    this.emit('sweep_entity_removed', entityId);
  }

  getScripts(): string[] {
    if (!this.scriptsDir) return [];
    const results: string[] = [];

    // 1. Automations (Root)
    const files = fs
      .readdirSync(this.scriptsDir)
      .filter((f) => (f.endsWith('.js') || f.endsWith('.ts') || f.endsWith('.blocks')) && !f.endsWith('.d.ts'));

    // Prioritize TS over JS for same-named files to avoid duplicates
    const tsBasenames = new Set(files.filter((f) => f.endsWith('.ts')).map((f) => path.basename(f, '.ts')));
    const filteredFiles = files.filter((f) => {
      if (f.endsWith('.js')) {
        return !tsBasenames.has(path.basename(f, '.js'));
      }
      return true;
    });

    results.push(...filteredFiles.map((f) => path.join(this.scriptsDir, f)));

    // 2. Libraries (Subfolder)
    const libDir = path.join(this.scriptsDir, 'libraries');
    if (fs.existsSync(libDir)) {
      const libs = fs
        .readdirSync(libDir)
        .filter((f) => (f.endsWith('.js') || f.endsWith('.ts') || f.endsWith('.blocks')) && !f.endsWith('.d.ts'));
      const libTsBasenames = new Set(libs.filter((f) => f.endsWith('.ts')).map((f) => path.basename(f, '.ts')));
      const filteredLibs = libs.filter((f) => {
        if (f.endsWith('.js')) return !libTsBasenames.has(path.basename(f, '.js'));
        return true;
      });
      results.push(...filteredLibs.map((f) => path.join(libDir, f)));
    }
    return results;
  }

  getScriptStats(filename: string): ScriptStats | undefined {
    return this.stats.get(filename);
  }

  /**
   * Re-publishes all registered native entities to MQTT.
   * @param onlyIfMissing - If true, entities HA already knows about (present in
   *   haConnector.states) are skipped - used for the periodic integrity-check pass
   *   that recreates entities manually deleted in HA, without spamming the broker
   *   with a full republish of everything that's already fine.
   */
  async republishNativeEntities(onlyIfMissing = false): Promise<void> {
    if (!this.mqttManager || !this.mqttManager.isConnected || this.nativeEntities.size === 0) return;

    let count = 0;
    const total = this.nativeEntities.size;

    if (!onlyIfMissing) {
      this.emit('log', { source: 'System', message: `Syncing ${total} native entities...`, level: 'debug' });
    }

    for (const [entityId, payload] of this.nativeEntities) {
      // Integrity-check mode: skip entities HA already has. Retained MQTT discovery
      // means republishing an unchanged payload is otherwise a harmless no-op, but
      // skipping avoids needless broker traffic on this periodic pass.
      if (onlyIfMissing && this.haConnector?.states[entityId]) {
        continue;
      }

      const domain = entityId.split('.')[0];
      const topicId = payload.object_id || payload.unique_id;
      const configTopic = `${this.mqttManager.discoveryPrefix}/${domain}/${topicId}/config`;

      this.mqttManager.publish(configTopic, payload, { retain: true });

      // Prefer what we ourselves last sent over haConnector.states — the latter only reflects
      // what HA has acknowledged back over its WebSocket, which lags an MQTT round-trip behind
      // and can still be stale here, silently reverting a script's fresh update (see the field
      // comment on lastPublishedEntityState above).
      const lastSent = this.lastPublishedEntityState.get(entityId);
      const stateObj = this.haConnector?.states[entityId];
      const currentStateValue = lastSent ? lastSent.state : stateObj?.state;
      const currentAttributes = lastSent ? lastSent.attributes : stateObj?.attributes;
      this.mqttManager.publishEntityState(payload, currentStateValue, currentAttributes);

      count++;
    }

    if (count > 0) {
      this.emit('log', {
        source: 'System',
        message: `Republished ${count} entities (Skipped ${total - count} healthy ones).`,
        level: 'debug',
      });
    }

    // Re-publish per-script availability for currently running scripts so that
    // ha.register() entities remain available after an MQTT or HA reconnect.
    for (const scriptFilename of this.workers.keys()) {
      const slug = path
        .basename(scriptFilename, path.extname(scriptFilename))
        .toLowerCase()
        .replace(/\s+/g, '_')
        .replace(/[^a-z0-9_]/g, '');
      this.mqttManager.publish(`jsa/script/${slug}/status`, 'online', { retain: true });
    }
  }

  /** True if the restart-rate safeguard would currently refuse to start this script. */
  isRestartBlocked(scriptId: string): boolean {
    const now = Date.now();
    const recent = (this.restartTracker.get(scriptId) || []).filter(
      (t) => now - t < this.settings.restart_protection_time
    );
    return recent.length >= this.settings.restart_protection_count;
  }

  /**
   * Removes all native entities created by a specific script.
   */
  async removeScriptEntities(filename: string): Promise<void> {
    this.lastExitState.delete(filename);
    this.restartTracker.delete(filename);
    this.stopReasons.delete(filename);
    this.protectedEntities.delete(filename);
    this.emit('log', {
      source: 'System',
      message: `[WorkerManager] Cleaning up metadata for ${filename}`,
      level: 'debug',
    });

    // Case-insensitive lookup for the filename in the map
    let actualKey = filename;
    if (!this.scriptEntityMap.has(filename)) {
      const lowerName = filename.toLowerCase();
      for (const key of this.scriptEntityMap.keys()) {
        if (key.toLowerCase() === lowerName) {
          actualKey = key;
          break;
        }
      }
    }

    // Clean up entities if any exist
    if (this.scriptEntityMap.has(actualKey)) {
      const entities = this.scriptEntityMap.get(actualKey)!;
      this.emit('log', {
        source: 'System',
        message: `Cleaning up ${entities.size} dynamic entities for script: ${path.basename(filename)}`,
        level: 'info',
      });

      for (const entityId of entities) {
        const payload = this.nativeEntities.get(entityId);
        if (this.mqttManager && this.mqttManager.isConnected) {
          const domain = entityId.split('.')[0];
          const derivedObjectId = entityId.split('.').slice(1).join('.');
          // One exact topic: object_id for ha.register, unique_id for @expose, derivedObjectId as fallback
          const topicId = payload?.object_id || payload?.unique_id || derivedObjectId;
          this.mqttManager.publish(`${this.mqttManager.discoveryPrefix}/${domain}/${topicId}/config`, '', {
            retain: true,
          });
          // Clear retained state/attributes topic
          const stateTopic = payload?.state_topic || `jsa/${domain}/${derivedObjectId}/data`;
          this.mqttManager.publish(stateTopic, '', { retain: true });
        }
        this.nativeEntities.delete(entityId);
      }
    }

    this.scriptEntityMap.delete(actualKey);
    this.saveRegistry();

    // Request device cleanup check
    const scriptName = path.basename(filename, path.extname(filename));
    this.emit('request_device_cleanup', scriptName);
  }

  /**
   * Removes dynamic entities that were previously registered but are no longer present in the script code.
   * This is part of the Mark-and-Sweep logic triggered after script start.
   */
  private async _sweepOrphanedDynamicEntities(
    filename: string,
    { skipWorkerCheck = false }: { skipWorkerCheck?: boolean } = {}
  ): Promise<void> {
    // Skip if the script is no longer running — unless this sweep was triggered by the exit itself.
    if (!skipWorkerCheck && !this.workers.has(filename)) return;

    const knownEntities = this.scriptEntityMap.get(filename);
    const currentRunEntities = this.activeRunEntities.get(filename);
    const protectedEntities = this.protectedEntities.get(filename) || new Set();

    if (!knownEntities || !currentRunEntities) return;

    this.emit('log', {
      source: 'System',
      message: `[WorkerManager] Running sweep for orphaned dynamic entities in ${filename}`,
      level: 'debug',
    });

    for (const entityId of knownEntities) {
      // Skip entities defined in headers (@expose)
      if (protectedEntities.has(entityId)) continue;

      if (!currentRunEntities.has(entityId)) {
        this.emit('log', {
          source: 'System',
          message: `[WorkerManager] Entity ${entityId} is no longer requested by ${filename}. Removing from Home Assistant.`,
          level: 'debug',
        });

        const payload = this.nativeEntities.get(entityId);
        if (this.mqttManager && this.mqttManager.isConnected) {
          const domain = entityId.split('.')[0];
          const derivedObjectId = entityId.split('.').slice(1).join('.');
          // One exact topic: object_id for ha.register, unique_id for @expose, derivedObjectId as fallback
          const topicId = payload?.object_id || payload?.unique_id || derivedObjectId;
          this.mqttManager.publish(`${this.mqttManager.discoveryPrefix}/${domain}/${topicId}/config`, '', {
            retain: true,
          });
          // Clear retained state/attributes topic
          const stateTopic = payload?.state_topic || `jsa/${domain}/${derivedObjectId}/data`;
          this.mqttManager.publish(stateTopic, '', { retain: true });
        }
        this.nativeEntities.delete(entityId);
        knownEntities.delete(entityId);

        // Notify EntityManager to also remove from HA's WebSocket registry
        this.emit('sweep_entity_removed', entityId);
      }
    }

    this.saveRegistry();

    // Check if the device should be removed (if no entities are left)
    const scriptName = path.basename(filename, path.extname(filename));
    this.emit('request_device_cleanup', scriptName);
  }

  /**
   * Starts a script in an isolated thread.
   * @returns True if the worker was actually started, false if aborted
   *   (script not found, not compiled yet, or excessive restart rate).
   */
  startScript(filename: string): boolean {
    let fullPath = path.isAbsolute(filename) ? filename : path.join(this.scriptsDir, filename);
    const isTypeScript = fullPath.endsWith('.ts');
    const isBlockly = fullPath.endsWith('.blocks');
    let executionPath = fullPath;

    if (!fs.existsSync(fullPath)) {
      this.emit('log', { source: 'System', message: `Script not found: ${filename}`, level: 'error' });
      return false;
    }

    if (isTypeScript || isBlockly) {
      const sourceExt = isTypeScript ? '.ts' : '.blocks';
      const relativePath = path.relative(this.scriptsDir, fullPath);
      const compiledPath = path.join(this.distDir, relativePath.slice(0, -sourceExt.length) + '.js');

      if (!fs.existsSync(compiledPath)) {
        const displayFile = path.basename(filename);
        this.emit('log', {
          source: 'System',
          message: `Compiled version for ${displayFile} not found in dist. Was it transpiled/compiled? Check logs for Compiler errors.`,
          level: 'error',
        });
        return false;
      }
      executionPath = compiledPath;
    }

    const scriptMeta: any = ScriptHeaderParser.parse(fullPath);
    const { name } = scriptMeta;
    const scriptId = scriptMeta.filename;

    // --- SAFEGUARD: Excessive Restart Protection ---
    const now = Date.now();
    const restarts = this.restartTracker.get(scriptId) || [];
    // Only keep starts from the last 60 seconds
    const recentRestarts = restarts.filter((t) => now - t < this.settings.restart_protection_time);

    if (recentRestarts.length >= this.settings.restart_protection_count) {
      this.emit('log', {
        source: 'System',
        message: `🛑 Script '${name}' stopped due to excessive restart rate (>${this.settings.restart_protection_count} restarts in ${this.settings.restart_protection_time / 1000}s).`,
        level: 'error',
      });
      this.lastExitState.set(scriptId, 'error');
      return false; // Abort start
    }
    recentRestarts.push(now);
    this.restartTracker.set(scriptId, recentRestarts);

    // Restart if already running
    if (this.workers.has(scriptId)) {
      this.stopScript(scriptId, 'restarting');
    }

    this.lastExitState.delete(scriptId);
    this.subscriptions.set(scriptId, []);

    // Initialize tracking for entities registered during this run (Mark-and-Sweep)
    this.activeRunEntities.set(scriptId, new Set());

    // Schedule a sweep to remove entities that are no longer in the script code.
    // We wait 10 seconds to give the script time to perform its initial ha.register() calls.
    this.emit('log', {
      source: 'System',
      message: `[WorkerManager] Scheduled entity sweep for ${scriptId} in 10s`,
      level: 'debug',
    });
    setTimeout(() => this._sweepOrphanedDynamicEntities(scriptId), 10000);

    // Prepare initial data dump for the worker
    // Only values this script may see: secrets are filtered by their sharedWith list.
    const initialStoreValues: Record<string, unknown> = this.storeManager
      ? this.storeManager.valuesFor(scriptMeta.filename)
      : {};

    // Determine Memory Limit (Priority: Script Header > Settings > Default)
    let memoryLimit = this.settings.node_memory || 256;
    try {
      // Quick scan for @memory tag since ScriptHeaderParser might not support it yet
      const content = fs.readFileSync(fullPath, 'utf8');
      const match = content.match(/@memory\s+(\d+)/);
      if (match) {
        memoryLimit = parseInt(match[1], 10);
      }
    } catch (e) {
      /* ignore read error, file existence checked above */
    }

    // Determine Language
    const language =
      this.settings.ui_language && this.settings.ui_language !== 'auto'
        ? this.settings.ui_language
        : this.systemLanguage || 'en';

    const worker = new Worker(path.join(__dirname, 'worker-wrapper.js'), {
      resourceLimits: {
        maxOldGenerationSizeMb: memoryLimit,
      },
      workerData: {
        ...scriptMeta,
        path: executionPath,
        scriptsDir: this.scriptsDir,
        initialConnected: this.haConnector ? !!this.haConnector.isReady : true,
        initialStates: (() => {
          const raw = this.haConnector ? this.haConnector.states : {};
          // Add alias entries so ha.getState(userEntityId) works from the first line
          const states: Record<string, any> = { ...raw };
          for (const [haId, userId] of this.entityIdAliases.entries()) {
            if (states[haId] && !states[userId]) {
              states[userId] = { ...states[haId], entity_id: userId };
            }
          }
          return states;
        })(),
        initialStore: initialStoreValues,
        initialAreas: this.cachedAreas,
        initialEntityRegistry: this.cachedEntityRegistry,
        initialDeviceRegistry: this.cachedDeviceRegistry,
        initialLabels: this.cachedLabels,
        initialFloors: this.cachedFloors,
        storageDir: this.storageDir,
        loglevel: scriptMeta.loglevel || 'info',
        language: language,
        defaultThrottle: this.settings.default_throttle || 0,
        permissions: scriptMeta.permissions || [],
        capabilityEnforcement: this.settings.capability_enforcement === true,
        filesystemEnabled: this.settings.filesystem_enabled === true,
        fsDataDir: this.scriptsDir ? path.join(this.scriptsDir, 'data') : '',
        fsQuotas: {
          internal: (this.settings.quota_internal || 0) * 1024 * 1024,
          shared: (this.settings.quota_shared || 0) * 1024 * 1024,
          media: (this.settings.quota_media || 0) * 1024 * 1024,
        },
      },
      env: {
        ...process.env,
        NODE_PATH: path.resolve(this.storageDir, 'node_modules'),
      },
      execArgv: ['--enable-source-maps'],
    });

    worker.on('message', async (msg: any) => {
      try {
        // 1. Logging
        if (msg.type === 'log') {
          // msg.blockId (worker-wrapper.js's sendLog()) traces a .blocks script's
          // runtime error back to the exact block that threw — see
          // blockly-compiler.js's scrub_() instrumentation for where it's tagged.
          // scriptId (this.filename below) is needed alongside it since the frontend
          // only acts on it when that exact .blocks file is the currently open tab.
          const logEntry: any = { source: name, message: msg.message, level: msg.level || 'info' };
          if (msg.blockId) {
            logEntry.blockId = msg.blockId;
            logEntry.scriptId = scriptMeta.filename;
          }
          this.emit('log', logEntry);
        }

        if (msg.type === 'breakpoint') {
          const flag = new Int32Array(msg.sab);
          this._activeBreakpoints.set(scriptMeta.filename, { flag, label: msg.label, vars: msg.vars });
          this.emit('breakpoint_hit', { filename: scriptMeta.filename, name, label: msg.label, vars: msg.vars });
        }

        if (msg.type === 'watch_update') {
          this.emit('watch_update', { label: msg.label, value: msg.value, filename: scriptMeta.filename, name });
        }

        if (msg.type === 'inspect') {
          this.emit('inspect_snapshot', { label: msg.label, vars: msg.vars, filename: scriptMeta.filename, name });
        }

        // 2. Home Assistant Actions
        if (msg.type === 'call_service' && this.haConnector) {
          try {
            const result = await this.haConnector.callService(msg.domain, msg.service, msg.data, !!msg.returnResponse);
            if (msg.callId) worker.postMessage({ type: 'service_response', callId: msg.callId, result });
          } catch (err) {
            if (msg.callId)
              worker.postMessage({ type: 'service_response', callId: msg.callId, error: (err as Error).message });
            else
              this.emit('log', {
                source: name,
                message: `Service call ${msg.domain}.${msg.service} failed: ${(err as Error).message}`,
                level: 'error',
              });
          }
        }

        if (msg.type === 'update_state') {
          // Relay update event to EntityManager for MQTT handling
          this.emit('update_entity_state', { entityId: msg.entityId, state: msg.state, attributes: msg.attributes });

          // CLEANUP RELIC: REST Fallback for legacy entities.
          // This is only used for entities created by the old custom integration bridge.
          // Note: This logic can be removed once all existing entities have been
          // migrated/purged to the MQTT registry.
          if (!this.nativeEntities.has(msg.entityId) && this.haConnector?.isReady) {
            this.haConnector.updateState(msg.entityId, msg.state, msg.attributes);
          }
        }

        if (msg.type === 'create_entity') {
          this.emit('log', {
            source: 'System',
            message: `[WorkerManager] Received ha.register for '${msg.entityId}' from ${name}`,
            level: 'debug',
          });
          // Delegate to EntityManager via event
          this.emit('create_entity', { filename: scriptMeta.filename, entityId: msg.entityId, config: msg.config });

          if (this.activeRunEntities.has(scriptMeta.filename)) {
            this.activeRunEntities.get(scriptMeta.filename)!.add(msg.entityId);
          }
        }

        if (msg.type === 'remove_entity') {
          if (this.protectedEntities.get(scriptMeta.filename)?.has(msg.entityId)) {
            this.emit('log', {
              source: 'System',
              message: `[WorkerManager] Ignoring ha.unregister('${msg.entityId}') — entity is declared via @expose and is managed automatically.`,
              level: 'warn',
            });
          } else {
            this.emit('log', {
              source: 'System',
              message: `[WorkerManager] Received ha.unregister for '${msg.entityId}' from ${name}`,
              level: 'debug',
            });
            this.activeRunEntities.get(scriptMeta.filename)?.delete(msg.entityId);
            this.unregisterEntity(scriptMeta.filename, msg.entityId);
          }
        }

        // 3. Subscriptions (ha.on)
        if (msg.type === 'subscribe') {
          this.subscriptions.get(scriptMeta.filename)!.push(msg.pattern);
        }

        // 4. Store Operations
        if (msg.type === 'store_set' && this.storeManager) {
          const existing = this.storeManager.data[msg.key];
          const optionsGiven = msg.isSecret !== undefined || msg.sharedWith !== undefined;
          const shouldWrite = existing ? optionsGiven || existing.value !== msg.value : msg.value !== undefined;

          if (shouldWrite) {
            let written = false;
            try {
              written = this.storeManager.set(msg.key, msg.value, name, msg.isSecret, {
                sharedWith: msg.sharedWith,
                scriptId: scriptMeta.filename,
              });
              if (!written) this._warnStoreDenied(name, msg.key, 'write');
            } catch (e: any) {
              this._warnStoreDenied(name, msg.key, 'write', e.message);
            }
            if (written) this.broadcastStoreUpdate(msg.key, worker);
            // Undo the worker's optimistic local write when it was refused.
            else this._postStoreKey(worker, scriptMeta.filename, msg.key);
          }
        }
        if (msg.type === 'store_delete' && this.storeManager) {
          if (this.storeManager.data[msg.key] !== undefined) {
            if (this.storeManager.delete(msg.key, scriptMeta.filename)) {
              this.broadcastStoreUpdate(msg.key, worker);
            } else {
              this._warnStoreDenied(name, msg.key, 'delete');
              this._postStoreKey(worker, scriptMeta.filename, msg.key);
            }
          }
        }

        // 5. ha.ask() — register a pending notification action listener
        if (msg.type === 'register_ask') {
          this.pendingAsks.set(msg.correlationId, worker);
          this._ensureNotificationListener();
        }

        // 6. Dirty store tracking for ha.persistent()
        if (msg.type === 'store_dirty') {
          if (!this.dirtyStore.has(scriptMeta.filename)) this.dirtyStore.set(scriptMeta.filename, new Map());
          this.dirtyStore.get(scriptMeta.filename)!.set(msg.key, msg.dirtyAt);
        }
        if (msg.type === 'store_clean') {
          this.dirtyStore.get(scriptMeta.filename)?.delete(msg.key);
        }

        // 7. Stats Response
        if (msg.type === 'stats') {
          this.stats.set(scriptMeta.filename, {
            ram_usage: Math.round((msg.heapUsed / 1024 / 1024) * 100) / 100, // MB
            rss: Math.round((msg.rss / 1024 / 1024) * 100) / 100,
          });
        }

        // 8. ha.action() response — resolve the pending callAction() promise
        if (msg.type === 'action_response') {
          const pending = this.pendingActionCalls.get(msg.callId);
          if (pending) {
            this.pendingActionCalls.delete(msg.callId);
            if (msg.error) pending.reject(new Error(msg.error));
            else pending.resolve(msg.result);
          }
        }

        // 9. ha.frontend.installCard() — install embedded card and register Lovelace resource
        if (msg.type === 'install_card' && this.cardManager) {
          const devMode = scriptMeta.card === 'dev';
          if (devMode) {
            this.emit('log', {
              source: path.basename(fullPath, path.extname(fullPath)),
              level: 'warn',
              message:
                '[Card] @card dev is set — card is preview-only and will NOT be installed to Lovelace. ' +
                'Change @card dev → @card in the script metadata to enable real installation.',
            });
          }
          this.cardManager
            .installCard(fullPath, { ...msg.options, devMode })
            .then((url) => {
              if (!devMode) {
                const cardName = msg.options?.card || `${path.basename(fullPath, path.extname(fullPath))}-card`;
                const staticUrl = `/local/jsa-cards/${cardName}.js`;
                this.emit('log', {
                  source: path.basename(fullPath, path.extname(fullPath)),
                  level: 'info',
                  message:
                    `[Card] Installed: ${url}\n` +
                    `[Card] If the card does not appear in the HA card picker (sections dashboard), ` +
                    `add this to configuration.yaml and restart HA:\n` +
                    `  frontend:\n    extra_module_url:\n      - ${staticUrl}`,
                });
                // Fire-and-forget: clean up orphaned resources after each install
                // so dev iterations don't accumulate stale Lovelace entries.
                this.cardManager!.performStartupCleanup(this.cardManager!.knownCardNames(this.getScripts())).catch(
                  () => {}
                );
              }
              worker.postMessage({ type: 'install_card_response', callId: msg.callId, url });
            })
            .catch((err) =>
              worker.postMessage({ type: 'install_card_response', callId: msg.callId, error: err.message })
            );
        } else if (msg.type === 'install_card' && !this.cardManager) {
          worker.postMessage({ type: 'install_card_response', callId: msg.callId, error: 'CardManager not available' });
        }

        // 9.1 ha.frontend.cacheAsset() — download & cache an external asset under config/www/
        if (msg.type === 'cache_asset' && this.cardManager) {
          const scriptName = path.basename(fullPath, path.extname(fullPath));
          this.cardManager
            .cacheAsset(scriptName, msg.url, msg.options || {})
            .then((url) => worker.postMessage({ type: 'cache_asset_response', callId: msg.callId, url }))
            .catch((err) =>
              worker.postMessage({ type: 'cache_asset_response', callId: msg.callId, error: err.message })
            );
        } else if (msg.type === 'cache_asset' && !this.cardManager) {
          worker.postMessage({ type: 'cache_asset_response', callId: msg.callId, error: 'CardManager not available' });
        }

        // ha.getHistory() — proxy the HA WebSocket call to the master process
        if (msg.type === 'get_history' && this.haConnector) {
          this.haConnector
            .getHistory(msg.entityId, {
              start: msg.start ? new Date(msg.start) : undefined,
              end: msg.end ? new Date(msg.end) : undefined,
              minimalResponse: msg.minimalResponse,
              noAttributes: msg.noAttributes,
            })
            .then((result) => {
              worker.postMessage({ type: 'get_history_response', callId: msg.callId, result });
            })
            .catch((err) => {
              worker.postMessage({ type: 'get_history_response', callId: msg.callId, error: err.message });
            });
        } else if (msg.type === 'get_history' && !this.haConnector) {
          worker.postMessage({ type: 'get_history_response', callId: msg.callId, result: [] });
        }

        // ha.getStatistics()
        if (msg.type === 'get_statistics') {
          const connector = this.haConnector;
          (connector
            ? connector.getStatistics(msg.statId, {
                start: msg.start ? new Date(msg.start) : undefined,
                end: msg.end ? new Date(msg.end) : undefined,
                period: msg.period,
                types: msg.types,
              })
            : Promise.resolve([])
          )
            .then((result) => worker.postMessage({ type: 'get_statistics_response', callId: msg.callId, result }))
            .catch((err) =>
              worker.postMessage({ type: 'get_statistics_response', callId: msg.callId, error: err.message })
            );
        }

        // ha.renderTemplate()
        if (msg.type === 'render_template') {
          (this.haConnector ? this.haConnector.renderTemplate(msg.template) : Promise.resolve(null))
            .then((result) => worker.postMessage({ type: 'render_template_response', callId: msg.callId, result }))
            .catch((err) =>
              worker.postMessage({ type: 'render_template_response', callId: msg.callId, error: err.message })
            );
        }

        // ha.getCalendarEvents()
        if (msg.type === 'get_calendar_events') {
          (this.haConnector
            ? this.haConnector.getCalendarEvents(msg.entityId, {
                start: msg.start ? new Date(msg.start) : undefined,
                end: msg.end ? new Date(msg.end) : undefined,
              })
            : Promise.resolve([])
          )
            .then((result) => worker.postMessage({ type: 'get_calendar_events_response', callId: msg.callId, result }))
            .catch((err) =>
              worker.postMessage({ type: 'get_calendar_events_response', callId: msg.callId, error: err.message })
            );
        }

        // ha.getTodoItems()
        if (msg.type === 'get_todo_items') {
          (this.haConnector ? this.haConnector.getTodoItems(msg.entityId) : Promise.resolve([]))
            .then((result) => worker.postMessage({ type: 'get_todo_items_response', callId: msg.callId, result }))
            .catch((err) =>
              worker.postMessage({ type: 'get_todo_items_response', callId: msg.callId, error: err.message })
            );
        }

        // ha.onEvent() — register interest in a specific HA event type
        if (msg.type === 'subscribe_event_type') {
          if (!this.eventTypeSubscriptions.has(msg.eventType))
            this.eventTypeSubscriptions.set(msg.eventType, new Set());
          this.eventTypeSubscriptions.get(msg.eventType)!.add(scriptMeta.filename);
        }

        // ha.fireEvent()
        if (msg.type === 'fire_event' && this.haConnector) {
          this.haConnector.fireEvent(msg.eventType, msg.eventData || {});
        }

        // ha.mqtt.subscribe() — register raw MQTT subscription for this script
        if (msg.type === 'mqtt_subscribe') {
          if (!this.mqttManager) {
            // No MQTT configured — tell the worker to release the ref so the
            // script does not hang indefinitely waiting for messages that never arrive.
            this.emit('log', {
              source: name,
              level: 'warn',
              message: `[MQTT] ha.mqtt.subscribe('${msg.topic}'): MQTT broker is not configured. Subscription will not receive messages.`,
            });
            worker.postMessage({ type: 'mqtt_subscribe_noop', subscriptionId: msg.subscriptionId });
          } else {
            this.mqttManager.subscribeRaw(msg.subscriptionId, msg.topic, scriptMeta.filename, (topic, payload) => {
              if (this.workers.get(scriptMeta.filename) === worker) {
                worker.postMessage({ type: 'mqtt_raw_message', subscriptionId: msg.subscriptionId, topic, payload });
              }
            });
          }
        }

        // ha.mqtt unsubscribe (returned from ha.mqtt.subscribe())
        if (msg.type === 'mqtt_unsubscribe' && this.mqttManager) {
          this.mqttManager.unsubscribeRaw(msg.subscriptionId);
        }

        // ha.mqtt.publish()
        if (msg.type === 'mqtt_publish') {
          if (!this.mqttManager) {
            this.emit('log', {
              source: name,
              level: 'warn',
              message: `[MQTT] ha.mqtt.publish('${msg.topic}'): MQTT broker is not configured. Message dropped.`,
            });
          } else {
            this.mqttManager.publish(msg.topic, msg.payload, msg.options || {});
          }
        }

        // ha.onWebhook() — register a webhook endpoint owned by this script
        if (msg.type === 'webhook_register') {
          if (!this.webhookManager) {
            this.emit('log', {
              source: name,
              level: 'warn',
              message: `[Webhook] ha.onWebhook('${msg.id}'): webhook manager not available.`,
            });
          } else {
            try {
              this.webhookManager.register(msg.id, {
                method: msg.method,
                noAuth: msg.noAuth,
                allowlist: msg.allowlist,
                scriptFilename: scriptMeta.filename,
              });
            } catch (e) {
              this.emit('log', { source: name, level: 'error', message: `[Webhook] ${(e as Error).message}` });
              worker.postMessage({ type: 'webhook_register_error', id: msg.id, error: (e as Error).message });
            }
          }
        }

        // ha.onWebhook() handler response (res.json()/res.send())
        if (msg.type === 'webhook_response' && this.webhookManager) {
          this.webhookManager.resolveResponse(msg.correlationId, msg.response);
        }

        // 6. Lifecycle Control (ha.restart / ha.stop)
        if (msg.type === 'script_lifecycle') {
          const reason = msg.reason || (msg.action === 'restart' ? 'restarted by script' : 'stopped by script');
          this.emit('log', { source: name, message: `Requesting ${msg.action}: ${reason}`, level: 'info' });

          if (msg.action === 'stop') {
            this.stopScript(scriptMeta.filename, reason);
          } else if (msg.action === 'restart') {
            this.stopScript(scriptMeta.filename, reason);
            setTimeout(() => this.startScript(fullPath), 500);
          }
        }
      } catch (err) {
        this.emit('log', {
          source: name,
          message: `Service call execution failed: ${(err as Error).message}`,
          level: 'error',
        });
      }
    });

    worker.on('error', (err: Error) => {
      this.emit('log', { source: name, message: `❌ CRITICAL: ${err.message}`, level: 'error' });
      this.lastExitState.set(scriptMeta.filename, 'error');
    });

    worker.on('exit', (code) => {
      if (this.workers.get(scriptMeta.filename) === worker) {
        this.workers.delete(scriptMeta.filename);
        this.subscriptions.delete(scriptMeta.filename);
        this.stats.delete(scriptMeta.filename);
        this.startTimes.delete(scriptMeta.filename);
        this._activeBreakpoints.delete(scriptMeta.filename);
        this.activeRunEntities.delete(scriptMeta.filename);
        this.eventTypeSubscriptions.forEach((filenames) => filenames.delete(scriptMeta.filename));
        this.emit('watch_clear', { filename: scriptMeta.filename });

        // Clean up any ha.ask() promises that will never resolve
        for (const [correlationId, askWorker] of this.pendingAsks.entries()) {
          if (askWorker === worker) this.pendingAsks.delete(correlationId);
        }

        // Reject any pending ha.action() calls for this worker
        for (const [callId, pending] of this.pendingActionCalls.entries()) {
          if (pending.worker === worker) {
            this.pendingActionCalls.delete(callId);
            pending.reject(new Error('Script stopped'));
          }
        }

        // Clean up all ha.mqtt.subscribe() subscriptions for this script
        if (this.mqttManager) {
          this.mqttManager.unsubscribeAllRawByScript(scriptMeta.filename);
        }

        const reason =
          this.stopReasons.get(scriptMeta.filename) || (code === 0 ? 'finished' : `crashed (Code ${code})`);
        const type = code !== 0 && !this.stopReasons.has(scriptMeta.filename) ? 'error' : 'success';

        // Deactivate (not delete) this script's ha.onWebhook() registrations —
        // the token stays persisted so a reload/restart keeps the same secret.
        // Permanent deletion is triggered separately from the DELETE /api/scripts
        // route (purgeWebhooksForScript), since a script can be deleted while it
        // isn't even running — this exit handler would never fire in that case.
        if (this.webhookManager) {
          this.webhookManager.unregisterAllForScript(scriptMeta.filename);
        }

        // Warn if the script had unsaved ha.persistent() state at exit time.
        const dirtyKeys = this.dirtyStore.get(scriptMeta.filename);
        if (dirtyKeys && dirtyKeys.size > 0) {
          const keys = [...dirtyKeys.keys()].join(', ');
          this.emit('log', {
            source: 'System',
            message: `[WorkerManager] "${scriptMeta.filename}" exited with unsaved persistent state: ${keys}`,
            level: 'warn',
          });
        }
        this.dirtyStore.delete(scriptMeta.filename);

        if (type === 'error') this.lastExitState.set(scriptMeta.filename, 'error');
        this.stopReasons.delete(scriptMeta.filename);

        this.emit('script_exit', { filename: scriptMeta.filename, reason, type, meta: scriptMeta });

        // If the script exited on its own (not a restart), run the sweep immediately.
        // For restarts, the 10s sweep scheduled by startScript handles cleanup.
        if (reason !== 'restarting') {
          this._sweepOrphanedDynamicEntities(scriptMeta.filename, { skipWorkerCheck: true });
        }
      }
    });

    this.workers.set(scriptMeta.filename, worker);
    this.startTimes.set(scriptMeta.filename, Date.now());
    this.emit('script_start', { filename: scriptMeta.filename, meta: scriptMeta });

    // Accelerate RAM measurement: Request directly after 1s (instead of waiting for 5s interval)
    setTimeout(() => {
      if (this.workers.has(scriptMeta.filename)) worker.postMessage({ type: 'get_stats' });
    }, 1000);

    return true;
  }

  /**
   * Sends a message to all running workers.
   */
  /** Logs a refused store access by a script (secret not shared with it, or invalid options). */
  private _warnStoreDenied(scriptName: string, key: string, op: 'write' | 'delete', detail?: string): void {
    this.emit('log', {
      source: scriptName,
      message: detail
        ? `ha.store ${op} of '${key}' rejected: ${detail}`
        : `ha.store ${op} of '${key}' denied: this is a secret that is not shared with this script.`,
      level: 'warn',
    });
  }

  /**
   * Sends one worker the current truth for a store key: the value if the script may see it,
   * otherwise undefined (which also removes a stale optimistic local copy).
   */
  private _postStoreKey(worker: Worker, scriptId: string, key: string): void {
    const sm = this.storeManager;
    const visible = !!sm && sm.canRead(key, scriptId);
    worker.postMessage({ type: 'store_update', key, value: visible ? sm!.data[key].value : undefined });
  }

  /**
   * Propagates a store key change to all script workers, filtering secrets per script so a value
   * is only ever sent to workers it is shared with.
   */
  broadcastStoreUpdate(key: string, exceptWorker: Worker | null = null): void {
    for (const [scriptId, worker] of this.workers) {
      if (worker === exceptWorker) continue;
      this._postStoreKey(worker, scriptId, key);
    }
  }

  broadcastToWorkers(payload: unknown, exceptWorker: Worker | null = null): void {
    for (const worker of this.workers.values()) {
      if (worker === exceptWorker) continue;
      worker.postMessage(payload);
    }
  }

  /**
   * Resumes a script paused at a breakpoint.
   */
  continueBreakpoint(filename: string): boolean {
    const bp = this._activeBreakpoints.get(filename);
    if (!bp) return false;
    Atomics.store(bp.flag, 0, 1);
    Atomics.notify(bp.flag, 0);
    this._activeBreakpoints.delete(filename);
    this.emit('breakpoint_continued', { filename });
    return true;
  }

  /**
   * Runs a code snippet in a short-lived worker with the full ha API available.
   * Resolves with { logs: [{level, message}], error: string|null } after completion or the timeout (default 5s).
   *
   * restricted (MCP run_snippet): network only, no store, no tokens in the environment, no files/processes, and
   * every call that would change something (services, events, entity states, store) is refused.
   */
  runRepl(
    code: string,
    options: { restricted?: boolean; timeoutMs?: number } = {}
  ): Promise<{ logs: { level: string; message: string }[]; error: string | null }> {
    const restricted = !!options.restricted;
    const timeoutMs = options.timeoutMs ?? 5000;
    const tmpFile = path.join(os.tmpdir(), `jsa_repl_${Date.now()}.js`);
    const logs: { level: string; message: string }[] = [];

    // Wrapped in an async IIFE so snippets can use top-level `await` (e.g. `await ha.call(...)`)
    // without making the file an ES module — a synchronous require() can't load ESM with
    // top-level await (ERR_REQUIRE_ASYNC_MODULE). A rejection is re-thrown on nextTick so it
    // surfaces as a worker 'error' event (→ finish(err.message)) instead of a silent
    // "Unhandled Rejection" log followed by the 5s timeout.
    // A restricted snippet ends as soon as it has finished: any ha.* call that installs a message listener
    // (ha.store.get, ha.on, ...) would otherwise keep the worker alive until the timeout and turn a success into one.
    const wrapped = restricted
      ? '(async () => {\n' +
        code +
        '\n})().then(() => { setTimeout(() => process.exit(0), 50); }, (e) => { process.nextTick(() => { throw e; }); });'
      : '(async () => {\n' + code + '\n})().catch((e) => { process.nextTick(() => { throw e; }); });';

    return new Promise((resolve) => {
      try {
        fs.writeFileSync(tmpFile, wrapped, 'utf8');
      } catch (e) {
        return resolve({ logs: [], error: `Write error: ${(e as Error).message}` });
      }

      // The REPL is an administrative context (like the UI): it sees every unlocked value.
      const initialStoreValues: Record<string, unknown> =
        this.storeManager && !restricted ? this.storeManager.valuesFor() : {};
      const language =
        this.settings.ui_language && this.settings.ui_language !== 'auto'
          ? this.settings.ui_language
          : this.systemLanguage || 'en';

      let worker: Worker;
      try {
        worker = new Worker(path.join(__dirname, 'worker-wrapper.js'), {
          resourceLimits: { maxOldGenerationSizeMb: 64 },
          workerData: {
            path: tmpFile,
            name: restricted ? 'Snippet' : 'REPL',
            filename: 'repl',
            loglevel: 'debug',
            language,
            storageDir: this.storageDir,
            initialStates: this.haConnector ? { ...this.haConnector.states } : {},
            initialStore: initialStoreValues,
            initialAreas: this.cachedAreas || [],
            initialEntityRegistry: this.cachedEntityRegistry || [],
            initialDeviceRegistry: this.cachedDeviceRegistry || [],
            initialLabels: this.cachedLabels || [],
            initialFloors: this.cachedFloors || [],
            permissions: restricted ? ['network'] : ['network', 'exec', 'filesystem'],
            capabilityEnforcement: restricted,
            restricted,
            filesystemEnabled: false,
            fsDataDir: '',
            fsQuotas: { internal: 0, shared: 0, media: 0 },
            defaultThrottle: 0,
          },
          // A snippet must not see the add-on's tokens (SUPERVISOR_TOKEN, HA_TOKEN, ...) in its environment.
          env: restricted
            ? { PATH: process.env.PATH ?? '', NODE_PATH: path.resolve(this.storageDir, 'node_modules') }
            : { ...process.env, NODE_PATH: path.resolve(this.storageDir, 'node_modules') },
          execArgv: ['--enable-source-maps'],
        });
      } catch (e) {
        try {
          fs.unlinkSync(tmpFile);
        } catch {
          /* best-effort cleanup */
        }
        return resolve({ logs: [], error: `Worker start error: ${(e as Error).message}` });
      }

      let done = false;
      const finish = (error: string | null = null): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        try {
          fs.unlinkSync(tmpFile);
        } catch {
          /* best-effort cleanup */
        }
        resolve({ logs, error });
      };

      const timer = setTimeout(() => {
        worker.terminate();
        finish(`Timeout: ${restricted ? 'snippet' : 'REPL'} execution exceeded ${timeoutMs / 1000} seconds.`);
      }, timeoutMs);

      // Everything that would change something outside the snippet.
      const MUTATING = new Set([
        'fire_event',
        'call_service',
        'update_state',
        'remove_entity',
        'store_set',
        'store_delete',
      ]);

      worker.on('message', async (msg: any) => {
        if (msg.type === 'log') {
          logs.push({ level: msg.level || 'info', message: msg.message });
        }
        if (restricted && MUTATING.has(msg.type)) {
          logs.push({
            level: 'warn',
            message: `${msg.type === 'call_service' ? 'ha.call' : msg.type} is not available in run_snippet (read-only): nothing was changed.`,
          });
          // a pending ha.call() would otherwise wait for its answer until the timeout
          if (msg.type === 'call_service' && msg.callId) {
            worker.postMessage({
              type: 'service_response',
              callId: msg.callId,
              error: 'ha.call is not available in run_snippet (read-only).',
            });
          }
          return;
        }
        if (msg.type === 'fire_event' && this.haConnector) {
          this.haConnector.fireEvent(msg.eventType, msg.eventData || {});
        }
        if (msg.type === 'call_service' && this.haConnector) {
          try {
            const result = await this.haConnector.callService(msg.domain, msg.service, msg.data, !!msg.returnResponse);
            if (msg.callId) worker.postMessage({ type: 'service_response', callId: msg.callId, result });
          } catch (err) {
            if (msg.callId)
              worker.postMessage({ type: 'service_response', callId: msg.callId, error: (err as Error).message });
          }
        }
        if (msg.type === 'update_state') {
          this.emit('update_entity_state', { entityId: msg.entityId, state: msg.state, attributes: msg.attributes });
        }
        if (msg.type === 'remove_entity') {
          // The REPL doesn't own any entities itself — resolve the real owning script
          // so the @expose protection check below applies regardless of who created it.
          let ownerFilename = 'repl';
          for (const [file, ids] of this.scriptEntityMap.entries()) {
            if (ids.has(msg.entityId)) {
              ownerFilename = file;
              break;
            }
          }
          if (this.protectedEntities.get(ownerFilename)?.has(msg.entityId)) {
            logs.push({
              level: 'warn',
              message: `Ignoring ha.unregister('${msg.entityId}') — entity is declared via @expose and is managed automatically.`,
            });
          } else {
            this.unregisterEntity(ownerFilename, msg.entityId);
          }
        }
        if (msg.type === 'store_set' && this.storeManager) {
          try {
            this.storeManager.set(msg.key, msg.value, 'REPL', msg.isSecret, { sharedWith: msg.sharedWith });
            this.broadcastStoreUpdate(msg.key);
          } catch (e: any) {
            logs.push({ level: 'warn', message: `ha.store.set('${msg.key}') failed: ${e.message}` });
          }
        }
        if (msg.type === 'store_delete' && this.storeManager) {
          this.storeManager.delete(msg.key);
          this.broadcastStoreUpdate(msg.key);
        }

        // ha.history.get() and the computed history helpers built on it
        if (msg.type === 'get_history') {
          (this.haConnector
            ? this.haConnector.getHistory(msg.entityId, {
                start: msg.start ? new Date(msg.start) : undefined,
                end: msg.end ? new Date(msg.end) : undefined,
                minimalResponse: msg.minimalResponse,
                noAttributes: msg.noAttributes,
              })
            : Promise.resolve([])
          )
            .then((result) => worker.postMessage({ type: 'get_history_response', callId: msg.callId, result }))
            .catch((err) =>
              worker.postMessage({ type: 'get_history_response', callId: msg.callId, error: err.message })
            );
        }

        // ha.getStatistics()
        if (msg.type === 'get_statistics') {
          (this.haConnector
            ? this.haConnector.getStatistics(msg.statId, {
                start: msg.start ? new Date(msg.start) : undefined,
                end: msg.end ? new Date(msg.end) : undefined,
                period: msg.period,
                types: msg.types,
              })
            : Promise.resolve([])
          )
            .then((result) => worker.postMessage({ type: 'get_statistics_response', callId: msg.callId, result }))
            .catch((err) =>
              worker.postMessage({ type: 'get_statistics_response', callId: msg.callId, error: err.message })
            );
        }

        // ha.renderTemplate()
        if (msg.type === 'render_template') {
          (this.haConnector ? this.haConnector.renderTemplate(msg.template) : Promise.resolve(null))
            .then((result) => worker.postMessage({ type: 'render_template_response', callId: msg.callId, result }))
            .catch((err) =>
              worker.postMessage({ type: 'render_template_response', callId: msg.callId, error: err.message })
            );
        }

        // ha.getCalendarEvents()
        if (msg.type === 'get_calendar_events') {
          (this.haConnector
            ? this.haConnector.getCalendarEvents(msg.entityId, {
                start: msg.start ? new Date(msg.start) : undefined,
                end: msg.end ? new Date(msg.end) : undefined,
              })
            : Promise.resolve([])
          )
            .then((result) => worker.postMessage({ type: 'get_calendar_events_response', callId: msg.callId, result }))
            .catch((err) =>
              worker.postMessage({ type: 'get_calendar_events_response', callId: msg.callId, error: err.message })
            );
        }

        // ha.getTodoItems()
        if (msg.type === 'get_todo_items') {
          (this.haConnector ? this.haConnector.getTodoItems(msg.entityId) : Promise.resolve([]))
            .then((result) => worker.postMessage({ type: 'get_todo_items_response', callId: msg.callId, result }))
            .catch((err) =>
              worker.postMessage({ type: 'get_todo_items_response', callId: msg.callId, error: err.message })
            );
        }
      });
      worker.on('exit', () => finish());
      worker.on('error', (err: Error) => finish(err.message));
    });
  }

  /**
   * Calls a named ha.action() handler in a running script worker.
   * Resolves with the handler's return value, or rejects if the script is not running,
   * the action is not registered, or the handler throws.
   *
   * @param filename - Script filename (e.g. 'openligadb.js')
   * @param action   - Action name registered via ha.action()
   * @param payload  - Optional payload passed to the handler
   */
  callAction(filename: string, action: string, payload: unknown = {}): Promise<unknown> {
    const base = filename.replace(/\.(js|ts)$/, '');
    const worker =
      this.workers.get(filename) ??
      this.workers.get(base + '.ts') ??
      this.workers.get(base + '.js') ??
      this.workers.get(base);
    if (!worker) return Promise.reject(new Error(`Script "${filename}" is not running`));

    const callId = `act_${++this._actionCallCounter}`;
    return new Promise((resolve, reject) => {
      this.pendingActionCalls.set(callId, { resolve, reject, worker });
      worker.postMessage({ type: 'card_action', action, payload, callId });
    });
  }

  /**
   * Registers a mapping between HA's generated entity_id and the user's entity_id.
   * Needed when device: true causes HA to prefix the entity_id with the device name.
   */
  setEntityIdAlias(haEntityId: string, userEntityId: string): void {
    if (haEntityId && userEntityId && haEntityId !== userEntityId) {
      this.entityIdAliases.set(haEntityId, userEntityId);
      this.emit('log', {
        source: 'System',
        message: `[WorkerManager] Entity alias registered: ${haEntityId} → ${userEntityId}`,
        level: 'debug',
      });

      // Track conflict per owning script for UI warning badge
      for (const [file, entityIds] of this.scriptEntityMap.entries()) {
        if (entityIds.has(userEntityId)) {
          if (!this.entityConflicts.has(file)) this.entityConflicts.set(file, []);
          const list = this.entityConflicts.get(file)!;
          if (!list.some((c) => c.expected === userEntityId)) {
            list.push({ expected: userEntityId, actual: haEntityId });
          }
          break;
        }
      }
    }
  }

  /**
   * Removes a previously registered alias and its conflict record.
   * Called by the ACK poll when an entity successfully lands on the correct entity_id,
   * clearing any stale alias that was registered before cleanup completed.
   */
  clearEntityIdAlias(userEntityId: string): void {
    for (const [haId, userId] of this.entityIdAliases.entries()) {
      if (userId === userEntityId) {
        this.entityIdAliases.delete(haId);
        this.emit('log', {
          source: 'System',
          message: `[WorkerManager] Cleared stale alias: ${haId} → ${userEntityId}`,
          level: 'debug',
        });
        break;
      }
    }
    // Clear conflict record for this entity across all scripts
    for (const [, conflicts] of this.entityConflicts.entries()) {
      const idx = conflicts.findIndex((c) => c.expected === userEntityId);
      if (idx !== -1) {
        conflicts.splice(idx, 1);
        break;
      }
    }
  }

  /**
   * Returns a plain object mapping filename → conflict list for the UI.
   */
  getEntityConflicts(): Record<string, EntityConflict[]> {
    const result: Record<string, EntityConflict[]> = {};
    for (const [file, conflicts] of this.entityConflicts.entries()) {
      if (conflicts.length > 0) result[file] = conflicts;
    }
    return result;
  }

  /**
   * Routes state changes from HA to interested workers.
   * If HA generated a different entity_id (device prefix), dispatches under the user's entity_id.
   */
  dispatchStateChange(entityId: string, newState: unknown, oldState: unknown): void {
    // Resolve alias: if HA uses a device-prefixed entity_id, translate to user's entity_id
    const userEntityId = this.entityIdAliases.get(entityId) || entityId;

    for (const [filename, patterns] of this.subscriptions) {
      const worker = this.workers.get(filename);
      if (!worker) continue;

      // Match and fire callbacks using the user's entity_id so ha.on('sensor.foo') works
      const isMatched = patterns.some((p) => this.matches(userEntityId, p));
      if (isMatched) {
        worker.postMessage({ type: 'ha_event', entity_id: userEntityId, state: newState, old_state: oldState });
      }

      // Sync cache under user's entity_id (so ha.getState, ha.states work correctly)
      worker.postMessage({ type: 'state_update', entity_id: userEntityId, state: newState });
    }
  }

  /**
   * Forwards a non-state HA event to all workers that subscribed via ha.onEvent().
   */
  dispatchCustomEvent(event: { event_type: string; data: unknown }): void {
    const subscribers = this.eventTypeSubscriptions.get(event.event_type);
    if (!subscribers) return;
    for (const filename of subscribers) {
      const worker = this.workers.get(filename);
      if (worker) worker.postMessage({ type: 'ha_custom_event', event });
    }
  }

  /**
   * Helper for wildcard/regex/string matching.
   */
  matches(entityId: string, pattern: unknown): boolean {
    if (typeof pattern === 'string') {
      if (pattern === entityId) return true;
      if (pattern.includes('*')) {
        const regex = new RegExp('^' + pattern.replace(/\./g, '\\.').replace(/\*/g, '.*') + '$');
        return regex.test(entityId);
      }
    }
    if (Array.isArray(pattern)) return pattern.includes(entityId);
    if (pattern instanceof RegExp || (typeof pattern === 'object' && pattern !== null && 'source' in pattern)) {
      const p = pattern as RegExp;
      const r = pattern instanceof RegExp ? pattern : new RegExp(p.source, p.flags);
      return r.test(entityId);
    }
    return false;
  }

  /**
   * Clears the error state for a crashed script so it appears as "stopped".
   */
  clearErrorState(filename: string): void {
    this.lastExitState.delete(filename);
  }

  /**
   * Stops a script gracefully.
   */
  stopScript(filename: string, reason = 'stopped by user'): void {
    const worker = this.workers.get(filename);
    if (worker) {
      this.stopReasons.set(filename, reason);
      this.stats.delete(filename);
      this.startTimes.delete(filename);
      // If paused at a breakpoint, release it first — Atomics.wait blocks the worker's
      // event loop, so stop_request would never be received without this.
      this.continueBreakpoint(filename);
      // 1. Try graceful shutdown — worker runs ha.onStop() callbacks then process.exit(0).
      //    The stop_request handler also flushes all ha.persistent() pending saves.
      worker.postMessage({ type: 'stop_request' });
      // Track the exit on the worker itself: after a restart the map entry already points to the new worker,
      // but the old one must still be force-killed if it ignores stop_request (else it runs on as an orphan).
      let exited = false;
      worker.once('exit', () => {
        exited = true;
      });
      // 2. Force-kill if the worker is still alive after 2s.
      //    Covers: synchronous infinite loops (event loop blocked, message never arrives)
      //    and ha.onStop() callbacks that never resolve.
      setTimeout(() => {
        if (exited) return;
        // Before killing: attempt a final flush of any dirty persistent state.
        // Only effective if the event loop is responsive (not blocked). If it is
        // blocked, the message won't arrive — but in that case ha.persistent()
        // couldn't have been called either, so there's nothing to flush.
        const dirty = this.dirtyStore.get(filename);
        if (dirty && dirty.size > 0) {
          worker.postMessage({ type: 'flush_persistent' });
        }
        this.emit('log', {
          source: 'System',
          message: `[WorkerManager] "${filename}" did not stop gracefully — force-killing.`,
          level: 'warn',
        });
        // Short grace period for flush_persistent to complete, then hard kill.
        setTimeout(() => {
          if (!exited) void worker.terminate();
        }, 200);
      }, 2000);
    }
  }

  /**
   * Shuts down the manager, saves pending data, and stops all workers.
   */
  shutdown(): void {
    // 1. Force Save Registry if timer is running
    if (this.saveRegistryTimer) {
      clearTimeout(this.saveRegistryTimer);
      this.emit('log', {
        source: 'System',
        message: `[WorkerManager] Force saving registry on shutdown...`,
        level: 'debug',
      });
      this._performSaveRegistry();
    }

    // 2. Stop all workers
    for (const filename of this.workers.keys()) {
      this.stopScript(filename, 'system shutdown');
    }
  }
}

export = new WorkerManager();
