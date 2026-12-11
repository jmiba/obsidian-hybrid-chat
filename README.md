# Hybrid Chat

Hybrid Chat is a desktop-only Obsidian 1.13+ plugin that provides federated, provider-neutral RAG chat over existing [Obsidian Hybrid Search (OHS)](https://github.com/flowing-abyss/obsidian-hybrid-search) services.

It does **not** create a vector index, read OHS SQLite databases, or duplicate indexing. Retrieval is read-only and uses the OHS MCP `search` and `read` tools. The explicit connection check can also call the read-only `status` tool. The user-invoked copy actions write Markdown to the system clipboard; the plugin never reads clipboard contents and does not create or modify vault notes.

## Dependencies

Hybrid Chat is a thin client over existing services and depends on:

- **Obsidian 1.13.0 or newer, desktop only** (macOS, Windows, or Linux). The plugin does not run on mobile or in the Obsidian web app.
- **One [Obsidian Hybrid Search (OHS)](https://github.com/flowing-abyss/obsidian-hybrid-search) endpoint per vault you want to search** — a running OHS Streamable HTTP MCP endpoint (default `http://127.0.0.1:3939/mcp`). Hybrid Chat does not bundle or start OHS; it queries the endpoint's `search` and `read` tools for retrieval and optionally `status` for diagnostics.
- **One OpenAI-compatible chat provider** — any server exposing `POST /v1/chat/completions`, for example a local LM Studio server (default base URL `http://127.0.0.1:1234/v1`) or a remote HTTPS endpoint. Remote providers must use HTTPS; plain HTTP is accepted only on loopback hosts. Provider API keys are stored as Obsidian `SecretStorage` secrets, never in plugin data.
- **Building from source only**: Node.js 24 and npm.

## Installation

1. **Prepare the prerequisites** (once per machine):
   - In each vault you want to chat with, install and configure the OHS plugin and start its Streamable HTTP MCP endpoint — see the [OHS repository](https://github.com/flowing-abyss/obsidian-hybrid-search) for installation and endpoint setup.
   - Run an OpenAI-compatible model server (for example, LM Studio's local server) and note its base URL, model ID, and API key if it has one.
2. **Install Hybrid Chat**: in Obsidian, open Settings → Community plugins → Browse and install **Hybrid Chat**, or manually download `main.js`, `manifest.json`, and `styles.css` from the [latest release](https://github.com/jmiba/obsidian-hybrid-chat/releases) into `<vault>/.obsidian/plugins/hybrid-chat/`.
3. **Enable the plugin** and open the chat via the ribbon icon or the **Hybrid Chat: Open chat** command.
4. **Configure it**: under Settings → Hybrid Chat, register one OHS endpoint per vault (stable ID, display name, exact Obsidian vault name, endpoint URL, timeout) and create an OpenAI-compatible provider profile (base URL, model, API-key secret); then select the active profile. See [Configuration](#configuration) for the full option list.

## Architecture

1. The sidebar selects the current vault, explicitly selected vaults, or every enabled vault, and restores the last-used scope when the view reopens.
2. `OhsMcpClient` queries the configured stateless Streamable HTTP MCP endpoints concurrently through Obsidian's desktop HTTP API, avoiding browser CORS requirements for loopback services. Discovered tool names and input schemas are cached per endpoint for five minutes, avoiding repeated `tools/list` calls while preserving a short compatibility refresh window.
3. Hybrid Chat sends only the current, directive-free question to OHS. Earlier chat turns remain available to the generation model but never alter retrieval. OHS performs hybrid retrieval and applies its native cross-encoder reranker when enabled.
4. Explicit YAML directives map to OHS frontmatter filters: `@property(status=todo)` includes an exact value, `@property(status!=done)` excludes one, and `@property(publication_date)` requests a property without filtering.
5. Conversation history remains available only to the generation model; retrieval never uses earlier turns. `FederatedRetriever` merges per-vault ranks without comparing raw cross-vault scores, and a diversity pass gives each healthy vault a chance to contribute. When the opt-in related-note setting is enabled and the question explicitly asks about relationships, the best direct result from each healthy vault is expanded through one vault-local hop of links and backlinks; at most two linked candidates per anchor are promoted.
6. Only the globally selected note paths are sent to OHS `read`. If a selected path is missing or a vault read fails, the retriever moves down the ranked candidates until the requested number of readable notes is filled or candidates are exhausted. Unavailable endpoints remain visible partial failures.
7. `ContextPacker` applies per-note and total character limits and centers long-note excerpts around the matching OHS snippet instead of always taking the beginning. Each source is namespaced as `vault_id::vault/relative/path.md`. Only explicitly requested YAML properties from the currently open vault are appended; current OHS `read` responses do not expose arbitrary cross-vault frontmatter.
8. A fresh local/UTC timestamp and optional custom instructions are added to the protected grounding prompt. No datetime MCP call or model tool selection is required.
9. `OpenAiCompatibleChatClient` sends the current question and a bounded recent transcript to `/v1/chat/completions`, then streams SSE output. A new chat starts with empty conversational memory. Retrieval never depends on model tool-calling.
10. The answer's source markers are matched to the notes included in the model's context. Cited notes appear in an expanded **Cited sources** list, while unused context notes appear under collapsed **Other retrieved sources**. Citations in the current vault open through the Obsidian workspace API. Other-vault citations use validated, percent-encoded `obsidian://open?vault=…&file=…` URIs.

The source is split into the OHS client, federated retriever, rank fusion, context packer, OpenAI-compatible client, citation mapper, settings, and session/UI layers.

Chat window in the right-hand sidebar, source opens in the main editor:

<img width="1225" height="900" alt="Chat window in the right-hand sidebar, source opens in the main editor" src="https://github.com/user-attachments/assets/01ca3e1c-3001-4728-930c-d9409694256e" />

### Opening a citation near its match

New search results request OHS preview anchors when the endpoint supports them. The preferred anchor, heading path, matching text, and available character positions stay attached to the source through retrieval and saved sessions.

For a citation in the current vault, Hybrid Chat opens the note and resolves the anchor against its current text, including unsaved edits. It accounts for frontmatter before checking body-relative offsets. If positions are stale, it looks for the matching text in the indicated heading, then for a unique match in the note. A surviving heading is the final passage fallback. Editor mode selects and centers the passage; reading mode scrolls to its line without switching modes. If no reliable location remains, the note opens normally.

For another vault, citations use the standard Obsidian heading subpath in the open URI. This is a best-effort jump to the anchor's innermost heading; exact character selection is available only in the current vault. Duplicate headings in another vault can be ambiguous. Copied chat source links also include the heading when available. [Obsidian URI heading support](https://help.obsidian.md/Extending+Obsidian/Obsidian+URI)

Existing chat citations without anchors, unsupported OHS endpoints, and notes with unusable anchors continue opening normally. Anchors identify the search match, not the exact sentence supporting every claim in the answer. Source text and anchors remain subject to the same chat-history persistence and synchronization behavior.

### Reading citations

Hybrid Chat accepts source markers such as `[S1]`, `[S1, S2]`, `[1]`, and `【S1】`, including harmless spacing or invisible characters inside the brackets. It renumbers cited notes in their first-mentioned order, starting at `[1]`. Markers for unknown sources are shown as unverified. Matching a marker to a retrieved note does not independently verify that the note supports the claim.

The source lists contain notes whose excerpts fit into the context sent to the chat provider. Notes found by search but excluded by the context limit are not shown as answer sources. If the answer cites none of the included notes, Hybrid Chat says so and keeps the notes under **Other retrieved sources**. Copying a message uses the displayed citation numbers; copying a whole chat as Markdown also includes the source grouping.

Some providers insert narrow no-break spaces between ordinary words, which can prevent line wrapping in the sidebar. Hybrid Chat converts those spaces to regular spaces for display and copying; the original provider response remains stored in the session.


## Privacy boundaries

- OHS endpoints may be local or remote. Every selected endpoint receives only the current, directive-free question; earlier user questions and assistant answers are not included in OHS queries.
- The configured chat provider receives the packed source text and up to 12 recent non-empty chat messages within a 12,000-character transcript budget. The current question is always retained. A loopback provider can keep generation local; a cloud provider sends that data to the provider.
- Remote chat endpoints must use HTTPS. Plain HTTP is accepted only for loopback hosts.
- API keys are stored by Obsidian `SecretStorage` through `SecretComponent`. Plugin data contains only secret identifiers.
- Chat sessions and retrieved source text are stored in this plugin’s `data.json` so sessions survive restarts. If the vault configuration is synchronized, that plugin data may synchronize too.
- **OHS content exclusions are search filters, not chat redaction.** `OBSIDIAN_CONTENT_IGNORE_PATTERNS` removes matching text from the search index, but OHS `read` returns the original note content. Excluded passages may still appear in packed excerpts sent to the chat provider and in saved chat history.
- Source text is marked as untrusted context in the system prompt, but prompt injection remains a model-level risk.
- This MVP has no note mutation, Redis, embeddings, Graphify, Docling, OCR, direct SQLite access, or OHS reindex calls. OHS status is queried only by the explicit connection check in settings.

## Configuration

Click the current chat title to open the chat picker. Type to filter saved chats by title or message text. Use the sort icon to change the order, then use the arrow keys and Enter to choose a chat. Press Escape to close the picker.

In Obsidian settings:

- Register one OHS Streamable HTTP MCP endpoint per vault, including a stable ID, display name, exact Obsidian vault name, and enabled/default-selection state.
- Use **Check connection** under each registered vault to initialize MCP, discover tools, and query the optional OHS `status` tool. The check reports server/protocol versions, advertised search features, index counts, embedding models, and indexing failures when provided. It uses the configured request timeout and does not search, read notes, load the reranker, or rebuild the index. Results appear in settings and are not saved to plugin data. A successful check confirms connectivity and tool availability, not retrieval quality.
- Set a per-endpoint request timeout. The default is 60 seconds for each OHS direct search, related-note traversal, or read; a client timeout stops Hybrid Chat from waiting but cannot cancel synchronous database work already running inside OHS.
- Configure one or more OpenAI-compatible profiles, choose an active profile, and select or create an API-key secret. Use **Refresh** to load model IDs from the provider's `/models` endpoint and choose one, or enter a model ID manually when discovery is unavailable.
- Optionally customize language, tone, role, or answer structure. Grounding/citation rules remain enforced separately.
- Keep the local current-date/time injection enabled when relative dates such as “today” or “last week” matter.
- OHS reranking is enabled by default. Disable it when lower latency matters more than precision. The reranker model is configured on each OHS server, not in this plugin.
- Optionally enable **one-hop related notes** for relationship-oriented questions. It is disabled by default and never runs for ordinary factual searches.
- Use explicit YAML directives in chat prompts: `@property(field=value)` filters by an exact value, `@property(field!=value)` excludes it, and `@property(field)` adds that current-vault value to answer context without filtering.
- Adjust per-vault search, global note-read, and context limits.

### Improving retrieval

Write the current question as a descriptive phrase or sentence that includes distinctive names, topics, dates, document types, and relationships. Hybrid Chat sends that question directly to OHS semantic/hybrid search; it does not reduce it to individual keywords. Because earlier turns are not part of retrieval, restate the subject in follow-up questions. When possible, search only the likely vault, use `@property(...)` filters to narrow the corpus, and enable one-hop related notes for questions explicitly about links or relationships.

For a balanced increase in recall, start with **24 results per vault**, **10 notes read**, **32,000 total context characters**, and **4,000–5,000 characters per note**, with OHS reranking enabled. For unusually difficult, high-recall searches, try **32 results per vault**, **12 notes read**, **48,000 total context characters**, and **4,000 characters per note**. The settings UI allows up to 50 results per vault and 20 notes read, but maximizing both can add latency and weakly related evidence.

Raise results per vault and notes read together: extra candidates normally cannot affect the answer unless enough globally ranked notes are subsequently read. Also raise the total context budget when reading more notes, or later sources may not fit in the provider prompt. Larger values are not always better; reduce them again when answers become slower or less focused.

The current public OHS contract exposes `search` and batch `read` over stateless Streamable HTTP. Tool prefixes and input schemas are discovered from each endpoint. Preview anchors are requested only when supported by the advertised search schema.

Streamable HTTP remains the default because multiple clients can share one long-lived OHS indexer and model cache. STDIO is not currently exposed as a Hybrid Chat transport; a future local-only mode would need to own a persistent child process and make its indexing, memory, logging, and cancellation lifecycle explicit.

## Development

```bash
npm install
npm run lint
npm run typecheck
npm test
npm run build
npm run check
```

For manual testing, copy `manifest.json`, `main.js`, and `styles.css` into `<vault>/.obsidian/plugins/hybrid-chat/`, enable the plugin, configure OHS and a chat profile, then use the ribbon icon or **Hybrid Chat: Open chat** command.

### Local multi-query trial

Run a read-only comparison against local OHS endpoints without changing plugin settings:

```bash
node scripts/trial-multi-query.mjs /path/to/config.json /path/to/cases.json dist/retrieval-trial
```

The config accepts `endpoints` (the vault registry format), `limit` (default 24 per vault), `maxNotes` (default 10), `rerank` (default true), and `repetitions` (default 2). Each case has an `id`, `query`, and one to three `reformulations`. The multi-query variant retains the original question and adds the reformulations through OHS `queries`; the baseline sends only the original question. This Node.js script accepts loopback endpoints only and uses the plugin's actual cross-vault rank fusion.

The runner checks advertised capabilities, records OHS status, warms both variants, alternates their order, and saves timings, per-vault candidates, failures, and the globally selected candidates to `results.json`. `judgments.json` pools selected candidates without variant labels for manual relevance review. It does not read note bodies, generate answers or reformulations, or assess answer correctness. Timings exclude connection discovery, automatic query generation, and downstream note reads.

Use an ignored directory such as `dist/retrieval-trial` for inputs and results: questions, paths, snippets, and OHS status can contain private information. Review pooled relevance and latency together before considering a retrieval change. Hand-written reformulations test retrieval potential; they do not validate an automatic reformulation model.

## Releases

`main.js` is generated and intentionally not committed. Run `npm run package-release` to execute every quality gate, validate that `package.json`, `manifest.json`, and `versions.json` agree, and create these files under `dist/release/`:

- `main.js`
- `manifest.json`
- `styles.css`
- `checksums.sha256`

Pushing a tag that exactly matches `manifest.json` (for example, `0.1.8`) runs the release workflow against the tagged source and generates build-provenance attestations from `checksums.sha256`. The workflow creates a draft release if needed, then uploads and verifies the three supported Obsidian assets: `main.js`, `manifest.json`, and `styles.css`. If a release for that tag already exists, it fills missing assets and checks existing assets against the tagged build without changing its notes or publication state. A new draft prepends the matching [changelog](CHANGELOG.md) entry to GitHub's generated notes. Review the draft before publishing. To repair an existing release after updating the workflow, run **Release Obsidian plugin** manually from GitHub Actions and enter the existing tag; the workflow checks out that tag before building.
