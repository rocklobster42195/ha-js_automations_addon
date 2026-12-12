// core/health-entities.ts
//
// The add-on's own health as Home Assistant entities, on the "JS Automations" system device: how many scripts run,
// which failed, RAM use, whether a new add-on version is available, and one `problem` sensor to notify on.
// Everything here is pure (inputs in, MQTT payloads out); EntityManager publishes. All unique_ids contain
// "_system_", which the orphan cleanup treats as protected.

export interface HealthInput {
  /** File names of the running scripts. */
  running: string[];
  /** File names of scripts that crashed or were stopped by the restart protection. */
  failed: string[];
  safeMode: boolean;
  haConnected: boolean;
  ramPercent: number | null;
  /** True when ramPercent is measured against the container's memory limit, false when against the host's RAM. */
  ramOfContainerLimit: boolean;
}

export interface AddonUpdate {
  installed: string;
  latest: string;
}

export interface HealthEntity {
  domain: 'sensor' | 'binary_sensor' | 'update';
  slug: string;
  name: string;
  icon?: string;
  /** Extra discovery fields, e.g. device_class. */
  extra?: Record<string, unknown>;
  /** True when the entity carries a JSON attributes topic. */
  hasAttributes?: boolean;
}

export interface HealthState {
  topic: string;
  payload: string;
}

const RELEASES_URL = 'https://github.com/rocklobster42195/ha-js_automations_addon/releases/tag/v';

export const HEALTH_ENTITIES: HealthEntity[] = [
  {
    domain: 'sensor',
    slug: 'system_scripts_running',
    name: 'Scripts Running',
    icon: 'mdi:play-circle-outline',
    extra: { state_class: 'measurement' },
    hasAttributes: true,
  },
  {
    domain: 'sensor',
    slug: 'system_scripts_error',
    name: 'Scripts With Errors',
    icon: 'mdi:alert-circle-outline',
    extra: { state_class: 'measurement' },
    hasAttributes: true,
  },
  {
    domain: 'sensor',
    slug: 'system_mem_percent',
    name: 'RAM Usage Percent',
    icon: 'mdi:memory',
    extra: { unit_of_measurement: '%', state_class: 'measurement' },
    hasAttributes: true,
  },
  {
    domain: 'binary_sensor',
    slug: 'system_problem',
    name: 'Problem',
    extra: { device_class: 'problem' },
    hasAttributes: true,
  },
  {
    domain: 'binary_sensor',
    slug: 'system_ha_connection',
    name: 'Home Assistant Connection',
    extra: { device_class: 'connectivity', entity_category: 'diagnostic' },
  },
];

/** Only offered inside the add-on: without the Supervisor there is no version to compare with. */
export const UPDATE_ENTITY: HealthEntity = {
  domain: 'update',
  slug: 'system_update',
  name: 'Update',
  // No command_topic on purpose: the update is installed through the add-on store, never from here.
  extra: { entity_category: 'diagnostic' },
};

export const entityIdOf = (e: HealthEntity): string => `${e.domain}.jsa_${e.slug}`;
const topicOf = (e: HealthEntity, kind: 'state' | 'attributes'): string => `jsa/${e.domain}/${e.slug}/${kind}`;

/** MQTT discovery message of one health entity. */
export function discoveryOf(e: HealthEntity, device: Record<string, unknown>) {
  const entityId = entityIdOf(e);
  return {
    topic: `homeassistant/${e.domain}/jsa_${e.slug}/config`,
    entityId,
    payload: {
      name: e.name,
      unique_id: `jsa_${e.slug}`,
      default_entity_id: entityId,
      object_id: `jsa_${e.slug}`,
      state_topic: topicOf(e, 'state'),
      ...(e.hasAttributes ? { json_attributes_topic: topicOf(e, 'attributes') } : {}),
      ...(e.icon ? { icon: e.icon } : {}),
      ...(e.extra ?? {}),
      device,
      availability_topic: 'jsa/status',
    },
  };
}

/** State and attribute messages of all health entities (the update entity excluded, see updateState). */
export function healthStates(input: HealthInput): HealthState[] {
  const running = [...input.running].sort();
  const failed = [...input.failed].sort();
  const values: Record<string, { state: string; attributes?: Record<string, unknown> }> = {
    system_scripts_running: { state: String(running.length), attributes: { scripts: running } },
    system_scripts_error: { state: String(failed.length), attributes: { scripts: failed } },
    system_mem_percent: {
      state: input.ramPercent === null ? 'None' : String(input.ramPercent),
      attributes: { of: input.ramOfContainerLimit ? 'container limit' : 'host memory' },
    },
    system_problem: {
      state: failed.length || input.safeMode ? 'ON' : 'OFF',
      attributes: { failed_scripts: failed, safe_mode: input.safeMode },
    },
    system_ha_connection: { state: input.haConnected ? 'ON' : 'OFF' },
  };

  const out: HealthState[] = [];
  for (const entity of HEALTH_ENTITIES) {
    const value = values[entity.slug];
    out.push({ topic: topicOf(entity, 'state'), payload: value.state });
    if (value.attributes) {
      out.push({ topic: topicOf(entity, 'attributes'), payload: JSON.stringify(value.attributes) });
    }
  }
  return out;
}

export function updateState(update: AddonUpdate): HealthState {
  const beta = update.installed.includes('-beta');
  return {
    topic: topicOf(UPDATE_ENTITY, 'state'),
    payload: JSON.stringify({
      installed_version: update.installed,
      latest_version: update.latest,
      title: beta ? 'JS Automations (Beta)' : 'JS Automations',
      release_url: `${RELEASES_URL}${update.latest}`,
    }),
  };
}

/** Installed and newest version of this add-on from the Supervisor; null outside the add-on or on any problem. */
export async function fetchAddonUpdate(): Promise<AddonUpdate | null> {
  const token = process.env.SUPERVISOR_TOKEN;
  if (!token) return null;
  try {
    const res = await fetch('http://supervisor/addons/self/info', {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return null;
    const json = (await res.json()) as { data?: { version?: unknown; version_latest?: unknown } };
    const installed = json?.data?.version;
    if (typeof installed !== 'string' || !installed) return null;
    const latest = json?.data?.version_latest;
    return { installed, latest: typeof latest === 'string' && latest ? latest : installed };
  } catch {
    return null;
  }
}
