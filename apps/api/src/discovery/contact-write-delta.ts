import { isPlaceholderContact } from './providers/contact-quality-filter';

/** Count changes to visible people, never the length of the company readback. */
export interface ContactWriteDelta {
  created: number;
  merged: number;
  modified: number;
  newChannels: number;
  existingOnly: number;
  visible: number;
}

// Never retain contact values in a write receipt. Observation clocks and
// ownership audit rows can change on a replay without changing the contact.
export const personDeltaSelect = {
  id: true, fullName: true, title: true, department: true, seniority: true, buyingRole: true,
  primarySourceUrl: true, affiliationStatus: true, roleStatus: true,
  contactPoints: { select: { id: true, status: true, verificationState: true, type: true } },
} as const;

interface Person {
  id: string;
  fullName: string | null;
  title: string | null;
  department?: string | null;
  seniority?: string | null;
  buyingRole?: string | null;
  primarySourceUrl?: string | null;
  affiliationStatus?: string | null;
  roleStatus?: string | null;
  contactPoints: ReadonlyArray<{ id: string; status: string; verificationState: string | null; type: string }>;
}

function snapshot(row: Person) {
  return {
    visible: !isPlaceholderContact(row),
    profile: JSON.stringify([row.fullName, row.title, row.department, row.seniority, row.buyingRole,
      row.primarySourceUrl, row.affiliationStatus, row.roleStatus]),
    points: new Map(row.contactPoints.filter(p => p.type !== 'external_id')
      .map(p => [p.id, [p.status, p.verificationState].join('/')] as const)),
  };
}
type Snapshot = ReturnType<typeof snapshot>;
interface Change {
  before?: Snapshot;
  after: Snapshot;
  matched: boolean;
}

/** A transaction may observe the same person through several adapters or pages.
 * Compare the first before and last after, and only append committed batches. */
export class ContactWrites {
  private readonly changes = new Map<string, Change>();

  private add(id: string, next: Change) {
    const prev = this.changes.get(id);
    this.changes.set(id, prev
      ? { before: prev.before, after: next.after, matched: prev.matched || next.matched }
      : next);
  }

  record(original: Person | undefined, current: Person, matched: boolean): void {
    this.add(current.id, { before: original && snapshot(original), after: snapshot(current), matched });
  }

  append(batch: ContactWrites): void {
    for (const [id, change] of batch.changes) this.add(id, change);
  }

  summary(visible?: number): ContactWriteDelta {
    const result = { created: 0, merged: 0, modified: 0, newChannels: 0, existingOnly: 0, visible: 0 };
    for (const { before, after, matched } of this.changes.values()) {
      if (!after.visible) continue;
      result.visible++;
      if (!before?.visible) {
        result.created++;
        continue;
      }
      let changed = before.profile !== after.profile || before.points.size !== after.points.size;
      let added = 0;
      for (const [id, status] of after.points) {
        if (!before.points.has(id)) added++;
        else if (before.points.get(id) !== status) changed = true;
      }
      result.newChannels += added;
      if (changed || added > 0) {
        if (matched) result.merged++;
        else result.modified++;
      } else {
        result.existingOnly++;
      }
    }
    if (visible !== undefined) result.visible = visible;
    return result;
  }
}
