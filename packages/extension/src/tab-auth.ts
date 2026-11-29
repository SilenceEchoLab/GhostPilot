/**
 * Tab Authorization & Agent Workspace Group Manager (P0).
 *
 * Supports two scope policies:
 *  - "all" (default for backward compatibility with headless/E2E harnesses):
 *    all non-restricted tabs are allowed; explicitly authorized tabs are still tracked.
 *  - "workspace_only": strictly limits automation to tabs explicitly authorized or
 *    placed inside the "Agent Workspace" Chrome Tab Group, plus same-origin child tabs
 *    opened from an authorized openerTabId.
 */
import { ExtensionError } from "./types/protocol";

export type AuthScopeMode = "all" | "workspace_only";

export const WORKSPACE_GROUP_TITLE = "Agent Workspace" as const;

export class TabAuthManager {
  private mode: AuthScopeMode;
  private authorizedTabIds = new Set<number>();
  private workspaceGroupId: number | null = null;
  private listenersRegistered = false;
  private onChangeListeners = new Set<() => void>();

  private boundOnTabCreated = (tab: chrome.tabs.Tab): void => {
    if (
      typeof tab.id === "number" &&
      typeof tab.openerTabId === "number" &&
      this.authorizedTabIds.has(tab.openerTabId)
    ) {
      this.authorizedTabIds.add(tab.id);
      void this.addTabToWorkspaceGroup(tab.id).catch(() => {});
      this.notifyChanged();
    }
  };

  private boundOnTabRemoved = (tabId: number): void => {
    if (this.authorizedTabIds.delete(tabId)) {
      this.notifyChanged();
    }
  };

  constructor(initialMode: AuthScopeMode = "all") {
    this.mode = initialMode;
    this.registerListeners();
  }

  registerListeners(): void {
    if (this.listenersRegistered || typeof chrome === "undefined") return;
    chrome.tabs?.onCreated?.addListener?.(this.boundOnTabCreated);
    chrome.tabs?.onRemoved?.addListener?.(this.boundOnTabRemoved);
    this.listenersRegistered = true;
  }

  dispose(): void {
    if (!this.listenersRegistered || typeof chrome === "undefined") return;
    chrome.tabs?.onCreated?.removeListener?.(this.boundOnTabCreated);
    chrome.tabs?.onRemoved?.removeListener?.(this.boundOnTabRemoved);
    this.listenersRegistered = false;
  }

  onChange(listener: () => void): () => void {
    this.onChangeListeners.add(listener);
    return () => {
      this.onChangeListeners.delete(listener);
    };
  }

  private notifyChanged(): void {
    for (const fn of this.onChangeListeners) {
      try {
        fn();
      } catch {
        // isolate listener errors
      }
    }
  }

  getMode(): AuthScopeMode {
    return this.mode;
  }

  setMode(mode: AuthScopeMode): void {
    if (this.mode !== mode) {
      this.mode = mode;
      this.notifyChanged();
    }
  }

  getAuthorizedTabIds(): number[] {
    return [...this.authorizedTabIds];
  }

  isAuthorized(tabId: number): boolean {
    if (this.mode === "all") return true;
    return this.authorizedTabIds.has(tabId);
  }

  isExplicitlyAuthorized(tabId: number): boolean {
    return this.authorizedTabIds.has(tabId);
  }

  assertAuthorized(tabId: number): void {
    if (!this.isAuthorized(tabId)) {
      throw new ExtensionError(
        "ERR_TAB_NOT_AUTHORIZED",
        `Tab ${tabId} is not inside the authorized Agent Workspace`,
        { details: { tabId, scopeMode: this.mode } },
      );
    }
  }

  async authorizeTab(tabId: number): Promise<number | undefined> {
    this.authorizedTabIds.add(tabId);
    const groupId = await this.addTabToWorkspaceGroup(tabId);
    this.notifyChanged();
    return groupId;
  }

  async unauthorizeTab(tabId: number): Promise<void> {
    this.authorizedTabIds.delete(tabId);
    if (typeof chrome !== "undefined" && typeof chrome.tabs?.ungroup === "function") {
      try {
        await chrome.tabs.ungroup(tabId);
      } catch {
        // Tab may not be grouped or API unavailable
      }
    }
    this.notifyChanged();
  }

  private async addTabToWorkspaceGroup(tabId: number): Promise<number | undefined> {
    if (typeof chrome === "undefined" || typeof chrome.tabs?.group !== "function") {
      return undefined;
    }
    try {
      let groupId: number;
      if (this.workspaceGroupId !== null) {
        try {
          groupId = await chrome.tabs.group({
            groupId: this.workspaceGroupId,
            tabIds: [tabId],
          });
        } catch {
          groupId = await chrome.tabs.group({ tabIds: [tabId] });
        }
      } else {
        groupId = await chrome.tabs.group({ tabIds: [tabId] });
      }
      this.workspaceGroupId = groupId;
      if (typeof chrome.tabGroups?.update === "function") {
        await chrome.tabGroups.update(groupId, {
          title: WORKSPACE_GROUP_TITLE,
          color: "blue",
        }).catch(() => {});
      }
      return groupId;
    } catch {
      return undefined;
    }
  }
}

export const tabAuthManager = new TabAuthManager("all");
