import { BUDGET, int, key } from "../bundle/dictionary.js";
import { record } from "../handoff/certificate.js";

export type NoticeKind = "suspended" | "reinstated" | "withdrawn";

export interface Notice {
  message: string;
  inspector: string;
  kind: NoticeKind;
  effective: number | null;
  recorded: number;
  refers: string | null;
}

export interface Suspension {
  from: number;
  until: number | null;
  notice: string;
  recorded: number;
}

export interface Qualification {
  inspector: string;
  suspensions: Suspension[];
  anomalies: string[];
}

function notice(raw: unknown): Notice {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new RangeError("notice object required");
  }
  const kind = (raw as { kind?: unknown }).kind;
  if (kind !== "suspended" && kind !== "reinstated" && kind !== "withdrawn") {
    throw new RangeError("unknown notice kind");
  }
  const row = record(raw, kind === "withdrawn"
    ? ["message", "inspector", "kind", "refers", "recorded"]
    : ["message", "inspector", "kind", "effective", "recorded"]);
  return {
    message: key(row.message),
    inspector: key(row.inspector),
    kind,
    effective: kind === "withdrawn" ? null : int(row.effective, 1, 100_000, "effective day"),
    recorded: int(row.recorded, 1, 100_000, "recorded day"),
    refers: kind === "withdrawn" ? key(row.refers) : null,
  };
}

export function parseNotices(input: unknown): Notice[] {
  const row = record(input, ["format", "notices"]);
  if (row.format !== "qualification-notices/1" || !Array.isArray(row.notices)) {
    throw new RangeError("invalid qualification notices");
  }
  int(row.notices.length, 0, BUDGET.rows, "notice count");
  return row.notices.map(notice);
}

export function buildQualification(all: readonly Notice[], knowledge: number): Map<string, Qualification> {
  int(knowledge, 1, 100_000, "knowledge day");
  const buckets = new Map<string, Qualification>();
  const bucket = (inspector: string) => {
    const found = buckets.get(inspector);
    if (found) {
      return found;
    }
    const made: Qualification = { inspector, suspensions: [], anomalies: [] };
    buckets.set(inspector, made);
    return made;
  };
  const visible = all.map((notice, order) => ({ notice, order }))
    .filter(row => row.notice.recorded <= knowledge)
    .sort((a, b) => a.notice.recorded - b.notice.recorded || a.order - b.order);
  const live = new Map<string, Notice>();
  const withdrawals: Notice[] = [];
  const withdrawalIds = new Set<string>();
  for (const { notice } of visible) {
    const anomalies = bucket(notice.inspector).anomalies;
    if (live.has(notice.message) || withdrawalIds.has(notice.message)) {
      anomalies.push("duplicate message " + notice.message + " ignored");
      continue;
    }
    if (notice.kind === "withdrawn") {
      withdrawalIds.add(notice.message);
      withdrawals.push(notice);
    } else {
      live.set(notice.message, notice);
    }
  }
  const withdrawn = new Set<string>();
  for (const notice of withdrawals) {
    const target = notice.refers!;
    const anomalies = bucket(notice.inspector).anomalies;
    if (withdrawalIds.has(target)) {
      anomalies.push("withdrawal " + notice.message + " refers to a withdrawal");
    } else if (!live.has(target)) {
      anomalies.push("withdrawal " + notice.message + " refers to unknown message " + target);
    } else if (live.get(target)!.inspector !== notice.inspector) {
      anomalies.push("withdrawal " + notice.message + " names a different inspector");
    } else if (withdrawn.has(target)) {
      anomalies.push("message " + target + " is already withdrawn");
    } else {
      withdrawn.add(target);
    }
  }
  const pending = new Map<string, Notice[]>();
  for (const notice of live.values()) {
    if (withdrawn.has(notice.message)) {
      continue;
    }
    const list = pending.get(notice.inspector) ?? [];
    list.push(notice);
    pending.set(notice.inspector, list);
  }
  for (const [inspector, notices] of pending) {
    const qualification = bucket(inspector);
    let suspended = false;
    const ordered = notices.sort((a, b) => a.effective! - b.effective! || a.recorded - b.recorded
      || a.message.localeCompare(b.message, "en"));
    for (const notice of ordered) {
      if (notice.kind === "suspended") {
        if (suspended) {
          qualification.anomalies.push("suspension " + notice.message + " overlaps an active suspension");
          continue;
        }
        qualification.suspensions.push({ from: notice.effective!, until: null,
          notice: notice.message, recorded: notice.recorded });
        suspended = true;
      } else {
        if (!suspended) {
          qualification.anomalies.push("reinstatement " + notice.message + " has no active suspension");
          continue;
        }
        qualification.suspensions[qualification.suspensions.length - 1].until = notice.effective!;
        suspended = false;
      }
    }
  }
  return buckets;
}

export function suspensionOn(qualification: Qualification | undefined, day: number): Suspension | null {
  if (!qualification) {
    return null;
  }
  for (const span of qualification.suspensions) {
    if (day >= span.from && (span.until === null || day < span.until)) {
      return span;
    }
  }
  return null;
}
