// core/host-ports.ts
//
// The add-on listens on fixed container ports (webhooks 3001, MCP 3002, see config.yaml `ports:`), but the
// user can change the host side in Home Assistant (add-on → Configuration → Network), or switch a port off.
// URLs shown to the user must use the host port, so it is read from the Supervisor:
// GET /addons/self/info → data.network = { "3001/tcp": 3001, "3002/tcp": null, ... }
// (null = the port is not published on the host).

const SUPERVISOR_URL = 'http://supervisor';
const REQUEST_TIMEOUT_MS = 5000;

interface HostPort {
  /** Port a client has to use from outside the container. Equals the container port when unknown. */
  port: number;
  /** false when Home Assistant does not publish this port on the host (nothing can reach it from outside). */
  published: boolean;
}

class HostPortResolver {
  private mapping = new Map<number, number | null>();

  /** Reads the current mapping. Never throws: on any problem the previous (or the default) mapping stays. */
  async refresh(): Promise<void> {
    const token = process.env.SUPERVISOR_TOKEN;
    if (!token) return; // local development: no Supervisor, container port = host port
    try {
      const res = await fetch(`${SUPERVISOR_URL}/addons/self/info`, {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!res.ok) return;
      const json = (await res.json()) as { data?: { network?: Record<string, unknown> | null } };
      const network = json?.data?.network;
      if (!network || typeof network !== 'object') return;

      const next = new Map<number, number | null>();
      for (const [key, value] of Object.entries(network)) {
        const containerPort = Number(key.split('/')[0]);
        if (!Number.isInteger(containerPort)) continue;
        if (value === null) next.set(containerPort, null);
        else if (typeof value === 'number' && Number.isInteger(value) && value > 0 && value < 65536) {
          next.set(containerPort, value);
        }
      }
      this.mapping = next;
    } catch {
      /* Supervisor not reachable: keep what we have */
    }
  }

  /** Host-side view of a container port. Unknown ports (or no mapping yet) fall back to the container port. */
  get(containerPort: number): HostPort {
    if (!this.mapping.has(containerPort)) return { port: containerPort, published: true };
    const host = this.mapping.get(containerPort);
    return host === null || host === undefined
      ? { port: containerPort, published: false }
      : { port: host, published: true };
  }
}

export = new HostPortResolver();
