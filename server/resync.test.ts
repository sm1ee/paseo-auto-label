import { afterEach, describe, expect, it, vi } from "vitest";
import type { Preferences } from "../shared/contracts";
import type { AgentMetadata, Label, WorkspaceMetadata } from "../shared/model";
import type { DirectoryEvent, LabelHost } from "./host";
import { AutoLabelService } from "./service";
import type { Ownership } from "./store";

const preferences: Preferences = { enabled: true, includeSubagents: false, daemonHome: "" };

// A host whose live subscription silently drops workspace updates, as Paseo 0.20 does for new workspaces.
class LossyHost implements LabelHost {
  agents: AgentMetadata[] = [{ id: "a1", workspaceId: "w1", provider: "codex", model: "m", thinkingOptionId: "high" }];
  workspaces: WorkspaceMetadata[] = [{ id: "w1", labels: [] }];
  owned: Ownership = {};
  onEvent: (event: DirectoryEvent) => void = () => {};
  close = vi.fn(async () => {});
  store = { load: async () => structuredClone(this.owned), save: vi.fn(async (owned: Ownership) => { this.owned = structuredClone(owned); }) };
  load: LabelHost["load"] = async (onEvent) => { this.onEvent = onEvent; return structuredClone({ agents: this.agents, workspaces: this.workspaces }); };
  snapshot = vi.fn(async () => structuredClone({ agents: this.agents, workspaces: this.workspaces }));
  assign = vi.fn(async (workspaceId: string, label: Label, assigned: boolean) => {
    const workspace = this.workspaces.find(({ id }) => id === workspaceId)!;
    if (assigned && !workspace.labels.includes(label.name)) workspace.labels.push(label.name);
    if (!assigned) workspace.labels = workspace.labels.filter((name) => name !== label.name);
    return [...workspace.labels];
  });
  /** A new session in a new workspace: only the agent event reaches the plugin. */
  addSession(workspaceId: string, agentId: string) {
    this.workspaces.push({ id: workspaceId, labels: [] });
    const agent: AgentMetadata = { id: agentId, workspaceId, provider: "claude", model: "opus", thinkingOptionId: "max" };
    this.agents.push(agent);
    this.onEvent(structuredClone({ kind: "agent", agent }));
  }
}

const services: AutoLabelService[] = [];
afterEach(async () => { vi.useRealTimers(); await Promise.all(services.splice(0).map((s) => s.stop())); });

describe("directory resync", () => {
  it("labels a workspace whose update the subscription dropped", async () => {
    const host = new LossyHost();
    const service = new AutoLabelService(async () => host);
    services.push(service);
    await service.configure(preferences); await service.flush();
    host.addSession("w2", "a2");
    await service.flush();
    expect(host.workspaces[1].labels).toEqual([]);
    await service.resync(); await service.flush();
    expect(host.workspaces[1].labels).toEqual(["claude · opus · max"]);
    expect(service.status().labelledWorkspaces).toBe(2);
  });

  it("re-lists soon after an agent points at an unknown workspace", async () => {
    vi.useFakeTimers();
    const host = new LossyHost();
    const service = new AutoLabelService(async () => host);
    services.push(service);
    await service.configure(preferences); await service.flush();
    host.addSession("w2", "a2");
    await vi.advanceTimersByTimeAsync(2_500);
    await service.flush();
    expect(host.snapshot).toHaveBeenCalledTimes(1);
    expect(host.workspaces[1].labels).toEqual(["claude · opus · max"]);
  });

  it("re-lists periodically and forgets removed workspaces", async () => {
    vi.useFakeTimers();
    const host = new LossyHost();
    const service = new AutoLabelService(async () => host, 60_000);
    services.push(service);
    await service.configure(preferences); await service.flush();
    host.workspaces.push({ id: "w3", labels: [] });
    host.agents.push({ id: "a3", workspaceId: "w3", provider: "codex", model: "m", thinkingOptionId: "low" });
    await vi.advanceTimersByTimeAsync(60_500);
    await service.flush();
    expect(host.workspaces.find((w) => w.id === "w3")!.labels).toEqual(["codex · m · low"]);
    host.workspaces = host.workspaces.filter((w) => w.id !== "w3");
    host.agents = host.agents.filter((a) => a.id !== "a3");
    await vi.advanceTimersByTimeAsync(60_500);
    expect(service.status().workspaces).toBe(1);
  });
});
