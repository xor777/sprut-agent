// Household reads of one SprutHub home: home_overview and find_devices. The
// answer size follows the question, not the home: the overview counts
// instead of listing every scenario and device, and find_devices matches
// names, rooms and types in the client's warm home and shows the matched
// devices' values from it.
import { randomBytes } from "node:crypto";
import { findMissingCodeAccessoryIds } from "./code-device-refs.mjs";
import { mapWithConcurrency } from "./device-commands.mjs";
import { lampGroupMark, lampGroupMarks } from "./light-group-members.mjs";
import {
  accessoryRef,
  CATALOG_STORE_SET,
  CODE_SOURCE_READS,
  catalogRef,
  characteristicNotifyOffered,
  characteristicNotifyOn,
  characteristicRef,
  compareRooms,
  dashboardRef,
  extractTypedValue,
  homeRef,
  isSensitiveNativeNode,
  LAST_REPORT_MEANING,
  lastReportMs,
  matchEnumValue,
  normalizeCatalogAvailableServices,
  parseEntityRef,
  redactSensitiveText,
  relationFailure,
  roomRef,
  SprutHubError,
  sanitizeNativeData,
  serviceRef,
  UTC_TIMES_LIMITATION,
  virtuallyWritable,
  zonedTimestamp,
} from "./spruthub-client.mjs";
import { toolState } from "./tool-state.mjs";

const PROBLEM_LIMIT = 10;
const CODE_PROBLEM_ITEM_LIMIT = 10;
const CODE_SOURCE_READ_CONCURRENCY = 8;
const MATCH_LIMIT = 10;
const LIST_LIMIT = 50;
const LIST_PAGE_BYTES = 16_000;
const DEFAULT_LIMIT = 30;
const DEFAULT_MAX_BYTES = 16_000;
// A notification answer reads every matched accessory with accessory.get,
// this many at a time.
const NOTIFY_READ_CONCURRENCY = 8;
// A last report answer reads each listed device the same way, at most this
// many (the owner's 81 accessory.get took about 9 s), and starts no read
// after this many request timeouts. The rest show status not_read.
const LAST_REPORT_READS = 100;
const LAST_REPORT_READ_TIMEOUTS = 2;
// Neighbours in time this close belong to one moment. One chandelier of the
// owner's hub (07.11.2026): seven lamps within 5.6 s, the widest gap between
// neighbours 4.7 s; measuring from the newest report split it in two and
// let an unrelated device decide where. Neighbours can chain.
const REPORTED_TOGETHER_SECONDS = 5;
const NOT_EVALUATED_LIMIT = 10;
const SWITCH_LIMIT = 10;
const REMAINING_ROOM_LIMIT = 10;
const SNAPSHOT_TTL_MS = 5 * 60_000;
const SNAPSHOT_LIMIT = 20;

export class HomeReads {
  #client;
  #snapshots = new Map();

  constructor(client) {
    this.#client = client;
  }

  async overview(input = {}) {
    const client = this.#client;
    checkOverviewInput(input);
    const requestedSerial =
      input.homeRef === undefined ? null : parseHomeArgument(input.homeRef);
    if (input.cursor !== undefined) {
      const serial = requestedSerial ?? client.serial;
      if (serial === null) {
        throw invalidCursor({
          tool: "home_overview",
          args: overviewArgs(input, null),
        });
      }
      return this.#continuePage(
        overviewSelection(input, serial),
        input.cursor,
        buildListPage,
      );
    }
    const deadline = Date.now() + client.timeoutMs;
    const account = await client.listHomes(deadline);
    const listed = {
      homes: account.homes.map(({ ref, name, online }) => ({
        ref,
        name,
        online,
      })),
      selection: account.selection,
    };
    const serial =
      requestedSerial ??
      client.serial ??
      (account.selection.default_home_ref
        ? parseEntityRef(account.selection.default_home_ref).serial
        : null);
    if (serial === null) return { status: "ok", ...listed };
    const home = account.homes.find(({ ref }) => ref === homeRef(serial));
    if (!home) throw homeNotFound();

    // A list reads only what it lists; the overview and a query read all.
    // Rooms and devices come from the client's warm home.
    const list = input.list ?? null;
    const query = input.query ?? null;
    const needs = (part) => list === null || list === part;
    const [homeRead, scenarios, extensions, dashboards, catalogTemplates] =
      await Promise.all([
        needs("rooms") ? client.homeCatalog(serial, deadline) : null,
        needs("scenarios") ? client.nativeScenarios(serial, deadline) : null,
        needs("extensions") ? client.nativeExtensions(serial, deadline) : null,
        list === "dashboards"
          ? client.nativeDashboards(serial, deadline)
          : null,
        list === "catalog"
          ? readCatalogList(client, serial, {
              type: input.type ?? null,
              query,
              deadline,
            })
          : null,
      ]);
    const catalog = homeRead?.catalog ?? null;
    const observedAt = latest([
      account.freshness.hubResponseReceivedAt,
      catalog && latestObservation(catalog),
      scenarios?.observedAt,
      extensions?.observedAt,
      dashboards?.observedAt,
      catalogTemplates?.observedAt,
    ]);
    const roomList =
      catalog &&
      roomsWithDeviceCounts(serial, catalog.rooms, catalog.accessories);
    const selection =
      account.homes.length > 1 || account.selection.required === true
        ? listed
        : {};

    if (list !== null || query !== null) {
      const paging = overviewSelection(input, serial);
      return this.#firstListPage(paging, {
        base: {
          status: "ok",
          home: { ref: home.ref, name: home.name },
          ...selection,
          ...(list === null ? {} : { list }),
          ...(query === null ? {} : { query }),
          observed_at: observedAt,
        },
        key: list ?? "matches",
        entries: overviewEntries(paging, {
          serial,
          roomList,
          scenarios: scenarios?.scenarios,
          extensions: extensions?.extensions,
          dashboards: dashboards?.dashboards,
          catalogTemplates: catalogTemplates?.catalogs,
        }),
        extras: list === null ? deviceMatchesHint(serial, query, catalog) : {},
      });
    }

    const codeAudit = await auditCodeScenarios(
      client,
      serial,
      scenarios.scenarios,
      catalog.accessories,
      deadline,
    );
    const overviewObservedAt = latest([observedAt, codeAudit.observedAt]);
    const problems = [
      ...extensions.extensions
        .filter(isExtensionProblem)
        .map(({ ref, name, state, enabled }) => ({
          kind: "extension",
          ref,
          name,
          state,
          enabled,
        })),
      ...scenarios.scenarios
        .filter(({ native }) => native.error === true)
        .map(({ summary }) => ({
          kind: "scenario_error",
          ref: summary.ref,
          name: summary.name,
        })),
      ...codeAudit.problems,
      ...catalog.accessories
        .filter(({ online }) => online === false)
        .map((accessory) => ({
          kind: "device_unavailable",
          ref: accessoryRef(serial, accessory.id),
          name: accessory.name,
          room:
            catalog.rooms.find(({ id }) => id === accessory.roomId)?.name ??
            null,
        })),
    ];
    return {
      status: "ok",
      home: {
        ref: home.ref,
        name: home.name,
        online: home.online,
        model: home.model,
        firmware: home.firmware,
        ...(Object.hasOwn(home, "options_window_ref")
          ? { options_window_ref: home.options_window_ref }
          : {}),
      },
      tool: toolState(home.firmware),
      ...selection,
      rooms: roomList,
      scenarios: {
        ...scenarioCounts(scenarios.scenarios),
        ...(scenarios.scenarios.length > 0
          ? {
              next: {
                tool: "home_overview",
                arguments: { home_ref: home.ref, list: "scenarios" },
              },
            }
          : {}),
      },
      extensions: extensions.extensions.map(extensionSummary),
      problems: problems.slice(0, PROBLEM_LIMIT),
      problems_total: problems.length,
      ...(codeAudit.unchecked.length > 0
        ? { problems_unchecked: codeAudit.unchecked }
        : {}),
      observed_at: overviewObservedAt,
    };
  }

  // Devices of one home by name, room, kind or state, with names, rooms,
  // types and current values from the client's warm home, which reads from
  // the hub only what it cannot answer (home-state.mjs).
  async findDevices(input) {
    const client = this.#client;
    const serial =
      input.homeRef === undefined
        ? client.selectedSerial()
        : parseHomeArgument(input.homeRef);
    const selection = findSelection(input, serial);
    if (input.cursor !== undefined) {
      return this.#continuePage(
        selection,
        input.cursor,
        selection.notify || selection.lastReport ? buildListPage : buildPage,
      );
    }
    const deadline = Date.now() + client.timeoutMs;
    if (serial !== client.serial) {
      const account = await client.listHomes(deadline);
      if (!account.homes.some(({ ref }) => ref === homeRef(serial))) {
        throw homeNotFound();
      }
    }

    // The hub announces new rooms and renames (2026-10-13-structure-events):
    // a room or a name the warm home does not have is not in the home.
    const { catalog } = await client.homeCatalog(serial, deadline, {
      refresh: selection.refresh,
    });
    const candidates = selectCandidates(catalog, selection);
    if (selection.roomId !== null && !hasRoom(catalog, selection)) {
      throw roomNotFound(selection);
    }

    const summary = !selection.filtered;
    const needValues =
      summary ||
      selection.state !== null ||
      selection.notify ||
      selection.lastReport ||
      selection.values !== "none" ||
      selection.roomId !== null;
    let values = needValues ? catalog.byId : null;
    let observedAt = latestObservation(catalog, [
      ...candidates,
      ...switchCandidates(catalog, selection, candidates),
    ]);
    // Only accessory.get reports a characteristic's notification; the
    // accessory lists leave it out whatever it is (owner hub, 3.0.0,
    // research/protocol/2026-10-12-notifications-live.md).
    if (selection.notify) {
      const reads = await readEachAccessory(
        client,
        serial,
        accessoryIdsOf(candidates),
      );
      values = byId(reads.flatMap(({ accessory }) => accessory ?? []));
      observedAt = latest([
        observedAt,
        ...reads.map(({ observedAt: at }) => at),
      ]);
    }

    const base = {
      status: "ok",
      home_ref: homeRef(serial),
      observed_at: observedAt,
      catalog_observed_at: catalog.observedAt,
    };
    const evaluated = candidates.map((candidate) =>
      evaluateCandidate(candidate, values),
    );
    if (summary) return { ...base, ...roomSummary(serial, catalog, evaluated) };
    if (selection.notify) {
      return this.#firstNotificationPage(
        base,
        serial,
        catalog,
        evaluated,
        selection,
      );
    }
    const switches = switchCandidates(catalog, selection, candidates)
      .map((candidate) => evaluateCandidate(candidate, values))
      .filter((item) => keepsSwitch(item, selection.state));
    if (selection.lastReport) {
      return this.#firstLastReportPage(
        base,
        serial,
        catalog,
        evaluated,
        switches,
        selection,
      );
    }
    return this.#firstPage(
      base,
      serial,
      catalog,
      evaluated,
      selection,
      switches.length > 0
        ? { switches: switchesSection(serial, catalog, switches, selection) }
        : {},
    );
  }

  #firstPage(base, serial, catalog, evaluated, selection, hints) {
    const roomsById = new Map(catalog.rooms.map((room) => [room.id, room]));
    const marks = lampGroupMarks(catalog, serial);
    const { listed, extras } = listedServices(
      serial,
      catalog,
      evaluated,
      selection,
    );
    const slots = listed.map((item) => {
      const room = roomsById.get(item.accessory.roomId);
      return {
        room: {
          ref: roomRef(serial, item.accessory.roomId),
          name: room?.name ?? null,
          ...(room ? {} : { metadata_status: "missing" }),
        },
        device: deviceEntry(serial, item),
        service: {
          ...serviceEntry(serial, item, selection),
          ...lampGroupMark(marks, item.accessory.id, item.service.sId),
        },
      };
    });
    const snapshot = {
      id: randomBytes(8).toString("hex"),
      scope: selection.scope,
      expiresAt: Date.now() + SNAPSHOT_TTL_MS,
      size: slots.length,
      base,
      slots,
      roomMatches: countBy(slots, ({ room }) => room.ref),
      extras: {
        ...hints,
        ...extras,
        ...(selection.values === "on_off" && listed.length > 0
          ? {
              values_shown: "on_off_and_brightness",
              all_values: {
                tool: "find_devices",
                arguments: { ...selection.args, values: true },
              },
            }
          : {}),
      },
    };
    const page = buildPage(snapshot, 0, selection);
    if (page.next) this.#remember(snapshot);
    return page;
  }

  // «Какие уведомления включены?»: the characteristics whose notification
  // is on, each with its names and nothing else of its device. A device's
  // offline notification (C_Online) is on from the start on a new virtual
  // accessory and, likely, on most of the owner's devices (90 of 1395
  // characteristics on 81 accessories, 2026-10-12-notifications-live):
  // listed one by one they would make the answer grow with the home, so
  // they are counted by room, with the call that lists them.
  #firstNotificationPage(base, serial, catalog, evaluated, selection) {
    const roomsById = new Map(catalog.rooms.map((room) => [room.id, room]));
    const { listed, extras } = listedServices(
      serial,
      catalog,
      evaluated,
      selection,
    );
    const entries = [];
    const offline = new Map();
    for (const item of listed) {
      for (const characteristic of item.service.characteristics ?? []) {
        if (!notifyOn(item.service, characteristic)) continue;
        // The information service offers only C_Online a notification.
        if (
          !selection.listOffline &&
          item.service.type === "AccessoryInformation"
        ) {
          const ref = roomRef(serial, item.accessory.roomId);
          const room = offline.get(ref) ?? {
            ref,
            name: roomsById.get(item.accessory.roomId)?.name ?? null,
            notifying: 0,
          };
          room.notifying += 1;
          offline.set(ref, room);
          continue;
        }
        entries.push(
          notificationEntry(serial, roomsById, item, characteristic),
        );
      }
    }
    const rooms = [...offline.values()];
    const snapshot = {
      id: randomBytes(8).toString("hex"),
      scope: selection.scope,
      expiresAt: Date.now() + SNAPSHOT_TTL_MS,
      size: entries.length,
      base,
      key: "notifications",
      entries,
      extras: {
        ...(rooms.length > 0
          ? {
              device_online: {
                notifying: rooms.reduce((sum, room) => sum + room.notifying, 0),
                rooms,
                next: {
                  tool: "find_devices",
                  arguments: { ...selection.args, include_technical: true },
                },
              },
            }
          : {}),
        ...extras,
      },
    };
    const page = buildListPage(snapshot, 0, selection);
    if (page.next) this.#remember(snapshot);
    return page;
  }

  // «Когда последний раз…», «почему вчера…»: one entry per listed device,
  // newest report first. Only accessory.get gives the time, so all the reads
  // and the order are settled here and next pages continue the same snapshot.
  // A light question lists the relays too: one of them may drive the lamp.
  async #firstLastReportPage(
    base,
    serial,
    catalog,
    evaluated,
    switches,
    selection,
  ) {
    const client = this.#client;
    const { listed, extras } = listedServices(
      serial,
      catalog,
      evaluated,
      selection,
    );
    const devices = devicesOf([...listed, ...switches]);
    const reads = await readLastReports(
      client,
      serial,
      devices.slice(0, LAST_REPORT_READS).map(({ id }) => id),
    );
    const reports = devices.map((device) =>
      lastReportOf(device, reads.get(device.id)),
    );
    const timed = reports.some(({ time }) => time !== undefined);
    // Read after the devices, which a hub slow to give its settings window
    // then does not hold back.
    const timeZone = timed
      ? await client.hubTimeZone(serial, Date.now() + client.timeoutMs)
      : null;
    const entries = lastReportEntries(serial, catalog, reports, timeZone);
    const count = (status) =>
      entries.filter((entry) => entry.last_report_status === status).length;
    const counts = {
      devices: entries.length,
      read: reports.filter(({ time }) => time !== undefined).length,
      unknown: count("unknown"),
      failed: count("read_failed"),
      not_read: count("not_read"),
    };
    const snapshot = {
      id: randomBytes(8).toString("hex"),
      scope: selection.scope,
      expiresAt: Date.now() + SNAPSHOT_TTL_MS,
      size: entries.length,
      base: {
        ...base,
        observed_at: latest([
          base.observed_at,
          ...[...reads.values()].map(({ observedAt }) => observedAt),
        ]),
        time_zone: timeZone,
      },
      key: "devices",
      entries,
      extras: {
        ...extras,
        reads: counts,
        limitations: lastReportLimitations(counts, timed, timeZone),
      },
    };
    const page = buildListPage(snapshot, 0, selection);
    if (page.next) this.#remember(snapshot);
    return page;
  }

  // The first page of a home_overview list or query; next pages continue
  // the same snapshot.
  #firstListPage(selection, { base, key, entries, extras }) {
    const snapshot = {
      id: randomBytes(8).toString("hex"),
      scope: selection.scope,
      expiresAt: Date.now() + SNAPSHOT_TTL_MS,
      size: entries.length,
      base,
      key,
      entries,
      extras,
    };
    const page = buildListPage(snapshot, 0, selection);
    if (page.next) this.#remember(snapshot);
    return page;
  }

  #continuePage(selection, cursor, build) {
    const decoded = decodeCursor(cursor, selection);
    const now = Date.now();
    for (const [id, snapshot] of this.#snapshots) {
      if (snapshot.expiresAt <= now) this.#snapshots.delete(id);
    }
    const snapshot = this.#snapshots.get(decoded.id);
    if (!snapshot) {
      throw new SprutHubError(
        "stale_cursor",
        "This cursor's snapshot has expired; start the read again.",
        `restart_${selection.tool}`,
        { next: { tool: selection.tool, arguments: selection.args } },
      );
    }
    if (snapshot.scope !== selection.scope) throw invalidCursor(selection);
    if (decoded.offset > snapshot.size) throw invalidCursor(selection);
    return build(snapshot, decoded.offset, selection);
  }

  #remember(snapshot) {
    this.#snapshots.set(snapshot.id, snapshot);
    while (this.#snapshots.size > SNAPSHOT_LIMIT) {
      this.#snapshots.delete(this.#snapshots.keys().next().value);
    }
  }
}

// ---- find_devices selection ------------------------------------------------

function findSelection(input, serial) {
  const home = homeRef(serial);
  if (input.notify === true && input.lastReport === true) {
    throw new SprutHubError(
      "invalid_find_filters",
      "notify and last_report answer different questions: ask for one of them in a call.",
      "change_find_filters",
    );
  }
  let roomId = null;
  if (input.roomRef !== undefined) {
    let parsed;
    try {
      parsed = parseEntityRef(input.roomRef);
    } catch {
      parsed = null;
    }
    if (parsed?.kind !== "room" || parsed.serial !== serial) {
      throw new SprutHubError(
        "invalid_room_ref",
        "room_ref must be a room ref of the selected home from home_overview.",
        "home_overview",
        { next: { tool: "home_overview", arguments: { home_ref: home } } },
      );
    }
    roomId = parsed.roomId;
  }
  const query = input.query ?? null;
  const words = query === null ? [] : queryWords(query);
  const otherWords = words.filter(({ word }) => !LIGHT_WORD.test(word));
  // A light question lists beside its answer the standalone relays and
  // sockets that match its filters without its light words.
  const lightQuestion =
    input.kind === "light" ||
    (input.kind === undefined && otherWords.length < words.length);
  const limit = input.limit ?? DEFAULT_LIMIT;
  const maxBytes = input.maxBytes ?? DEFAULT_MAX_BYTES;
  const args = {
    home_ref: home,
    ...(query === null ? {} : { query }),
    ...(roomId === null ? {} : { room_ref: input.roomRef }),
    ...(input.kind === undefined ? {} : { kind: input.kind }),
    ...(input.state === undefined ? {} : { state: input.state }),
    ...(input.values === undefined ? {} : { values: input.values }),
    ...(input.notify === true ? { notify: true } : {}),
    ...(input.lastReport === true ? { last_report: true } : {}),
    ...(input.includeTechnical === true ? { include_technical: true } : {}),
    ...(limit === DEFAULT_LIMIT ? {} : { limit }),
    ...(maxBytes === DEFAULT_MAX_BYTES ? {} : { max_bytes: maxBytes }),
  };
  return {
    tool: "find_devices",
    args,
    scope: JSON.stringify(args),
    homeRef: home,
    roomId,
    roomRef: input.roomRef ?? null,
    // Not part of args: once read, the catalog is fresh for next pages.
    refresh: input.refresh === true,
    query,
    words,
    stems: query === null ? null : words.map(({ stem }) => stem),
    // In a light question the light words name no device: every lamp that
    // matches the other words is listed, all lamps when none are left.
    lampStems:
      lightQuestion && query !== null
        ? otherWords.map(({ stem }) => stem)
        : null,
    lightQuestion,
    otherWords,
    kind: input.kind ?? null,
    state: input.state ?? null,
    // A state answer lists many services; by default each shows only what
    // the agent acts on (VALUES_OF_STATE), values=true shows all.
    values:
      input.values === false
        ? "none"
        : input.values === true || input.state === undefined
          ? "all"
          : "on_off",
    // A device's offline notification sits in its information service.
    notify: input.notify === true,
    lastReport: input.lastReport === true,
    includeTechnical: input.includeTechnical === true || input.notify === true,
    // A notification answer lists offline notifications one by one only on
    // request; otherwise it counts them by room.
    listOffline: input.notify === true && input.includeTechnical === true,
    limit,
    maxBytes,
    filtered:
      query !== null ||
      roomId !== null ||
      input.kind !== undefined ||
      input.state !== undefined ||
      input.notify === true ||
      input.lastReport === true,
  };
}

// The services that pass the filters. With a query, a service's names must
// match every word; in a light question a lamp need match only the words
// other than light words (lampStems).
function selectCandidates(catalog, selection) {
  const candidates = [];
  for (const accessory of catalog.accessories) {
    if (selection.roomId !== null && accessory.roomId !== selection.roomId) {
      continue;
    }
    for (const service of accessory.services ?? []) {
      const kind = serviceKind(service);
      if (kind === "technical" && !selection.includeTechnical) continue;
      // A device's offline notification sits in its information service,
      // which follows the kind of its device.
      const ofKind =
        kind === selection.kind ||
        (selection.notify &&
          service.type === "AccessoryInformation" &&
          (accessory.services ?? []).some(
            (other) => serviceKind(other) === selection.kind,
          ));
      if (selection.kind !== null && !ofKind) continue;
      if (selection.stems !== null) {
        const text = deviceText(service, accessory, catalog.rooms);
        const lamp =
          kind === "light" &&
          selection.lampStems !== null &&
          (selection.lampStems.length === 0 ||
            matchesStems(selection.lampStems, text));
        if (!lamp && !matchesStems(selection.stems, text)) continue;
      }
      candidates.push({
        accessory,
        service,
        kind,
        appliance: applianceOf(service, accessory),
      });
    }
  }
  return candidates;
}

// For a light question: the relays and sockets that are not an appliance's
// settings and match its filters without the light words, apart from those
// the answer lists. A relay's name need not say that it drives a lamp; the
// agent reads the names.
function switchCandidates(catalog, selection, candidates) {
  // A notification answer lists what notifies, not what may drive a lamp.
  if (!selection.lightQuestion || selection.notify) return [];
  const listed = new Set(
    candidates.map(
      ({ accessory, service }) => `${accessory.id}/${service.sId}`,
    ),
  );
  const stems = selection.otherWords.map(({ stem }) => stem);
  return selectCandidates(catalog, {
    ...selection,
    kind: "switch",
    stems: stems.length > 0 ? stems : null,
  }).filter(
    ({ accessory, service, appliance }) =>
      appliance === null && !listed.has(`${accessory.id}/${service.sId}`),
  );
}

// The switches section of a light answer: how many, how many of them with
// unknown on/off, the first few with their On ref, and the call that lists
// them all.
function switchesSection(serial, catalog, items, selection) {
  const roomsById = new Map(catalog.rooms.map((room) => [room.id, room]));
  const roomOrder = new Map(catalog.rooms.map(({ id }, index) => [id, index]));
  const orderOf = ({ accessory }) =>
    roomOrder.get(accessory.roomId) ?? catalog.rooms.length;
  const { query: _query, ...args } = selection.args;
  const unknown = items.filter(onUnknown).length;
  return {
    total: items.length,
    ...(unknown > 0 ? { on_unknown_total: unknown } : {}),
    entries: [...items]
      .sort((left, right) => orderOf(left) - orderOf(right))
      .slice(0, SWITCH_LIMIT)
      .map((item) => switchEntry(serial, roomsById, item)),
    note: "Relays and sockets matching the other filters, not settings of an appliance; some may drive lamps: decide by name.",
    next: {
      tool: "find_devices",
      arguments: {
        ...args,
        ...(selection.otherWords.length > 0
          ? {
              query: selection.otherWords.map(({ word }) => word).join(" "),
            }
          : {}),
        kind: "switch",
      },
    },
  };
}

function switchEntry(serial, roomsById, item) {
  const { accessory, service, onState: on } = item;
  const onControl = (service.characteristics ?? []).find(
    ({ control }) => (control?.type ?? control?.key) === "On",
  );
  return {
    ref: serviceRef(serial, accessory.id, service.sId),
    name: service.name,
    device: accessory.name,
    room: roomsById.get(accessory.roomId)?.name ?? null,
    ...(on?.applicable ? { on: on.on } : {}),
    ...(onUnknown(item) ? { on_unknown: on.reason } : {}),
    ...(onControl?.control.write === true
      ? {
          on_ref: characteristicRef(
            serial,
            accessory.id,
            service.sId,
            onControl.cId,
          ),
        }
      : {}),
  };
}

// The section as a page shows it: at most limit entries, and the call for
// the rest only when some are left out.
function switchesOnPage({ next, ...section }, limit) {
  const entries = section.entries.slice(0, limit);
  return {
    ...section,
    entries,
    ...(entries.length < section.total ? { next } : {}),
  };
}

// Why a query of several words found nothing: how many services the query
// matches before a state filter, and how many names each word matches
// alone, with the other filters.
function queryWordMatches(catalog, selection, evaluated) {
  return {
    matching_all: evaluated.length,
    matching_each: Object.fromEntries(
      selection.words.map(({ word, stem }) => [
        word,
        selectCandidates(catalog, {
          ...selection,
          stems: [stem],
          lampStems: null,
        }).length,
      ]),
    ),
  };
}

// Whether a relay stays in the switches section under a state filter: its
// on/off or availability matches, or its on/off is unknown. An unknown
// relay may be on; its entry says so instead of dropping it.
function keepsSwitch(item, state) {
  if (state === "on" || state === "off") {
    return onUnknown(item) || item.onState?.on === (state === "on");
  }
  if (state === "unavailable") return item.available === false;
  return true;
}

// The services an answer lists after the notify and state filters, grouped
// by room in the home's room order (the hub may list devices of one room
// apart; rooms missing from the room list come last), with what the state
// filter set aside.
function listedServices(serial, catalog, evaluated, selection) {
  const stateFilter = selection.state;
  const listed = [];
  const notEvaluated = [];
  const notApplicable = {};
  let deviceFunctions = 0;
  for (const item of evaluated) {
    if (selection.notify && !notifies(item)) continue;
    // An appliance's own setting is not a device that is on, off or
    // unavailable of its own.
    if (stateFilter !== null && item.appliance !== null) {
      deviceFunctions += 1;
      continue;
    }
    if (stateFilter === "on" || stateFilter === "off") {
      if (!item.onState.applicable) {
        notApplicable[item.kind] = (notApplicable[item.kind] ?? 0) + 1;
        continue;
      }
      if (item.onState.on === null) {
        notEvaluated.push({
          ref: serviceRef(serial, item.accessory.id, item.service.sId),
          name: item.service.name,
          device: item.accessory.name,
          type: item.service.type,
          reason: item.onState.reason,
        });
        continue;
      }
      if (item.onState.on !== (stateFilter === "on")) continue;
    } else if (stateFilter === "unavailable") {
      if (item.available !== false) continue;
    }
    listed.push(item);
  }
  const roomOrder = new Map(catalog.rooms.map(({ id }, index) => [id, index]));
  const orderOf = ({ accessory }) =>
    roomOrder.get(accessory.roomId) ?? catalog.rooms.length;
  listed.sort((left, right) => orderOf(left) - orderOf(right));
  return {
    listed,
    extras: {
      ...(stateFilter === "on" || stateFilter === "off"
        ? {
            not_evaluated: notEvaluated.slice(0, NOT_EVALUATED_LIMIT),
            not_evaluated_total: notEvaluated.length,
            not_applicable: notApplicable,
          }
        : {}),
      ...(deviceFunctions > 0 ? { device_functions: deviceFunctions } : {}),
      ...(listed.length === 0 && selection.words.length > 1
        ? { query_words: queryWordMatches(catalog, selection, evaluated) }
        : {}),
    },
  };
}

// One notification of a notification answer: the characteristic's ref and
// type (a C_* type with its name, which the type does not explain), and the
// names of its service, device and room. Its value is one get_entity away.
function notificationEntry(serial, roomsById, item, characteristic) {
  const { accessory, service } = item;
  const control = characteristic.control;
  const names = {
    service: service.name,
    device: accessory.name,
    room: roomsById.get(accessory.roomId)?.name ?? null,
  };
  if (isSensitiveNativeNode(control)) {
    return { redacted: true, reason: "sensitive_native_data", ...names };
  }
  const type = control.type ?? control.key;
  return {
    ref: characteristicRef(
      serial,
      accessory.id,
      service.sId,
      characteristic.cId,
    ),
    type,
    ...(type.startsWith("C_") ? { name: control.name } : {}),
    ...names,
  };
}

// Whether a service has a characteristic whose SprutHub notification is on.
function notifies({ service }) {
  return (service.characteristics ?? []).some((characteristic) =>
    notifyOn(service, characteristic),
  );
}

// Whether a characteristic's SprutHub notification is on, for a
// notification answer, whose values come from accessory.get. Other answers
// read accessory lists, which never report it, and show none.
function notifyOn(service, characteristic) {
  return (
    characteristicNotifyOffered(service, characteristic) &&
    characteristicNotifyOn(characteristic) === true
  );
}

function onUnknown({ onState }) {
  return onState?.applicable === true && onState.on === null;
}

function hasRoom(catalog, selection) {
  return catalog.rooms.some(({ id }) => id === selection.roomId);
}

function deviceText(service, accessory, rooms) {
  const room = rooms.find(({ id }) => id === accessory.roomId);
  return `${service.name} ${accessory.name} ${room?.name ?? ""}`;
}

// When the hub last reported what an answer shows: the latest read or event
// of the candidates' accessories, of all accessories without candidates,
// and the whole read of the home.
function latestObservation(catalog, candidates = null) {
  const ids =
    candidates === null
      ? [...catalog.accessoryObservedAt.keys()]
      : accessoryIdsOf(candidates);
  return latest([
    catalog.observedAt,
    ...ids.map((id) => catalog.accessoryObservedAt.get(id)),
  ]);
}

function accessoryIdsOf(candidates) {
  return [...new Set(candidates.map(({ accessory }) => accessory.id))];
}

// accessory.get of each accessory, NOTIFY_READ_CONCURRENCY at a time, each
// with its own timeout: one deadline for a whole home of reads would cut a
// large home short. An accessory gone from the hub reads as null.
async function readEachAccessory(client, serial, ids) {
  const reads = new Array(ids.length);
  let next = 0;
  let failed = false;
  const worker = async () => {
    while (!failed && next < ids.length) {
      const index = next++;
      try {
        reads[index] = await client.nativeAccessory(
          serial,
          ids[index],
          Date.now() + client.timeoutMs,
        );
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };
  await Promise.all(
    Array.from(
      { length: Math.min(NOTIFY_READ_CONCURRENCY, ids.length) },
      worker,
    ),
  );
  return reads;
}

// The devices of listed services, each once, with the names of its services
// that were listed.
function devicesOf(items) {
  const devices = new Map();
  for (const { accessory, service, available } of items) {
    const device = devices.get(accessory.id) ?? {
      id: accessory.id,
      name: accessory.name,
      roomId: accessory.roomId,
      available,
      services: [],
    };
    device.services.push(service.name);
    devices.set(accessory.id, device);
  }
  return [...devices.values()];
}

// accessory.get of each device, as readEachAccessory, but one failed read
// costs only its own device: the map holds its error, and has no entry for a
// device whose read was not started.
async function readLastReports(client, serial, ids) {
  const reads = new Map();
  const stopAt = Date.now() + LAST_REPORT_READ_TIMEOUTS * client.timeoutMs;
  let next = 0;
  const worker = async () => {
    while (next < ids.length && Date.now() < stopAt) {
      const id = ids[next++];
      try {
        reads.set(
          id,
          await client.nativeAccessory(
            serial,
            id,
            Date.now() + client.timeoutMs,
          ),
        );
      } catch (error) {
        if (!(error instanceof SprutHubError)) throw error;
        reads.set(id, { error });
      }
    }
  };
  await Promise.all(
    Array.from(
      { length: Math.min(NOTIFY_READ_CONCURRENCY, ids.length) },
      worker,
    ),
  );
  return reads;
}

// A device with its read's outcome: time when the hub gave one, else why not.
function lastReportOf(device, read) {
  if (read === undefined) return { device, status: "not_read" };
  if (read.error) {
    return { device, status: "read_failed", readError: read.error.code };
  }
  if (read.accessory === null) {
    return { device, status: "read_failed", readError: "entity_not_found" };
  }
  const time = lastReportMs(read.accessory);
  return time === null ? { device, status: "unknown" } : { device, time };
}

// Devices with a time, newest first, then the others: unknown, failed, not
// read. The order is fixed before paging, and a moment's count covers the
// whole answer, so a page that splits a moment does not hide its devices.
function lastReportEntries(serial, catalog, reports, timeZone) {
  const roomsById = new Map(catalog.rooms.map((room) => [room.id, room]));
  const timed = reports
    .filter(({ time }) => time !== undefined)
    .sort((left, right) => right.time - left.time);
  const moments = reportedTogether(timed);
  const identity = ({ id, name, roomId, available, services }) => ({
    ref: accessoryRef(serial, id),
    name,
    room: roomsById.get(roomId)?.name ?? null,
    ...(available === null ? {} : { available }),
    services,
  });
  const ofStatus = (status) =>
    reports
      .filter((report) => report.status === status)
      .map(({ device, readError }) => {
        const ref = accessoryRef(serial, device.id);
        return {
          ...identity(device),
          last_report_at: null,
          last_report_status: status,
          ...(readError === undefined
            ? {}
            : {
                read_error: readError,
                next: { tool: "get_entity", arguments: { entity_ref: ref } },
              }),
        };
      });
  return [
    ...timed.map((report) => ({
      ...identity(report.device),
      last_report_at: zonedTimestamp(report.time, timeZone),
      ...(moments.has(report)
        ? { reported_together: moments.get(report) }
        : {}),
    })),
    ...ofStatus("unknown"),
    ...ofStatus("read_failed"),
    ...ofStatus("not_read"),
  ];
}

// Reports newest first to the moments of two or more devices they belong to:
// their number among such moments and how many devices each has.
function reportedTogether(timed) {
  const moments = new Map();
  let group = 0;
  for (let start = 0; start < timed.length; ) {
    let end = start + 1;
    while (
      end < timed.length &&
      timed[end - 1].time - timed[end].time <= REPORTED_TOGETHER_SECONDS * 1_000
    ) {
      end += 1;
    }
    if (end - start > 1) {
      group += 1;
      for (const report of timed.slice(start, end)) {
        moments.set(report, { group, devices: end - start });
      }
    }
    start = end;
  }
  return moments;
}

function lastReportLimitations(counts, timed, timeZone) {
  return [
    `${LAST_REPORT_MEANING} So say when the hub last heard from a device, not what the device did then.`,
    `reported_together: a run of last reports, each within ${REPORTED_TOGETHER_SECONDS} seconds of the next. That suggests the devices acted together and does not show why; a device that reports often can fall in by chance.`,
    ...(timed && timeZone === null ? [UTC_TIMES_LIMITATION] : []),
    ...(counts.not_read > 0
      ? [
          `One call reads at most ${LAST_REPORT_READS} devices and stops on a slow hub. For those with status not_read, narrow by room_ref, kind or query.`,
        ]
      : []),
  ];
}

// What decides a matched service: its kind, availability and on/off from
// the fresh accessory when values were read, else from the catalog.
function evaluateCandidate(candidate, values) {
  const fresh = values?.get(candidate.accessory.id);
  const service =
    fresh?.services?.find(({ sId }) => sId === candidate.service.sId) ??
    candidate.service;
  const accessory = fresh ?? candidate.accessory;
  return {
    accessory,
    service,
    kind: candidate.kind,
    appliance: candidate.appliance,
    valuesRead: fresh !== undefined,
    available: fresh === undefined ? null : fresh.online,
    onState:
      fresh === undefined ? null : onState(candidate.kind, fresh, service),
  };
}

function roomSummary(serial, catalog, evaluated) {
  const rows = new Map(
    catalog.rooms.map((room) => [
      room.id,
      {
        ref: roomRef(serial, room.id),
        name: room.name,
        services: 0,
        on: 0,
        unavailable: 0,
      },
    ]),
  );
  for (const item of evaluated) {
    const roomId = item.accessory.roomId;
    if (!rows.has(roomId)) {
      rows.set(roomId, {
        ref: roomRef(serial, roomId),
        name: null,
        metadata_status: "missing",
        services: 0,
        on: 0,
        unavailable: 0,
      });
    }
    const row = rows.get(roomId);
    row.services += 1;
    if (item.appliance !== null) continue;
    if (item.onState?.on === true) row.on += 1;
    if (item.available === false) row.unavailable += 1;
  }
  const rooms = [...rows.values()];
  return {
    services: rooms.reduce((sum, row) => sum + row.services, 0),
    on: rooms.reduce((sum, row) => sum + row.on, 0),
    unavailable: rooms.reduce((sum, row) => sum + row.unavailable, 0),
    rooms,
  };
}

function deviceEntry(serial, item) {
  const battery = item.valuesRead ? batteryPercent(item.accessory) : null;
  return {
    ref: accessoryRef(serial, item.accessory.id),
    name: item.accessory.name,
    ...(item.valuesRead ? { available: item.available } : {}),
    ...(battery === null ? {} : { battery_percent: battery }),
  };
}

function serviceEntry(serial, item, selection) {
  const { accessory, service, onState: on } = item;
  const ref = serviceRef(serial, accessory.id, service.sId);
  const values =
    selection.values !== "none" && item.valuesRead
      ? characteristicValues(
          serial,
          accessory,
          service,
          selection.values === "on_off"
            ? [on?.basis, ...VALUES_OF_STATE]
            : null,
        )
      : [];
  return {
    ref,
    name: service.name,
    type: service.type,
    kind: item.kind,
    ...(item.appliance === null
      ? {}
      : {
          function_of: {
            kind: serviceKind(item.appliance),
            service_ref: serviceRef(serial, accessory.id, item.appliance.sId),
          },
        }),
    ...(service.visible === false ? { hidden: true } : {}),
    ...(on?.applicable
      ? {
          on: on.on,
          ...(on.basis ? { on_basis: on.basis } : {}),
          ...(on.on === null ? { on_unknown: on.reason } : {}),
        }
      : {}),
    // A sensor, cover or button has no on/off value for a state answer to
    // show; its refs stay so the agent can still read it.
    ...(values.length > 0
      ? { values }
      : { characteristics: characteristicRefs(serial, accessory, service) }),
  };
}

// Besides the on/off characteristic (on_basis), the values a state answer
// shows by default: a lamp's color, a relay's load and a thermostat's
// temperatures are one call away with values=true. The owner's 11 lamps on
// with every value were 13-15 KB on 2026-09-24, most of it color.
const VALUES_OF_STATE = ["Brightness"];

// Readable values of a service; with types, only those types.
function characteristicValues(serial, accessory, service, types = null) {
  return (service.characteristics ?? [])
    .filter(
      ({ control }) =>
        control.read === true &&
        !isNameControl(control) &&
        (types === null || types.includes(control.type ?? control.key)),
    )
    .map((characteristic) => {
      const control = characteristic.control;
      if (isSensitiveNativeNode(control)) {
        return { redacted: true, reason: "sensitive_native_data" };
      }
      const type = control.type ?? control.key;
      const typed = extractTypedValue(control.value);
      return {
        type,
        // The hub's own C_* types are not self-explanatory without a name.
        ...(type.startsWith("C_") ? { name: control.name } : {}),
        value: typed.found ? sanitizeNativeData(typed.value) : null,
        ...(typed.found ? {} : { value_status: "unknown" }),
        ...(typeof control.unit === "string" ? { unit: control.unit } : {}),
        ...(control.validValues
          ? { enum: matchEnumValue(control.validValues, typed) }
          : {}),
        ...(control.write === true ||
        virtuallyWritable(accessory, service, control, { listed: true })
          ? { writable: true }
          : {}),
        ref: characteristicRef(
          serial,
          accessory.id,
          service.sId,
          characteristic.cId,
        ),
      };
    });
}

function characteristicRefs(serial, accessory, service) {
  return (service.characteristics ?? [])
    .filter(
      ({ control }) =>
        (control.read === true || control.write === true) &&
        !isNameControl(control),
    )
    .map((characteristic) =>
      isSensitiveNativeNode(characteristic.control)
        ? { redacted: true, reason: "sensitive_native_data" }
        : {
            type: characteristic.control.type ?? characteristic.control.key,
            ...(characteristic.control.write === true ||
            virtuallyWritable(accessory, service, characteristic.control, {
              listed: true,
            })
              ? { writable: true }
              : {}),
            ref: characteristicRef(
              serial,
              accessory.id,
              service.sId,
              characteristic.cId,
            ),
          },
    );
}

function isNameControl(control) {
  return (control.type ?? control.key) === "Name";
}

function batteryPercent(accessory) {
  for (const service of accessory.services ?? []) {
    if (service.type !== "BatteryService") continue;
    const level = service.characteristics?.find(
      ({ control }) => control?.type === "BatteryLevel",
    )?.control;
    const typed = extractTypedValue(level?.value);
    if (typed.found && typeof typed.value === "number") return typed.value;
  }
  return null;
}

// ---- pages -----------------------------------------------------------------

// One page of a snapshot: up to limit services from offset, grouped by room
// and device, within max_bytes. Rooms after the page are listed with a
// drill-down call; optional parts shrink first when a page would not fit.
function buildPage(snapshot, offset, selection) {
  let end = Math.min(offset + 1, snapshot.slots.length);
  let page = assemblePage(snapshot, offset, end, selection, 0);
  for (let level = 1; bytes(page) > selection.maxBytes && level <= 3; level++) {
    page = assemblePage(snapshot, offset, end, selection, level);
  }
  // Even the most compact page of one service is over max_bytes: return it,
  // since the continuation must advance, and say so.
  if (bytes(page) > selection.maxBytes) {
    return { ...page, max_bytes_exceeded: true };
  }
  while (end < snapshot.slots.length && end - offset < selection.limit) {
    const candidate = assemblePage(snapshot, offset, end + 1, selection, 0);
    if (bytes(candidate) > selection.maxBytes) break;
    page = candidate;
    end += 1;
  }
  return page;
}

function assemblePage(snapshot, offset, end, selection, compaction) {
  const { slots } = snapshot;
  const rooms = [];
  for (const slot of slots.slice(offset, end)) {
    let room = rooms.at(-1);
    if (room?.ref !== slot.room.ref) {
      room = {
        ...slot.room,
        matches: snapshot.roomMatches.get(slot.room.ref),
        devices: [],
      };
      rooms.push(room);
    }
    let device = room.devices.at(-1);
    if (device?.ref !== slot.device.ref) {
      device = { ...slot.device, services: [] };
      room.devices.push(device);
    }
    device.services.push(
      compaction >= 3 ? withoutValues(slot.service) : slot.service,
    );
  }
  const remaining = countBy(slots.slice(end), ({ room }) => room.ref);
  const remainingRooms = [...remaining]
    .slice(0, compaction >= 2 ? 3 : REMAINING_ROOM_LIMIT)
    .map(([ref, count]) => {
      const room = slots.find((slot) => slot.room.ref === ref).room;
      return {
        ref,
        name: room.name,
        remaining: count,
        ...(compaction >= 1
          ? {}
          : {
              next: {
                tool: "find_devices",
                arguments: { ...selection.args, room_ref: ref },
              },
            }),
      };
    });
  const extras = { ...snapshot.extras };
  if (compaction >= 2 && extras.not_evaluated) {
    extras.not_evaluated = extras.not_evaluated.slice(0, 3);
  }
  if (extras.switches) {
    extras.switches = switchesOnPage(
      extras.switches,
      compaction >= 2 ? 3 : SWITCH_LIMIT,
    );
  }
  return {
    ...snapshot.base,
    total: slots.length,
    returned: end - offset,
    rooms,
    ...extras,
    ...(remainingRooms.length > 0
      ? {
          remaining_rooms: remainingRooms,
          remaining_rooms_total: remaining.size,
        }
      : {}),
    next:
      end < slots.length
        ? {
            tool: "find_devices",
            arguments: {
              ...selection.args,
              cursor: encodeCursor(snapshot.id, end),
            },
          }
        : null,
  };
}

function withoutValues(service) {
  const {
    values: _values,
    characteristics: _characteristics,
    ...rest
  } = service;
  return {
    ...rest,
    values_omitted: "exceeds_max_bytes",
    next: { tool: "get_entity", arguments: { entity_ref: service.ref } },
  };
}

function encodeCursor(id, offset) {
  return Buffer.from(JSON.stringify({ v: 1, id, offset })).toString(
    "base64url",
  );
}

function decodeCursor(cursor, selection) {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, "base64url").toString());
    if (
      parsed?.v === 1 &&
      typeof parsed.id === "string" &&
      Number.isSafeInteger(parsed.offset) &&
      parsed.offset > 0
    ) {
      return parsed;
    }
  } catch {}
  throw invalidCursor(selection);
}

function invalidCursor(selection) {
  return new SprutHubError(
    "invalid_cursor",
    `Use the cursor returned by ${selection.tool} with the same filters.`,
    `restart_${selection.tool}`,
    { next: { tool: selection.tool, arguments: selection.args } },
  );
}

function bytes(value) {
  return Buffer.byteLength(JSON.stringify(value));
}

function countBy(items, key) {
  const counts = new Map();
  for (const item of items) {
    counts.set(key(item), (counts.get(key(item)) ?? 0) + 1);
  }
  return counts;
}

function byId(accessories) {
  return new Map(accessories.map((accessory) => [accessory.id, accessory]));
}

function latest(values) {
  return values
    .filter(Boolean)
    .reduce(
      (best, value) => (best === null || value > best ? value : best),
      null,
    );
}

// ---- overview helpers and name matching -----------------------------------

function parseHomeArgument(ref) {
  const parsed = parseEntityRef(ref);
  if (parsed.kind !== "home") {
    throw new SprutHubError(
      "invalid_entity_ref",
      "home_ref must be a home reference returned by home_overview.",
      "home_overview",
      { next: { tool: "home_overview", arguments: {} } },
    );
  }
  return parsed.serial;
}

function homeNotFound() {
  return new SprutHubError(
    "home_not_found",
    "The selected SprutHub home is not available to this account.",
    "home_overview",
    { next: { tool: "home_overview", arguments: {} } },
  );
}

function roomNotFound(selection) {
  return new SprutHubError(
    "room_not_found",
    "The selected SprutHub room was not found.",
    "home_overview",
    {
      next: {
        tool: "home_overview",
        arguments: { home_ref: selection.homeRef },
      },
    },
  );
}

// Rooms in the hub's order with their accessory counts. Accessories whose
// room is not in the room list keep their room ref without a name.
function roomsWithDeviceCounts(serial, rooms, accessories) {
  const counts = new Map();
  for (const { roomId } of accessories) {
    counts.set(roomId, (counts.get(roomId) ?? 0) + 1);
  }
  const known = new Set(rooms.map(({ id }) => id));
  return [
    ...rooms.toSorted(compareRooms).map((room) => ({
      ref: roomRef(serial, room.id),
      name: room.name,
      device_count: counts.get(room.id) ?? 0,
      ...(room.visible === false ? { hidden: true } : {}),
    })),
    ...[...counts]
      .filter(([roomId]) => !known.has(roomId))
      .map(([roomId, count]) => ({
        ref: roomRef(serial, roomId),
        name: null,
        metadata_status: "missing",
        device_count: count,
      })),
  ];
}

function scenarioCounts(scenarios) {
  const byType = {};
  for (const { summary } of scenarios) {
    byType[summary.type] ??= { active: 0, inactive: 0 };
    byType[summary.type][summary.active ? "active" : "inactive"] += 1;
  }
  return { total: scenarios.length, by_type: byType };
}

// device_search marks a running controller that can search for new
// devices (device_search).
function extensionSummary({
  ref,
  name,
  type,
  state,
  enabled,
  device_search: deviceSearch,
}) {
  return {
    ref,
    name,
    type,
    state,
    enabled,
    ...(deviceSearch ? { device_search: deviceSearch } : {}),
  };
}

function scenarioEntry({ summary, native }) {
  return {
    ref: summary.ref,
    name: summary.name,
    type: summary.type,
    active: summary.active,
    on_start: summary.on_start,
    sync: summary.sync,
    execution_error: native.error === true,
  };
}

// ---- home_overview lists ---------------------------------------------------

// type filters scenarios and extensions; active and error only scenarios.
// limit and cursor page a list or a query, never the overview itself.
function checkOverviewInput(input) {
  const allowed =
    input.list === "scenarios"
      ? ["type", "active", "error"]
      : input.list === "extensions" || input.list === "catalog"
        ? ["type"]
        : [];
  const refused = ["type", "active", "error"].filter(
    (filter) => input[filter] !== undefined && !allowed.includes(filter),
  );
  if (refused.length > 0) {
    throw new SprutHubError(
      "invalid_filter",
      `${refused.join(", ")} filter a list: type, active and error the scenarios (list=scenarios), type also the extensions (list=extensions) and catalog (list=catalog).`,
      "home_overview",
      {
        next: {
          tool: "home_overview",
          arguments: overviewArgs(
            { ...input, list: "scenarios" },
            input.homeRef ?? null,
          ),
        },
      },
    );
  }
  if (
    input.list === undefined &&
    input.query === undefined &&
    (input.limit !== undefined || input.cursor !== undefined)
  ) {
    throw new SprutHubError(
      "invalid_filter",
      "limit and cursor page a list (list=scenarios, rooms, extensions, dashboards or catalog) or a query.",
      "home_overview",
    );
  }
}

function overviewArgs(input, home) {
  return {
    ...(home === null ? {} : { home_ref: home }),
    ...(input.list === undefined ? {} : { list: input.list }),
    ...(input.query === undefined ? {} : { query: input.query }),
    ...(input.type === undefined ? {} : { type: input.type }),
    ...(input.active === undefined ? {} : { active: input.active }),
    ...(input.error === undefined ? {} : { error: input.error }),
    ...(input.limit === undefined ? {} : { limit: input.limit }),
  };
}

function overviewSelection(input, serial) {
  const args = overviewArgs(input, homeRef(serial));
  const list = input.list ?? null;
  return {
    tool: "home_overview",
    args,
    scope: JSON.stringify(["home_overview", args]),
    list,
    query: input.query ?? null,
    type: input.type ?? null,
    active: input.active ?? null,
    error: input.error ?? null,
    limit: input.limit ?? (list === null ? MATCH_LIMIT : LIST_LIMIT),
  };
}

// The entries a list or a query pages through: a list in the hub's order,
// or ranked by the query; a query without list mixes rooms, scenarios and
// extensions with their kind.
function overviewEntries(
  selection,
  { serial, roomList, scenarios, extensions, dashboards, catalogTemplates },
) {
  const sameType = (type) =>
    selection.type === null ||
    type.toLocaleLowerCase("en") === selection.type.toLocaleLowerCase("en");
  const lists = {
    rooms: () => roomList,
    scenarios: () =>
      scenarios
        .filter(
          ({ summary, native }) =>
            sameType(summary.type) &&
            (selection.active === null ||
              summary.active === selection.active) &&
            (selection.error === null ||
              (native.error === true) === selection.error),
        )
        .map(scenarioEntry),
    extensions: () =>
      extensions.filter(({ type }) => sameType(type)).map(extensionSummary),
    dashboards: () =>
      dashboards.map((dashboard) => dashboardEntry(serial, dashboard)),
    catalog: () =>
      (catalogTemplates ?? []).map((entry) => catalogEntry(serial, entry)),
  };
  if (selection.list !== null) {
    const entries = lists[selection.list]();
    // list=catalog passes query as server-side search to catalog.list; items
    // do not have a .name field so rankMatches would drop them.
    if (selection.list === "catalog") return entries;
    return selection.query === null
      ? entries
      : rankMatches(selection.query, entries);
  }
  return rankMatches(selection.query, [
    ...roomList.map((room) => ({ kind: "room", ...room })),
    ...scenarios.map((scenario) => ({
      kind: "scenario",
      ...scenarioEntry(scenario),
    })),
    ...extensions.map((extension) => ({
      kind: "extension",
      ...extensionSummary(extension),
    })),
  ]);
}

async function readCatalogList(client, serial, { type, query, deadline }) {
  let filter;
  let typesObservedAt = null;
  if (type !== null) {
    const resolved = await resolveCatalogTypeFilter(
      client,
      serial,
      type,
      deadline,
    );
    filter = resolved.filter;
    typesObservedAt = resolved.observedAt;
  }
  const listed = await client.nativeCatalogList(
    {
      ...(filter ? { filter } : {}),
      ...(query !== null ? { search: query } : {}),
    },
    { serial, deadline },
  );
  return {
    catalogs: listed.catalogs,
    observedAt: latest([typesObservedAt, listed.observedAt]),
  };
}

async function resolveCatalogTypeFilter(client, serial, rawType, deadline) {
  const trimmed = rawType.trim();
  if (trimmed.includes(":")) {
    const parts = trimmed.split(":");
    if (parts.length !== 2 || !parts[0] || !parts[1]) {
      throw invalidCatalogTypeFilter(rawType);
    }
    const store = parts[0].toUpperCase();
    const types = await client.nativeCatalogTypes(serial, deadline);
    const validStores = new Set([...CATALOG_STORE_SET, ...types.stores]);
    if (!validStores.has(store)) {
      throw invalidCatalogTypeFilter(rawType, types);
    }
    const controller = matchCatalogController(parts[1], types.controllers);
    if (!controller) {
      throw invalidCatalogTypeFilter(rawType, types);
    }
    return {
      filter: { stores: [store], controllers: [controller] },
      observedAt: types.observedAt,
    };
  }
  const upper = trimmed.toUpperCase();
  if (CATALOG_STORE_SET.has(upper)) {
    return { filter: { stores: [upper] }, observedAt: null };
  }
  const types = await client.nativeCatalogTypes(serial, deadline);
  if (types.stores.includes(upper)) {
    return { filter: { stores: [upper] }, observedAt: types.observedAt };
  }
  const controller = matchCatalogController(trimmed, types.controllers);
  if (controller) {
    return {
      filter: { controllers: [controller] },
      observedAt: types.observedAt,
    };
  }
  throw invalidCatalogTypeFilter(rawType, types);
}

function matchCatalogController(candidate, controllers) {
  const needle = candidate.toLocaleLowerCase("en");
  return (
    controllers.find((entry) => entry === candidate) ??
    controllers.find((entry) => entry.toLocaleLowerCase("en") === needle) ??
    null
  );
}

function invalidCatalogTypeFilter(rawType, types = null) {
  const stores = types?.stores?.length ? types.stores : [...CATALOG_STORE_SET];
  const controllers = types?.controllers ?? [];
  const controllersText =
    controllers.length > 0 ? ` Controllers: ${controllers.join(", ")}.` : "";
  return new SprutHubError(
    "invalid_filter",
    `Invalid catalog type filter "${rawType}". Use a store (${stores.join(", ")}), a controller, or "STORE:controller".${controllersText}`,
    "home_overview",
    {
      stores,
      ...(controllers.length > 0 ? { controllers } : {}),
    },
  );
}

function catalogEntry(serial, item) {
  const errorText =
    typeof item.error === "string" && item.error.trim().length > 0
      ? redactSensitiveText(item.error)
      : undefined;
  return {
    ref: catalogRef(serial, item.store, item.controller, item.file),
    store: item.store,
    controller: item.controller,
    file: item.file,
    active: item.active === true,
    manufacturer:
      typeof item.manufacturer === "string"
        ? redactSensitiveText(item.manufacturer)
        : null,
    model:
      typeof item.model === "string" ? redactSensitiveText(item.model) : null,
    manufacturer_ids: Array.isArray(item.manufacturerIds)
      ? item.manufacturerIds
          .filter((entry) => typeof entry === "string")
          .map((entry) => redactSensitiveText(entry))
      : [],
    model_ids: Array.isArray(item.modelIds)
      ? item.modelIds
          .filter((entry) => typeof entry === "string")
          .map((entry) => redactSensitiveText(entry))
      : [],
    catalog_id: typeof item.catalogId === "number" ? item.catalogId : null,
    device_count: typeof item.deviceCount === "number" ? item.deviceCount : 0,
    available_services: normalizeCatalogAvailableServices(
      item.availableServices,
    ),
    ...(errorText !== undefined ? { error: errorText } : {}),
  };
}

function dashboardEntry(serial, dashboard) {
  const hasColumns = Array.isArray(dashboard.columns);
  return {
    ref: dashboardRef(serial, dashboard.id),
    id: dashboard.id,
    name: redactSensitiveText(dashboard.name ?? ""),
    order: dashboard.order ?? 0,
    ...(hasColumns
      ? {
          column_count: dashboard.columns.length,
          widget_count: dashboard.columns.reduce(
            (sum, column) => sum + (column.widgets?.length ?? 0),
            0,
          ),
        }
      : {}),
  };
}

// How many services a name query matches, with the find_devices call that
// lists them: counted as that call selects them, so a light word classifies
// the question there too, and the relays it lists beside the lamps count
// apart.
function deviceMatchesHint(serial, query, catalog) {
  const selection = findSelection({ query }, serial);
  const candidates = selectCandidates(catalog, selection);
  const switches = switchCandidates(catalog, selection, candidates).length;
  return candidates.length + switches > 0
    ? {
        devices: {
          matches: candidates.length,
          ...(switches > 0 ? { switches } : {}),
          next: { tool: "find_devices", arguments: selection.args },
        },
      }
    : {};
}

// One page of a list snapshot: up to limit entries from offset within
// max_bytes (find_devices) or LIST_PAGE_BYTES, at least one; a page of one
// entry over max_bytes says so.
function buildListPage(snapshot, offset, selection) {
  const { entries } = snapshot;
  const maxBytes = selection.maxBytes ?? LIST_PAGE_BYTES;
  const page = (end) => ({
    ...snapshot.base,
    total: entries.length,
    returned: end - offset,
    [snapshot.key]: entries.slice(offset, end),
    ...snapshot.extras,
    next:
      end < entries.length
        ? {
            tool: selection.tool,
            arguments: {
              ...selection.args,
              cursor: encodeCursor(snapshot.id, end),
            },
          }
        : null,
  });
  let end = Math.min(offset + 1, entries.length);
  while (
    end < entries.length &&
    end - offset < selection.limit &&
    bytes(page(end + 1)) <= maxBytes
  ) {
    end += 1;
  }
  const result = page(end);
  return selection.maxBytes !== undefined && bytes(result) > maxBytes
    ? { ...result, max_bytes_exceeded: true }
    : result;
}

// FAILED is always a problem; any other state than LOADED of an enabled
// extension is shown too. A disabled, stopped extension is the owner's
// choice. Other native states have not been observed.
function isExtensionProblem({ state, enabled }) {
  return (
    state === "FAILED" ||
    (enabled === true && typeof state === "string" && state !== "LOADED")
  );
}

// Audits user code scenarios (non-BLOCK, non-predefined) for references to
// accessory IDs absent from the home. Reads at most CODE_SOURCE_READS sources
// with bounded concurrency; read/parse failures and any scenarios beyond the
// cap are reported honestly in unchecked rather than failing home_overview.
async function auditCodeScenarios(
  client,
  serial,
  scenarios,
  accessories,
  deadline,
) {
  const code = scenarios.filter(
    ({ native }) => native.type !== "BLOCK" && native.predefined !== true,
  );
  if (code.length === 0) {
    return { problems: [], unchecked: [], observedAt: null };
  }
  const existingIds = new Set(accessories.map(({ id }) => id));
  const searched = code.slice(0, CODE_SOURCE_READS);
  const reads = await mapWithConcurrency(
    searched,
    CODE_SOURCE_READ_CONCURRENCY,
    ({ native }) => client.codeScenarioSource(serial, native.index, deadline),
  );
  const problems = [];
  const unchecked = [];
  reads.forEach((read, position) => {
    const { summary } = searched[position];
    if (!read.ok) {
      unchecked.push({
        ...relationFailure("scenario_code", read),
        scenario_ref: summary.ref,
      });
      return;
    }
    const found = findMissingCodeAccessoryIds(read.value, existingIds);
    if (!found.parsed) {
      unchecked.push({
        area: "scenario_code",
        outcome: "not_parsed",
        scenario_ref: summary.ref,
      });
      return;
    }
    if (found.missing_ids.length === 0) return;
    problems.push({
      kind: "code_missing_device",
      ref: summary.ref,
      name: summary.name,
      scenario_type: summary.type,
      missing_ids: found.missing_ids.slice(0, CODE_PROBLEM_ITEM_LIMIT),
      ...(found.missing_ids.length > CODE_PROBLEM_ITEM_LIMIT
        ? { missing_ids_total: found.missing_ids.length }
        : {}),
      lines: found.lines.slice(0, CODE_PROBLEM_ITEM_LIMIT),
      found_by: found.found_by,
    });
  });
  const rest = code.slice(searched.length);
  if (rest.length > 0) {
    unchecked.push({
      area: "scenario_code",
      outcome: "not_read",
      limit: CODE_SOURCE_READS,
      scenarios_not_read: rest.length,
    });
  }
  return {
    problems,
    unchecked,
    observedAt: latest(reads.map(({ observedAt }) => observedAt)),
  };
}

// Russian names are matched by word stems: the query "в спальне" finds
// "Спальня" and "Детская спальня", "гостиной" finds "Гостиная". The stem of
// every query word must start a word of the name, except one-letter words
// and the function words below: prepositions, conjunctions, particles and
// "весь/все", which name no device ("все розетки на кухне" asks for the
// kitchen outlets). "не" stays: a name filter cannot negate, and dropping it
// would answer the opposite. Longer endings are tried first; a stem keeps at
// least three letters.
const IGNORED_WORDS = new Set([
  "во",
  "на",
  "по",
  "из",
  "изо",
  "от",
  "ото",
  "до",
  "за",
  "со",
  "ко",
  "об",
  "обо",
  "над",
  "надо",
  "под",
  "подо",
  "при",
  "про",
  "для",
  "без",
  "через",
  "возле",
  "около",
  "между",
  "или",
  "либо",
  "но",
  "ли",
  "же",
  "бы",
  "весь",
  "вся",
  "все",
  "всю",
  "всех",
  "всем",
  "всеми",
]);

const ENDINGS = [
  "ями",
  "ами",
  "ого",
  "его",
  "ому",
  "ему",
  "ыми",
  "ими",
  "ой",
  "ей",
  "ий",
  "ый",
  "ая",
  "яя",
  "ое",
  "ее",
  "ые",
  "ие",
  "ую",
  "юю",
  "ом",
  "ем",
  "ам",
  "ям",
  "ах",
  "ях",
  "ов",
  "ев",
  "ью",
  "а",
  "я",
  "о",
  "е",
  "ы",
  "и",
  "у",
  "ю",
  "ь",
  "й",
];

export function normalizeName(text) {
  return String(text ?? "")
    .toLocaleLowerCase("ru")
    .replaceAll("ё", "е")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

// The query's words that count, each with its stem.
function queryWords(query) {
  return normalizeName(query)
    .split(" ")
    .filter((word) => word.length > 1 && !IGNORED_WORDS.has(word))
    .map((word) => {
      if (word.length < 4 || !/[а-я]$/.test(word)) return { word, stem: word };
      const ending = ENDINGS.find(
        (candidate) =>
          word.endsWith(candidate) && word.length - candidate.length >= 3,
      );
      return { word, stem: ending ? word.slice(0, -ending.length) : word };
    });
}

export function queryStems(query) {
  return queryWords(query).map(({ stem }) => stem);
}

// A query word that asks about light in general ("свет", "освещение",
// "лампы", "подсветка"): then the answer lists every lamp that matches the
// other words, whatever its names, and the relays beside them. It
// classifies the question, never a device; a service whose names match all
// the words is listed as well. A lamp's own name ("торшер") asks for that
// device and brings no relay list.
const LIGHT_WORD = /^(?:свет|подсвет|освещ|ламп|light|lamp)/;

// Every stem must start a word of the text: "не" does not match inside
// "кухне", while "кухн" matches "Кухня".
export function matchesStems(stems, text) {
  const words = normalizeName(text).split(" ");
  return (
    stems.length > 0 &&
    stems.every((stem) => words.some((word) => word.startsWith(stem)))
  );
}

// Best first: the whole name, then a name that starts with the query, then
// more words matched at a word start; ties keep the hub's order.
function rankMatches(query, candidates) {
  const stems = queryStems(query);
  const whole = normalizeName(query);
  return candidates
    .map((candidate, order) => {
      const name = normalizeName(candidate.name);
      if (!matchesStems(stems, name)) return null;
      const words = name.split(" ");
      const score =
        (name === whole ? 100 : 0) +
        (name.startsWith(stems[0]) ? 10 : 0) +
        stems.filter((stem) => words.some((word) => word.startsWith(stem)))
          .length;
      return { candidate, order, score };
    })
    .filter(Boolean)
    .sort((left, right) => right.score - left.score || left.order - right.order)
    .map(({ candidate }) => candidate);
}

// ---- kinds and on/off ------------------------------------------------------

// Household kind of a native service type, in one place, from the type
// only: a name never changes it. SprutHub service types are the HomeKit
// Accessory Protocol ones (service.types answers with Apple HAP UUIDs,
// research/protocol/2026-09-09-type-catalog.json) plus the hub's own C_*
// types. The owner's home on 2026-09-24 had AccessoryInformation 80,
// Lightbulb 53, Switch 39 and StatelessProgrammableSwitch 22 of 254
// services. Switch and Outlet share the kind switch: neither says what it
// drives, and the service's type still tells a socket from a relay. A type
// not listed is "other"; AccessoryInformation and BatteryService are
// technical and hidden unless asked for, the battery level shows on its
// device instead.
const KIND_BY_TYPE = new Map(
  Object.entries({
    light: ["Lightbulb"],
    climate: ["Thermostat", "HeaterCooler"],
    air: [
      "Fan",
      "Fanv2",
      "AirPurifier",
      "HumidifierDehumidifier",
      "FilterMaintenance",
    ],
    sensor: [
      "TemperatureSensor",
      "HumiditySensor",
      "MotionSensor",
      "OccupancySensor",
      "ContactSensor",
      "LeakSensor",
      "SmokeSensor",
      "CarbonMonoxideSensor",
      "CarbonDioxideSensor",
      "AirQualitySensor",
      "LightSensor",
      "C_WattMeter",
    ],
    cover: ["WindowCovering", "Window", "Door", "Slat", "GarageDoorOpener"],
    switch: ["Switch", "Outlet"],
    security: ["SecuritySystem", "LockMechanism", "LockManagement"],
    button: ["StatelessProgrammableSwitch", "Doorbell"],
    technical: ["AccessoryInformation", "BatteryService"],
  }).flatMap(([kind, types]) => types.map((type) => [type, kind])),
);
export const DEVICE_KINDS = [
  "light",
  "climate",
  "sensor",
  "cover",
  "switch",
  "air",
  "security",
  "button",
  "other",
];
// Kinds without an on/off: they are counted, not listed, for state filters.
const NO_ON_OFF_KINDS = new Set(["sensor", "cover", "button", "technical"]);

export function serviceKind(service) {
  return KIND_BY_TYPE.get(service.type) ?? "other";
}

// A Switch or Outlet on an accessory with one of these appliances is one of
// the appliance's settings: display, sound, quiet mode (the owner's hub on
// 2026-09-24: 36 of its 41 Switch and Outlet services, on Thermostat and
// AirPurifier accessories). HAP requires of each of these types a measured
// state, a temperature, a humidity or a purifier state, that a relay channel
// cannot present. Fan and Fanv2 require only On or Active, so a relay
// channel set to a fan is one of them, and its other channels stay relays.
const APPLIANCE_TYPES = new Set([
  "Thermostat",
  "HeaterCooler",
  "AirPurifier",
  "HumidifierDehumidifier",
]);

// The appliance service a switch belongs to, or null.
function applianceOf(service, accessory) {
  if (serviceKind(service) !== "switch") return null;
  return (
    (accessory.services ?? []).find(({ type }) => APPLIANCE_TYPES.has(type)) ??
    null
  );
}

// On/off of one service, first match wins:
// - On (bool): Lightbulb, Switch, Outlet, Fan;
// - Active (INACTIVE 0 / ACTIVE 1): AirPurifier, HeaterCooler, Fanv2, Valve;
// - a target mode that is not OFF: TargetHeatingCoolingState (HAP 0 = OFF)
//   or TargetHeaterCoolerState, for a thermostat heating or cooling.
// OutletInUse only says that a load draws power and never decides; an open
// cover is not "on". A service with none of these (an alarm, a lock, a
// filter) has no on/off, even when it has writable characteristics. An
// unavailable device keeps its last values, which do not say whether it is
// on.
const ON_CHARACTERISTICS = [
  "On",
  "Active",
  "TargetHeatingCoolingState",
  "TargetHeaterCoolerState",
];

function onState(kind, accessory, service) {
  if (NO_ON_OFF_KINDS.has(kind)) return { applicable: false };
  const characteristics = service.characteristics ?? [];
  const byType = (type) =>
    characteristics.find(
      ({ control }) => (control?.type ?? control?.key) === type,
    )?.control;
  const basis = ON_CHARACTERISTICS.find((type) => byType(type));
  if (!basis) return { applicable: false };
  if (accessory.online === false) {
    return { applicable: true, on: null, basis, reason: "unavailable" };
  }
  const control = byType(basis);
  const typed = extractTypedValue(control.value);
  let on = null;
  if (typed.found) {
    if (basis === "On" && typeof typed.value === "boolean") on = typed.value;
    else if (basis === "Active" && (typed.value === 0 || typed.value === 1)) {
      on = typed.value === 1;
    } else if (basis !== "On" && basis !== "Active") {
      const named = Array.isArray(control.validValues)
        ? matchEnumValue(control.validValues, typed)
        : null;
      if (named) on = named.key !== "OFF";
      else if (basis === "TargetHeatingCoolingState") on = typed.value !== 0;
    }
  }
  return on === null
    ? { applicable: true, on: null, basis, reason: "value_unknown" }
    : { applicable: true, on, basis };
}
