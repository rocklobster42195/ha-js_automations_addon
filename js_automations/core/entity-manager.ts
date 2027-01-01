/**
 * JS AUTOMATIONS - Entity Manager
 * Orchestrates Home Assistant entities via MQTT Discovery and provides IntelliSense definitions.
 */

import * as path from 'path';
import * as fs from 'fs';
import ScriptHeaderParser from './script-header-parser';
import ScriptWatcher from './script-watcher';
import ScriptCommandRouter from './script-command-router';
import TypeDefinitionGenerator from './type-definition-generator';
import {
  HEALTH_ENTITIES,
  UPDATE_ENTITY,
  discoveryOf,
  fetchAddonUpdate,
  healthStates,
  updateState,
  type HealthEntity,
} from './health-entities';
import type HAConnector from './ha-connection';
// worker-manager.ts exports a singleton instance (export = new WorkerManager()), not
// the class itself, so the type has to be derived from the module's export value.
type WorkerManagerInstance = typeof import('./worker-manager');
import type StateManager from './state-manager';
import type DependencyManager from './dependency-manager';
import type MqttManager from './mqtt-manager';
import type CompilerManager from './compiler-manager';
import type BlocklyCompiler from './blockly-compiler';

/** Same slug the device identifier / unique_id of a script uses (jsa_script_<slug>, jsa_<slug>_<object>). */
const toScriptSlug = (name: string): string =>
  name
    .toLowerCase()
    .replace(/\s+/g, '_')
    .replace(/[^a-z0-9_]/g, '');

/**
 * Whether a discovery payload asks Home Assistant for a particular entity id. Only then may a different id in Home
 * Assistant be treated as wrong: @expose switches and buttons ask for none, Home Assistant derives theirs from the
 * device name, and the key they are stored under here (switch.jsa_<slug>) is internal.
 */
const requestsEntityId = (payload: any): boolean => !!(payload?.default_entity_id || payload?.object_id);

interface SystemServiceLike {
  on(event: 'system_stats_updated', listener: (stats: any) => void): void;
  isSafeMode?: boolean;
}

/** How often the Supervisor is asked whether a newer add-on version exists. */
const UPDATE_CHECK_INTERVAL_MS = 60 * 60 * 1000;

class EntityManager {
  haConnection: HAConnector;
  workerManager: WorkerManagerInstance;
  stateManager: StateManager;
  depManager: DependencyManager;
  systemService: SystemServiceLike;
  mqttManager: MqttManager;
  compilerManager: CompilerManager;
  blocklyCompiler: BlocklyCompiler;
  warnedEntities: Set<string>;
  typings: TypeDefinitionGenerator;
  watcher: ScriptWatcher;
  /** topic -> last published health payload, so the 2 s stats tick only publishes what changed. */
  private _healthPublished = new Map<string, string>();
  private _updateCheckedAt = 0;

  /**
   * @param haConnection - The Home Assistant connection manager.
   * @param workerManager - The worker thread manager.
   * @param stateManager - The script state persistence manager.
   * @param depManager - The dependency manager for NPM packages.
   * @param systemService - The system monitoring service.
   * @param mqttManager - The MQTT communication manager.
   * @param compilerManager - The TypeScript compiler manager.
   * @param blocklyCompiler - The Blockly (.blocks) compiler.
   */
  constructor(
    haConnection: HAConnector,
    workerManager: WorkerManagerInstance,
    stateManager: StateManager,
    depManager: DependencyManager,
    systemService: SystemServiceLike,
    mqttManager: MqttManager,
    compilerManager: CompilerManager,
    blocklyCompiler: BlocklyCompiler
  ) {
    this.haConnection = haConnection;
    this.workerManager = workerManager;
    this.stateManager = stateManager;
    this.depManager = depManager;
    this.systemService = systemService;
    this.mqttManager = mqttManager;
    this.compilerManager = compilerManager;
    this.blocklyCompiler = blocklyCompiler;
    this.warnedEntities = new Set(); // Tracks entities that already triggered a device_class warning
    this.typings = new TypeDefinitionGenerator(haConnection as any, workerManager as any);

    new ScriptCommandRouter(workerManager as any, stateManager, haConnection as any, mqttManager as any);

    this.mqttManager.on('status_change', (status: any) => {
      if (status.connected) void this.onMqttConnected();
    });

    this.workerManager.on('script_start', (data: any) => this.handleScriptLifecycle(data, 'start'));
    this.workerManager.on('script_exit', (data: any) => this.handleScriptLifecycle(data, 'stop'));
    this.workerManager.on('create_entity', (data: any) => {
      this.handleDynamicEntity(data).catch((err: Error) => {
        this.workerManager.emit('log', {
          source: 'System',
          message: `[EntityManager] Registering ${data?.entityId} failed: ${err.message}`,
          level: 'error',
        });
      });
    });
    this.workerManager.on('update_entity_state', (data: any) => this.handleEntityStateUpdate(data));
    this.workerManager.on('request_device_cleanup', (name: string) => this.checkDeviceCleanup(name));
    this.workerManager.on('sweep_entity_removed', (entityId: string) => {
      this.stateManager.unregisterEntity(entityId);
      if (this.haConnection.isReady) {
        this.haConnection.removeEntity(entityId).catch((err: Error) => {
          this.workerManager.emit('log', {
            source: 'System',
            message: `[EntityManager] Could not remove swept entity ${entityId} from HA registry: ${err.message}`,
            level: 'warn',
          });
        });
      }
    });
    this.systemService.on('system_stats_updated', (stats: any) => this.updateSystemStates(stats));

    if (this.workerManager.storeManager) {
      this.workerManager.storeManager.on('changed', () => this.typings.schedule());
    }

    this.watcher = new ScriptWatcher(
      workerManager as any,
      stateManager,
      mqttManager,
      haConnection,
      compilerManager,
      blocklyCompiler,
      {
        resolveId: this.resolveId.bind(this),
        checkDeviceCleanup: this.checkDeviceCleanup.bind(this),
        warnIconConflict: this._warnIconConflict.bind(this),
        onTypingsNeeded: () => this.typings.schedule(),
      }
    );
    this.watcher.start();
  }

  /**
   * Runs the entity sync after every (re)connect of the MQTT broker: registry audit, orphan cleanup,
   * then the exposed + system entities. The steps run one after the other and never reject, because
   * nothing awaits this from the event handler.
   */
  async onMqttConnected(): Promise<void> {
    try {
      // Scripts usually start before the broker is up, so their 'online' publish from handleScriptLifecycle
      // was skipped (or an old retained 'offline' is still on the broker). Announce the running ones again.
      for (const file of this.workerManager.workers?.keys() ?? []) {
        const slug = toScriptSlug(path.basename(file, path.extname(file)));
        this.mqttManager.publish(`jsa/script/${slug}/status`, 'online', { retain: true });
      }
      await this.startupAudit();
      const activeScripts = this.workerManager.getScripts().map((p) => path.basename(p, path.extname(p)));
      // When HA and MQTT are ready this ends with createExposedEntities() (which creates the system entities
      // too). If it was skipped, create them here so the sync still happens.
      const ran = await this.cleanupOrphanedEntities(activeScripts);
      if (!ran) await this.createExposedEntities();
    } catch (err: any) {
      this.workerManager.emit('log', {
        source: 'System',
        message: `[EntityManager] Entity sync after MQTT connect failed: ${err.message}`,
        level: 'warn',
      });
    }
  }

  /**
   * Attempts to resolve a name to an ID using Home Assistant metadata.
   */
  resolveId(input: string | undefined, list: any[], idField: string): string | undefined {
    if (!input || typeof input !== 'string') return undefined;
    const cleanInput = input.trim();
    if (!cleanInput || !list || list.length === 0) return undefined;

    const lowerInput = cleanInput.toLowerCase();

    // 1. Direct ID Match
    const directMatch = list.find((item) => item[idField] === cleanInput);
    if (directMatch) return directMatch[idField];

    // 2. Name Match (Case-Insensitive)
    const nameMatch = list.find((item) => item.name && item.name.toLowerCase() === lowerInput);
    return nameMatch ? nameMatch[idField] : undefined;
  }

  /**
   * Updates the HA state of a script's control entity (switch/button)
   * based on its running status, and publishes per-script availability so
   * ha.register() entities go unavailable when their script stops.
   */
  async handleScriptLifecycle(
    { filename, meta }: { filename: string; meta: any },
    action: 'start' | 'stop'
  ): Promise<void> {
    const ext = path.extname(filename);
    const scriptNameRaw = path.basename(filename, ext);
    const slug = scriptNameRaw
      .toLowerCase()
      .replace(/\s+/g, '_')
      .replace(/[^a-z0-9_]/g, '');
    const isRunning = action === 'start';

    // Per-script availability: drives ha.register() entities to "unavailable" on stop.
    // The retained state value is preserved in the MQTT broker, so on restart HA
    // immediately shows the last known value until the script publishes a fresh one.
    if (this.mqttManager.isConnected) {
      this.mqttManager.publish(`jsa/script/${slug}/status`, isRunning ? 'online' : 'offline', { retain: true });
    }

    // @expose control entity handling (switch/button)
    if (!meta?.expose || !this.mqttManager.isConnected) return;

    const domain = meta.expose === 'button' ? 'button' : 'switch';
    const scriptFile = path.basename(filename);
    const entityId = `${domain}.jsa_${slug}`;

    this.stateManager.set(entityId, isRunning ? 'on' : 'off');

    // Determine dynamic icon based on current running state
    let entityIcon = meta.icon;
    if (domain === 'button') entityIcon = 'mdi:play';
    else if (domain === 'switch') entityIcon = isRunning ? 'mdi:stop' : 'mdi:play';

    // Publish state and updated icon to MQTT. The icon is passed as an attribute
    // to support the icon_template defined in discovery.
    const scriptEntities = this.workerManager.scriptEntityMap.get(scriptFile);
    if (scriptEntities && scriptEntities.has(entityId)) {
      const config = this.workerManager.nativeEntities.get(entityId);
      this.mqttManager.publishEntityState(config, isRunning ? 'ON' : 'OFF', { icon: entityIcon });
    }
  }

  /**
   * Handles dynamic entity registration from ha.register() in scripts.
   * Generates MQTT discovery payloads for these entities.
   * @param data - The registration data containing filename, entityId, and config.
   */
  async handleDynamicEntity({
    filename,
    entityId,
    config,
  }: {
    filename: string;
    entityId: string;
    config: any;
  }): Promise<void> {
    this.workerManager.emit('log', {
      source: 'System',
      message: `[EntityManager] Registering dynamic entity: ${entityId}`,
      level: 'debug',
    });

    if (!this.mqttManager.isConnected) return;

    const ext = path.extname(filename);
    const scriptNameRaw = path.basename(filename, ext);
    const scriptPath = path.join(this.workerManager.scriptsDir, filename);
    const meta: any = fs.existsSync(scriptPath) ? ScriptHeaderParser.parse(scriptPath) : { name: scriptNameRaw };

    // Prettify the script/device name for the HA UI.
    const displayName =
      meta.name && meta.name !== filename
        ? meta.name
        : scriptNameRaw.replace(/[_-]/g, ' ').replace(/\b\w/g, (l: string) => l.toUpperCase());

    const scriptSlug = toScriptSlug(scriptNameRaw);

    // Extract domain and the object part (everything after the first dot)
    const domain = entityId.split('.')[0];
    const objectId = entityId.includes('.') ? entityId.split('.').slice(1).join('.') : entityId;

    // Generate a readable default name from the ID
    const defaultFriendlyName = objectId.replace(/[._-]/g, ' ').replace(/\b\w/g, (l: string) => l.toUpperCase());

    // Unique ID: jsa_<scriptSlug>_<objectId> — globally unique in HA's entity registry.
    const uniqueId = `jsa_${scriptSlug}_${objectId}`;

    // Use objectId (not uniqueId) as the discovery topic component.
    // HA derives the entity_id from the topic component, so this ensures
    // the resulting entity_id is exactly what the user specified (e.g. sensor.mqtt_test_4).
    const discoveryTopic = `homeassistant/${domain}/${objectId}/config`;

    // Don't force a fallback icon when device_class is set — HA provides its own class icon.
    const fallbackIcon = config.icon || (config.device_class ? undefined : 'mdi:eye');
    const payload: any = {
      name: config.name || config.friendly_name || defaultFriendlyName,
      // default_entity_id: HA 2025.10+ replacement for the deprecated object_id field.
      // Takes the full entity_id (domain.object_id). object_id is kept for HA < 2025.10.
      default_entity_id: entityId,
      object_id: objectId,
      unique_id: uniqueId,
      state_topic: `jsa/${domain}/${objectId}/data`,
      value_template: '{{ value_json.state }}',
      json_attributes_topic: `jsa/${domain}/${objectId}/data`,
      json_attributes_template: '{{ value_json.attributes | tojson }}',
      icon: fallbackIcon,
      force_update: true,
      // Two-level availability: global addon status + per-script status.
      // When the script stops, jsa/script/<slug>/status → "offline" → entity unavailable.
      // The retained state value is kept in the broker so restart restores the last value.
      // `stale_ok` opts out of the per-script topic, so the entity stays available
      // (showing its last value) even while its script is stopped.
      availability: config.stale_ok
        ? [{ topic: 'jsa/status' }]
        : [{ topic: 'jsa/status' }, { topic: `jsa/script/${scriptSlug}/status` }],
      availability_mode: 'all',
      unit_of_measurement: config.unit_of_measurement,
      device_class: config.device_class,
      state_class: config.state_class,
      entity_category: config.entity_category,
      options: config.options,
      min: config.min,
      max: config.max,
      step: config.step,
      mode: config.mode,
      suggested_display_precision: config.suggested_display_precision,
      enabled_by_default: config.enabled_by_default,
      expire_after: config.expire_after,
    };

    // Attach the entity to the script's device only if the user opts in via `device: true`
    // in ha.register(). By default, entities are standalone so that HA uses `default_entity_id`
    // directly for entity_id generation — without device context, HA reliably sets
    // entity_id = default_entity_id (exactly what the user specified).
    // With a device block present, HA tends to generate entity_id from
    // {device_name_slug}_{entity_name_slug}, ignoring default_entity_id.
    if (config.device === true || (typeof config.device === 'object' && config.device !== null)) {
      const deviceConfig = typeof config.device === 'object' ? config.device : {};
      payload.device = {
        identifiers: deviceConfig.identifiers || [`jsa_script_${scriptSlug}`],
        name: deviceConfig.name || displayName,
        manufacturer: deviceConfig.manufacturer || 'JS Automations',
        model: deviceConfig.model || 'Script',
      };
      if (deviceConfig.sw_version) payload.device.sw_version = deviceConfig.sw_version;
      if (deviceConfig.hw_version) payload.device.hw_version = deviceConfig.hw_version;
      if (deviceConfig.configuration_url) payload.device.configuration_url = deviceConfig.configuration_url;
    }

    // Add command topic for interactive entities
    if (['switch', 'button', 'number', 'select', 'text'].includes(domain)) {
      payload.command_topic = `jsa/${domain}/${objectId}/set`;
    }

    // Discovery passthrough: spread any unrecognised config keys directly into the
    // MQTT Discovery payload. This allows ha.register() to define complex domain-specific
    // fields (e.g. brightness_command_topic for lights, temperature_command_topic for
    // climate) without requiring changes to this file.
    const CONSUMED_KEYS = new Set([
      'name',
      'friendly_name',
      'icon',
      'unit_of_measurement',
      'unit',
      'device_class',
      'state_class',
      'entity_category',
      'options',
      'min',
      'max',
      'step',
      'mode',
      'suggested_display_precision',
      'enabled_by_default',
      'expire_after',
      'stale_ok',
      'initial_state',
      'attributes',
      'area_id',
      'area',
      'suggested_area',
      'labels',
      'device',
      'action',
    ]);
    for (const [key, value] of Object.entries(config)) {
      if (!CONSUMED_KEYS.has(key) && !(key in payload)) {
        payload[key] = value;
      }
    }

    // For device entities: set suggested_area as a discovery-time hint.
    // Standalone entities get their area set post-registration via WebSocket API.
    if (payload.device && (config.area || config.suggested_area)) {
      try {
        const { areas } = await this.haConnection.getHAMetadata();
        const areaName = config.area || config.suggested_area;
        const areaId = this.resolveId(areaName, areas as any[], 'area_id');
        if (areaId) payload.device.suggested_area = areaName;
      } catch (err: any) {
        // Only a hint: the post-registration step applies the area again once HA answers.
        this.workerManager.emit('log', {
          source: 'System',
          message: `[EntityManager] Could not resolve area for ${entityId}: ${err.message}`,
          level: 'warn',
        });
      }
    }

    // Check for potential icon conflicts with device_class
    const hasIcon = config.icon || (config.attributes && config.attributes.icon);
    if (config.device_class && hasIcon) {
      this._warnIconConflict(entityId, config.device_class);
    }

    // Before publishing: remove any stale HA entity that would prevent HA from creating
    // the correct entity_id. Two cases:
    // 1. Same unique_id, wrong entity_id (code version change, topic format change)
    // 2. Name-slug entity_id — HA creates this when object_id is missing in old payload.
    //    HA won't rename an existing entity even if object_id is added later.
    //
    // Critical: when a stale entity is found, we MUST also clear our own discovery topic
    // BEFORE republishing. HA's MQTT integration keeps an internal topic→entity mapping;
    // removing only the registry entry is not enough — HA will still update the old entity
    // when it sees a new config on the same topic. Publishing empty first forces HA to
    // dissolve the mapping, so the follow-up config creates a fresh entity correctly.
    let needsTopicClear = false;
    let alreadyCorrect = false; // entity already in HA registry at the correct entity_id
    let registryKnown = false; // false = HA gave no answer, which says nothing about the entity
    if (this.haConnection.isReady) {
      try {
        const entityReg = await this._readRegistryForRegistration();
        registryKnown = true;

        const removeStale = async (stale: any): Promise<void> => {
          this.workerManager.emit('log', {
            source: 'System',
            message: `[EntityManager] Removing stale entity ${stale.entity_id} (should be ${entityId})`,
            level: 'debug',
          });
          await this.haConnection.removeEntity(stale.entity_id);
          const staleObjId = stale.entity_id.split('.').slice(1).join('.');
          this.mqttManager.publish(`homeassistant/${domain}/${staleObjId}/config`, '', { retain: true });
          if (stale.unique_id && stale.unique_id !== staleObjId) {
            this.mqttManager.publish(`homeassistant/${domain}/${stale.unique_id}/config`, '', { retain: true });
          }
          needsTopicClear = true;
        };

        // Case 1: same unique_id, wrong entity_id
        const staleById = entityReg.find((e) => e.unique_id === uniqueId && e.entity_id !== entityId);
        if (staleById) {
          this._noteEntityIdReset(staleById.entity_id, entityId);
          await removeStale(staleById);
        }

        // Check if entity is already correctly placed (same unique_id, correct entity_id).
        // If so, skip the topic clear — clearing causes HA MQTT to drop the entity from
        // its internal mapping, then the republish races against the registry entry still
        // being present, which causes HA to create a _2 suffix entity instead.
        alreadyCorrect = !staleById && !!entityReg.find((e) => e.unique_id === uniqueId && e.entity_id === entityId);
        if (alreadyCorrect) {
          this.workerManager.emit('log', {
            source: 'System',
            message: `[EntityManager] "${entityId}" already correct in HA registry — skipping topic clear.`,
            level: 'debug',
          });
        }

        // Case 2: HA derived entity_id from name slug (no object_id in old payload).
        // HA slugifies: lowercase, non-[a-z0-9] → '_', collapse multiple underscores.
        const nameSlug = (payload.name || '')
          .toLowerCase()
          .replace(/[^a-z0-9]/g, '_')
          .replace(/_+/g, '_')
          .replace(/^_|_$/g, '');
        const nameEntityId = `${domain}.${nameSlug}`;
        if (nameEntityId !== entityId) {
          // Only this script's own leftovers: another script's entity (or a live one of ours) can legitimately
          // sit at the same name-slug entity_id and must never be removed here.
          const staleByName = entityReg.find(
            (e) =>
              e.entity_id === nameEntityId &&
              e.unique_id?.startsWith(`jsa_${scriptSlug}_`) &&
              e !== staleById &&
              !this.workerManager.nativeEntities.has(nameEntityId)
          );
          if (staleByName) await removeStale(staleByName);
        }

        // Case 3: desired entity_id is blocked by a foreign (non-JSA) entity — a relic
        // from a previous integration (e.g. old Tedee integration, renamed script, etc.).
        // HA would silently append '_2', '_3'… to avoid the collision. We remove the
        // blocker so our entity_id lands correctly.
        const blocker = entityReg.find(
          (e) =>
            e.entity_id === entityId && e.unique_id !== uniqueId && !e.unique_id?.startsWith('jsa_') && e !== staleById
        );
        if (blocker) {
          this.workerManager.emit('log', {
            source: 'System',
            message: `[EntityManager] entity_id ${entityId} blocked by foreign relic ${blocker.unique_id} — removing blocker.`,
            level: 'warn',
          });
          await removeStale(blocker);
          alreadyCorrect = false; // blocker removed, not settled yet
        }

        // Case 4: Orphaned state — entity_id exists in HA's state machine but has no
        // entity registry entry. HA's entity_id generation checks the state machine for
        // conflicts, so this orphan silently causes our MQTT entity to land as _2.
        // The rename API also rejects with "already registered" for the same reason.
        // Delete the orphaned state first so HA assigns the correct entity_id.
        if (!alreadyCorrect && this.haConnection.states[entityId] && !entityReg.find((e) => e.entity_id === entityId)) {
          this.workerManager.emit('log', {
            source: 'System',
            message: `[EntityManager] Orphaned state at "${entityId}" — deleting to unblock entity_id assignment.`,
            level: 'debug',
          });
          await this.haConnection.deleteState(entityId);
          needsTopicClear = true;
        }
      } catch (err: any) {
        this.workerManager.emit('log', {
          source: 'System',
          message: `[EntityManager] Could not check HA registry for stale entity (${entityId}): ${err.message}`,
          level: 'warn',
        });
      }
    }

    // Clear our discovery topic before publishing the real config when:
    // (a) a stale entity was found and removed (needsTopicClear), OR
    // (b) the entity is brand-new (not yet tracked in nativeEntities).
    //
    // Case (b) handles old retained broker messages: if a previous addon version
    // published this topic WITHOUT object_id, HA already processed that retained
    // message at startup and created the wrong entity_id (name-slug based). Our
    // new payload would arrive too late and just update the wrong entity.
    // Publishing empty first forces HA's MQTT integration to dissolve its
    // internal topic→entity mapping, so the follow-up config creates a fresh
    // entity with the correct object_id.
    //
    // Skip the topic clear if the entity is already correctly placed in HA's registry.
    // Clearing when already correct causes a race: MQTT drop + registry-still-present
    // → republish creates _2 instead of updating the existing entity in-place.
    //
    // Without an answer from HA nothing is cleared: the entity is most likely fine, and the
    // ACK poll below repairs a wrong entity_id once HA answers.
    const isNewEntity = !this.workerManager.nativeEntities.has(entityId);
    if ((needsTopicClear || (isNewEntity && registryKnown)) && !alreadyCorrect) {
      this.mqttManager.publish(discoveryTopic, '', { retain: true });
    }

    this.mqttManager.publish(discoveryTopic, payload, { retain: true });

    // For already-correct entities, skip the initial-state publish: the MQTT broker
    // already holds the retained state, so publishing 'unknown' here would overwrite
    // the live entity state before ha.update() can set the real value. The same goes for
    // an entity we know from before when HA did not answer (busy while booting).
    //
    // The registry audit above awaits several HA round-trips, so a script that calls
    // ha.update() for this same entity right after ha.register() (a common pattern —
    // register with placeholder attributes, then immediately publish the real ones)
    // can have its update land on the wire WHILE this function is still awaiting.
    // If that happened, lastPublishedEntityState already holds the newer state by the
    // time we get here — publishing our own stale placeholder now would clobber it.
    const raceWinner = this.workerManager.lastPublishedEntityState.get(entityId);
    const initialState = config.initial_state !== undefined ? config.initial_state : 'unknown';
    const mayHoldState = alreadyCorrect || (!registryKnown && (!isNewEntity || !!this.haConnection.states?.[entityId]));
    if (raceWinner) {
      this.mqttManager.publishEntityState(payload, raceWinner.state, raceWinner.attributes);
    } else if (!mayHoldState || config.initial_state !== undefined) {
      const initialAttributes = { icon: fallbackIcon, ...config.attributes };
      this.workerManager.lastPublishedEntityState.set(entityId, {
        state: initialState,
        attributes: initialAttributes,
      });
      this.mqttManager.publishEntityState(payload, initialState, initialAttributes);
    }

    // Register in managers to track ownership and state
    this.workerManager.registerEntity(filename, entityId, payload);
    // Ensure full path is used for state tracking consistency
    this.stateManager.registerEntity(entityId, scriptPath);

    // Post-registration ACK: actively poll the HA registry until the entity appears,
    // then apply area/labels and detect/fix _2 collisions deterministically.
    if (!this.haConnection.isReady) return;

    // Stagger to avoid thundering herd when many entities register simultaneously.
    const stagger = Math.floor(Math.random() * 500);
    // 40 attempts @ 500ms = ~20s. A cold boot with many scripts registering
    // entities simultaneously can leave HA's MQTT/registry pipeline backed up
    // well past the previous 10s budget, silently skipping area/label assignment
    // for every entity still unconfirmed at that point.
    const MAX_ATTEMPTS = 40;
    const POLL_INTERVAL = 500;

    const applyPostRegistration = async (haEntry: any): Promise<void> => {
      const registryUpdates: Record<string, unknown> = {};
      if (config.area_id) {
        registryUpdates.area_id = config.area_id;
      } else if (config.area || config.suggested_area) {
        const { areas } = await this.haConnection.getHAMetadata();
        const areaName = config.area || config.suggested_area;
        const resolved = this.resolveId(areaName, areas as any[], 'area_id');
        if (resolved) registryUpdates.area_id = resolved;
      }
      if (Array.isArray(config.labels) && config.labels.length > 0) {
        const { labels: allLabels } = await this.haConnection.getHAMetadata();
        const resolvedLabels = config.labels
          .map((l: string) => {
            const found = (allLabels as any[]).find(
              (al) => al.label_id === l || al.name?.toLowerCase() === l.toLowerCase()
            );
            return found ? found.label_id : null;
          })
          .filter(Boolean);
        if (resolvedLabels.length > 0) registryUpdates.labels = resolvedLabels;
      }
      if (Object.keys(registryUpdates).length > 0) {
        await this.haConnection.updateEntityRegistry(haEntry.entity_id, registryUpdates);
      }
    };

    const poll = async (attempt: number): Promise<void> => {
      if (attempt > MAX_ATTEMPTS) {
        this.workerManager.emit('log', {
          source: 'System',
          message: `[EntityManager] ACK timeout: "${entityId}" did not appear in HA registry after ${MAX_ATTEMPTS} attempts.`,
          level: 'warn',
        });
        return;
      }
      try {
        let entityReg: any[];
        try {
          entityReg = (await this.haConnection.getEntityRegistry()) as any[];
        } catch {
          // No answer (HA busy or reconnecting) — retry.
          setTimeout(() => poll(attempt + 1), POLL_INTERVAL);
          return;
        }

        // Find ALL entries for our unique_id — there can be more than one if a stale _2
        // and a correct entity coexist with the same unique_id (e.g. after a partial
        // recovery from a previous run). Prefer the one at the correct entity_id.
        const haEntries = entityReg.filter((e) => e.unique_id === uniqueId);
        if (haEntries.length === 0) {
          // Not yet in registry — retry.
          setTimeout(() => poll(attempt + 1), POLL_INTERVAL);
          return;
        }
        const haEntry = haEntries.find((e) => e.entity_id === entityId) || haEntries[0];

        if (haEntry.entity_id === entityId) {
          // Entity is at the correct ID. Clean up any orphan duplicates (e.g. a stale _2
          // with the same unique_id that HA kept around from a previous recovery attempt).
          for (const orphan of haEntries.filter((e) => e.entity_id !== entityId)) {
            this.workerManager.emit('log', {
              source: 'System',
              message: `[EntityManager] ACK: removing orphan duplicate "${orphan.entity_id}" for "${entityId}".`,
              level: 'debug',
            });
            await this.haConnection.removeEntity(orphan.entity_id);
          }
          this.workerManager.clearEntityIdAlias(entityId);
          await applyPostRegistration(haEntry);
          return;
        }

        // Wrong entity_id: check if the correct ID is blocked by a foreign relic.
        const blocker = entityReg.find((e) => e.entity_id === entityId && e.unique_id !== uniqueId);
        if (blocker) {
          this.workerManager.emit('log', {
            source: 'System',
            message: `[EntityManager] ACK: "${entityId}" blocked by relic ${blocker.entity_id} (${blocker.unique_id}) — removing and republishing.`,
            level: 'warn',
          });
          await this.haConnection.removeEntity(blocker.entity_id);
          // Clear retained discovery for the blocker's topic too.
          const blockerDomain = blocker.entity_id.split('.')[0];
          if (blocker.unique_id)
            this.mqttManager.publish(`homeassistant/${blockerDomain}/${blocker.unique_id}/config`, '', {
              retain: true,
            });
          // Clear our topic and republish to force HA to re-evaluate.
          this.mqttManager.publish(discoveryTopic, '', { retain: true });
          await new Promise((r) => setTimeout(r, 300));
          this.mqttManager.publish(discoveryTopic, payload, { retain: true });
          // Restart poll to confirm the new entity_id.
          setTimeout(() => poll(attempt + 1), POLL_INTERVAL);
        } else {
          // No active blocker. Two sub-cases:
          // (a) Numeric collision (_2, _3…): the correct entity_id is free but HA
          //     already committed our entity under the wrong ID (race with a blocker
          //     that was since removed). Use HA's registry rename API to move it
          //     directly — avoids the remove+republish cycle that can loop.
          // (b) Genuine device-prefix: HA built the entity_id from the device name.
          //     Register an alias so ha.on()/ha.getState() work with the user's ID.
          const isNumericCollision = haEntry.entity_id.replace(/_\d+$/, '') === entityId;
          if (isNumericCollision) {
            const occupant = entityReg.find((e) => e.entity_id === entityId);
            const haState = this.haConnection.states[entityId];
            // If there's an orphaned state at the target (state machine has it, registry
            // doesn't), delete it first — otherwise HA rejects the rename with
            // "Entity with this ID is already registered" even though the registry is clear.
            if (!occupant && haState) {
              this.workerManager.emit('log', {
                source: 'System',
                message: `[EntityManager] ACK: orphaned state at "${entityId}" blocks rename — deleting state.`,
                level: 'debug',
              });
              await this.haConnection.deleteState(entityId);
              await new Promise((r) => setTimeout(r, 100));
            }
            const renameResult: any = await this.haConnection.updateEntityRegistry(haEntry.entity_id, {
              new_entity_id: entityId,
            });
            if (renameResult.success) {
              this.workerManager.clearEntityIdAlias(entityId);
              await applyPostRegistration({ ...haEntry, entity_id: entityId });
            } else {
              this.workerManager.emit('log', {
                source: 'System',
                message: `[EntityManager] ACK: rename of "${haEntry.entity_id}" → "${entityId}" failed (HA error: ${renameResult.error}) — retrying next poll.`,
                level: 'warn',
              });
              setTimeout(() => poll(attempt + 1), POLL_INTERVAL);
            }
          } else if (payload.device) {
            // Genuine device-prefix assignment — alias it.
            this.workerManager.setEntityIdAlias(haEntry.entity_id, entityId);
            await applyPostRegistration(haEntry);
          } else {
            // Non-device, non-numeric: unexpected state — log and move on.
            this.workerManager.emit('log', {
              source: 'System',
              message: `[EntityManager] ACK: "${haEntry.entity_id}" has unexpected entity_id (expected "${entityId}") with no blocker — skipping.`,
              level: 'warn',
            });
          }
        }
      } catch (err: any) {
        this.workerManager.emit('log', {
          source: 'System',
          message: `[EntityManager] ACK poll error for "${entityId}": ${err.message}`,
          level: 'warn',
        });
      }
    };

    setTimeout(() => poll(0), 500 + stagger);
  }

  /**
   * Entity registry for a registration, with one retry because HA can be too busy to answer while it boots.
   * Both attempts together stay below the ~15s that handleEntityStateUpdate() waits for a new entity.
   */
  private async _readRegistryForRegistration(): Promise<any[]> {
    try {
      return (await this.haConnection.getEntityRegistry()) as any[];
    } catch {
      await new Promise((r) => setTimeout(r, 1000));
      return (await this.haConnection.getEntityRegistry()) as any[];
    }
  }

  /**
   * Publishes state updates for dynamic entities via MQTT.
   */
  async handleEntityStateUpdate({
    entityId,
    state,
    attributes,
  }: {
    entityId: string;
    state: unknown;
    attributes: any;
  }): Promise<void> {
    this.workerManager.emit('log', {
      source: 'System',
      message: `[EntityManager] State update for ${entityId}: ${state}. Attributes: ${JSON.stringify(attributes)}`,
      level: 'debug',
    });

    if (!this.mqttManager.isConnected) return;

    // ha.register() can still be mid-flight (its own async registry-audit chain in
    // handleDynamicEntity()) when this fires, e.g. a script that calls ha.register()
    // immediately followed by ha.update() for a brand-new entity, or right after an
    // addon restart before nativeEntities has been fully repopulated. Wait briefly
    // instead of silently dropping the update.
    let config: any = this.workerManager.nativeEntities.get(entityId);
    if (!config) {
      const RETRY_INTERVAL_MS = 250;
      const MAX_ATTEMPTS = 60; // ~15s
      for (let attempt = 0; attempt < MAX_ATTEMPTS && !config; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, RETRY_INTERVAL_MS));
        config = this.workerManager.nativeEntities.get(entityId);
      }
      if (!config) {
        this.workerManager.emit('log', {
          source: 'System',
          message: `[EntityManager] ha.update() for "${entityId}" timed out waiting for its ha.register() to complete (${MAX_ATTEMPTS * RETRY_INTERVAL_MS}ms) — update dropped.`,
          level: 'warn',
        });
        return;
      }
    }

    if (config.device_class && attributes && (attributes.icon || attributes.entity_icon)) {
      this._warnIconConflict(entityId, config.device_class);
    }

    // If a new icon is provided, re-publish the discovery payload with the updated icon.
    // icon_template is deprecated in HA 2024+, so we update the static icon field directly.
    const newIcon = attributes?.icon || attributes?.entity_icon;
    if (newIcon && newIcon !== config.icon) {
      config.icon = newIcon;

      const domain = entityId.split('.')[0];
      const topicId = config.object_id || config.unique_id;
      const discoveryTopic = `homeassistant/${domain}/${topicId}/config`;
      this.mqttManager.publish(discoveryTopic, config, { retain: true });

      // Persist the updated icon to disk so republishNativeEntities uses the
      // correct icon after a restart instead of the original ha.register() value.
      this.workerManager.saveRegistry();

      this.workerManager.emit('log', {
        source: 'System',
        message: `[EntityManager] Re-publishing discovery for ${entityId} with new icon: ${newIcon}`,
        level: 'debug',
      });
    }

    const enrichedAttributes = {
      ...(config.icon ? { icon: config.icon } : {}),
      ...attributes,
    };

    // Recorded before HA has acknowledged anything — see the field comment on
    // lastPublishedEntityState in worker-manager.ts for why republishNativeEntities() needs
    // this instead of haConnector.states.
    this.workerManager.lastPublishedEntityState.set(entityId, { state, attributes: enrichedAttributes });
    this.mqttManager.publishEntityState(config, state, enrichedAttributes);
  }

  /**
   * The script decides the entity id (ha.on() and ha.states use it), so a different id in Home Assistant is set
   * back. Said out loud, because otherwise a manual rename seems to undo itself for no reason. Name, icon and
   * area chosen in Home Assistant are kept (checked live).
   */
  private _noteEntityIdReset(found: string, wanted: string): void {
    this.workerManager.emit('log', {
      source: 'System',
      message: `[EntityManager] Entity id was ${found} in Home Assistant, set back to ${wanted}. To use another id, change it in the script.`,
      level: 'info',
    });
  }

  /**
   * Notes (once per entity, at info level) that Home Assistant may ignore the icon because of the device_class.
   * Not a warning: nothing is wrong, and a script with many such entities would otherwise fill the log on every start.
   * @param entityId - The entity ID.
   * @param deviceClass - The device class of the entity.
   */
  private _warnIconConflict(entityId: string, deviceClass: string): void {
    if (!this.warnedEntities.has(entityId)) {
      this.warnedEntities.add(entityId);
      this.workerManager.emit('log', {
        source: 'System',
        message: `Entity '${entityId}' uses device_class '${deviceClass}'. Home Assistant often ignores custom icons for these classes in favor of class-specific defaults.`,
        level: 'info',
      });
    }
  }

  /**
   * Robust extraction helper for numeric values from various data structures.
   */
  private _getNumericValue(raw: unknown, keys: string[]): number | undefined {
    if (raw === undefined || raw === null) return undefined;
    if (typeof raw === 'object') {
      const obj = raw as Record<string, unknown>;
      for (const key of keys) {
        if (obj[key] !== undefined && obj[key] !== null) return parseFloat(obj[key] as string);
      }
      return undefined;
    }
    return parseFloat(raw as string);
  }

  /**
   * Updates the actual state of the system entities in Home Assistant.
   * Called whenever the SystemService provides new statistics.
   */
  async updateSystemStates(stats: any): Promise<void> {
    if (!this.mqttManager.isConnected) return;

    // Defensive extraction for CPU
    const cpuValue = this._getNumericValue(stats.cpu, ['usage', 'percent', 'percentage']);

    // Defensive extraction for RAM
    // Check multiple common property names for memory stats.
    // statusbar.js uses 'app_ram' (Node RSS) and 'app_heap' (V8 Memory).
    let ramRaw = stats.ram;
    if (ramRaw === undefined) ramRaw = stats.memory;
    if (ramRaw === undefined) ramRaw = stats.mem;
    if (ramRaw === undefined) ramRaw = stats.app_ram;
    if (ramRaw === undefined) ramRaw = stats.app_heap;

    const ramValue = this._getNumericValue(ramRaw, [
      'used',
      'usage',
      'mem_usage',
      'percentage',
      'percent',
      'value',
      'rss',
      'heapUsed',
      'app_ram',
    ]);

    const updates = [
      { slug: 'system_cpu_usage', state: cpuValue },
      { slug: 'system_mem_usage', state: ramValue },
    ];

    for (const update of updates) {
      if (update.state === undefined || update.state === null || isNaN(update.state)) continue;
      this.mqttManager.publish(`jsa/sensor/${update.slug}/state`, update.state.toString(), { retain: true });
    }

    this._publishHealth();
    if (Date.now() - this._updateCheckedAt > UPDATE_CHECK_INTERVAL_MS) await this._publishAddonUpdate();
  }

  /** Publishes the health states that differ from what was published last. */
  private _publishHealth(): void {
    const failed = [...this.workerManager.lastExitState.entries()]
      .filter(([, state]) => state === 'error')
      .map(([filename]) => filename);
    const messages = healthStates({
      running: [...this.workerManager.workers.keys()],
      failed,
      safeMode: !!this.systemService.isSafeMode,
      haConnected: !!this.haConnection.isReady,
    });
    for (const { topic, payload } of messages) {
      if (this._healthPublished.get(topic) === payload) continue;
      this._healthPublished.set(topic, payload);
      this.mqttManager.publish(topic, payload, { retain: true });
    }
  }

  /** Announces the read-only update entity, only when the Supervisor can name the versions. */
  private async _publishAddonUpdate(): Promise<void> {
    this._updateCheckedAt = Date.now();
    const update = await fetchAddonUpdate();
    if (!update) return;
    this._announceHealthEntity(UPDATE_ENTITY);
    const { topic, payload } = updateState(update);
    this.mqttManager.publish(topic, payload, { retain: true });
  }

  private _announceHealthEntity(entity: HealthEntity): void {
    const discovery = discoveryOf(entity, this._systemDevice());
    this.mqttManager.publish(discovery.topic, discovery.payload, { retain: true });
    this.workerManager.registerEntity('system', discovery.entityId, discovery.payload);
  }

  private _systemDevice(): Record<string, unknown> {
    return {
      identifiers: ['jsa_system_device'],
      name: 'JS Automations',
      manufacturer: 'JS Automations',
      model: 'System',
    };
  }

  /**
   * Ensures that system-wide entities (CPU, RAM, add-on health) are registered
   * within the central "JS Automations" device.
   */
  async createSystemEntities(): Promise<void> {
    const device = this._systemDevice();

    const entities = [
      {
        slug: 'system_cpu_usage',
        name: 'System CPU Usage',
        icon: 'mdi:chip',
        unit: '%',
        state_class: 'measurement',
      },
      {
        slug: 'system_mem_usage',
        name: 'System RAM Usage',
        icon: 'mdi:memory',
        unit: 'MB',
        state_class: 'measurement',
      },
    ];

    for (const entity of entities) {
      const discoveryTopic = `homeassistant/sensor/jsa_${entity.slug}/config`;
      const payload = {
        name: entity.name,
        unique_id: `jsa_${entity.slug}`,
        state_topic: `jsa/sensor/${entity.slug}/state`,
        unit_of_measurement: entity.unit,
        icon: entity.icon,
        // Found via live testing while converting to TypeScript: this field was defined
        // per-entity but never actually included in the discovery payload. Including it
        // as originally labeled ("device_class: 'measurement'") turned out to be a
        // pre-existing data bug - 'measurement' isn't a valid sensor device_class, and HA
        // silently drops the entire discovery message for an invalid one. Renamed to
        // state_class, which is what "measurement" actually means (enables HA long-term
        // statistics for these sensors) - confirmed with the user before fixing.
        state_class: entity.state_class,
        device: device,
        availability_topic: 'jsa/status',
      };
      this.mqttManager.publish(discoveryTopic, payload, { retain: true });
      this.workerManager.registerEntity('system', `sensor.jsa_${entity.slug}`, payload);
    }

    for (const entity of HEALTH_ENTITIES) this._announceHealthEntity(entity);
    // A (re)connected broker may have lost the retained states: publish all of them again on the next tick.
    this._healthPublished.clear();
    await this._publishAddonUpdate();
  }

  async createExposedEntities(): Promise<void> {
    const scripts = this.workerManager.getScripts();

    // Load metadata for ID resolution (Areas)
    const { areas } = await this.haConnection.getHAMetadata();

    this.workerManager.emit('log', {
      source: 'System',
      message: `[EntityManager] Syncing exposed entities for ${scripts.length} scripts`,
      level: 'debug',
    });

    // Register system-wide monitoring entities via MQTT
    await this.createSystemEntities();
    this.typings.schedule();

    for (const scriptPath of scripts) {
      // Skip passive libraries located in the /libraries subfolder
      if (path.basename(path.dirname(scriptPath)) === 'libraries') continue;

      const meta: any = ScriptHeaderParser.parse(scriptPath);
      const ext = path.extname(scriptPath);
      const scriptNameRaw = path.basename(scriptPath, ext);
      const slug = scriptNameRaw
        .toLowerCase()
        .replace(/\s+/g, '_')
        .replace(/[^a-z0-9_]/g, '');

      // Prettify name if no custom name is set
      const displayName =
        meta.name && meta.name !== path.basename(scriptPath)
          ? meta.name
          : scriptNameRaw.replace(/[_-]/g, ' ').replace(/\b\w/g, (l: string) => l.toUpperCase());

      const protectedIds: string[] = [];

      const domain = meta.expose === 'button' ? 'button' : 'switch';
      const uniqueId = `jsa_${domain}_${slug}`;

      // If script has no @expose header, ensure any existing MQTT discovery is purged
      if (!meta.expose || !['switch', 'button'].includes(meta.expose)) {
        this.mqttManager.publish(`homeassistant/switch/jsa_switch_${slug}/config`, null, { retain: true });
        this.mqttManager.publish(`homeassistant/button/jsa_button_${slug}/config`, null, { retain: true });
        this.workerManager.setProtectedEntities(path.basename(scriptPath), []);
        continue;
      }

      const isRunning = this.workerManager.workers.has(path.basename(scriptPath));
      const entityId = `${domain}.jsa_${slug}`;

      let entityIcon = meta.icon;
      if (domain === 'button') entityIcon = 'mdi:play';
      else if (domain === 'switch') entityIcon = isRunning ? 'mdi:stop' : 'mdi:play';

      const initialState = domain === 'switch' && isRunning ? 'ON' : 'OFF';

      const areaId = this.resolveId(meta.area, areas as any[], 'area_id');
      if (meta.area && !areaId)
        this.workerManager.emit('log', {
          source: 'System',
          message: `⚠️ Could not resolve Area '${meta.area}' for ${scriptNameRaw}`,
          level: 'debug',
        });

      // Use uniqueId in discovery topic for stability and rename protection
      const discoveryTopic = `homeassistant/${domain}/${uniqueId}/config`;

      const payload: any = {
        name: null, // Entity inherits the device name directly (no doubling)
        unique_id: uniqueId,
        // Unified topic approach for script control entities
        state_topic: `jsa/${domain}/${slug}/data`,
        value_template: '{{ value_json.state }}',
        json_attributes_topic: `jsa/${domain}/${slug}/data`,
        json_attributes_template: '{{ value_json.attributes | tojson }}',
        // Dynamic icon template for exposed script entities.
        icon_template: `{{ value_json.icon if value_json.icon is defined else '${entityIcon || 'mdi:script-text'}' }}`,
        force_update: true,
        has_entity_name: true,
        availability_topic: 'jsa/status',
        device: {
          identifiers: [`jsa_script_${slug}`],
          name: displayName,
          manufacturer: 'JS Automations',
          model: 'Script',
        },
      };

      if (areaId) payload.device.suggested_area = meta.area;
      if (domain === 'switch' || domain === 'button') payload.command_topic = `jsa/${domain}/${slug}/set`;

      this.workerManager.emit('log', {
        source: 'System',
        message: `[EntityManager] Syncing exposed entity ${entityId}`,
        level: 'debug',
      });
      this.mqttManager.publish(discoveryTopic, payload, { retain: true });

      // Publish initial state and icon
      this.mqttManager.publishEntityState(payload, initialState, { icon: entityIcon });

      this.workerManager.registerEntity(path.basename(scriptPath), entityId, payload);
      protectedIds.push(entityId);
      this.stateManager.registerEntity(entityId, scriptPath);
      this.stateManager.set(entityId, initialState.toLowerCase());

      // Mark as protected from Mark-and-Sweep
      this.workerManager.setProtectedEntities(path.basename(scriptPath), protectedIds);
    }
  }

  /**
   * Proactively scans the HA entity registry on startup for JSA entities whose
   * entity_id in HA differs from what our local registry expects (e.g. stale _2 entries).
   * Removes those stale HA entries before scripts call ha.register(), so the ACK poll
   * can land entities on the correct ID without blocker conflicts.
   */
  async startupAudit(): Promise<void> {
    if (!this.haConnection.isReady) return;
    try {
      const entityReg: any[] = (await this.haConnection.getEntityRegistry()) as any[];

      this.workerManager.emit('log', {
        source: 'System',
        message: `[EntityManager] Startup audit: scanning ${entityReg.length} entity registrations.`,
        level: 'debug',
      });

      let removedCount = 0;

      const removeEntry = async (haEntry: any, reason: string): Promise<void> => {
        removedCount++;
        this.workerManager.emit('log', {
          source: 'System',
          message: `[EntityManager] Startup audit: ${reason} — removing "${haEntry.entity_id}".`,
          level: 'debug',
        });
        await this.haConnection.removeEntity(haEntry.entity_id);
        const domain = haEntry.entity_id.split('.')[0];
        const objId = haEntry.entity_id.split('.').slice(1).join('.');
        this.mqttManager.publish(`homeassistant/${domain}/${objId}/config`, '', { retain: true });
        if (haEntry.unique_id && haEntry.unique_id !== objId) {
          this.mqttManager.publish(`homeassistant/${domain}/${haEntry.unique_id}/config`, '', { retain: true });
        }
      };

      for (const [localEntityId, localPayload] of this.workerManager.nativeEntities.entries()) {
        if (!localPayload?.unique_id || !requestsEntityId(localPayload)) continue;

        // Pass 1: our entity landed under wrong entity_id in HA (e.g. _2 suffix).
        // The ACK poll will fix this at runtime, but removing it here before scripts
        // start gives HA a clean slate for the first ha.register() call.
        // The add-on's own system entities are left alone: the user may rename those.
        const ourEntry = localPayload.unique_id.includes('_system_')
          ? undefined
          : entityReg.find((e) => e.unique_id === localPayload.unique_id && e.entity_id !== localEntityId);
        if (ourEntry) {
          this._noteEntityIdReset(ourEntry.entity_id, localEntityId);
          await removeEntry(ourEntry, `our entity landed as "${ourEntry.entity_id}", expected "${localEntityId}"`);
        }

        // Pass 2: something else is occupying our desired entity_id with a different
        // unique_id (a blocker). This is the ROOT CAUSE of _2 collisions — HA will
        // create _2 whenever it sees our discovery payload while the blocker exists.
        // Remove it proactively so ha.register() can claim the correct entity_id.
        const blocker = entityReg.find((e) => e.entity_id === localEntityId && e.unique_id !== localPayload.unique_id);
        if (blocker)
          await removeEntry(
            blocker,
            `"${localEntityId}" is blocked by foreign entity (unique_id: ${blocker.unique_id})`
          );
      }

      this.workerManager.emit('log', {
        source: 'System',
        message:
          removedCount > 0
            ? `[EntityManager] Startup audit complete: removed ${removedCount} conflicting entity registration(s).`
            : `[EntityManager] Startup audit complete: no conflicts found.`,
        level: 'debug',
      });
    } catch (err: any) {
      this.workerManager.emit('log', {
        source: 'System',
        message: `[EntityManager] Startup audit failed: ${err.message}`,
        level: 'warn',
      });
    }
  }

  /**
   * Compares the Home Assistant entity registry with local scripts.
   * 1. Removes entities in HA that no longer have a corresponding script file.
   * 2. Ensures all @expose entities exist (Self-Healing).
   * @returns false when skipped because HA or MQTT is not connected or HA did not answer, true after a full run.
   */
  async cleanupOrphanedEntities(activeScriptNames: string[]): Promise<boolean> {
    // Ensure connection to both HA (for registry access) and MQTT (for purging retained messages).
    if (!this.haConnection.isReady || !this.mqttManager.isConnected) return false;

    this.workerManager.emit('log', {
      source: 'System',
      message: '[EntityManager] Running global entity cleanup and legacy relic removal...',
      level: 'debug',
    });

    let entityReg: any[];
    try {
      entityReg = (await this.haConnection.getEntityRegistry()) as any[];
    } catch (err: any) {
      this.workerManager.emit('log', {
        source: 'System',
        message: `[EntityManager] Entity cleanup skipped: ${err.message}`,
        level: 'warn',
      });
      return false;
    }
    const deviceReg: any[] = (await this.haConnection.getDeviceRegistry()) as any[];

    // CLEANUP RELIC: Specifically target stubborn legacy entities or prefixed ghost variations.
    // This part targets entities from the old custom integration (platform === 'js_automations').
    const stubbornEntities = entityReg.filter(
      (e) => e.platform === 'js_automations' || (e.platform === null && e.entity_id.startsWith('sensor.jsa_'))
    );

    for (const ghost of stubbornEntities) {
      this.workerManager.emit('log', {
        source: 'System',
        message: `[EntityManager] Purging legacy/ghost entity: ${ghost.entity_id}`,
        level: 'debug',
      });

      // 1. Remove from Home Assistant Registry via WebSocket API.
      await this.haConnection.removeEntity(ghost.entity_id);

      // 2. Remove from local memory to prevent the addon from re-publishing it.
      this.workerManager.nativeEntities.delete(ghost.entity_id);

      // 3. Scrub from script-to-entity mapping cache.
      for (const [, entities] of this.workerManager.scriptEntityMap.entries()) {
        if (entities.has(ghost.entity_id)) {
          entities.delete(ghost.entity_id);
        }
      }

      // 4. Attempt to purge potential MQTT discovery topics for this unique_id.
      const domain = ghost.entity_id.split('.')[0];
      if (ghost.unique_id) {
        this.mqttManager.publish(`homeassistant/${domain}/${ghost.unique_id}/config`, null, { retain: true });
      }
    }

    // Force a save of the cleaned local registry to disk.
    this.workerManager.saveRegistry();

    const deviceMap = new Map(deviceReg.map((d) => [d.id, d]));
    // Compared as slugs: the device identifier carries the slug, the active list the raw file basename.
    const lowerActiveScripts = activeScriptNames.map(toScriptSlug);
    const noActiveScripts = lowerActiveScripts.length === 0;

    // Filter for entities owned by our system (legacy platform or MQTT jsa_ prefix)
    const ourEntities = entityReg.filter(
      (e) => e.platform === 'js_automations' || (e.unique_id && e.unique_id.startsWith('jsa_'))
    );

    for (const entity of ourEntities) {
      // CLEANUP RELIC: Legacy entities from the old custom component must be removed
      // to allow MQTT Discovery to claim the IDs.
      const isRelic = entity.platform === 'js_automations';

      if (!entity.unique_id) {
        if (noActiveScripts) {
          this.workerManager.emit('log', {
            source: 'System',
            message: `[EntityManager] Found orphaned entity ${entity.entity_id} with no unique_id. Removing...`,
            level: 'debug',
          });
          // Note: Direct removal via WebSocket API is preferred here
          await this.haConnection.removeEntity(entity.entity_id);
        } else {
          this.workerManager.emit('log', {
            source: 'System',
            message: `[EntityManager] Skipping entity ${entity.entity_id} with no unique_id as scripts are still active.`,
            level: 'debug',
          });
        }
        continue; // Move to next entity
      }

      let scriptName: string | null = null;
      const device = entity.device_id ? deviceMap.get(entity.device_id) : null;

      // PROTECT SYSTEM ENTITIES: Explicitly skip any system related unique_ids
      if (entity.unique_id && entity.unique_id.includes('_system_')) {
        continue;
      }

      if (device && device.identifiers) {
        // Only look for script identifiers to determine ownership
        const mainIdentifier = device.identifiers.find((idPair: any) => {
          // Identifiers can be [domain, id] pairs or just strings depending on registry version/source
          const id = Array.isArray(idPair) ? idPair[1] : idPair;
          return id && (id.startsWith('jsa_script_') || id.startsWith('js_automations_script_'));
        });

        if (mainIdentifier) {
          const idStr = Array.isArray(mainIdentifier) ? mainIdentifier[1] : mainIdentifier;
          scriptName = idStr.startsWith('jsa_script_')
            ? idStr.substring('jsa_script_'.length)
            : idStr.substring('js_automations_script_'.length);
        }
      }

      if (!scriptName) {
        // Fallback: look up the owning script from our local registry.
        // This correctly handles both old and new unique_id formats without fragile string parsing.
        for (const [file, entityIds] of this.workerManager.scriptEntityMap.entries()) {
          if (file === 'system') continue;
          if (entityIds.has(entity.entity_id)) {
            scriptName = path.basename(file, path.extname(file)).toLowerCase();
            break;
          }
        }
      }

      if (!scriptName) {
        // Last resort: parse legacy unique_id formats
        // Old format (pre-fix): jsa_<domain>_<scriptSlug>_<objectId> — unreliable, skip
        // Legacy format: js_automations_<domain>_<scriptSlug>
        const parts = entity.unique_id.split('_');
        if (parts.length > 3 && parts[0] === 'js' && parts[1] === 'automations') {
          scriptName = parts.slice(3).join('_');
        } else if (parts.length > 2 && parts[0] === 'js' && parts[1] === 'automations') {
          scriptName = parts.slice(2).join('_');
          this.workerManager.emit('log', {
            source: 'System',
            message: `[EntityManager] Using legacy unique_id format fallback for ${entity.entity_id} -> ${scriptName}`,
            level: 'debug',
          });
        }
      }

      if (!scriptName) {
        this.workerManager.emit('log', {
          source: 'System',
          message: `[EntityManager] Could not determine script name for ${entity.entity_id}, skipping cleanup.`,
          level: 'debug',
        });
        continue;
      }

      // STALE ENTITY_ID CHECK: For non-relic entities belonging to active scripts,
      // detect the case where HA has the entity registered under the wrong entity_id
      // (e.g. created by an older code version before the object_id fix).
      // We find any local registry entry whose unique_id matches — if the entity_id
      // differs from what HA has, remove the stale HA entry so it gets recreated correctly.
      if (!isRelic && lowerActiveScripts.includes(toScriptSlug(scriptName))) {
        const localEntry = Array.from(this.workerManager.nativeEntities.entries()).find(
          ([, payload]: [string, any]) => payload?.unique_id === entity.unique_id
        );
        if (localEntry && requestsEntityId(localEntry[1]) && localEntry[0] !== entity.entity_id) {
          this.workerManager.emit('log', {
            source: 'System',
            message: `[EntityManager] Stale entity_id in HA: ${entity.entity_id} → should be ${localEntry[0]}. Removing stale entry.`,
            level: 'debug',
          });
          await this.haConnection.removeEntity(entity.entity_id);
          const staleDomain = entity.entity_id.split('.')[0];
          this.mqttManager.publish(`homeassistant/${staleDomain}/${entity.unique_id}/config`, '', { retain: true });
        }
        continue; // Active-script entities are managed elsewhere; never orphan-remove them
      }

      if (isRelic || !lowerActiveScripts.includes(toScriptSlug(scriptName))) {
        const action = isRelic ? 'Removing integration relic' : 'Removing orphaned MQTT entity from HA registry';
        this.workerManager.emit('log', {
          source: 'System',
          message: `[EntityManager] ${action}: ${entity.entity_id}`,
          level: 'debug',
        });

        // Direct removal from HA registry is the most reliable way to get rid of "ghost" entities
        // that persist after MQTT topics are cleared.
        await this.haConnection.removeEntity(entity.entity_id);

        // Clear MQTT discovery topics. Derive object_id directly from the entity_id
        // (e.g. sensor.mqtt_test_35 → mqtt_test_35) — no localPayload lookup needed.
        // For ha.register entities the discovery topic is object_id-based; for @expose
        // Determine the exact discovery topic that was used for this entity:
        //   ha.register → object_id (e.g. "mqtt_test_40")
        //   @expose switch/button → unique_id (e.g. "jsa_switch_my_script")
        // The local payload is the authoritative source; fall back to derivedObjectId.
        const domain = entity.entity_id.split('.')[0];
        const derivedObjectId = entity.entity_id.split('.').slice(1).join('.');
        const localPayload: any = this.workerManager.nativeEntities.get(entity.entity_id);
        const topicId = localPayload?.object_id || localPayload?.unique_id || entity.unique_id || derivedObjectId;
        this.mqttManager.publish(`homeassistant/${domain}/${topicId}/config`, '', { retain: true });
        // Clear retained state/attributes topic
        const stateTopic = localPayload?.state_topic || `jsa/${domain}/${derivedObjectId}/data`;
        this.mqttManager.publish(stateTopic, '', { retain: true });

        // Find the actual filename (js or ts) from the manager's map
        const fileName = Array.from(this.workerManager.scriptEntityMap.keys()).find((k) => {
          const base = path.basename(k, path.extname(k));
          return toScriptSlug(base) === toScriptSlug(scriptName!);
        });
        if (fileName) {
          await this.workerManager.removeScriptEntities(fileName);
        }
      }
    }

    // Clean up local registry entries for scripts that are no longer active,
    // even if HA no longer has their entities (already MQTT-purged in a prior run).
    // Snapshot the entries first to avoid modifying the map while iterating.
    for (const [file, entityIds] of [...this.workerManager.scriptEntityMap.entries()]) {
      if (file === 'system') continue;
      const basename = toScriptSlug(path.basename(file, path.extname(file)));
      if (!lowerActiveScripts.includes(basename) && entityIds.size > 0) {
        this.workerManager.emit('log', {
          source: 'System',
          message: `[EntityManager] Purging local registry for inactive script: ${file}`,
          level: 'debug',
        });
        await this.workerManager.removeScriptEntities(file);
      }
    }

    // After cleaning entities, clean up any devices that are now empty
    await this.cleanupOrphanedDevices();

    await this.createExposedEntities();
    return true;
  }

  /**
   * Removes devices from the 'js_automations' integration that no longer have any entities.
   * MQTT Discovery auto-removes a device once all its entities are purged, so this is
   * currently a diagnostic scan rather than an active removal - see the log messages below.
   */
  async cleanupOrphanedDevices(): Promise<void> {
    this.workerManager.emit('log', {
      source: 'System',
      message: '[EntityManager] Starting cleanup of orphaned devices',
      level: 'debug',
    });

    const devices: any[] = (await this.haConnection.getDeviceRegistry()) as any[];
    let entities: any[];
    try {
      entities = (await this.haConnection.getEntityRegistry()) as any[];
    } catch {
      return; // Diagnostic only; without the entity list every device would look orphaned.
    }

    // Get all devices managed by this integration
    const ourDevices = devices.filter((d) => d.manufacturer === 'JS Automations');
    if (ourDevices.length === 0) return;

    // Create a set of all device_ids that are actually in use by entities
    const usedDeviceIds = new Set(entities.map((e) => e.device_id).filter((id) => id));

    for (const device of ourDevices) {
      if (!usedDeviceIds.has(device.id)) {
        // Found while converting to TypeScript: this used to say "Removing from HA..." even
        // though nothing here actually removes anything - fixed to describe what actually
        // happens (confirmed with the user before fixing).
        this.workerManager.emit('log', {
          source: 'System',
          message: `[EntityManager] Found orphaned device "${device.name_by_user || device.name}".`,
          level: 'debug',
        });

        // SAFETY: Only log as a script-owned candidate if it's explicitly a script device
        // identifier. This protects the main "JS Automations" system device from ever being
        // treated as a pruning candidate.
        // Identifiers are [domain, id] pairs, but older registry data can hold plain strings.
        const identifiers = (device.identifiers as any[])
          .map((idPair) => (Array.isArray(idPair) ? idPair[1] : idPair))
          .filter((id): id is string => typeof id === 'string' && id.includes('_script_'));

        if (identifiers.length > 0) {
          // In MQTT Discovery, devices are automatically removed when all associated
          // entities are purged.
          this.workerManager.emit('log', {
            source: 'System',
            message: `[EntityManager] Device ${device.name} will be auto-removed by HA after entity purge.`,
            level: 'debug',
          });
        }
      }
    }
  }

  /**
   * Checks if a script still has any associated entities.
   * If no entities remain, the device is eventually removed by Home Assistant.
   */
  async checkDeviceCleanup(scriptName: string): Promise<void> {
    this.workerManager.emit('log', {
      source: 'System',
      message: `[EntityManager] Checking if device for ${scriptName} should be removed`,
      level: 'debug',
    });

    // Find the actual filename and entry in the registry
    const fileName = Array.from(this.workerManager.scriptEntityMap.keys()).find(
      (k) => path.basename(k, path.extname(k)) === scriptName
    );
    const dynamicEntities = fileName ? this.workerManager.scriptEntityMap.get(fileName) : null;

    // Check if @expose entities still exist by parsing the file
    const fullPath = fileName ? path.join(this.workerManager.scriptsDir, fileName) : '';
    const meta: any = fullPath && fs.existsSync(fullPath) ? ScriptHeaderParser.parse(fullPath) : { expose: null };

    if (!meta.expose && (!dynamicEntities || dynamicEntities.size === 0)) {
      this.workerManager.emit('log', {
        source: 'System',
        message: `[EntityManager] No entities left for ${scriptName}. Removing device from HA.`,
        level: 'debug',
      });
      // The device will vanish once the last entity config is overwritten with an empty payload.
    }
  }
}

export = EntityManager;
