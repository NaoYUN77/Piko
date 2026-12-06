import { mkdir } from "node:fs/promises";
import type { McpStdioServerConfig } from "../mcp-config.js";
import type { ConnectorsConfig } from "../config.js";
import type { EventHub } from "../http/events.js";
import { defined } from "../records.js";
import { CredentialBroker, type CredentialBinding } from "./broker.js";
import { DiscordClient } from "./discord.js";
import { ConnectorError, connectorCode } from "./errors.js";
import { FeishuClient } from "./feishu.js";
import { GmailClient } from "./gmail.js";
import { GithubClient } from "./github.js";
import { GoogleCalendarClient } from "./google-calendar.js";
import { GoogleDriveClient } from "./google-drive.js";
import { LinearClient } from "./linear.js";
import { NotionClient } from "./notion.js";
import type { ConnectorOAuth } from "./oauth.js";
import { isHttpIpOrLoopbackHost, parseOAuthAppInput, type OAuthAppWriter } from "./oauth-apps.js";
import { OutlookClient } from "./outlook.js";
import { SlackClient } from "./slack.js";
import { SpotifyClient } from "./spotify.js";
import { stdioWorkingDirectory, validateStdioConnector } from "./stdio.js";
import {
  isOAuthProvider,
  type ConnectorConnection,
  type ConnectorDefinition,
  type ConnectorStore,
  type OAuthProvider,
} from "./store.js";
import type { TokenVault } from "./vault.js";

export type ConnectorServiceOptions = {
  readonly store: ConnectorStore;
  readonly oauth: ConnectorOAuth;
  readonly vault: TokenVault;
  readonly config: ConnectorsConfig;
  readonly ownerId: string;
  readonly dataDir: string;
  readonly hub?: EventHub;
  readonly apps?: OAuthAppWriter;
  readonly fetch?: typeof fetch;
  readonly log?: (line: string) => void;
  readonly now?: () => Date;
};

export type ConnectorList = {
  readonly definitions: readonly ConnectorDefinition[];
  readonly connections: readonly ConnectorConnection[];
};

export type OAuthConfigView = {
  readonly provider: OAuthProvider;
  readonly configured: boolean;
  readonly source: "stored" | "env" | "none";
  readonly clientId: string | null;
  readonly hasClientSecret: boolean;
  readonly callbackUrl: string;
};

export class ConnectorService {
  readonly #store: ConnectorStore;
  readonly #oauth: ConnectorOAuth;
  readonly #vault: TokenVault;
  readonly #config: ConnectorsConfig;
  readonly #ownerId: string;
  readonly #dataDir: string;
  readonly #hub: EventHub | undefined;
  readonly #broker = new CredentialBroker();
  readonly #github: GithubClient;
  readonly #gmail: GmailClient;
  readonly #outlook: OutlookClient;
  readonly #linear: LinearClient;
  readonly #notion: NotionClient;
  readonly #calendar: GoogleCalendarClient;
  readonly #drive: GoogleDriveClient;
  readonly #feishu: FeishuClient;
  readonly #slack: SlackClient;
  readonly #discord: DiscordClient;
  readonly #spotify: SpotifyClient;
  readonly #apps: OAuthAppWriter | undefined;
  readonly #log: (line: string) => void;
  readonly #now: () => Date;

  constructor(options: ConnectorServiceOptions) {
    this.#store = options.store;
    this.#oauth = options.oauth;
    this.#vault = options.vault;
    this.#config = options.config;
    this.#ownerId = options.ownerId;
    this.#dataDir = options.dataDir;
    this.#hub = options.hub;
    this.#apps = options.apps;
    this.#log = options.log ?? ((line) => console.error(line));
    this.#now = options.now ?? (() => new Date());
    const fetchImpl = options.fetch ?? fetch;
    this.#github = new GithubClient({ fetch: fetchImpl, timeoutMs: options.config.httpTimeoutMs });
    this.#gmail = new GmailClient({ fetch: fetchImpl, timeoutMs: options.config.httpTimeoutMs });
    this.#outlook = new OutlookClient({ fetch: fetchImpl, timeoutMs: options.config.httpTimeoutMs });
    this.#linear = new LinearClient({ fetch: fetchImpl, timeoutMs: options.config.httpTimeoutMs });
    this.#notion = new NotionClient({ fetch: fetchImpl, timeoutMs: options.config.httpTimeoutMs });
    this.#calendar = new GoogleCalendarClient({
      fetch: fetchImpl,
      timeoutMs: options.config.httpTimeoutMs,
      ...(options.now === undefined ? {} : { now: options.now }),
    });
    this.#drive = new GoogleDriveClient({ fetch: fetchImpl, timeoutMs: options.config.httpTimeoutMs });
    this.#feishu = new FeishuClient({ fetch: fetchImpl, timeoutMs: options.config.httpTimeoutMs });
    this.#slack = new SlackClient({ fetch: fetchImpl, timeoutMs: options.config.httpTimeoutMs });
    this.#discord = new DiscordClient({ fetch: fetchImpl, timeoutMs: options.config.httpTimeoutMs });
    this.#spotify = new SpotifyClient({ fetch: fetchImpl, timeoutMs: options.config.httpTimeoutMs });
  }

  list(): ConnectorList {
    return { definitions: this.#store.definitions(), connections: this.#store.list(this.#ownerId) };
  }

  create(input: {
    readonly provider: unknown;
    readonly slug: unknown;
    readonly command?: unknown;
    readonly args?: unknown;
  }): { readonly connection: ConnectorConnection; readonly created: boolean } {
    if (typeof input.slug !== "string") {
      throw new ConnectorError("CONNECTOR_INVALID_SLUG", "slug must be 1-48 characters of lowercase letters, digits, '-' or '_'");
    }
    let result: { readonly connection: ConnectorConnection; readonly created: boolean };
    if (input.provider === "mcp_stdio") {
      const command = validateStdioConnector({
        command: input.command,
        args: input.args,
        allowlist: this.#config.stdioAllowlist,
      });
      result = this.#store.createStdio({
        ownerId: this.#ownerId,
        slug: input.slug,
        command: command.command,
        args: command.args,
        cwd: stdioWorkingDirectory(this.#dataDir, input.slug),
      });
    } else if (isOAuthProvider(input.provider)) {
      result = this.#store.create({ ownerId: this.#ownerId, provider: input.provider, slug: input.slug });
    } else {
      throw new ConnectorError("CONNECTOR_INVALID_PROVIDER", "unsupported connector provider");
    }
    if (result.created) this.#changed(result.connection);
    return result;
  }

  async stdioServers(): Promise<McpStdioServerConfig[]> {
    const MAX_STDIO_SERVERS = 4;
    const configs = this.#store.stdioConfigs(this.#ownerId);
    if (configs.length > MAX_STDIO_SERVERS) {
      this.#log(`Stdio connectors limited to ${MAX_STDIO_SERVERS}; ${configs.length - MAX_STDIO_SERVERS} not started`);
    }
    const used = new Set<string>();
    const servers: McpStdioServerConfig[] = [];
    for (const config of configs.slice(0, MAX_STDIO_SERVERS)) {
      try {
        const command = validateStdioConnector({
          command: config.command,
          args: config.args,
          allowlist: this.#config.stdioAllowlist,
        });
        const cwd = stdioWorkingDirectory(this.#dataDir, config.slug);
        await mkdir(cwd, { recursive: true, mode: 0o700 });
        let name = `conn_${config.slug}`.slice(0, 24);
        for (let suffix = 2; used.has(name); suffix += 1) {
          name = `conn_${config.slug}`.slice(0, 22) + `_${suffix}`;
        }
        used.add(name);
        servers.push({
          name,
          transport: "stdio",
          command: command.command,
          args: [...command.args],
          cwd,
          env: {},
          inheritEnv: false,
          timeoutMs: 60_000,
          connectTimeoutMs: 10_000,
        });
      } catch (error) {
        this.#log(`Stdio connector ${config.slug} skipped (${connectorCode(error)})`);
      }
    }
    return servers;
  }

  async disconnect(slug: string): Promise<void> {
    const connection = this.#store.get(this.#ownerId, slug);
    if (connection === undefined) throw new ConnectorError("CONNECTOR_NOT_FOUND", "connector was not found");
    await this.#vault.remove(connection);
    if (!this.#store.disconnect(connection.id)) {
      throw new ConnectorError("CONNECTOR_NOT_FOUND", "connector was not found");
    }
    this.#changed(this.#store.getById(connection.id) ?? connection);
  }

  async startOAuth(slug: string): Promise<{ readonly url: string }> {
    const connection = this.#store.get(this.#ownerId, slug);
    if (connection === undefined) throw new ConnectorError("CONNECTOR_NOT_FOUND", "connector was not found");
    if (!isOAuthProvider(connection.provider)) {
      throw new ConnectorError("CONNECTOR_INVALID_PROVIDER", "unsupported connector provider");
    }
    const started = await this.#oauth.start(connection);
    this.#store.createOAuthSession({
      state: started.state,
      connectionId: connection.id,
      ownerId: connection.ownerId,
      provider: connection.provider,
      codeVerifier: started.codeVerifier,
      redirectUri: started.redirectUri,
      scopes: connection.scopes,
      expiresAt: new Date(this.#now().getTime() + this.#config.oauthStateTtlMs).toISOString(),
    });
    return { url: started.url };
  }

  async completeOAuth(state: string, code: string): Promise<ConnectorConnection> {
    if (state === "" || code === "" || state.length > 512 || code.length > 4_096) {
      throw stateInvalid();
    }
    const session = this.#store.consumeOAuthSession(state);
    if (session === undefined) throw stateInvalid();
    const connection = this.#store.getById(session.connectionId);
    if (connection === undefined || connection.provider !== session.provider) throw stateInvalid();
    try {
      const result = await this.#oauth.exchange(connection, session, code);
      await this.#vault.save(connection, result.token, {
        accountLabel: result.accountLabel,
        scopes: result.scopes,
      });
      const connected = this.#store.setConnected(connection.id, {
        accountLabel: result.accountLabel,
        scopes: result.scopes,
      });
      this.#changed(connected);
      return connected;
    } catch (error) {
      const codeName = error instanceof ConnectorError ? error.code : connectorCode(error);
      this.#store.setStatus(connection.id, "error", codeName);
      this.#store.audit(connection.id, "oauth.exchange_failed", codeName);
      if (error instanceof ConnectorError) throw error;
      throw new ConnectorError("CONNECTOR_OAUTH_EXCHANGE_FAILED", "OAuth token exchange failed");
    }
  }

  get oauthReturnUrl(): string | undefined {
    return this.#config.oauthReturnUrl;
  }

  async oauthConfig(provider: unknown): Promise<OAuthConfigView> {
    if (!isOAuthProvider(provider)) {
      throw new ConnectorError("CONNECTOR_INVALID_PROVIDER", "unsupported connector provider");
    }
    return this.#oauth.appConfig(provider);
  }

  async setOAuthConfig(provider: unknown, body: unknown): Promise<OAuthConfigView> {
    if (!isOAuthProvider(provider)) {
      throw new ConnectorError("CONNECTOR_INVALID_PROVIDER", "unsupported connector provider");
    }
    if (this.#apps === undefined) {
      throw new ConnectorError("CONNECTOR_OAUTH_DISABLED", "oauth app storage is not available");
    }
    await this.#apps.put(provider, parseOAuthAppInput(body));
    return this.#oauth.appConfig(provider);
  }

  async completeOAuthUrl(provider: unknown, body: unknown): Promise<ConnectorConnection> {
    if (!isOAuthProvider(provider)) {
      throw new ConnectorError("CONNECTOR_INVALID_PROVIDER", "unsupported connector provider");
    }
    const { code, state } = parseOAuthCompletion(body);
    const connection = await this.completeOAuth(state, code);
    if (connection.provider !== provider) throw stateInvalid();
    return connection;
  }

  async listRepositories(input: { readonly connection?: string; readonly perPage?: number }, binding: CredentialBinding) {
    return this.#call("github", "connector_github_list_repositories", input, binding, (token) => this.#github.listRepositories(token, defined(input, "perPage")));
  }

  async listIssues(
    input: { readonly connection?: string; readonly repo: string; readonly state?: string; readonly perPage?: number },
    binding: CredentialBinding,
  ) {
    return this.#call("github", "connector_github_list_issues", input, binding, (token) => this.#github.listIssues(token, input.repo, defined(input, "state", "perPage")));
  }

  async getIssue(
    input: { readonly connection?: string; readonly repo: string; readonly number: number },
    binding: CredentialBinding,
  ) {
    return this.#call("github", "connector_github_get_issue", input, binding, (token) => this.#github.getIssue(token, input.repo, input.number));
  }

  async searchMessages(
    input: { readonly connection?: string; readonly query?: string; readonly maxResults?: number },
    binding: CredentialBinding,
  ) {
    return this.#call("gmail", "connector_gmail_search_messages", input, binding, (token) => this.#gmail.searchMessages(token, input.query ?? "", defined(input, "maxResults")));
  }

  async getMessage(input: { readonly connection?: string; readonly id: string }, binding: CredentialBinding) {
    return this.#call("gmail", "connector_gmail_get_message", input, binding, (token) => this.#gmail.getMessage(token, input.id));
  }

  async listOutlookMessages(
    input: { readonly connection?: string; readonly maxResults?: number },
    binding: CredentialBinding,
  ) {
    return this.#call("outlook", "connector_outlook_list_messages", input, binding, (token) => this.#outlook.listMessages(token, defined(input, "maxResults")));
  }

  async searchOutlookMessages(
    input: { readonly connection?: string; readonly query: string; readonly maxResults?: number },
    binding: CredentialBinding,
  ) {
    return this.#call("outlook", "connector_outlook_search_messages", input, binding, (token) => this.#outlook.searchMessages(token, input.query, defined(input, "maxResults")));
  }

  async getOutlookMessage(input: { readonly connection?: string; readonly id: string }, binding: CredentialBinding) {
    return this.#call("outlook", "connector_outlook_get_message", input, binding, (token) => this.#outlook.getMessage(token, input.id));
  }

  async listLinearIssues(
    input: { readonly connection?: string; readonly team?: string; readonly state?: string; readonly maxResults?: number },
    binding: CredentialBinding,
  ) {
    return this.#call("linear", "connector_linear_list_issues", input, binding, (token) => this.#linear.listIssues(token, defined(input, "team", "state", "maxResults")));
  }

  async searchLinearIssues(
    input: { readonly connection?: string; readonly query: string; readonly maxResults?: number },
    binding: CredentialBinding,
  ) {
    return this.#call("linear", "connector_linear_search_issues", input, binding, (token) => this.#linear.searchIssues(token, input.query, defined(input, "maxResults")));
  }

  async getLinearIssue(input: { readonly connection?: string; readonly identifier: string }, binding: CredentialBinding) {
    return this.#call("linear", "connector_linear_get_issue", input, binding, (token) => this.#linear.getIssue(token, input.identifier));
  }

  async searchNotion(
    input: { readonly connection?: string; readonly query: string; readonly maxResults?: number },
    binding: CredentialBinding,
  ) {
    return this.#call("notion", "connector_notion_search", input, binding, (token) => this.#notion.search(token, input.query, defined(input, "maxResults")));
  }

  async getNotionPage(input: { readonly connection?: string; readonly pageId: string }, binding: CredentialBinding) {
    return this.#call("notion", "connector_notion_get_page", input, binding, (token) => this.#notion.getPage(input.pageId, token));
  }

  async listCalendarEvents(
    input: { readonly connection?: string; readonly days?: number; readonly maxResults?: number },
    binding: CredentialBinding,
  ) {
    return this.#call("google_calendar", "connector_google_calendar_list_events", input, binding, (token) => this.#calendar.listEvents(token, defined(input, "days", "maxResults")));
  }

  async getCalendarEvent(input: { readonly connection?: string; readonly eventId: string }, binding: CredentialBinding) {
    return this.#call("google_calendar", "connector_google_calendar_get_event", input, binding, (token) => this.#calendar.getEvent(token, input.eventId));
  }

  async searchDriveFiles(
    input: { readonly connection?: string; readonly query: string; readonly maxResults?: number },
    binding: CredentialBinding,
  ) {
    return this.#call("google_drive", "connector_google_drive_search_files", input, binding, (token) => this.#drive.searchFiles(token, input.query, defined(input, "maxResults")));
  }

  async getDriveFile(input: { readonly connection?: string; readonly fileId: string }, binding: CredentialBinding) {
    return this.#call("google_drive", "connector_google_drive_get_file", input, binding, (token) => this.#drive.getFile(token, input.fileId));
  }

  async createIssue(
    input: { readonly connection?: string; readonly repo: string; readonly title: string; readonly body?: string },
    binding: CredentialBinding,
  ) {
    return this.#call("github", "connector_github_create_issue", input, binding, (token) => this.#github.createIssue(token, input.repo, {
        title: input.title,
        ...defined(input, "body"),
      }));
  }

  async commentIssue(
    input: { readonly connection?: string; readonly repo: string; readonly number: number; readonly body: string },
    binding: CredentialBinding,
  ) {
    return this.#call("github", "connector_github_comment_issue", input, binding, (token) => this.#github.commentIssue(token, input.repo, input.number, input.body));
  }

  async updateIssue(
    input: {
      readonly connection?: string;
      readonly repo: string;
      readonly number: number;
      readonly state?: string;
      readonly labels?: readonly string[];
    },
    binding: CredentialBinding,
  ) {
    return this.#call("github", "connector_github_update_issue", input, binding, (token) => this.#github.updateIssue(token, input.repo, input.number, defined(input, "state", "labels")));
  }

  async sendGmailMessage(
    input: { readonly connection?: string; readonly to: string; readonly subject: string; readonly body: string },
    binding: CredentialBinding,
  ) {
    return this.#call("gmail", "connector_gmail_send_message", input, binding, (token) => this.#gmail.sendMessage(token, { to: input.to, subject: input.subject, body: input.body }));
  }

  async createGmailDraft(
    input: { readonly connection?: string; readonly to: string; readonly subject: string; readonly body: string },
    binding: CredentialBinding,
  ) {
    return this.#call("gmail", "connector_gmail_create_draft", input, binding, (token) => this.#gmail.createDraft(token, { to: input.to, subject: input.subject, body: input.body }));
  }

  async modifyGmailLabels(
    input: {
      readonly connection?: string;
      readonly id: string;
      readonly archive?: boolean;
      readonly markRead?: boolean;
      readonly addLabel?: string;
    },
    binding: CredentialBinding,
  ) {
    return this.#call("gmail", "connector_gmail_modify_labels", input, binding, (token) => this.#gmail.modifyLabels(token, input.id, defined(input, "archive", "markRead", "addLabel")));
  }

  async sendOutlookMessage(
    input: { readonly connection?: string; readonly to: string; readonly subject: string; readonly body: string },
    binding: CredentialBinding,
  ) {
    return this.#call("outlook", "connector_outlook_send_message", input, binding, (token) => this.#outlook.sendMessage(token, { to: input.to, subject: input.subject, body: input.body }));
  }

  async replyOutlookMessage(
    input: { readonly connection?: string; readonly id: string; readonly comment: string },
    binding: CredentialBinding,
  ) {
    return this.#call("outlook", "connector_outlook_reply_message", input, binding, (token) => this.#outlook.replyMessage(token, input.id, input.comment));
  }

  async updateOutlookMessage(
    input: { readonly connection?: string; readonly id: string; readonly isRead?: boolean; readonly moveTo?: string },
    binding: CredentialBinding,
  ) {
    return this.#call("outlook", "connector_outlook_update_message", input, binding, (token) => this.#outlook.updateMessage(token, input.id, defined(input, "isRead", "moveTo")));
  }

  async createLinearIssue(
    input: { readonly connection?: string; readonly team: string; readonly title: string; readonly description?: string },
    binding: CredentialBinding,
  ) {
    return this.#call("linear", "connector_linear_create_issue", input, binding, (token) => this.#linear.createIssue(token, {
        team: input.team,
        title: input.title,
        ...defined(input, "description"),
      }));
  }

  async updateLinearIssue(
    input: {
      readonly connection?: string;
      readonly identifier: string;
      readonly state?: string;
      readonly title?: string;
      readonly assignee?: string;
    },
    binding: CredentialBinding,
  ) {
    return this.#call("linear", "connector_linear_update_issue", input, binding, (token) => this.#linear.updateIssue(token, input.identifier, defined(input, "state", "title", "assignee")));
  }

  async commentLinearIssue(
    input: { readonly connection?: string; readonly identifier: string; readonly body: string },
    binding: CredentialBinding,
  ) {
    return this.#call("linear", "connector_linear_comment_issue", input, binding, (token) => this.#linear.commentIssue(token, input.identifier, input.body));
  }

  async createNotionPage(
    input: { readonly connection?: string; readonly parentId: string; readonly title: string; readonly content?: string },
    binding: CredentialBinding,
  ) {
    return this.#call("notion", "connector_notion_create_page", input, binding, (token) => this.#notion.createPage(token, {
        parentId: input.parentId,
        title: input.title,
        ...defined(input, "content"),
      }));
  }

  async appendNotionBlocks(
    input: { readonly connection?: string; readonly pageId: string; readonly content: string },
    binding: CredentialBinding,
  ) {
    return this.#call("notion", "connector_notion_append_blocks", input, binding, (token) => this.#notion.appendBlocks(token, { pageId: input.pageId, content: input.content }));
  }

  async createCalendarEvent(
    input: {
      readonly connection?: string;
      readonly summary: string;
      readonly start: string;
      readonly end: string;
      readonly timeZone?: string;
      readonly description?: string;
      readonly location?: string;
    },
    binding: CredentialBinding,
  ) {
    return this.#call("google_calendar", "connector_google_calendar_create_event", input, binding, (token) => this.#calendar.createEvent(token, {
        summary: input.summary,
        start: input.start,
        end: input.end,
        ...defined(input, "timeZone", "description", "location"),
      }));
  }

  async updateCalendarEvent(
    input: {
      readonly connection?: string;
      readonly eventId: string;
      readonly summary?: string;
      readonly description?: string;
      readonly location?: string;
      readonly start?: string;
      readonly end?: string;
      readonly timeZone?: string;
    },
    binding: CredentialBinding,
  ) {
    return this.#call("google_calendar", "connector_google_calendar_update_event", input, binding, (token) => this.#calendar.updateEvent(token, input.eventId, defined(input, "summary", "description", "location", "start", "end", "timeZone")));
  }

  async createDriveFile(
    input: { readonly connection?: string; readonly name: string; readonly content: string },
    binding: CredentialBinding,
  ) {
    return this.#call("google_drive", "connector_google_drive_create_file", input, binding, (token) => this.#drive.createFile(token, { name: input.name, content: input.content }));
  }

  async updateDriveFile(
    input: { readonly connection?: string; readonly fileId: string; readonly name?: string; readonly content?: string },
    binding: CredentialBinding,
  ) {
    return this.#call("google_drive", "connector_google_drive_update_file", input, binding, (token) => this.#drive.updateFile(token, input.fileId, defined(input, "name", "content")));
  }

  close(): void {
    this.#broker.revokeAll();
  }

  async listFeishuChats(input: { readonly connection?: string; readonly pageSize?: number }, binding: CredentialBinding) {
    return this.#call("feishu", "connector_feishu_list_chats", input, binding, (token) => this.#feishu.listChats(token, defined(input, "pageSize")));
  }

  async getFeishuMessages(
    input: { readonly connection?: string; readonly chatId: string; readonly pageSize?: number },
    binding: CredentialBinding,
  ) {
    return this.#call("feishu", "connector_feishu_get_messages", input, binding, (token) => this.#feishu.getMessages(token, input.chatId, defined(input, "pageSize")));
  }

  async sendFeishuMessage(
    input: { readonly connection?: string; readonly chatId: string; readonly text: string },
    binding: CredentialBinding,
  ) {
    return this.#call("feishu", "connector_feishu_send_message", input, binding, (token) => this.#feishu.sendMessage(token, input.chatId, input.text));
  }

  async updateFeishuMessage(
    input: { readonly connection?: string; readonly messageId: string; readonly text: string },
    binding: CredentialBinding,
  ) {
    return this.#call("feishu", "connector_feishu_update_message", input, binding, (token) => this.#feishu.updateMessage(token, input.messageId, input.text));
  }

  async readFeishuDoc(input: { readonly connection?: string; readonly documentId: string }, binding: CredentialBinding) {
    return this.#call("feishu", "connector_feishu_read_doc", input, binding, (token) => this.#feishu.readDoc(token, input.documentId));
  }

  async createFeishuDoc(input: { readonly connection?: string; readonly title: string }, binding: CredentialBinding) {
    return this.#call("feishu", "connector_feishu_create_doc", input, binding, (token) => this.#feishu.createDoc(token, input.title));
  }

  async updateFeishuDoc(
    input: { readonly connection?: string; readonly documentId: string; readonly text: string },
    binding: CredentialBinding,
  ) {
    return this.#call("feishu", "connector_feishu_update_doc", input, binding, (token) => this.#feishu.updateDoc(token, input.documentId, input.text));
  }

  async listFeishuEvents(input: { readonly connection?: string; readonly pageSize?: number }, binding: CredentialBinding) {
    return this.#call("feishu", "connector_feishu_list_events", input, binding, (token) => this.#feishu.listEvents(token, defined(input, "pageSize")));
  }

  async createFeishuEvent(
    input: {
      readonly connection?: string;
      readonly summary: string;
      readonly startTs: string;
      readonly endTs: string;
      readonly description?: string;
    },
    binding: CredentialBinding,
  ) {
    return this.#call("feishu", "connector_feishu_create_event", input, binding, (token) => this.#feishu.createEvent(token, {
        summary: input.summary,
        startTs: input.startTs,
        endTs: input.endTs,
        ...defined(input, "description"),
      }));
  }

  async updateFeishuEvent(
    input: {
      readonly connection?: string;
      readonly eventId: string;
      readonly summary?: string;
      readonly description?: string;
    },
    binding: CredentialBinding,
  ) {
    return this.#call("feishu", "connector_feishu_update_event", input, binding, (token) => this.#feishu.updateEvent(token, input.eventId, defined(input, "summary", "description")));
  }

  async listSlackChannels(input: { readonly connection?: string; readonly limit?: number }, binding: CredentialBinding) {
    return this.#call("slack", "connector_slack_list_channels", input, binding, (token) => this.#slack.listChannels(token, defined(input, "limit")));
  }

  async getSlackMessages(
    input: { readonly connection?: string; readonly channel: string; readonly limit?: number },
    binding: CredentialBinding,
  ) {
    return this.#call("slack", "connector_slack_get_messages", input, binding, (token) => this.#slack.getMessages(token, input.channel, defined(input, "limit")));
  }

  async sendSlackMessage(
    input: { readonly connection?: string; readonly channel: string; readonly text: string },
    binding: CredentialBinding,
  ) {
    return this.#call("slack", "connector_slack_send_message", input, binding, (token) => this.#slack.sendMessage(token, input.channel, input.text));
  }

  async updateSlackMessage(
    input: { readonly connection?: string; readonly channel: string; readonly ts: string; readonly text: string },
    binding: CredentialBinding,
  ) {
    return this.#call("slack", "connector_slack_update_message", input, binding, (token) => this.#slack.updateMessage(token, input.channel, input.ts, input.text));
  }

  async deleteSlackMessage(
    input: { readonly connection?: string; readonly channel: string; readonly ts: string },
    binding: CredentialBinding,
  ) {
    return this.#call("slack", "connector_slack_delete_message", input, binding, (token) => this.#slack.deleteMessage(token, input.channel, input.ts));
  }

  async listDiscordGuilds(input: { readonly connection?: string }, binding: CredentialBinding) {
    return this.#call("discord", "connector_discord_list_guilds", input, binding, (token) => this.#discord.listGuilds(token));
  }

  async listDiscordChannels(
    input: { readonly connection?: string; readonly guildId?: string },
    binding: CredentialBinding,
  ) {
    return this.#call("discord", "connector_discord_list_channels", input, binding, (token) => this.#discord.listChannels(token, defined(input, "guildId")));
  }

  async getDiscordMessages(
    input: { readonly connection?: string; readonly channelId: string; readonly limit?: number },
    binding: CredentialBinding,
  ) {
    return this.#call("discord", "connector_discord_get_messages", input, binding, (token) => this.#discord.getMessages(token, input.channelId, defined(input, "limit")));
  }

  async sendDiscordMessage(
    input: { readonly connection?: string; readonly channelId: string; readonly content: string },
    binding: CredentialBinding,
  ) {
    return this.#call("discord", "connector_discord_send_message", input, binding, (token) => this.#discord.sendMessage(token, input.channelId, input.content));
  }

  async updateDiscordMessage(
    input: { readonly connection?: string; readonly channelId: string; readonly messageId: string; readonly content: string },
    binding: CredentialBinding,
  ) {
    return this.#call("discord", "connector_discord_update_message", input, binding, (token) => this.#discord.updateMessage(token, input.channelId, input.messageId, input.content));
  }

  async deleteDiscordMessage(
    input: { readonly connection?: string; readonly channelId: string; readonly messageId: string },
    binding: CredentialBinding,
  ) {
    return this.#call("discord", "connector_discord_delete_message", input, binding, (token) => this.#discord.deleteMessage(token, input.channelId, input.messageId));
  }

  async searchSpotify(
    input: { readonly connection?: string; readonly query: string; readonly type?: string; readonly limit?: number },
    binding: CredentialBinding,
  ) {
    return this.#call("spotify", "connector_spotify_search", input, binding, (token) => this.#spotify.search(token, input.query, defined(input, "type", "limit")));
  }

  async getSpotifyPlayback(input: { readonly connection?: string }, binding: CredentialBinding) {
    return this.#call("spotify", "connector_spotify_get_playback", input, binding, (token) => this.#spotify.getPlayback(token));
  }

  async controlSpotifyPlayback(
    input: {
      readonly connection?: string;
      readonly action: "play" | "pause" | "next" | "previous" | "shuffle" | "repeat" | "volume" | "seek";
      readonly shuffle?: boolean;
      readonly repeat?: string;
      readonly volumePercent?: number;
      readonly positionMs?: number;
    },
    binding: CredentialBinding,
  ) {
    return this.#call("spotify", "connector_spotify_control_playback", input, binding, (token) => this.#spotify.controlPlayback(token, {
        action: input.action,
        ...defined(input, "shuffle", "repeat", "volumePercent", "positionMs"),
      }));
  }

  async listSpotifyPlaylists(input: { readonly connection?: string; readonly limit?: number }, binding: CredentialBinding) {
    return this.#call("spotify", "connector_spotify_list_playlists", input, binding, (token) => this.#spotify.listPlaylists(token, defined(input, "limit")));
  }

  async createSpotifyPlaylist(
    input: { readonly connection?: string; readonly name: string; readonly description?: string; readonly isPublic?: boolean },
    binding: CredentialBinding,
  ) {
    return this.#call("spotify", "connector_spotify_create_playlist", input, binding, (token) => this.#spotify.createPlaylist(token, {
        name: input.name,
        ...defined(input, "description", "isPublic"),
      }));
  }

  async updateSpotifyPlaylist(
    input: {
      readonly connection?: string;
      readonly playlistId: string;
      readonly name?: string;
      readonly description?: string;
      readonly isPublic?: boolean;
      readonly addUris?: readonly string[];
    },
    binding: CredentialBinding,
  ) {
    return this.#call("spotify", "connector_spotify_update_playlist", input, binding, (token) => this.#spotify.updatePlaylist(token, input.playlistId, defined(input, "name", "description", "isPublic", "addUris")));
  }

  #call<T>(
    provider: OAuthProvider,
    tool: string,
    input: { readonly connection?: string },
    binding: CredentialBinding,
    call: (token: string) => Promise<T>,
  ): Promise<T> {
    return this.#withConnection(provider, input.connection, binding, tool, (_connection, token) => call(token));
  }

  async #withConnection<T>(
    provider: OAuthProvider,
    slug: string | undefined,
    binding: CredentialBinding,
    tool: string,
    call: (connection: ConnectorConnection, token: string) => Promise<T>,
  ): Promise<T> {
    const connection = this.#pick(provider, slug);
    if (connection.status !== "connected") {
      this.#requestCredential(connection, tool, binding);
      throw new ConnectorError("CONNECTOR_NOT_CONNECTED", "connector is not authorized yet");
    }
    let token: string;
    try {
      token = await this.#vault.accessToken(connection);
    } catch (error) {
      if (error instanceof ConnectorError && error.code === "CONNECTOR_NOT_CONNECTED") {
        this.#requestCredential(connection, tool, binding);
      }
      throw error;
    }
    const capability = this.#broker.issue({ ...binding, connectionId: connection.id, tool }, token, this.#config.leaseTtlMs);
    const leased = this.#broker.consume(capability, { ...binding, connectionId: connection.id, tool });
    try {
      return await call(connection, leased);
    } catch (error) {
      if (error instanceof ConnectorError && error.code === "CONNECTOR_AUTH_EXPIRED") {
        this.#store.setStatus(connection.id, "error", "CONNECTOR_AUTH_EXPIRED");
        this.#changed(this.#store.getById(connection.id) ?? connection);
        this.#requestCredential(connection, tool, binding);
      }
      throw error;
    }
  }

  #pick(provider: OAuthProvider, slug: string | undefined): ConnectorConnection {
    const connections = this.#store.list(this.#ownerId).filter((entry) => entry.provider === provider);
    if (slug !== undefined && slug !== "") {
      const found = connections.find((entry) => entry.slug === slug);
      if (found === undefined) throw new ConnectorError("CONNECTOR_NOT_FOUND", "connector was not found");
      return found;
    }
    if (connections.length === 0) {
      throw new ConnectorError("CONNECTOR_NOT_FOUND", "no connector of this provider exists");
    }
    if (connections.length > 1) {
      throw new ConnectorError("CONNECTOR_INVALID_INPUT", "multiple connectors match; pass connection=<slug>");
    }
    return connections[0]!;
  }

  #requestCredential(connection: ConnectorConnection, tool: string, binding: CredentialBinding): void {
    this.#hub?.broadcast("credential.request", {
      connectionId: connection.id,
      provider: connection.provider,
      slug: connection.slug,
      tool,
      requestId: binding.requestId,
    });
  }

  #changed(connection: ConnectorConnection): void {
    this.#hub?.broadcast("connector.changed", {
      connection: {
        id: connection.id,
        provider: connection.provider,
        slug: connection.slug,
        status: connection.status,
        accountLabel: connection.accountLabel,
        scopes: connection.scopes,
      },
    });
  }
}

function stateInvalid(): ConnectorError {
  return new ConnectorError("CONNECTOR_OAUTH_STATE_INVALID", "OAuth state is invalid or has expired");
}

function parseOAuthCompletion(body: unknown): { readonly code: string; readonly state: string } {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new ConnectorError("CONNECTOR_INVALID_INPUT", "body must be an object with callbackUrl or code and state");
  }
  const input = body as Record<string, unknown>;
  if (typeof input.callbackUrl === "string" && input.callbackUrl !== "") {
    if (input.callbackUrl.length > 8_192) {
      throw new ConnectorError("CONNECTOR_INVALID_INPUT", "callbackUrl is too long");
    }
    let url: URL;
    try {
      url = new URL(input.callbackUrl);
    } catch {
      throw new ConnectorError("CONNECTOR_INVALID_INPUT", "callbackUrl is not a valid URL");
    }
    if (url.protocol !== "https:" && !(url.protocol === "http:" && isHttpIpOrLoopbackHost(url.hostname))) {
      throw new ConnectorError("CONNECTOR_INVALID_INPUT", "callbackUrl must be an https, IP, or loopback http URL");
    }
    if (url.searchParams.has("error")) {
      throw new ConnectorError("CONNECTOR_OAUTH_EXCHANGE_FAILED", "the provider denied the authorization request");
    }
    const code = url.searchParams.get("code");
    const state = url.searchParams.get("state");
    if (code === null || state === null) {
      throw new ConnectorError("CONNECTOR_INVALID_INPUT", "callbackUrl must carry code and state query parameters");
    }
    return { code, state };
  }
  if (typeof input.code === "string" && typeof input.state === "string") {
    return { code: input.code, state: input.state };
  }
  throw new ConnectorError("CONNECTOR_INVALID_INPUT", "body must be an object with callbackUrl or code and state");
}
