import {
  ButtonComponent,
  ItemView,
  MarkdownRenderer,
  Menu,
  Modal,
  Notice,
  setIcon,
  SuggestModal,
  TFile,
  type App,
  type WorkspaceLeaf,
} from "obsidian";
import type HybridChatPlugin from "./main";
import type { ChatMessage, ChatSession, RetrievedSource, VaultSelection } from "./domain";
import { analyzeCitations, displayMessageContent, type CitationAnalysis } from "./citation-analysis";
import { buildGroundedSystemPrompt, packContext } from "./context-packer";
import { buildSourceOpenUri, openCitation } from "./citation-mapper";
import { appendRequestedProperties, parsePropertyDirectives } from "./property-directives";
import {
  chatWorkLabel,
  shouldExpandSources,
  shouldShowSources,
  type ChatWorkPhase,
} from "./chat-progress";
import { messageClipboardText, removeMessageById } from "./chat-message-actions";
import {
  buildRecentChatMessages,
  shouldTraverseRelatedNotes,
} from "./conversation-context";

export const VIEW_TYPE_HYBRID_CHAT = "obsidian-hybrid-chat-view";

type ChatSortOrder = "recent" | "oldest" | "title";

export class HybridChatView extends ItemView {
  private readonly plugin: HybridChatPlugin;
  private messagesEl!: HTMLElement;
  private inputEl!: HTMLTextAreaElement;
  private sendButton!: HTMLButtonElement;
  private sessionPickerButton!: HTMLButtonElement;
  private sessionPicker: ChatSessionPicker | null = null;
  private sessionSortOrder: ChatSortOrder = "recent";
  private scopeEl!: HTMLElement;
  private selection: VaultSelection;
  private controller: AbortController | null = null;
  private workingMessageId: string | null = null;
  private workingPhase: ChatWorkPhase = "retrieving";
  private readonly sourcesRevealed = new Set<string>();

  constructor(leaf: WorkspaceLeaf, plugin: HybridChatPlugin) {
    super(leaf);
    this.plugin = plugin;
    this.selection = {
      mode: plugin.settings.defaultSelection.mode,
      vaultIds: [...plugin.settings.defaultSelection.vaultIds],
    };
  }

  getViewType(): string { return VIEW_TYPE_HYBRID_CHAT; }
  getDisplayText(): string { return "Hybrid Chat"; }
  getIcon(): string { return "messages-square"; }

  async onOpen(): Promise<void> {
    this.renderShell();
    await this.renderMessages();
  }

  onClose(): Promise<void> {
    this.sessionPicker?.close();
    this.controller?.abort();
    return Promise.resolve();
  }

  private renderShell(): void {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.addClass("ohc-view");
    const header = containerEl.createDiv({ cls: "ohc-header" });
    header.createDiv({ cls: "ohc-title", text: "Hybrid Chat" });
    const controls = header.createDiv({ cls: "ohc-controls" });
    this.sessionPickerButton = controls.createEl("button", {
      cls: "ohc-session-picker",
      attr: { type: "button", "aria-haspopup": "dialog" },
    });
    this.refreshSessionPickerButton();
    this.sessionPickerButton.addEventListener("click", () => this.openSessionPicker());
    this.addIconButton(controls, "plus", "New chat", () => void this.newSession());
    this.addIconButton(controls, "clipboard-copy", "Copy chat as Markdown", () => void this.copySession());
    this.addIconButton(controls, "trash", "Delete chat", () => void this.deleteSession());

    this.scopeEl = containerEl.createDiv({ cls: "ohc-scope" });
    this.renderScopeControls();
    this.messagesEl = containerEl.createDiv({ cls: "ohc-messages" });
    const composer = containerEl.createDiv({ cls: "ohc-composer" });
    this.inputEl = composer.createEl("textarea", {
      cls: "ohc-input",
      attr: { placeholder: "Ask your selected vaults…", rows: "3" },
    });
    this.sendButton = composer.createEl("button", { cls: "ohc-send", attr: { "aria-label": "Send" } });
    setIcon(this.sendButton, "send");
    this.sendButton.addEventListener("click", () => void (this.controller ? this.cancel() : this.send()));
    this.inputEl.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && !event.shiftKey) {
        event.preventDefault();
        if (!this.controller) void this.send();
      }
    });
  }

  private renderScopeControls(): void {
    this.scopeEl.empty();
    const row = this.scopeEl.createDiv({ cls: "ohc-scope-row" });
    row.createSpan({ text: "Vault scope", cls: "ohc-scope-label" });
    const select = row.createEl("select", { attr: { "aria-label": "Vault scope" } });
    select.createEl("option", { value: "current", text: "Current vault" });
    select.createEl("option", { value: "specific", text: "Selected vaults" });
    select.createEl("option", { value: "all", text: "All enabled vaults" });
    select.value = this.selection.mode;
    select.addEventListener("change", () => {
      this.selection.mode = select.value as VaultSelection["mode"];
      if (this.selection.mode === "specific" && this.selection.vaultIds.length === 0) {
        this.selection.vaultIds = this.plugin.settings.ohsEndpoints
          .filter((item) => item.enabled && item.selectedByDefault)
          .map((item) => item.id);
      }
      this.persistVaultSelection();
      this.renderScopeControls();
    });
    if (this.selection.mode === "specific") {
      const choices = this.scopeEl.createDiv({ cls: "ohc-vault-choices" });
      for (const endpoint of this.plugin.settings.ohsEndpoints.filter((item) => item.enabled)) {
        const label = choices.createEl("label", { cls: "ohc-vault-choice" });
        const checkbox = label.createEl("input", { type: "checkbox" });
        checkbox.checked = this.selection.vaultIds.includes(endpoint.id);
        checkbox.addEventListener("change", () => {
          const ids = new Set(this.selection.vaultIds);
          if (checkbox.checked) ids.add(endpoint.id); else ids.delete(endpoint.id);
          this.selection.vaultIds = [...ids];
          this.persistVaultSelection();
        });
        label.createSpan({ text: endpoint.displayName });
      }
    }
  }

  private persistVaultSelection(): void {
    this.plugin.settings.defaultSelection = {
      mode: this.selection.mode,
      vaultIds: [...this.selection.vaultIds],
    };
    void this.plugin.saveSettings();
  }

  private async send(): Promise<void> {
    const question = this.inputEl.value.trim();
    if (!question) return;
    const profile = this.plugin.getActiveProvider();
    if (!profile) {
      new Notice("Configure and enable a chat provider first.");
      return;
    }
    if (!profile.model) {
      new Notice("Configure a model for the active chat provider.");
      return;
    }
    this.controller = new AbortController();
    this.setBusy(true);
    this.inputEl.value = "";
    const session = this.plugin.getActiveSession();
    if (session.name === "New chat") {
      session.name = question.length > 60 ? `${question.slice(0, 57)}…` : question;
      this.refreshSessionPickerButton();
    }
    const now = new Date().toISOString();
    const userMessage: ChatMessage = {
      id: this.plugin.createId("message"), role: "user", content: question, createdAt: now,
    };
    const assistantMessage: ChatMessage = {
      id: this.plugin.createId("message"), role: "assistant", content: "", createdAt: now,
    };
    this.workingMessageId = assistantMessage.id;
    this.workingPhase = "retrieving";
    session.messages.push(userMessage, assistantMessage);
    session.updatedAt = now;
    await this.plugin.saveSettings();
    await this.renderMessages();
    let assistantContent = this.messagesEl.querySelector(`[data-message-id="${assistantMessage.id}"] .ohc-message-content`);
    try {
      const propertyDirectives = parsePropertyDirectives(question);
      const retrieval = await this.plugin.retriever.retrieve(
        propertyDirectives.searchQuery,
        this.plugin.settings.ohsEndpoints,
        this.selection,
        this.app.vault.getName(),
        {
          searchLimitPerVault: this.plugin.settings.searchLimitPerVault,
          maxNotes: this.plugin.settings.maxNotes,
          enableReranking: this.plugin.settings.enableOhsReranking,
          enableRelatedTraversal: this.plugin.settings.enableRelatedNoteTraversal
            && shouldTraverseRelatedNotes(propertyDirectives.searchQuery),
          frontmatterFilters: propertyDirectives.frontmatterFilters,
        },
        this.controller.signal,
      );
      assistantMessage.failures = retrieval.failures;
      assistantMessage.retrievalUnavailable = retrieval.allSearchesFailed;
      if (retrieval.allSearchesFailed) {
        assistantMessage.content = retrieval.failures.some((failure) => failure.kind === "timeout")
          ? "I could not complete retrieval within the configured OHS timeout. Hybrid Chat stopped waiting, but OHS may still be processing one or more requests."
          : "I could not query the selected vault because every selected OHS endpoint failed.";
        await this.plugin.saveSettings();
        return;
      }
      const sourcesWithProperties = this.addRequestedProperties(
        retrieval.sources,
        propertyDirectives.requestedProperties,
      );
      const packed = packContext(sourcesWithProperties, {
        maxContextChars: this.plugin.settings.maxContextChars,
        maxCharsPerNote: this.plugin.settings.maxCharsPerNote,
      });
      assistantMessage.sources = packed.sources;
      this.workingPhase = "generating";
      this.sourcesRevealed.add(assistantMessage.id);
      await this.renderMessages();
      assistantContent = this.messagesEl.querySelector(`[data-message-id="${assistantMessage.id}"] .ohc-message-content`);
      const history = buildRecentChatMessages(session.messages, assistantMessage.id);
      const apiKey = profile.apiKeySecretId
        ? this.app.secretStorage.getSecret(profile.apiKeySecretId) ?? ""
        : "";
      const generation = await this.plugin.chatClient.stream({
        profile,
        apiKey,
        messages: [{
          role: "system",
          content: buildGroundedSystemPrompt(packed, {
            customInstructions: this.plugin.settings.customSystemPrompt,
            includeCurrentDateTime: this.plugin.settings.includeCurrentDateTime,
          }),
        }, ...history],
        signal: this.controller.signal,
        onToken: (token) => {
          assistantMessage.content += token;
          if (assistantContent instanceof HTMLElement) assistantContent.textContent = assistantMessage.content;
        },
      });
      if (!assistantMessage.content) assistantMessage.content = "No response content was returned.";
      else if (generation.status === "length") {
        assistantMessage.truncated = true;
        assistantMessage.truncatedReason = "length";
      } else if (generation.status === "incomplete") {
        assistantMessage.truncated = true;
        assistantMessage.truncatedReason = "stream-ended";
      }
      await this.plugin.saveSettings();
    } catch (error) {
      const canceled = this.controller.signal.aborted;
      assistantMessage.content = canceled
        ? (assistantMessage.content || "Request canceled.")
        : `Unable to complete the request: ${error instanceof Error ? error.message : String(error)}`;
      await this.plugin.saveSettings();
    } finally {
      this.controller = null;
      this.workingMessageId = null;
      this.sourcesRevealed.delete(assistantMessage.id);
      this.setBusy(false);
      await this.renderMessages();
    }
  }

  private cancel(): void {
    this.controller?.abort();
  }

  private addRequestedProperties(sources: RetrievedSource[], propertyPaths: string[]): RetrievedSource[] {
    if (propertyPaths.length === 0) return sources;
    const currentVaultName = this.app.vault.getName();
    return sources.map((source) => {
      if (source.obsidianVaultName !== currentVaultName) return source;
      const file = this.app.vault.getAbstractFileByPath(source.path);
      if (!(file instanceof TFile)) return source;
      const frontmatter = this.app.metadataCache.getFileCache(file)?.frontmatter;
      return {
        ...source,
        content: appendRequestedProperties(source.content, propertyPaths, frontmatter),
      };
    });
  }

  private setBusy(busy: boolean): void {
    this.inputEl.disabled = busy;
    this.sessionPickerButton.disabled = busy;
    setIcon(this.sendButton, busy ? "square" : "send");
    this.sendButton.setAttr("aria-label", busy ? "Cancel response" : "Send");
    this.sendButton.setAttr("title", busy ? "Cancel response" : "Send");
  }

  private async renderMessages(): Promise<void> {
    if (!this.messagesEl) return;
    this.messagesEl.empty();
    const session = this.plugin.getActiveSession();
    if (session.messages.length === 0) {
      this.messagesEl.createDiv({ cls: "ohc-empty", text: "Ask a question to search the selected OHS-backed vaults." });
      return;
    }
    for (const message of session.messages) await this.renderMessage(message);
    this.messagesEl.scrollTop = this.messagesEl.scrollHeight;
  }

  private async renderMessage(message: ChatMessage): Promise<void> {
    const wrapper = this.messagesEl.createDiv({ cls: `ohc-message is-${message.role}` });
    wrapper.dataset.messageId = message.id;
    const header = wrapper.createDiv({ cls: "ohc-message-header" });
    header.createDiv({ cls: "ohc-message-role", text: message.role === "user" ? "You" : "Assistant" });
    const actions = header.createDiv({ cls: "ohc-message-actions" });
    const copyButton = this.addIconButton(actions, "copy", "Copy message as Markdown", () => void this.copyMessage(message));
    copyButton.addClass("ohc-message-action");
    const deleteButton = this.addIconButton(actions, "trash-2", "Delete message", () => this.confirmDeleteMessage(message.id));
    deleteButton.addClass("ohc-message-action");
    deleteButton.disabled = this.controller !== null;
    const isWorking = message.role === "assistant" && message.id === this.workingMessageId;
    if (isWorking) this.renderWorkingStatus(wrapper);
    const sources = message.role === "assistant" ? message.sources ?? [] : [];
    const analysis = sources.length > 0 ? analyzeCitations(message.content, sources) : null;
    const content = wrapper.createDiv({ cls: "ohc-message-content" });
    const placeholder = message.role === "assistant" && !isWorking ? "…" : "";
    await MarkdownRenderer.render(this.app, (analysis ? analysis.content : displayMessageContent(message)) || placeholder, content, "", this);
    if (message.role === "assistant") {
      this.renderTruncation(wrapper, message);
      this.renderFailures(wrapper, message);
      if (shouldShowSources(isWorking, this.sourcesRevealed.has(message.id))) {
        this.renderSources(wrapper, analysis, message.retrievalUnavailable === true, isWorking);
      }
    }
  }

  private renderTruncation(wrapper: HTMLElement, message: ChatMessage): void {
    if (message.truncated !== true) return;
    wrapper.createDiv({
      cls: "ohc-truncation-note",
      text: message.truncatedReason === "length"
        ? "The provider stopped the response at the model's token limit. The text may be incomplete."
        : "The provider ended the stream without a completion signal. The text may be incomplete.",
    });
  }

  private renderWorkingStatus(wrapper: HTMLElement): void {
    const status = wrapper.createDiv({
      cls: "ohc-working",
      attr: { role: "status", "aria-live": "polite" },
    });
    status.createSpan({ cls: "ohc-spinner", attr: { "aria-hidden": "true" } });
    status.createSpan({ text: chatWorkLabel(this.workingPhase) });
  }

  private renderFailures(wrapper: HTMLElement, message: ChatMessage): void {
    if (!message.failures?.length) return;
    const warning = wrapper.createDiv({ cls: "ohc-partial-failures" });
    warning.createDiv({ text: message.retrievalUnavailable ? "Retrieval failed" : "Partial retrieval failures" });
    for (const failure of message.failures) {
      warning.createDiv({ text: `${failure.vaultDisplayName} (${failure.stage}): ${failure.message}` });
    }
  }

  private renderSources(wrapper: HTMLElement, analysis: CitationAnalysis | null, retrievalUnavailable: boolean, isWorking: boolean): void {
    const cited = analysis?.cited ?? [];
    const uncited = analysis?.uncited ?? [];
    const total = cited.length + uncited.length;
    if (total === 0) {
      const details = wrapper.createEl("details", { cls: "ohc-sources" });
      details.open = shouldExpandSources(total, retrievalUnavailable);
      details.createEl("summary", { text: `Sources (${total})` });
      details.createDiv({
        cls: "ohc-no-sources",
        text: retrievalUnavailable ? "Sources unavailable because retrieval failed." : "No readable sources returned.",
      });
      return;
    }
    if (isWorking) {
      // The answer is still streaming, so its citation state is not final.
      // List the retrieved sources without claiming which ones were cited.
      const details = wrapper.createEl("details", { cls: "ohc-sources ohc-sources-pending" });
      details.open = false;
      details.createEl("summary", { text: `Sources (${total})` });
      const list = details.createEl("ol");
      const all = [...cited, ...uncited].sort((left, right) => left.retrievalNumber - right.retrievalNumber);
      for (const item of all) this.addSourceButton(list.createEl("li"), item.source, item.retrievalNumber);
      return;
    }
    if (analysis !== null && analysis.unknownMarkers > 0) {
      wrapper.createDiv({
        cls: "ohc-citation-warning",
        text: "Some citation markers did not match a retrieved source and were left unverified.",
      });
    }
    if (cited.length === 0) {
      wrapper.createDiv({ cls: "ohc-no-citations", text: "This answer did not cite a retrieved source." });
      const details = wrapper.createEl("details", { cls: "ohc-sources ohc-sources-uncited" });
      details.open = false;
      details.createEl("summary", { text: `Other retrieved sources (${uncited.length})` });
      const list = details.createEl("ul");
      for (const { source, retrievalNumber } of uncited) this.addSourceButton(list.createEl("li"), source, retrievalNumber);
      return;
    }
    const citedDetails = wrapper.createEl("details", { cls: "ohc-sources ohc-sources-cited" });
    citedDetails.open = true;
    citedDetails.createEl("summary", { text: `Cited sources (${cited.length})` });
    const citedList = citedDetails.createEl("ol");
    for (const { source } of cited) this.addSourceButton(citedList.createEl("li"), source, null);
    if (uncited.length > 0) {
      const uncitedDetails = wrapper.createEl("details", { cls: "ohc-sources ohc-sources-uncited" });
      uncitedDetails.open = false;
      uncitedDetails.createEl("summary", { text: `Other retrieved sources (${uncited.length})` });
      const uncitedList = uncitedDetails.createEl("ul");
      for (const { source, retrievalNumber } of uncited) this.addSourceButton(uncitedList.createEl("li"), source, retrievalNumber);
    }
  }

  private addSourceButton(item: HTMLElement, source: RetrievedSource, retrievalRank: number | null): void {
    const button = item.createEl("button", { cls: "ohc-source-link" });
    button.createSpan({ cls: "ohc-source-label", text: source.title || source.path });
    const relationLabel = source.retrievalKind === "related" ? " · linked note" : "";
    const rankPrefix = retrievalRank !== null ? `Rank ${retrievalRank} · ` : "";
    button.createSpan({
      cls: "ohc-source-path",
      text: `${rankPrefix}${source.vaultDisplayName} :: ${source.path}${relationLabel}`,
    });
    button.addEventListener("click", () => void openCitation(this.app, source).then((opened) => {
      if (!opened) new Notice("Citation target is invalid or unavailable.");
    }));
  }

  private async newSession(): Promise<void> {
    if (this.controller) {
      new Notice("Wait for the current response to finish before creating another chat.");
      return;
    }
    const now = new Date().toISOString();
    const id = this.plugin.createId("chat");
    this.plugin.settings.sessions.push({ id, name: "New chat", createdAt: now, updatedAt: now, messages: [] });
    this.plugin.settings.activeSessionId = id;
    await this.plugin.saveSettings();
    this.refreshSessionPickerButton();
    await this.renderMessages();
  }

  private async copyMessage(message: ChatMessage): Promise<void> {
    await navigator.clipboard.writeText(messageClipboardText(message));
    new Notice("Message copied as Markdown.");
  }

  private confirmDeleteMessage(messageId: string): void {
    if (this.controller) {
      new Notice("Wait for the current response to finish before deleting messages.");
      return;
    }
    new ConfirmMessageDeleteModal(this.app, async () => {
      const session = this.plugin.getActiveSession();
      const result = removeMessageById(session.messages, messageId);
      if (!result.removed) return;
      session.messages = result.messages;
      session.updatedAt = new Date().toISOString();
      await this.plugin.saveSettings();
      await this.renderMessages();
    }).open();
  }

  private async deleteSession(): Promise<void> {
    if (this.controller) {
      new Notice("Wait for the current response to finish before deleting chats.");
      return;
    }
    if (this.plugin.settings.sessions.length <= 1) {
      new Notice("At least one chat session is required.");
      return;
    }
    const active = this.plugin.settings.activeSessionId;
    this.plugin.settings.sessions = this.plugin.settings.sessions.filter((session) => session.id !== active);
    this.plugin.settings.activeSessionId = this.plugin.settings.sessions[0]?.id ?? "default";
    await this.plugin.saveSettings();
    this.refreshSessionPickerButton();
    await this.renderMessages();
  }

  private async copySession(): Promise<void> {
    const session = this.plugin.getActiveSession();
    await navigator.clipboard.writeText(sessionToMarkdown(session));
    new Notice("Chat copied as Markdown. No vault note was created.");
  }

  private refreshSessionPickerButton(): void {
    const name = this.plugin.getActiveSession().name;
    this.sessionPickerButton.setText(name);
    this.sessionPickerButton.setAttr("title", name);
    this.sessionPickerButton.setAttr("aria-label", `Switch chat. Current chat: ${name}`);
  }

  private openSessionPicker(): void {
    if (this.controller) return;
    this.sessionPicker = new ChatSessionPicker(
      this.app,
      this.sessionPickerButton,
      this.plugin.settings.sessions,
      this.plugin.settings.activeSessionId,
      this.sessionSortOrder,
      (order) => { this.sessionSortOrder = order; },
      (session) => {
        if (this.controller || session.id === this.plugin.settings.activeSessionId) return;
        this.plugin.settings.activeSessionId = session.id;
        this.refreshSessionPickerButton();
        void this.plugin.saveSettings().then(() => this.renderMessages());
      },
      () => { this.sessionPicker = null; },
    );
    this.sessionPicker.open();
  }

  private addIconButton(parent: HTMLElement, icon: string, label: string, handler: () => void): HTMLButtonElement {
    const button = parent.createEl("button", { cls: "clickable-icon", attr: { "aria-label": label, title: label } });
    setIcon(button, icon);
    button.addEventListener("click", handler);
    return button;
  }
}

class ChatSessionPicker extends SuggestModal<ChatSession> {
  private readonly sessions: ChatSession[];
  private sortMenu: Menu | null = null;

  constructor(
    app: App,
    private readonly anchor: HTMLButtonElement,
    sessions: ChatSession[],
    private readonly activeSessionId: string,
    private sortOrder: ChatSortOrder,
    private readonly onSortChange: (order: ChatSortOrder) => void,
    private readonly onChoose: (session: ChatSession) => void,
    private readonly onDismiss: () => void,
  ) {
    super(app);
    this.sessions = sessions;
    this.limit = this.sessions.length;
    this.emptyStateText = "No matching chats";
    this.setPlaceholder("Filter chats by title or message…");
    this.inputEl.setAttr("aria-label", "Filter chats");
  }

  onOpen(): void {
    const anchor = this.anchor.getBoundingClientRect();
    this.modalEl.addClass("ohc-anchored-picker");
    this.modalEl.style.setProperty("--ohc-picker-left", `${anchor.left}px`);
    this.modalEl.style.setProperty("--ohc-picker-top", `${anchor.bottom}px`);
    this.modalEl.style.setProperty("--ohc-picker-anchor-width", `${anchor.width}px`);
    const sortButton = this.modalEl.createEl("button", {
      cls: "clickable-icon ohc-picker-sort",
      attr: { type: "button", "aria-label": "Sort chats", "aria-haspopup": "menu", title: "Sort chats" },
    });
    setIcon(sortButton, "arrow-down-wide-narrow");
    sortButton.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") event.stopPropagation();
    });
    sortButton.addEventListener("click", () => this.openSortMenu(sortButton));
    this.resultContainerEl.before(sortButton);
    void super.onOpen();
  }

  private openSortMenu(button: HTMLButtonElement): void {
    const options: { order: ChatSortOrder; title: string; icon: string }[] = [
      { order: "recent", title: "Most recent activity", icon: "arrow-down-wide-narrow" },
      { order: "oldest", title: "Oldest activity", icon: "arrow-up-narrow-wide" },
      { order: "title", title: "Alphabetical by title", icon: "arrow-down-a-z" },
    ];
    const menu = new Menu().setUseNativeMenu(false);
    this.sortMenu = menu;
    for (const { order, title, icon } of options) {
      menu.addItem((item) => item.setTitle(title).setIcon(icon).setChecked(order === this.sortOrder).onClick(() => {
        this.sortOrder = order;
        this.onSortChange(order);
        this.inputEl.dispatchEvent(new Event("input", { bubbles: true }));
      }));
    }
    menu.onHide(() => {
      this.sortMenu = null;
      this.inputEl.focus();
    });
    const anchor = button.getBoundingClientRect();
    menu.showAtPosition({ x: anchor.right, y: anchor.bottom, left: true }, button.ownerDocument);
  }

  getSuggestions(query: string): ChatSession[] {
    const term = query.trim().toLowerCase();
    const matches = this.sessions.filter((session) => !term
      || session.name.toLowerCase().includes(term)
      || session.messages.some((message) => message.content.toLowerCase().includes(term)));
    return matches.sort((a, b) => {
      const recency = b.updatedAt.localeCompare(a.updatedAt);
      if (this.sortOrder === "oldest") return -recency;
      if (this.sortOrder === "title") return a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) || recency;
      return recency;
    });
  }

  renderSuggestion(session: ChatSession, el: HTMLElement): void {
    el.createDiv({ cls: "suggestion-title", text: session.name });
    if (session.id === this.activeSessionId) {
      el.createDiv({ cls: "suggestion-note", text: "Current chat" });
    }
  }

  onClose(): void {
    this.sortMenu?.hide();
    super.onClose();
    this.onDismiss();
  }

  onChooseSuggestion(session: ChatSession): void {
    this.onChoose(session);
  }
}

class ConfirmMessageDeleteModal extends Modal {
  constructor(app: App, private readonly onConfirm: () => Promise<void>) {
    super(app);
  }

  onOpen(): void {
    this.setTitle("Delete message?");
    this.contentEl.createEl("p", { text: "This removes only this message from the current chat. This action cannot be undone." });
    const actions = this.contentEl.createDiv({ cls: "modal-button-container" });
    new ButtonComponent(actions).setButtonText("Cancel").onClick(() => this.close());
    new ButtonComponent(actions)
      .setButtonText("Delete")
      .setDestructive()
      .setCta()
      .onClick(() => {
        this.close();
        void this.onConfirm();
      });
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

function sessionToMarkdown(session: ChatSession): string {
  const lines = [`# ${session.name}`, ""];
  for (const message of session.messages) {
    const sources = message.role === "assistant" ? message.sources ?? [] : [];
    const analysis = sources.length > 0 ? analyzeCitations(message.content, sources) : null;
    lines.push(`## ${message.role === "user" ? "You" : "Assistant"}`, "", analysis ? analysis.content : displayMessageContent(message), "");
    if (message.role === "assistant" && sources.length > 0) {
      const sourceLink = (source: RetrievedSource): string => {
        const uri = buildSourceOpenUri(source);
        const label = `${source.vaultDisplayName} :: ${source.path}`;
        return uri ? `[${label}](${uri})` : label;
      };
      if (analysis && analysis.cited.length > 0) {
        lines.push("### Cited sources", "");
        for (const { source, number } of analysis.cited) lines.push(`${number}. ${sourceLink(source)}`);
        lines.push("");
        if (analysis.uncited.length > 0) {
          lines.push("### Other retrieved sources", "");
          for (const { source, retrievalNumber } of analysis.uncited) {
            lines.push(`- Rank ${retrievalNumber}: ${sourceLink(source)}`);
          }
          lines.push("");
        }
      } else {
        lines.push("This answer did not cite a retrieved source.", "", "### Other retrieved sources", "");
        for (const { source, retrievalNumber } of analysis?.uncited ?? []) {
          lines.push(`- Rank ${retrievalNumber}: ${sourceLink(source)}`);
        }
        lines.push("");
      }
    }
  }
  return lines.join("\n");
}
