interface PanelTab {
  tabId: number;
  title: string;
  url: string;
  active: boolean;
  authorized: boolean;
}

interface PanelState {
  ok: boolean;
  connected: boolean;
  scopeMode: "all" | "workspace_only";
  authorizedTabIds: number[];
  activeHandover: {
    handoverId: string;
    tabId: number;
    reason: string;
    startedAt: number;
  } | null;
  reportedRiskCount: number;
  maxActionsPerMinute: number;
  blockHighRisk: boolean;
  activityLog: Array<{ ts: number; kind: string; summary: string }>;
  tabs: PanelTab[];
}

const connBadge = document.getElementById("conn-badge") as HTMLSpanElement;
const handoverCard = document.getElementById("handover-card") as HTMLElement;
const handoverIdEl = document.getElementById("handover-id") as HTMLSpanElement;
const handoverReasonEl = document.getElementById("handover-reason") as HTMLParagraphElement;
const handoverNoteInput = document.getElementById("handover-note") as HTMLInputElement;
const scopeModeSelect = document.getElementById("scope-mode") as HTMLSelectElement;
const tabListEl = document.getElementById("tab-list") as HTMLUListElement;
const budgetInput = document.getElementById("budget-input") as HTMLInputElement;
const blockHighRiskCheckbox = document.getElementById("block-high-risk") as HTMLInputElement;
const activityLogEl = document.getElementById("activity-log") as HTMLUListElement;
const actionToastEl = document.getElementById("action-toast") as HTMLDivElement;

let latestState: PanelState | null = null;

function showToast(msg: string): void {
  actionToastEl.textContent = msg;
  actionToastEl.classList.remove("hidden");
  setTimeout(() => {
    actionToastEl.classList.add("hidden");
  }, 2500);
}

async function sendPanelMessage<T = unknown>(msg: Record<string, unknown>): Promise<T> {
  return (await chrome.runtime.sendMessage(msg)) as T;
}

function render(state: PanelState): void {
  latestState = state;

  connBadge.textContent = state.connected ? "Bridge Connected" : "Offline";
  connBadge.className = `badge ${state.connected ? "badge-online" : "badge-offline"}`;

  if (state.activeHandover) {
    handoverCard.classList.remove("hidden");
    handoverIdEl.textContent = state.activeHandover.handoverId;
    handoverReasonEl.textContent = `Tab #${state.activeHandover.tabId}: ${state.activeHandover.reason}`;
  } else {
    handoverCard.classList.add("hidden");
  }

  scopeModeSelect.value = state.scopeMode;
  budgetInput.value = String(state.maxActionsPerMinute ?? 0);
  blockHighRiskCheckbox.checked = Boolean(state.blockHighRisk);

  tabListEl.innerHTML = "";
  for (const tab of state.tabs) {
    const li = document.createElement("li");
    li.className = "tab-item";

    const meta = document.createElement("div");
    meta.className = "tab-meta";

    const title = document.createElement("div");
    title.className = "tab-title";
    title.textContent = `${tab.active ? "● " : ""}${tab.title || `Tab #${tab.tabId}`}`;

    const url = document.createElement("div");
    url.className = "tab-url";
    url.textContent = tab.url;

    meta.appendChild(title);
    meta.appendChild(url);

    const btn = document.createElement("button");
    btn.className = tab.authorized ? "btn-link" : "btn btn-secondary";
    btn.style.flex = "0 0 auto";
    btn.textContent = tab.authorized ? "移出分组" : "授权";
    btn.addEventListener("click", async () => {
      await sendPanelMessage({
        type: tab.authorized ? "wb_panel_unauthorize_tab" : "wb_panel_authorize_tab",
        tabId: tab.tabId,
      });
      await refreshState();
    });

    li.appendChild(meta);
    li.appendChild(btn);
    tabListEl.appendChild(li);
  }

  activityLogEl.innerHTML = "";
  if (state.activityLog.length === 0) {
    const li = document.createElement("li");
    li.className = "log-item";
    li.textContent = "暂无操作记录";
    activityLogEl.appendChild(li);
  } else {
    for (const entry of state.activityLog) {
      const li = document.createElement("li");
      li.className = "log-item";
      li.dataset.kind = entry.kind;
      const time = new Date(entry.ts).toLocaleTimeString();
      li.textContent = `[${time}] ${entry.summary}`;
      activityLogEl.appendChild(li);
    }
  }
}

async function refreshState(): Promise<void> {
  try {
    const state = await sendPanelMessage<PanelState>({ type: "wb_panel_get_state" });
    if (state?.ok) {
      render(state);
    }
  } catch {
    connBadge.textContent = "Disconnected";
    connBadge.className = "badge badge-offline";
  }
}

document.getElementById("btn-refresh")?.addEventListener("click", () => {
  void refreshState();
});

scopeModeSelect.addEventListener("change", async () => {
  await sendPanelMessage({
    type: "wb_panel_set_auth_mode",
    mode: scopeModeSelect.value,
  });
  showToast(`已切换授权策略：${scopeModeSelect.value}`);
  await refreshState();
});

document.getElementById("btn-share-active")?.addEventListener("click", async () => {
  const activeTab = latestState?.tabs.find((t) => t.active) ?? latestState?.tabs[0];
  if (!activeTab) {
    showToast("未找到活动标签页");
    return;
  }
  await sendPanelMessage({
    type: "wb_panel_share_context",
    tabId: activeTab.tabId,
  });
  showToast(`已共享标签页 #${activeTab.tabId} 上下文至 Agent`);
  await refreshState();
});

document.getElementById("btn-reset-circuit")?.addEventListener("click", async () => {
  await sendPanelMessage({ type: "wb_panel_reset_circuit" });
  showToast("已解除风控熔断器");
  await refreshState();
});

document.getElementById("btn-save-security")?.addEventListener("click", async () => {
  const maxPerMin = Number.parseInt(budgetInput.value, 10) || 0;
  await sendPanelMessage({
    type: "wb_panel_update_budget",
    maxActionsPerMinute: Math.max(0, maxPerMin),
    blockHighRisk: blockHighRiskCheckbox.checked,
  });
  showToast("安全策略已同步至 GhostPilot");
  await refreshState();
});

document.getElementById("btn-handover-resume")?.addEventListener("click", async () => {
  const res = await sendPanelMessage<{ ok: boolean; error?: string }>({
    type: "wb_panel_complete_handover",
    resumed: true,
    note: handoverNoteInput.value.trim(),
  });
  if (res?.ok) {
    handoverNoteInput.value = "";
    showToast("已通知 Agent 继续执行");
  } else {
    showToast(`操作失败: ${res?.error ?? "unknown"}`);
  }
  await refreshState();
});

document.getElementById("btn-handover-cancel")?.addEventListener("click", async () => {
  const res = await sendPanelMessage<{ ok: boolean; error?: string }>({
    type: "wb_panel_complete_handover",
    resumed: false,
    note: handoverNoteInput.value.trim() || "Rejected by user in Side Panel",
  });
  if (res?.ok) {
    handoverNoteInput.value = "";
    showToast("已拒绝并中止接管");
  }
  await refreshState();
});

void refreshState();
setInterval(() => {
  void refreshState();
}, 3000);
