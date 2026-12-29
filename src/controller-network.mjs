// A radio controller's network as its settings window draws it: an option of
// type MESH whose value lists the nodes and the links between them (ZigBee on
// the owner's hub, research/protocol/2026-12-29-zigbee-network.md). The hub
// gives the map whole, 20 KB for 67 devices and 80 KB after a poll; here it
// becomes an answer about one device, or a bounded summary of the network.

const NAMED = 8;
const NEIGHBORS = 6;

const ABOUT =
  "The route is the last one the hub saw; devices change routes by themselves. lqi (0-255, higher is better) and rssi (dBm) are how the hub hears a device connected directly; for one behind others they are approximate.";

export const NO_NETWORK_MAP =
  "This controller's settings window has no network map, so which device goes through which is not known.";

export function meshOption(window) {
  return window?.options?.find(
    ({ inputType, value }) =>
      inputType === "MESH" && Array.isArray(value?.meshValue?.nodes),
  );
}

// describe(node) names a node for the reader: { name, room, ref }.
export class ControllerNetwork {
  #nodes = new Map();
  #next = new Map();
  #heard = [];
  #describe;

  constructor({ nodes, links }, describe) {
    this.#describe = describe;
    // A node with no type is only an address left in a neighbour's table, not
    // a device of this controller.
    for (const node of nodes) if (node.type) this.#nodes.set(node.id, node);
    for (const { type, source, target, label } of links ?? []) {
      if (!this.#nodes.has(source) || !this.#nodes.has(target)) continue;
      if (type === "LINK_ROUTE") this.#next.set(source, target);
      if (type === "LINK_NEIGHBOR") {
        this.#heard.push({ by: source, id: target, lqi: Number(label) });
      }
    }
  }

  device(id) {
    const node = this.#nodes.get(id);
    if (!node) return null;
    const { path, reachesHub } = this.#way(id);
    const behind = this.#devices().filter(
      (other) => other.id !== id && this.#way(other.id).path.includes(id),
    );
    return {
      type: node.type === "NODE_END_DEVICE" ? "end_device" : "router",
      online: node.online === true,
      ...signal(node),
      connection: connection({ path, reachesHub }),
      path: path.map((step) => this.#named(this.#nodes.get(step))),
      carries: {
        total: behind.length,
        devices: behind.slice(0, NAMED).map((other) => this.#describe(other)),
      },
      neighbors: this.#neighbors(id),
      about: ABOUT,
    };
  }

  summary() {
    const devices = this.#devices().map((node) => ({
      node,
      ...this.#way(node.id),
    }));
    const carried = new Map();
    for (const { path } of devices) {
      for (const id of path) carried.set(id, (carried.get(id) ?? 0) + 1);
    }
    const relays = [...carried].sort(([, a], [, b]) => b - a);
    const offline = devices.filter(({ node }) => node.online !== true);
    const unknown = devices.filter(({ reachesHub }) => !reachesHub);
    const count = (kind) =>
      devices.filter((device) => connection(device) === kind).length;
    return {
      devices: {
        total: devices.length,
        offline: offline.length,
        direct: count("direct"),
        through_others: count("through_others"),
        route_unknown: unknown.length,
      },
      relays: relays.slice(0, NAMED).map(([id, carries]) => ({
        ...this.#named(this.#nodes.get(id)),
        carries,
      })),
      ...(relays.length > NAMED ? { relays_total: relays.length } : {}),
      weakest: devices
        .filter(({ node }) => node.online === true && signal(node).lqi > 0)
        .sort((a, b) => signal(a.node).lqi - signal(b.node).lqi)
        .slice(0, NAMED)
        .map(({ node, path, reachesHub }) => ({
          ...this.#describe(node),
          lqi: signal(node).lqi,
          through:
            path.length > 0
              ? this.#describe(this.#nodes.get(path[0])).name
              : reachesHub
                ? "SprutHub"
                : null,
        })),
      offline: offline.slice(0, NAMED).map(({ node }) => this.#describe(node)),
      route_unknown: unknown
        .slice(0, NAMED)
        .map(({ node }) => this.#describe(node)),
      neighbors_polled: new Set(this.#heard.map(({ by }) => by)).size,
      about: ABOUT,
    };
  }

  #devices() {
    return [...this.#nodes.values()].filter((node) => !isHub(node));
  }

  // The devices between this one and the hub, the next one first.
  #way(id) {
    const path = [];
    const seen = new Set([id]);
    for (let step = this.#next.get(id); step; step = this.#next.get(step)) {
      if (isHub(this.#nodes.get(step))) return { path, reachesHub: true };
      if (seen.has(step)) break;
      seen.add(step);
      path.push(step);
    }
    return { path, reachesHub: false };
  }

  // Who hears this device or is heard by it, as the last poll found; each once,
  // by the better of the two readings.
  #neighbors(id) {
    const best = new Map();
    for (const { by, id: heard, lqi } of this.#heard) {
      const other = by === id ? heard : heard === id ? by : null;
      if (other === null || !(lqi > (best.get(other) ?? 0))) continue;
      best.set(other, lqi);
    }
    return [...best]
      .sort(([, a], [, b]) => b - a)
      .slice(0, NEIGHBORS)
      .map(([other, lqi]) => {
        const node = this.#nodes.get(other);
        return {
          ...(isHub(node) ? { name: "SprutHub" } : this.#describe(node)),
          online: node.online === true,
          lqi,
        };
      });
  }

  #named(node) {
    const { lqi } = signal(node);
    return {
      ...this.#describe(node),
      online: node.online === true,
      ...(lqi === undefined ? {} : { lqi }),
    };
  }
}

const isHub = (node) => node.root === true || node.type === "NODE_COORDINATOR";

function connection({ path, reachesHub }) {
  if (!reachesHub) return "unknown";
  return path.length === 0 ? "direct" : "through_others";
}

// The hub writes the signal as text: "RSSI -43 / LQI 228".
function signal({ description }) {
  const read = (name) => {
    const text = new RegExp(`${name} (-?\\d+)`).exec(description ?? "")?.[1];
    return text === undefined ? {} : { [name.toLowerCase()]: Number(text) };
  };
  return { ...read("LQI"), ...read("RSSI") };
}
