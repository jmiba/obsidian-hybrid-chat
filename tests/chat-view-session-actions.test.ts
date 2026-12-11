import { beforeEach, describe, expect, it, vi } from "vitest";

const { notices } = vi.hoisted(() => ({ notices: [] as string[] }));
vi.mock("obsidian", () => ({
  ButtonComponent: class {},
  ItemView: class {},
  MarkdownRenderer: { render: vi.fn() },
  Modal: class {},
  Notice: class { constructor(message: string) { notices.push(message); } },
  PluginSettingTab: class {},
  SecretComponent: class {},
  setIcon: vi.fn(),
  SuggestModal: class {
    inputEl = { setAttr: vi.fn() };
    setPlaceholder() {}
    open() {}
  },
  TFile: class {},
}));

import { HybridChatView } from "../src/chat-view";
import { defaultSettings } from "../src/settings";

describe("chat session actions", () => {
  beforeEach(() => notices.splice(0));

  it("does not delete the active session while a response is in flight", async () => {
    const settings = defaultSettings("Vault");
    settings.sessions.push({
      id: "second",
      name: "Second",
      createdAt: "2026-09-08T00:00:00.000Z",
      updatedAt: "2026-09-08T00:00:00.000Z",
      messages: [],
    });
    const plugin = { settings, saveSettings: vi.fn().mockResolvedValue(undefined) };
    const view = Object.create(HybridChatView.prototype) as unknown as {
      controller: AbortController;
      plugin: typeof plugin;
      deleteSession(): Promise<void>;
    };
    view.controller = new AbortController();
    view.plugin = plugin;

    await view.deleteSession();

    expect(settings.sessions.map((session) => session.id)).toEqual(["default", "second"]);
    expect(plugin.saveSettings).not.toHaveBeenCalled();
    expect(notices).toEqual(["Wait for the current response to finish before deleting chats."]);
  });
});

describe("chat picker filtering", () => {
  it("shows matching titles and messages in recency order, and restores all chats for a blank query", () => {
    const settings = defaultSettings("Vault");
    settings.sessions = [
      { id: "default", name: "Reading plans", createdAt: "", updatedAt: "2026-12-01", messages: [] },
      { id: "second", name: "Library work", createdAt: "", updatedAt: "2026-12-10", messages: [
        { id: "m1", role: "user", content: "Discuss reading recommendations", createdAt: "" },
      ] },
      { id: "third", name: "Travel", createdAt: "", updatedAt: "2026-12-11", messages: [] },
    ];
    const view = Object.assign(Object.create(HybridChatView.prototype) as {
      openSessionPicker(): void;
      sessionSortOrder: "recent" | "oldest" | "title";
      sessionPicker: { getSuggestions(query: string): typeof settings.sessions };
    }, { plugin: { settings } });

    view.sessionSortOrder = "recent";
    view.openSessionPicker();
    expect(view.sessionPicker.getSuggestions("  READING  ").map((session) => session.id)).toEqual(["second", "default"]);
    expect(view.sessionPicker.getSuggestions("unmatched")).toEqual([]);
    expect(view.sessionPicker.getSuggestions("").map((session) => session.id)).toEqual(["third", "second", "default"]);
    view.sessionSortOrder = "oldest";
    view.openSessionPicker();
    expect(view.sessionPicker.getSuggestions("reading").map((session) => session.id)).toEqual(["default", "second"]);
    view.sessionSortOrder = "title";
    view.openSessionPicker();
    expect(view.sessionPicker.getSuggestions("").map((session) => session.id)).toEqual(["second", "default", "third"]);
    expect(settings.activeSessionId).toBe("default");
  });
});
