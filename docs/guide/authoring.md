# Authoring Scripts

How a well-formed JS Automations (JSA) script looks and why. This page is the one place that ties the conventions together — header tags, script structure, native entities, config, cards — so a human or an AI assistant writes scripts that feel like the rest of the project. Details for each topic live in the linked guides and the [API Reference](https://github.com/rocklobster42195/ha-js_automations_addon/blob/main/docs/API_REFERENCE.md).

## The philosophy in five rules

1. **A script is one file.** Metadata (header), logic, and optionally a Lovelace card all live together. No YAML, no separate repos.
2. **Make things real HA entities.** Use `ha.register()` / `@expose` so state shows up natively in Home Assistant (dashboards, history, automations) instead of hiding in script variables. See [Native Entities](https://github.com/rocklobster42195/ha-js_automations_addon/blob/main/docs/guide/native-entities.md).
3. **Config is one typed block.** Everything installation-specific or tunable — entity IDs, thresholds, times, texts — sits in one typed `CONFIG` constant at the top, not scattered as magic numbers. Only runtime state, values the user must change while the script runs, and credentials live in the store (see [Where configuration lives](#where-configuration-lives)).
4. **Declare what you use.** Sensitive capabilities are declared with `@permission`; credentials live in the store (see [Credentials](#credentials)), never in source.
5. **Fail loudly and clean up.** Log with `ha.log/warn/error`, handle errors, and let Mark-and-Sweep remove entities you no longer register.

## Script structure

Always in this order:

1. **Header** — the JSDoc block (first thing in the file)
2. **Types** — `interface`/`type` declarations (TypeScript files)
3. **Config block** — one typed constant with defaults
4. **Logic** — registration, triggers, actions, helpers

```typescript
/**
 * @name Garage Watch
 * @icon mdi:garage
 * @description Warns when the garage door stays open too long
 * @label Security
 */

interface GarageConfig {
  doorEntity: string;
  maxOpenMinutes: number;
  notifyTarget: string;
}

// Installation-specific values and thresholds: a plain constant, versioned in Git, corrected in the code.
const CONFIG: GarageConfig = {
  doorEntity: 'cover.garage_door',
  maxOpenMinutes: 15,
  notifyTarget: 'notify.mobile_app_my_phone',
};

ha.register('binary_sensor.garage_open_too_long', {
  name: 'Garage open too long',
  icon: 'mdi:garage-alert',
  device_class: 'problem',
});

let timer: ReturnType<typeof setTimeout> | null = null;

ha.on(CONFIG.doorEntity, (e) => {
  if (timer) clearTimeout(timer);
  if (e.state === 'open') {
    timer = setTimeout(() => {
      ha.update('binary_sensor.garage_open_too_long', 'on');
      ha.notify('Garage door has been open too long', { target: CONFIG.notifyTarget });
    }, CONFIG.maxOpenMinutes * 60_000);
  } else {
    ha.update('binary_sensor.garage_open_too_long', 'off');
  }
});

ha.log('Garage Watch started.');
```

### No top-level `await`

Scripts run as CommonJS, so `await` is only allowed inside an `async` function. A bare `await ha.frontend.installCard();` at the end of the file is an error (TS1309). Wrap it:

```javascript
(async () => {
  await ha.frontend.installCard();
})();
```

The same applies to every other `await` in the documentation examples (`ha.ask`, `ha.frontend.cacheAsset`, `ha.history` ...): in a script they belong inside an async function or an `ha.on` / `ha.schedule` callback marked `async`.

### Where configuration lives

| Put it in                               | What                                                                                                                                                                                                                                     | Why                                                                                                                                                                                             |
| --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `const CONFIG` at the top of the script | Entity IDs, thresholds, times, texts                                                                                                                                                                                                     | Versioned in Git, visible in the editor, an assistant can correct it with `write_script`; a changed value takes effect with the next restart                                                    |
| `ha.persistent()`                       | Runtime state that must survive a restart ("reminder already sent") — **one object `<script>_state`** for all of it — and values the user is meant to change **while the script runs** (a card, the Store Explorer) in `<script>_config` | Survives restarts and script edits; **not** in Git; after the first start the store entry wins over the constant in the code (name that constant `DEFAULT_CONFIG`, it only seeds the first run) |
| The store, empty by default             | Credentials                                                                                                                                                                                                                              | Never in source; see [Credentials](#credentials)                                                                                                                                                |

A mapping of entity IDs that is still being corrected belongs in `CONFIG`: once it is persisted, a wrong ID can only be fixed in the Store Explorer, and the code change would have no effect. Pass the type explicitly for objects (`ha.persistent<MyConfig>(...)`) so the stored shape wins over inference.

### Entity, store or script constant?

Decide per value, asking in this order:

1. **Should Home Assistant or the user see it, use it or react to it?** (dashboard, automation trigger, history, voice, a switch to flip) → **entity** (`ha.register`). Examples: the heating mode (`select`), "window open" (`binary_sensor`), the next run (`sensor`), an enable switch. The entity is the script's interface to the outside.
2. **Must only the script remember it across restarts?** → **store**, bundled into **one JSON object per script**: `<script>_state` for runtime state, `<script>_config` for values and credentials the user may change while it runs. Never one store key per value; the store is shared by all scripts and becomes unreadable. A value that is also shown as an entity keeps its truth here and is published from here (store = memory, entity = view and input).
3. **Does it stay the same until the code changes?** (entity IDs, thresholds, times, texts, cron expressions) → **`CONFIG` constant** in the script, which keeps it in Git.

| Value                                                            | Where                          |
| ---------------------------------------------------------------- | ------------------------------ |
| Mode, switch, level, status the user sees or sets                | Entity (truth in `_state`)     |
| "Reminder already sent", counters, timestamps, queues, last runs | `<script>_state` (one object)  |
| Thresholds that a card or the user adjusts at runtime            | `<script>_config` (one object) |
| Credentials, tokens (also several: one `_config` JSON)           | `<script>_config` or a secret  |
| Entity IDs, fixed thresholds, schedules, texts                   | `CONFIG` constant              |
| Anything another script needs                                    | Entity, or a shared store key  |

Do not copy the same value into two of these places. If a script finds several single store keys of its own (`heating_mode`, `heating_comfort_until`, …), fold them into `<script>_state` and migrate the old values once.

## Header tags

The header is the first `/** ... */` block in the file. One tag per line. `.blocks` (Blockly) files keep the same fields in their `jsa` JSON key instead.

| Tag            | Value                                                                              | Purpose                                                                                                                                                                                                                                                   |
| -------------- | ---------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@name`        | text                                                                               | Display name in the sidebar. Falls back to the file name.                                                                                                                                                                                                 |
| `@icon`        | `mdi:...`                                                                          | Sidebar icon. Default `mdi:script-text`.                                                                                                                                                                                                                  |
| `@description` | text (may span lines)                                                              | Short description; also used as the card's name in Lovelace's "Add Card" picker.                                                                                                                                                                          |
| `@label`       | text                                                                               | Groups scripts in the sidebar. If an HA Label with that name exists it lends its icon and color.                                                                                                                                                          |
| `@area`        | HA area id                                                                         | Area assigned to the entities this script registers/exposes. About where the _entity_ lives in HA, not IDE organization.                                                                                                                                  |
| `@loglevel`    | `debug` \| `info` \| `warn` \| `error`                                             | Minimum log level for this script. Default `info`.                                                                                                                                                                                                        |
| `@npm`         | package names, comma/space separated                                               | npm packages installed automatically.                                                                                                                                                                                                                     |
| `@include`     | library file names, comma/space separated                                          | Shared global libraries (`.js`/`.ts`) made available to this script.                                                                                                                                                                                      |
| `@expose`      | `switch` (default) \| `button`                                                     | Exposes the script itself as an entity: `switch` = on while running; `button` = press (re)starts it.                                                                                                                                                      |
| `@permission`  | `network`, `fs:read`, `fs:write`, `fs` (= read + write), `exec`, `webhook`, `mqtt` | Declares capabilities. Only the ones listed here need it: a script that just uses `ha.log`, `ha.on`, `ha.call` or entities needs no `@permission`. Undeclared use is flagged in the script list; `network`, `fs:*` and `exec` can be enforced at runtime. |
| `@card`        | _(none)_ \| `dev`                                                                  | Marks the file as a Script Pack with a Lovelace card. `dev` = preview only, nothing installed.                                                                                                                                                            |

Rules:

- The header must be the **first** block in the file (TypeScript triple-slash directives may precede it).
- Only write tags you need. Omit defaults (`@loglevel info`, `@expose` if not wanted).
- Read your own header at runtime with `ha.getHeader('filename')` — useful for deriving entity IDs from the file name.
- Use **plain `@card`** only once the card is ready; develop with `@card dev`.

## Conventions

### Entities

- Create your own entities with `ha.register()` (domains: `sensor`, `binary_sensor`, `switch`, `select`, `number`, `text`, `button`); update with `ha.update()`.
- Commands from HA (a user switches your `switch`) arrive through `ha.on(entityId, cb)` with `e.state` as the raw payload — `'ON'` / `'OFF'` in upper case — and the entity only changes once you confirm with `ha.update()`. Details in [Native Entities](https://github.com/rocklobster42195/ha-js_automations_addon/blob/main/docs/guide/native-entities.md#reacting-to-commands-from-home-assistant).
- With a `device_class` (e.g. `temperature`, `humidity`), leave out `icon`: Home Assistant shows the device class's own icon and ignores a custom one, and JSA logs a warning.
- Group related entities into one device with the `device` option. Remember: with `device` set, HA derives the entity ID from device + entity name slugs.
- Entities a script stops registering are removed on its next run (Mark-and-Sweep). For dynamic sets, call `ha.unregister()` immediately.
- Use `stale_ok: true` for values that stay meaningful while the script is stopped.
- Control other devices through `ha.call()` / `ha.entity()`; read with `ha.getState()`, `ha.getStateValue()`, `ha.states`. `getStateValue()` converts: `'on'`/`'off'` become `true`/`false` and numeric strings become numbers, so compare with `=== false`, not `=== 'off'`; use `ha.getState().state` for the raw string.

### State and config

- `ha.persistent(key, default)` for runtime state that must survive restarts and for values the user changes while the script runs (auto-saves on mutation).
- `ha.store` for values shared across scripts. Pass `true` / `{ secret: true }` to store a value as a secret — encrypted on disk (when store encryption is on) and masked in the UI. **Never hard-code tokens or passwords in source** — see [Credentials](#credentials).
- Keep entity IDs, thresholds and times in the typed `CONFIG` constant; keep hard-wired internals as `const`s next to it.
- **Restart-proof values** (flags, counters, "last sent" timestamps) go into **one** `ha.persistent` object per script, named `<script>_state` and typed with an interface — not one store key per value. The store is shared by all scripts; a script that leaves dozens of single keys behind makes it unreadable. Only a lone value may be a plain key (`ha.persistent('garage_alert_sent', false)`).

```typescript
interface GarageState {
  alertSent: boolean;
  lastOpened: number; // epoch ms
  openCount: number;
}

// One store key holds everything that has to survive a restart; changes are saved automatically.
const state = ha.persistent<GarageState>('garage_watch_state', { alertSent: false, lastOpened: 0, openCount: 0 });

state.openCount++;
state.lastOpened = Date.now();
state.alertSent = false;
```

At most two keys per script: `<script>_state` (runtime state) and `<script>_config` (only if values are tunable at runtime or it holds credentials, see below).

### Credentials

Credentials (API keys, passwords, tokens) are never written into the script. Instead the script **creates the place for them on its first start**, leaves it empty and asks the user to fill it in. This holds for assistants, too: an MCP assistant can read the store but cannot create or change entries, and a script must never rely on an entry someone created by hand, because it would not exist on another installation.

```typescript
interface WeatherConfig {
  apiKey: string; // credential — stays empty until the user enters it
  city: string;
}

const DEFAULT_CONFIG: WeatherConfig = { apiKey: '', city: 'Berlin' };
const config = ha.persistent<WeatherConfig>('weather_config', DEFAULT_CONFIG); // key exists after the first start

function start() {
  ha.log(`Weather for ${config.city}`);
  // ... the feature that needs config.apiKey
}

if (config.apiKey) {
  start();
} else {
  ha.warn(
    'API key missing — fill in "apiKey" of the store entry "weather_config" (Store Explorer), then restart the script.'
  );
  ha.notify(
    'The weather script needs an API key. Open the Store Explorer, edit "weather_config", enter "apiKey" and restart the script.',
    {
      title: 'Weather script',
      persistent: true,
    }
  );
}
```

- For a **single value** use a key with an empty value: `const apiKey = ha.persistent('weather_api_key', '');` (read and write `apiKey.value`).
- Use **empty** defaults, not placeholders like `'YOUR_KEY_HERE'` — an empty value is easy to test for and cannot be mistaken for a real credential.
- While a required credential is empty: warn in the log, raise a **persistent notification** that names the store key, and do not start the feature that needs it. Do not crash or retry in a loop.
- `ha.persistent` values are ordinary store values: visible in the Store Explorer and written unencrypted to `store.json`. For especially sensitive values use a **secret** instead — `ha.store.set('weather_api_key', '', true)` on first start (only if `ha.store.get(...)` is still `undefined`) — which is masked in the UI and encrypted at rest when store encryption is switched on.

### Triggers and timing

- Reactive: `ha.on(entityId, callback)`, `ha.waitFor` / `ha.waitUntil`.
- Time-based: `schedule('cron expression', callback)`, `sleep(ms)`.
- Dashboard buttons / external triggers: `ha.action(name, handler)`, `ha.onEvent` / `ha.fireEvent`, `ha.onWebhook` (needs `@permission webhook`).

### Language (i18n)

- User-facing strings that depend on language: `ha.localize({ en: '...', de: '...' }, 'fallback')`; current language in `ha.language`.
- Code comments are always English.

### Notifications

- Fire-and-forget: `ha.notify(message, { title, target, persistent })`.
- Actionable: `await ha.ask(message, { actions, timeout, defaultAction })`.
- Details: [Notifications](https://github.com/rocklobster42195/ha-js_automations_addon/blob/main/docs/guide/notifications.md).

### Errors and logging

- `ha.debug` / `ha.log` / `ha.warn` / `ha.error` (error marks the script as crashed). Use `ha.onError` for a global handler and `ha.isConnected()` / `ha.onConnectionChange` for connection state.
- Put network calls behind timeouts (`AbortController`) and `try/finally`.

## Cards (Script Packs)

A card is a plain Web Component shipped inside the script file. The pieces:

1. **Header:** `@card` (or `@card dev` while developing).
2. **Script side:** register the entities the card shows, keep them updated, and expose each button as `ha.action(name, handler)`. Call `ha.frontend.installCard()` (optionally with a `config` that pre-fills the "Add Card" picker). With `@card dev` in the header the call installs nothing and only logs a warning (preview only); with a plain `@card` it writes the card to the HA `www` folder and registers it as a Lovelace resource — start with `@card dev` while iterating.
3. **Card side:** a Web Component. Home Assistant pushes `hass` into it; read entities from `hass.states[...]`. Call `__jsa__.connect(hass)` once and trigger actions with `await __jsa__.callAction(name, payload)`. The `__jsa__` object is injected by JSA — don't define it.

The two directions are separate one-way channels: **script → card** happens through normal HA entities, **card → script** through `callAction` ↔ `ha.action`. They never call each other directly. Full explanation: [Script Packs](https://github.com/rocklobster42195/ha-js_automations_addon/blob/main/docs/guide/card-packs.md).

### Card source in plain form

This is what you write (in the IDE's card editor tab, or via the `write_card` tool). It is plain JavaScript:

```javascript
class CounterCard extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: 'open' });
    this._last = null;
  }

  setConfig(config) {
    this._config = config;
    this._entityId = 'number.' + __jsa__.scriptId;
  }

  set hass(hass) {
    __jsa__.connect(hass);
    const stateObj = hass.states[this._entityId];
    const value = stateObj ? parseInt(stateObj.state, 10) || 0 : 0;
    if (value === this._last) return; // avoid needless re-render
    this._last = value;
    this._render(value);
  }

  _render(value) {
    const root = this.shadowRoot;
    root.innerHTML = `
      <style>
        :host { display: block; }
        ha-card { padding: 24px 16px; text-align: center; }
        .row { display: flex; align-items: center; justify-content: center; gap: 24px; }
        button { background: var(--primary-color); color: #fff; border: none; border-radius: 50%;
                 width: 52px; height: 52px; font-size: 1.6em; cursor: pointer; }
        .val { font-size: 3em; font-weight: 700; color: var(--primary-text-color); }
      </style>
      <ha-card>
        <div class="row">
          <button id="dec">−</button>
          <div class="val">${value}</div>
          <button id="inc">+</button>
        </div>
      </ha-card>`;
    root.getElementById('dec').onclick = () => __jsa__.callAction('decrease', {}).catch(() => {});
    root.getElementById('inc').onclick = () => __jsa__.callAction('increase', {}).catch(() => {});
  }

  getCardSize() {
    return 2;
  }
  static getStubConfig() {
    return {};
  }
}

try {
  customElements.define('counter-card', CounterCard);
} catch (_) {}
```

A script can have several cards (see [Script Packs](https://github.com/rocklobster42195/ha-js_automations_addon/blob/main/docs/guide/card-packs.md#several-cards-in-one-script)): `ha.frontend.installCard()` installs the main card, `ha.frontend.installCard({ card: '<script>-<name>-card' })` a further one.

**Where the card lives:** the card source is a plain JavaScript file `cards/<script>-card.js` (for `counter.ts`: `cards/counter-card.js`). Write it with the card editor tab or the `write_card` MCP tool; never put it inside the script. (Older scripts may still carry it as a Base64 `__JSA_CARD__` block at the end of the script; that block is only the single-file form used for sharing, and it moves into the card file the next time the card is saved.) See `examples/counter_card.ts` for the complete script that goes with the card above.

Style guidance for cards: use Home Assistant CSS variables (`--primary-color`, `--primary-text-color`, ...) so the card follows the user's theme, use a Shadow DOM, avoid framework dependencies, and keep first-time defaults sensible via `getStubConfig()` / `installCard({ config })`.

## Checklist before saving a script

- [ ] Header first; only needed tags; `@permission` for network / fs / exec / webhook / mqtt
- [ ] Order: header → types → config → logic
- [ ] Each value has exactly one home: entity (seen or set from HA), store (memory, bundled as JSON), or `CONFIG` (fixed) — see [Entity, store or script constant?](#entity-store-or-script-constant)
- [ ] Restart-proof values live in **one** `<script>_state` object (a lone flag may be a plain key), not in many single keys
- [ ] One typed `CONFIG` constant (entity IDs, thresholds, times, texts); only runtime state and runtime-tunable values persisted; credentials are **empty** fields of the persisted config (or `ha.store` secrets), never in source, with a warning + persistent notification while they are empty
- [ ] Entities created with `ha.register()`; IDs predictable (no `device` option if the exact ID matters)
- [ ] Timeouts and error handling around external calls
- [ ] Language-dependent strings via `ha.localize`; comments in English
- [ ] If a card: `@card dev` while iterating, plain `@card` when done; actions named and matched on both sides

## See also

- [API Reference](https://github.com/rocklobster42195/ha-js_automations_addon/blob/main/docs/API_REFERENCE.md) — every `ha.*` function
- [Native Entities](https://github.com/rocklobster42195/ha-js_automations_addon/blob/main/docs/guide/native-entities.md), [Script Packs](https://github.com/rocklobster42195/ha-js_automations_addon/blob/main/docs/guide/card-packs.md), [Notifications](https://github.com/rocklobster42195/ha-js_automations_addon/blob/main/docs/guide/notifications.md), [Creation Wizard](https://github.com/rocklobster42195/ha-js_automations_addon/blob/main/docs/guide/creation-wizard.md), [Script Versioning](https://github.com/rocklobster42195/ha-js_automations_addon/blob/main/docs/guide/script-versioning.md)
- `examples/` — runnable reference scripts (`hello_world.js` is the smallest)
