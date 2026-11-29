/**
 * Per-tab LRU ElementRegistry (P1).
 *
 * Retains up to SNAPSHOT_LRU_CAPACITY (3) recent snapshots per tab, keyed by
 * snapshotId, enabling optimistic locking on interact_elements while preserving
 * backward compatibility when snapshotId is omitted (resolves against latest snapshot).
 */
import {
  SNAPSHOT_LRU_CAPACITY,
  type BoundingBox,
  type Point,
  type ScrollableAxes,
} from "./types/protocol";

export interface ElementTarget {
  id: number;
  backendNodeId: number;
  box: BoundingBox;
  center: Point;
  frameId?: string;
  sessionId?: string;
  frameOffset?: Point;
  role: string;
  name?: string;
  tag?: string;
  scrollable?: ScrollableAxes;
  unreliableText?: boolean;
  obscuredBy?: string;
}

interface TabSnapshotCache {
  order: string[]; // oldest -> newest
  snapshots: Map<string, Map<number, ElementTarget>>;
}

let snapshotSeq = 0;

export function nextSnapshotId(tabId: number): string {
  snapshotSeq += 1;
  return `snap_${tabId}_${snapshotSeq}`;
}

export class ElementRegistry {
  private tabs = new Map<number, TabSnapshotCache>();
  private readonly capacity: number;

  constructor(capacity: number = SNAPSHOT_LRU_CAPACITY) {
    this.capacity = Math.max(1, capacity);
  }

  setTabElements(
    tabId: number,
    targets: ElementTarget[],
    snapshotId: string = nextSnapshotId(tabId),
  ): string {
    const map = new Map<number, ElementTarget>();
    for (const target of targets) {
      map.set(target.id, target);
    }

    let cache = this.tabs.get(tabId);
    if (!cache) {
      cache = { order: [], snapshots: new Map() };
      this.tabs.set(tabId, cache);
    }

    const existingIdx = cache.order.indexOf(snapshotId);
    if (existingIdx >= 0) {
      cache.order.splice(existingIdx, 1);
    }
    cache.order.push(snapshotId);
    cache.snapshots.set(snapshotId, map);

    while (cache.order.length > this.capacity) {
      const evicted = cache.order.shift();
      if (evicted !== undefined) {
        cache.snapshots.delete(evicted);
      }
    }

    return snapshotId;
  }

  getLatestSnapshotId(tabId: number): string | undefined {
    const cache = this.tabs.get(tabId);
    if (!cache || cache.order.length === 0) return undefined;
    return cache.order[cache.order.length - 1];
  }

  hasSnapshot(tabId: number, snapshotId: string): boolean {
    return this.tabs.get(tabId)?.snapshots.has(snapshotId) ?? false;
  }

  getElement(
    tabId: number,
    elementId: number,
    snapshotId?: string,
  ): ElementTarget | undefined {
    const cache = this.tabs.get(tabId);
    if (!cache || cache.order.length === 0) return undefined;

    if (snapshotId !== undefined && snapshotId !== "") {
      return cache.snapshots.get(snapshotId)?.get(elementId);
    }

    const latestId = cache.order[cache.order.length - 1];
    return cache.snapshots.get(latestId)?.get(elementId);
  }

  getTabElements(
    tabId: number,
    snapshotId?: string,
  ): Map<number, ElementTarget> | undefined {
    const cache = this.tabs.get(tabId);
    if (!cache || cache.order.length === 0) return undefined;
    const id = snapshotId && snapshotId !== "" ? snapshotId : cache.order[cache.order.length - 1];
    return cache.snapshots.get(id);
  }

  clearTab(tabId: number): void {
    this.tabs.delete(tabId);
  }

  clearAll(): void {
    this.tabs.clear();
  }
}

export const elementRegistry = new ElementRegistry();
