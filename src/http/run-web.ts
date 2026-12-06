import { existsSync } from "node:fs";
import { join } from "node:path";
import { defineExtension } from "@earendil-works/pi-durable";
import { openAgent } from "../agent.js";
import { buildAgentOptions } from "../agent-options.js";
import { ApprovalService } from "../approvals/index.js";
import type {
  BrowserHandoffService,
  BrowserRuntime,
  BrowserSessionManager,
} from "../browser/index.js";
import { createSecretsExtension } from "../secrets/tools.js";
import { SecretInjectionVault } from "../secrets/injection-vault.js";
import type { SubagentRunProvider } from "../subagents/manager.js";
import { UsageLedger } from "../usage/index.js";
import type { OpenConnectorsResult } from "../connectors/index.js";
import { ConfigurationError, resolveProviderConfigPath, type readConfig, type WebConfig } from "../config.js";
import { readProviderConfig } from "../provider-config.js";
import { PROVIDER_IDS } from "../providers.js";
import { ModelConfigService } from "../model-config/index.js";
import type { ReminderScheduler, ReminderStore } from "../reminders.js";
import type { ensureMemoryFs } from "../memory-fs.js";
import type { RoutinesRuntime } from "../routines/runtime.js";
import type { SqliteRoutineStore } from "../routines/store.js";
import type { WatchersRuntime } from "../watchers/index.js";
import type { SqliteWatchStore } from "../watchers/store.js";
import { AgentGate } from "./agent-gate.js";
import { WebHostDelivery } from "./host-delivery.js";
import { SseEventStore } from "./event-store.js";
import { EventHub } from "./events.js";
import { loadOrCreatePairing, printPairingBanner, writeEasytierServerConfig } from "../pairing.js";
import { EvalCaptureStore } from "../evals/capture-store.js";
import { ReplyStyleStore } from "../persona/style.js";
import { createWebServer } from "./server.js";
import { WebRequestStore } from "./store.js";
import { UploadStore } from "./uploads.js";
import { RequestWorker } from "./worker.js";
import type { ModelUsedEvent } from "../model-failover.js";
import { addLocalDays, localParts, zonedInstant } from "../routines/time.js";
import { openRuntimeHost, MAIN_AGENT_SPILL_RUN_ID, type RuntimeHost } from "../runtime/index.js";
import type { OneShotWorker } from "../runtime/oneshot/index.js";
import type { ToolOutputSpill } from "../tools.js";

export const WEB_APP_VERSION = "1.0.0";

export async function runWebMode(
  config: ReturnType<typeof readConfig>,
  signal: AbortSignal,
): Promise<void> {
  const web: WebConfig = config.web;

  if (existsSync(join(config.dataDir, "web-auth.json"))) {
    console.info("web-auth.json is deprecated and ignored: Aster now binds loopback behind the EasyTier private network without password login");
  }

  const pairing = loadOrCreatePairing(config.dataDir);
  if (pairing !== null) {
    writeEasytierServerConfig(process.env.ASTER_NET_CONFIG_DIR ?? config.dataDir, pairing);
    printPairingBanner(pairing, (line) => console.info(line));
  }

  const store = new WebRequestStore(join(config.dataDir, "web.sqlite"));
  const uploads = new UploadStore({ dataDir: config.dataDir });
  const hub = new EventHub();
  const sseEventStore = new SseEventStore(join(config.dataDir, "web.sqlite"));
  hub.attachStore(sseEventStore);
  const approvals = new ApprovalService({
    dbPath: join(config.dataDir, "approvals.sqlite"),
    hub,
    shutdownSignal: signal,
  });
  let host: WebHostDelivery | undefined;
  const usageLedger = new UsageLedger({
    dbPath: join(config.dataDir, "usage.sqlite"),
    timezone: config.memory.timezone,
    onDailyBudgetCrossed: (event) => {
      if (host === undefined) return;
      const text = `今日 Token 用量已达 ${event.todayTokens.toLocaleString("en-US")}，超过你设置的每日预警阈值（${event.budgetTokens.toLocaleString("en-US")}）。`;
      void host.send("reminder", text, signal, `usage:budget:${event.date}`).catch((error: unknown) => {
        console.error(`Daily token budget alert failed: ${error instanceof Error ? error.message : String(error)}`);
      });
    },
  });
  const gate = new AgentGate();
  let agent: Awaited<ReturnType<typeof openAgent>> | undefined;
  let worker: RequestWorker | undefined;
  let app: Awaited<ReturnType<typeof createWebServer>> | undefined;
  let reminders: ReminderStore | undefined;
  let scheduler: ReminderScheduler | undefined;
  let watchersStore: SqliteWatchStore | undefined;
  let watchers: WatchersRuntime | undefined;
  let routinesStore: SqliteRoutineStore | undefined;
  let routines: RoutinesRuntime | undefined;
  let captureStore: EvalCaptureStore | undefined;
  let connectors: OpenConnectorsResult | undefined;
  let vault: SecretInjectionVault | undefined;
  let browser: { sessions: BrowserSessionManager; handoffs: BrowserHandoffService; screenshot: () => Promise<{
    readonly mimeType: string; readonly data: string; readonly url: string; readonly title: string;
    readonly width: number; readonly height: number;
  } | null>; vnc?: { readonly host: string; readonly port: number } } | undefined;
  let modelVersion = 0;
  let runtime: { notifyModelChanged: () => void } | undefined;
  let runtimeHost: RuntimeHost | undefined;
  const usage: { last: ModelUsedEvent | undefined } = { last: undefined };
  const ownerId = config.channel.ownerId;

  try {

    reminders = config.reminders === undefined
      ? undefined
      : new (await import("../reminders.js")).ReminderStore(join(config.dataDir, "reminders.sqlite"), { limits: config.reminders });
    reminders?.recover();

    let memoryFs: Awaited<ReturnType<typeof ensureMemoryFs>> | undefined;
    watchersStore = config.watchers === undefined
      ? undefined
      : new (await import("../watchers/store.js")).SqliteWatchStore(join(config.dataDir, "watchers.sqlite"));
    if (watchersStore !== undefined && config.watchers !== undefined) {
      const watchersModule = await import("../watchers/index.js");
      watchers = watchersModule.createWatchers({
          store: watchersStore,
          config: config.watchers,
          deliver: async (_chatId, text, _threadTs, deliverySignal, deliveryKey) => {
            if (host === undefined) throw new Error("Web host delivery is not ready");
            const delivered = await host.send("watch", text, deliverySignal, deliveryKey);
            try {
              runtimeHost?.ingestEvent({
                kind: "poll.feed",
                source: "watchers",
                ...(deliveryKey === undefined ? {} : { dedupeKey: deliveryKey }),
                payload: { messageId: delivered.id, preview: text.slice(0, 400) },
              });
            } catch {
              // Observability / trigger ingestion must never block watcher delivery.
            }
            return delivered.id;
          },
          chatId: ownerId,
          signal,
          log: (line) => console.error(line),
          classifyFailure: (error) => (error instanceof Error && error.name === "AbortError" ? "uncertain" : "failed"),
          failureCode: (error) => {
            const code = (error as { code?: unknown } | null)?.code;
            return typeof code === "string" && /^[A-Z][A-Z0-9_]{0,63}$/.test(code) ? code : "HOST_DELIVERY_FAILED";
          },
          triage: watchersModule.createSubagentWatchTriageRunner({
            subagents: () => agent?.subagents,
            renderMemoryCore: async () => {
              if (memoryFs === undefined) return undefined;
              const rendered = await memoryFs.renderCore(config.memoryFs.coreTokens);
              return rendered.text.trim() === "" ? undefined : rendered.text;
            },
            defaultProvider: config.provider,
            ...(config.watchers.triageModel === undefined ? {} : { triageModel: config.watchers.triageModel }),
            ...(config.watchers.triageTimeoutMs === undefined ? {} : { timeoutMs: config.watchers.triageTimeoutMs }),
          }),
      });
    }

    routinesStore = config.routines === undefined
      ? undefined
      : new (await import("../routines/store.js")).SqliteRoutineStore(join(config.dataDir, "routines.sqlite"));
    const routinesExtension = routinesStore === undefined || config.routines === undefined
      ? undefined
      : (await import("../routines/tools.js")).createRoutinesExtension({
          store: routinesStore,
          config: config.routines,
          chatId: ownerId,
        });
    const skills = config.skills === undefined
      ? undefined
      : await (await import("../skills.js")).SkillIndex.scan(config.skills.dir, { log: (line) => console.error(line) });
    connectors = config.connectors === undefined || !config.connectors.enabled
      ? undefined
      : (await import("../connectors/index.js")).openConnectors({
          dataDir: config.dataDir,
          ownerId,
          config: config.connectors,
          hub,
        });
    if (connectors !== undefined && config.connectors?.migrateCredentials === true) {
      const migration = await connectors.migrateCredentials();
      console.info(
        `Connector credential migration: ${migration.migrated}/${migration.total} moved to the secret broker`,
      );
    }
    const connectorExtension = connectors === undefined
      ? undefined
      : (await import("../connectors/tools.js")).createConnectorExtension(connectors.service, ownerId);
    const stdioServers = connectors === undefined ? [] : await connectors.service.stdioServers();

    vault = new SecretInjectionVault({ dataDir: config.dataDir });
    const secretsExtension = createSecretsExtension({ vault, hub });

    let browserRuntime: BrowserRuntime | undefined;
    let browserModule: typeof import("../browser/index.js") | undefined;
    if (config.browser !== undefined) {
      browserModule = await import("../browser/index.js");
      const { CdpBrowserClient, BrowserSessionManager, BrowserHandoffService } = browserModule;
      const browserCdpEndpoint = config.browser.cdp;
      const vncTarget = config.browser.vncHost !== undefined && config.browser.vncPort !== undefined
        ? { host: config.browser.vncHost, port: config.browser.vncPort }
        : undefined;
      const sessions = new BrowserSessionManager({
        configured: true,
        clientFactory: () => new CdpBrowserClient({ endpoint: browserCdpEndpoint }),
        ...(config.browser.controlUrl === undefined ? {} : { controlUrl: config.browser.controlUrl }),
        ...(config.browser.idleStopMs === undefined ? {} : { idleStopMs: config.browser.idleStopMs }),
        ...(vncTarget === undefined ? {} : { vncAvailable: true }),
      });
      const handoffs = new BrowserHandoffService({
        hub,
        url: () => sessions.status().url,
        setPendingHandoff: (view) => sessions.setPendingHandoff(view),
        snapshot: async () => {
          const shot = await sessions.captureScreenshot({ quality: 70 });
          return shot === null ? null : `data:${shot.mimeType};base64,${shot.data}`;
        },
      });
      sessions.subscribe((snapshot) => hub.broadcast("browser.status", snapshot));
      browserRuntime = { sessions, handoffs, vault, configured: true };
      browser = {
        sessions,
        handoffs,
        screenshot: () => sessions.captureScreenshot({ quality: 70 }),
        ...(vncTarget === undefined ? {} : { vnc: vncTarget }),
      };
    }

    const browserRunProvider: SubagentRunProvider | undefined = browserRuntime === undefined
      ? undefined
      : async ({ id, residentToolNames, signal }) => {
          const granted = browserModule!.BROWSER_TOOL_NAMES.filter((name) => residentToolNames.has(name));
          if (granted.length === 0) return undefined;
          const { sessions, handoffs, vault } = browserRuntime!;
          const lease = await sessions.acquire(id, signal);
          return {
            extensions: [defineExtension({
              name: "browser",
              tools: browserModule!.createBrowserTools({
                sessions,
                handoffs,
                vault,
                subagentId: id,
                lease,
              }).filter((tool) => residentToolNames.has(tool.name)),
            })],
            dispose: async () => {
              try {
                sessions.setMode("idle", id);
              } catch {
              }
              await Promise.resolve(lease.release()).catch(() => undefined);
            },
          };
        };

    const extraExtensions = [
      ...(watchers?.extension === undefined ? [] : [watchers.extension]),
      ...(routinesExtension === undefined ? [] : [routinesExtension]),
      ...(connectorExtension === undefined ? [] : [connectorExtension]),
      secretsExtension,
    ];
    memoryFs = await (await import("../memory-fs.js")).ensureMemoryFs(config.memoryFs);
    const providerPaths = resolveProviderConfigPath();
    const declaredProviders = await readProviderConfig(
      providerPaths.providerConfigPath,
      providerPaths.providerConfigExplicit,
      PROVIDER_IDS,
    );
    if (declaredProviders.error !== undefined) throw new ConfigurationError(declaredProviders.error);
    const modelConfig = await ModelConfigService.create({
      dataDir: config.dataDir,
      env: process.env,
      customProviders: declaredProviders.providers,
      defaults: {
        primary: { provider: config.provider, modelId: config.model },
        fallbacks: [...(config.failover?.fallbacks ?? [])],
      },
      signal,
    });
    modelConfig.subscribeProvidersChanged((event) => hub.broadcast("providers.changed", event));
    modelConfig.subscribeReload(() => runtime?.notifyModelChanged());
    runtimeHost = openRuntimeHost({
      dataDir: config.dataDir,
      workspaceDir: join(config.dataDir, "workspace"),
      signal,
      log: (line) => console.error(line),
      onEvent: (event, decision) => hub.broadcast("runtime.event", {
        eventId: event.eventId,
        kind: event.kind,
        source: event.source,
        action: decision.action,
      }),
      onNeedsApproval: (event) => {
        hub.broadcast("runtime.approval", {
          approvalId: event.approvalId,
          runId: event.runId,
          toolName: event.toolName,
          summary: event.summary,
        });
        const tz = config.memory.timezone || "Asia/Shanghai";
        let nextDayIso: string | undefined;
        if (reminders !== undefined) {
          try {
            const tomorrow = addLocalDays(localParts(new Date(), tz), 1);
            const due = zonedInstant({ ...tomorrow, hour: 9, minute: 0 }, tz);
            nextDayIso = due.toISOString();
            reminders.create({
              chatId: ownerId,
              ownerId,
              content: `待审批任务提醒（${event.jobId} / ${event.toolName}，approvalId=${event.approvalId}）：${event.summary}。状态已保存到磁盘，回复“批准 ${event.approvalId}”即可启动新子代理继续执行。`,
              triggerAt: nextDayIso,
              timezone: tz,
              idempotencyKey: `runtime-approval:${event.approvalId}`,
            });
          } catch (error) {
            console.error(`Failed to schedule next-day approval reminder for ${event.approvalId}: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
        const notice = `后台任务「${event.jobId}」等待审批已超时（工具：${event.toolName}，原因：${event.summary}），当前状态已落盘（${event.approvalId}），子代理已安全退出。`
          + (nextDayIso ? "已预约明天 09:00 再次提醒；随时回复或批准即可拉起新子代理继续完成。" : "随时回复或批准即可拉起新子代理继续完成。");
        void host?.send("routine", notice, signal, `runtime:approval:${event.approvalId}`).catch((error: unknown) => {
          console.error(`Runtime approval notice delivery failed for ${event.approvalId}: ${error instanceof Error ? error.message : String(error)}`);
        });
      },
      onFinished: (envelope) => {
        const text = envelope.summary.trim();
        if (text === "" || envelope.status === "cancelled" || envelope.status === "needs_approval") return;
        const deliveryText = envelope.status === "failed"
          ? `后台任务「${envelope.jobId}」执行失败：${text}`
          : text;
        void host?.send("routine", deliveryText, signal, `runtime:${envelope.runId}`).catch((error: unknown) => {
          console.error(`Runtime finished delivery failed for ${envelope.runId}: ${error instanceof Error ? error.message : String(error)}`);
        });
      },
      worker: () => {
        const subagents = agent?.subagents;
        if (subagents === undefined) return undefined;
        const rawApprovalWait = Number(process.env.ASTER_ONESHOT_APPROVAL_TIMEOUT_MS ?? "120000");
        const approvalWaitTimeoutMs = Number.isFinite(rawApprovalWait) && rawApprovalWait > 0
          ? Math.trunc(rawApprovalWait)
          : 120_000;
        const workerImpl: OneShotWorker = async (ctx) => {
          const parts = [ctx.input.objective];
          if (ctx.input.compactSummary !== undefined) parts.push(`Context: ${ctx.input.compactSummary}`);
          for (const pointer of ctx.input.artifactPointers ?? []) {
            parts.push(`Artifact ${pointer.relativePath} (${pointer.bytes} bytes): ${pointer.hint}`);
          }
          if (ctx.input.approvalGrant !== undefined) {
            parts.push(`The owner ${ctx.input.approvalGrant.decision} the pending action ${ctx.input.approvalGrant.approvalId}; complete it now.`);
          }
          const spawned = await subagents.spawn({
            task: parts.join("\n\n"),
            kind: "write",
            approvalWaitTimeoutMs,
            ...(ctx.input.allowedTools === undefined ? {} : { tools: ctx.input.allowedTools }),
          }, ctx.signal);
          if (spawned.mode !== "wait") {
            return { status: "failed" as const, summary: "worker spawn did not produce a result" };
          }
          const result = spawned.result;
          if (result.status === "needs_approval" && result.pendingApproval !== undefined) {
            return {
              approval: {
                toolName: result.pendingApproval.toolName,
                summary: result.pendingApproval.summary,
                ...(result.pendingApproval.argsPreview === undefined ? {} : { argsPreview: result.pendingApproval.argsPreview }),
              },
            };
          }
          if (result.status === "completed") {
            return { status: "succeeded" as const, summary: result.summary, metrics: { durationMs: result.durationMs } };
          }
          return {
            status: "failed" as const,
            summary: result.summary || result.error || `sub-agent ${result.status}`,
            metrics: { durationMs: result.durationMs },
          };
        };
        return workerImpl;
      },
    });
    const replyStyleStore = new ReplyStyleStore(config.dataDir);
    const spillChars = Number(process.env.ASTER_TOOL_SPILL_CHARS ?? "8192");
    const toolSpill: ToolOutputSpill | undefined = !(Number.isFinite(spillChars) && spillChars > 0)
      ? undefined
      : {
          runId: MAIN_AGENT_SPILL_RUN_ID,
          maxInlineChars: Math.floor(spillChars),
          previewChars: 2_048,
          store: runtimeHost.artifacts,
          exempt: (tool, args) => tool === "read"
            && args !== null && typeof args === "object"
            && typeof (args as { path?: unknown }).path === "string"
            && runtimeHost!.isArtifactPath((args as { path: string }).path),
        };
    agent = await openAgent(config, undefined, undefined, buildAgentOptions(config, {
      ...(memoryFs === undefined ? {} : { memoryFs }),
      ...(reminders === undefined ? {} : { reminderStore: reminders }),
      ...(extraExtensions.length === 0 ? {} : { extraExtensions }),
      ...(stdioServers.length === 0 ? {} : { mcpServers: stdioServers }),
      ...(skills === undefined ? {} : { skills }),
    }, {
      signal,
      approvals,
      hub,
      usageLedger,
      modelConfig,
      enableSubagents: true,
      waitSources: [vault, ...(browserRuntime === undefined ? [] : [browserRuntime.handoffs])],
      ...(browserRuntime === undefined
        ? {}
        : { subagentProvidedTools: [{ extension: "browser", tools: browserModule!.BROWSER_TOOL_NAMES }] }),
      ...(browserRunProvider === undefined ? {} : { subagentRunProviders: [browserRunProvider] }),
      onModelUsed: (event) => {
        usage.last = event;
      },
      ...(toolSpill === undefined ? {} : { toolSpill }),
      onModelSelectionChanged: () => {
        runtime?.notifyModelChanged();
      },
      replyStyle: () => replyStyleStore.get(),
      recentFeedback: async () => (captureStore === undefined
        ? []
        : captureStore.list({ limit: 20 })),
    }));
    host = new WebHostDelivery({ agent, hub, gate });
    const modelService = agent.modelService;
    runtime = {
      notifyModelChanged: () => {
        modelVersion += 1;
        hub.broadcast("model.changed", { current: modelService.catalog().current, version: modelVersion });
      },
    };
    worker = new RequestWorker({
      store,
      agent,
      hub,
      gate,
      ownerId,
      uploads,
      ...(process.env.WEB_SHUTDOWN_TIMEOUT_MS === undefined
        ? {}
        : { shutdownTimeoutMs: Number(process.env.WEB_SHUTDOWN_TIMEOUT_MS) }),
    });
    captureStore = new EvalCaptureStore(config.dataDir);
    app = await createWebServer({
      config: web,
      ownerId,
      version: WEB_APP_VERSION,
      store,
      hub,
      worker,
      agent,
      modelService,
      modelConfig,
      modelVersion: () => modelVersion,
      ...(connectors === undefined ? {} : { connectors: connectors.service }),
      mcpOAuth: agent.mcpOAuth,
      mcpManager: agent.mcpManager,
      ...(skills === undefined || config.skills === undefined
        ? {}
        : { skills: { index: skills, enabled: config.skills.enabled } }),
      approvals,
      ...(agent.subagents === undefined ? {} : { subagents: agent.subagents }),
      ...(browser === undefined ? {} : { browser }),
      secrets: { vault },
      usageLedger,
      usageContextInfo: () => agent!.usageContextInfo(),
      ...(routinesStore === undefined
        ? {}
        : { routines: { store: routinesStore, paused: config.routines?.paused === true } }),
      ...(watchersStore === undefined || config.watchers === undefined
        ? {}
        : {
            watchers: {
              store: watchersStore,
              ...(watchers === undefined ? {} : { runtime: watchers }),
              config: config.watchers,
            },
          }),
      ...(reminders === undefined ? {} : { reminders }),
      runtime: runtimeHost,
      evals: {
        store: captureStore,
        ...(memoryFs === undefined ? {} : { memoryDir: memoryFs.directory }),
      },
      replyStyle: replyStyleStore,
      uploads,
      ...(memoryFs === undefined
        ? {}
        : {
            memory: {
              fs: memoryFs,
              coreTokens: config.memoryFs.coreTokens,
              readWorking: () => agent!.readWorkingMemory(),
            },
          }),
    });
    await app.listen({ port: web.port, host: web.host });
    worker.start();
    const reminderChannel = host.reminderChannel();
    scheduler = reminders === undefined
      ? undefined
      : new (await import("../reminders.js")).ReminderScheduler({
          store: reminders,
          client: {
            ...reminderChannel,
            send: async (target, text, deliverySignal, threadTs, deliveryKey) => {
              const messageId = await reminderChannel.send(target, text, deliverySignal, threadTs, deliveryKey);
              try {
                runtimeHost?.ingestEvent({
                  kind: "time.reminder",
                  source: "reminders",
                  ...(deliveryKey === undefined ? {} : { dedupeKey: deliveryKey }),
                  payload: { messageId, preview: text.slice(0, 400) },
                });
              } catch {
                // Observability / trigger ingestion must never block reminder delivery.
              }
              return messageId;
            },
          },
          signal,
          log: (line) => console.error(line),
        });
    routines = routinesStore === undefined || config.routines === undefined || host === undefined
      ? undefined
      : (await import("../routines/runtime.js")).createRoutines({
          store: routinesStore,
          config: config.routines,
          chatId: ownerId,
          deliver: async (_chatId, text, deliverySignal, deliveryKey) => {
            const delivered = await host!.send("routine", text, deliverySignal, deliveryKey);
            try {
              runtimeHost?.ingestEvent({
                kind: "time.cron",
                source: "routines",
                ...(deliveryKey === undefined ? {} : { dedupeKey: deliveryKey }),
                payload: { messageId: delivered.id, preview: text.slice(0, 400) },
              });
            } catch {
              // Observability / trigger ingestion must never block routine delivery.
            }
            return delivered.id;
          },
          run: (request) => gate.run(() => agent!.routineRun(request)),
          signal,
          log: (line) => console.error(line),
          classifyFailure: (error) => (error instanceof Error && error.name === "AbortError" ? "uncertain" : "failed"),
          failureCode: (error) => {
            const code = (error as { code?: unknown } | null)?.code;
            return typeof code === "string" && /^[A-Z][A-Z0-9_]{0,63}$/.test(code) ? code : "HOST_DELIVERY_FAILED";
          },
        });
    scheduler?.start();
    watchers?.start();
    routines?.start();
    console.info(`Web adapter listening on ${web.host}:${web.port}; owner ${ownerId}; data ${config.dataDir}`);

    await new Promise<void>((resolve) => {
      if (signal.aborted) resolve();
      else signal.addEventListener("abort", () => resolve(), { once: true });
    });
  } finally {
    await routines?.stop().catch((error: unknown) => {
      console.error(`Routine stop failed: ${error instanceof Error ? error.message : String(error)}`);
    });
    await watchers?.stop().catch((error: unknown) => {
      console.error(`Watcher stop failed: ${error instanceof Error ? error.message : String(error)}`);
    });
    await scheduler?.stop().catch((error: unknown) => {
      console.error(`Reminder stop failed: ${error instanceof Error ? error.message : String(error)}`);
    });
    const serverClosing = app?.close().catch((error: unknown) => {
      console.error(`Web server close failed: ${error instanceof Error ? error.message : String(error)}`);
    });
    await worker?.stop().catch((error: unknown) => {
      console.error(`Web worker stop failed: ${error instanceof Error ? error.message : String(error)}`);
    });
    await runtimeHost?.close().catch((error: unknown) => {
      console.error(`Runtime host close failed: ${error instanceof Error ? error.message : String(error)}`);
    });
    hub.close();
    await serverClosing;
    await agent?.close().catch((error: unknown) => {
      console.error(`Agent close failed: ${error instanceof Error ? error.message : String(error)}`);
    });
    browser?.handoffs.abortAll("Browser shutting down");
    await browser?.sessions.shutdown().catch((error: unknown) => {
      console.error(`Browser session shutdown failed: ${error instanceof Error ? error.message : String(error)}`);
    });
    vault?.shutdown();
    captureStore?.close();
    approvals.close();
    usageLedger.close();
    uploads.close();
    store.close();
    connectors?.close();
    watchersStore?.close();
    routinesStore?.close();
    reminders?.close();
    void usage.last;
  }
}
