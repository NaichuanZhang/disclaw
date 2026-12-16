import {
  type Interaction,
  type ButtonInteraction,
  type StringSelectMenuInteraction,
  type ApplicationCommandData,
  type AutocompleteInteraction,
  ApplicationCommandOptionType,
  EmbedBuilder,
  ChannelType,
} from "discord.js";
import {
  applyThreadModelChoice,
  describeThreadModelChoice,
  resolveThreadModelChoice,
} from "../shared/thread-model.js";
import { dispatchToSdkSession, generateThreadName, registerBotThread } from "./messages.js";
import { formatAttachmentBlock, saveSdkAttachments } from "../sdk/attachments.js";
import { sdkSessionInboxDir } from "../sdk/session-dirs.js";
import type { SdkChannelTarget } from "../sdk/session.js";
import { LOCAL_MODEL_SETTING, getLocalModelConfig, resolveLocalModelFlag } from "../shared/local-model.js";
import { clearSession, resolveSession } from "../agent/sessions.js";
import { clearThreadHistoryCache } from "./thread-history.js";
import { buildSkillListEmbedDescriptions } from "./skills-list.js";
import { getChannelConfig, setChannelConfig, getDb } from "../db/index.js";
import { getSoul } from "../soul/soul.js";
import { triggerRestart } from "../restart.js";
import {
  activeSdkChannelIds,
  interruptSdkSession,
  activeSdkSessionCount,
  activeSdkSessions,
  interruptSdkSessionsUnder,
  resetSdkSessionScope,
  stopAllSdkSessions,
} from "../sdk/index.js";
import { CAVEMAN_LEVELS, getCavemanLevel } from "../shared/prompt-fragments.js";
import { DEFAULT_PROGRESS_MODE, PROGRESS_MODES, getProgressMode } from "../sdk/activity.js";
import type { ProgressMode } from "../sdk/activity.js";
import {
  parseQuestionCustomId,
  resolveQuestionByIndex,
  getLiveQuestionOptions,
} from "../agent/questions.js";
import {
  AUTOCOMPLETE_LIMIT,
  FALLBACK_MODEL_IDS,
  cleanModelName,
  clearSelectedModel,
  describeModelResolution,
  getCachedSelectableModelIds,
  invalidateModelCache,
  getSelectedModel,
  listModels,
  rankModelIds,
  resolveModel,
  selectableModelIds,
  setSelectedModel,
  warmModelCache,
} from "../shared/models.js";
import {
  AUTO_MODEL_VALUE,
  describeSdkPinOverride,
  enableAutoMode,
  getRouterBias,
  getEffectiveSdkModelPin,
  getSdkModelPin,
  getRouterFamilies,
  getRouterModels,
  isAutoMode,
  isModelRouterEnabled,
  modelFamilyEmoji,
  setModelRouterEnabled,
  shortModelName,
} from "../shared/model-router.js";
import type { SkillService } from "../skills/service.js";
import type { CronService } from "../cron/service.js";
import type { CronJob, CronSchedule, CronPayload, CronDelivery } from "../cron/types.js";
import { countCommand } from "../metrics/counters.js";
import { handleSubagentInteraction, isSubagentCustomId } from "./subagent-interactions.js";
import { handleBrowserInteraction, isBrowserCustomId } from "./browser-interactions.js";

// ---------------------------------------------------------------------------
// Service references (set from index.ts after init)
// ---------------------------------------------------------------------------

let skillService: SkillService | null = null;
let cronService: CronService | null = null;

export function setCommandsSkillService(service: SkillService): void {
  skillService = service;
}

export function setCommandsCronService(service: CronService): void {
  cronService = service;
}

// ---------------------------------------------------------------------------
// Boot timestamp for uptime calculation
// ---------------------------------------------------------------------------

const bootTime = Date.now();

// ---------------------------------------------------------------------------
// Slash command definitions
// ---------------------------------------------------------------------------

export const slashCommands: ApplicationCommandData[] = [
  {
    name: "ping",
    description: "Show bot health status, latency, and uptime",
  },
  {
    name: "help",
    description: "Show bot capabilities and usage info",
  },
  {
    name: "config",
    description: "Show or edit channel configuration",
    options: [
      {
        name: "show",
        description: "Display current channel configuration",
        type: ApplicationCommandOptionType.Subcommand,
      },
      {
        name: "set-prompt",
        description: "Set the system prompt for this channel",
        type: ApplicationCommandOptionType.Subcommand,
        options: [
          {
            name: "prompt",
            description: "The system prompt text",
            type: ApplicationCommandOptionType.String,
            required: true,
          },
        ],
      },
      {
        name: "toggle",
        description: "Enable or disable the bot in this channel",
        type: ApplicationCommandOptionType.Subcommand,
      },
    ],
  },
  {
    name: "clear",
    description: "Clear the current session context",
  },
  {
    name: "stop",
    description: "Stop all active processing sessions",
  },
  {
    name: "interrupt",
    description: "Stop this channel's current turn, keep its context",
  },
  {
    name: "soul",
    description: "Show the current soul (personality) content",
  },
  {
    name: "model",
    description: "Show or set the model used for all conversations and cron jobs",
    options: [
      {
        name: "name",
        description: "Model to pin, or `auto` to let the router pick per thread (empty = show current)",
        type: ApplicationCommandOptionType.String,
        required: false,
        autocomplete: true,
      },
      {
        name: "reset",
        description: "Clear the saved selection and fall back to the default",
        type: ApplicationCommandOptionType.Boolean,
        required: false,
      },
      {
        name: "refresh",
        description: "Re-fetch the model list from the proxy",
        type: ApplicationCommandOptionType.Boolean,
        required: false,
      },
      {
        name: "router",
        description: "Turn automatic per-thread routing (coding vs common tier) on or off",
        type: ApplicationCommandOptionType.Boolean,
        required: false,
      },
    ],
  },
  {
    name: "restart",
    description: "Restart the bot process",
  },
  {
    name: "progress",
    description: "How tool activity is shown in this channel: concise (default), verbose, or off",
    options: [
      {
        name: "mode",
        description: "concise = one live status line, verbose = every tool call, off = replies only",
        type: ApplicationCommandOptionType.String,
        required: false,
        choices: [
          { name: "concise", value: "concise" },
          { name: "verbose", value: "verbose" },
          { name: "off", value: "off" },
          { name: "default", value: "default" },
        ],
      },
    ],
  },
  {
    name: "thread",
    description: "Start a new thread on a chosen model (local Qwen, auto, or a specific model)",
    options: [
      {
        name: "prompt",
        description: "Your first message",
        type: ApplicationCommandOptionType.String,
        required: true,
        max_length: 4000,
      },
      {
        name: "model",
        description: "local, auto, or a model (opus, sonnet, an exact id…)",
        type: ApplicationCommandOptionType.String,
        required: false,
        autocomplete: true,
      },
      {
        name: "file",
        description: "Optional attachment for the first message",
        type: ApplicationCommandOptionType.Attachment,
        required: false,
      },
    ],
  },
  {
    name: "local",
    description: "Run this thread/channel on the local model (Qwen on checkm8) instead of the cloud",
    options: [
      {
        name: "mode",
        description: "on, off, or status (default)",
        type: ApplicationCommandOptionType.String,
        required: false,
        choices: [
          { name: "on", value: "on" },
          { name: "off", value: "off" },
          { name: "status", value: "status" },
        ],
      },
    ],
  },
  {
    name: "caveman",
    description: "Toggle caveman-speak mode (terse replies) for this channel",
    options: [
      {
        name: "level",
        description: "Intensity level, or 'off' to disable (omit to show current status)",
        type: ApplicationCommandOptionType.String,
        required: false,
        choices: [
          { name: "lite", value: "lite" },
          { name: "full", value: "full" },
          { name: "ultra", value: "ultra" },
          { name: "off", value: "off" },
        ],
      },
    ],
  },
  {
    name: "skills",
    description: "Manage bot skills",
    options: [
      {
        name: "list",
        description: "List installed skills",
        type: ApplicationCommandOptionType.Subcommand,
      },
      {
        name: "add-github",
        description: "Install a skill from a GitHub repository",
        type: ApplicationCommandOptionType.Subcommand,
        options: [
          {
            name: "url",
            description: "GitHub repository URL",
            type: ApplicationCommandOptionType.String,
            required: true,
          },
          {
            name: "name",
            description: "Override skill name",
            type: ApplicationCommandOptionType.String,
            required: false,
          },
        ],
      },
      {
        name: "add-file",
        description: "Install a skill from an uploaded SKILL.md file",
        type: ApplicationCommandOptionType.Subcommand,
        options: [
          {
            name: "file",
            description: "SKILL.md file to upload",
            type: ApplicationCommandOptionType.Attachment,
            required: true,
          },
          {
            name: "name",
            description: "Override skill name",
            type: ApplicationCommandOptionType.String,
            required: false,
          },
        ],
      },
      {
        name: "remove",
        description: "Remove an installed skill",
        type: ApplicationCommandOptionType.Subcommand,
        options: [
          {
            name: "name",
            description: "Name of the skill to remove",
            type: ApplicationCommandOptionType.String,
            required: true,
          },
        ],
      },
    ],
  },
  {
    name: "cron",
    description: "View and manage scheduled cron jobs",
    options: [
      {
        name: "list",
        description: "List all cron jobs",
        type: ApplicationCommandOptionType.Subcommand,
      },
      {
        name: "show",
        description: "Show details for a specific cron job",
        type: ApplicationCommandOptionType.Subcommand,
        options: [
          {
            name: "id",
            description: "Job ID",
            type: ApplicationCommandOptionType.String,
            required: true,
          },
        ],
      },
      {
        name: "add",
        description: "Add a new cron job",
        type: ApplicationCommandOptionType.Subcommand,
        options: [
          {
            name: "name",
            description: "Job name",
            type: ApplicationCommandOptionType.String,
            required: true,
          },
          {
            name: "schedule",
            description: "Cron expression (e.g. '0 9 * * *') or interval (e.g. 'every 30m')",
            type: ApplicationCommandOptionType.String,
            required: true,
          },
          {
            name: "message",
            description: "Agent prompt message to execute on each run",
            type: ApplicationCommandOptionType.String,
            required: true,
          },
          {
            name: "channel",
            description: "Channel to deliver results to (defaults to current)",
            type: ApplicationCommandOptionType.Channel,
            required: false,
          },
          {
            name: "timezone",
            description: "Timezone for cron expression (e.g. America/Los_Angeles)",
            type: ApplicationCommandOptionType.String,
            required: false,
          },
          {
            name: "model",
            description: "Model for this job only (defaults to the global selection)",
            type: ApplicationCommandOptionType.String,
            required: false,
            autocomplete: true,
          },
        ],
      },
      {
        name: "set-model",
        description: "Set or clear the model override for an existing job",
        type: ApplicationCommandOptionType.Subcommand,
        options: [
          {
            name: "id",
            description: "Job ID",
            type: ApplicationCommandOptionType.String,
            required: true,
          },
          {
            name: "model",
            description: "Model to use, or 'default' to inherit the global selection",
            type: ApplicationCommandOptionType.String,
            required: true,
            autocomplete: true,
          },
        ],
      },
      {
        name: "remove",
        description: "Remove a cron job",
        type: ApplicationCommandOptionType.Subcommand,
        options: [
          {
            name: "id",
            description: "Job ID to remove",
            type: ApplicationCommandOptionType.String,
            required: true,
          },
        ],
      },
      {
        name: "enable",
        description: "Enable a disabled cron job",
        type: ApplicationCommandOptionType.Subcommand,
        options: [
          {
            name: "id",
            description: "Job ID to enable",
            type: ApplicationCommandOptionType.String,
            required: true,
          },
        ],
      },
      {
        name: "disable",
        description: "Disable a cron job",
        type: ApplicationCommandOptionType.Subcommand,
        options: [
          {
            name: "id",
            description: "Job ID to disable",
            type: ApplicationCommandOptionType.String,
            required: true,
          },
        ],
      },
      {
        name: "run",
        description: "Force-run a cron job immediately",
        type: ApplicationCommandOptionType.Subcommand,
        options: [
          {
            name: "id",
            description: "Job ID to run",
            type: ApplicationCommandOptionType.String,
            required: true,
          },
        ],
      },
      {
        name: "history",
        description: "Show recent run history for a cron job",
        type: ApplicationCommandOptionType.Subcommand,
        options: [
          {
            name: "id",
            description: "Job ID",
            type: ApplicationCommandOptionType.String,
            required: true,
          },
          {
            name: "limit",
            description: "Number of entries to show (default 10)",
            type: ApplicationCommandOptionType.Integer,
            required: false,
          },
        ],
      },
    ],
  },
];

// ---------------------------------------------------------------------------
// Interaction handler
// ---------------------------------------------------------------------------

export async function handleInteraction(interaction: Interaction): Promise<void> {
  // Autocomplete first — it is the only latency-bound interaction type
  // (Discord allows a single response within ~3s and has no defer equivalent).
  if (interaction.isAutocomplete()) {
    await handleAutocomplete(interaction);
    return;
  }

  // Subagent board controls and the steer modal they open.
  if (
    (interaction.isButton() || interaction.isStringSelectMenu() || interaction.isModalSubmit()) &&
    isSubagentCustomId(interaction.customId)
  ) {
    await handleSubagentInteraction(interaction);
    return;
  }

  // Browser board buttons and the hand-back modal they open.
  if ((interaction.isButton() || interaction.isModalSubmit()) && isBrowserCustomId(interaction.customId)) {
    await handleBrowserInteraction(interaction);
    return;
  }

  // Handle button / select menu interactions
  if (interaction.isButton() || interaction.isStringSelectMenu()) {
    // ask_user answers: customId is `q:<questionId>:<optionIndex|select>`
    const parsed = parseQuestionCustomId(interaction.customId);
    if (parsed) {
      await handleQuestionAnswer(interaction, parsed.questionId, parsed.optionIndex);
      return;
    }
    await interaction.reply({ content: "Interaction received.", ephemeral: true });
    return;
  }

  // Only handle slash commands from here
  if (!interaction.isChatInputCommand()) return;

  const { commandName } = interaction;

  // Usage metrics — which commands and subcommands actually get used
  countCommand(commandName, interaction.options.getSubcommand(false) ?? undefined);

  try {
    switch (commandName) {
      case "ping":
        await handlePing(interaction);
        break;
      case "help":
        await handleHelp(interaction);
        break;
      case "config":
        await handleConfig(interaction);
        break;
      case "clear":
        await handleClear(interaction);
        break;
      case "stop":
        await handleStop(interaction);
        break;
      case "interrupt":
        await handleInterrupt(interaction);
        break;
      case "soul":
        await handleSoul(interaction);
        break;
      case "model":
        await handleModel(interaction);
        break;
      case "skills":
        await handleSkills(interaction);
        break;
      case "cron":
        await handleCron(interaction);
        break;
      case "restart": {
        const liveSessions = activeSdkSessionCount();
        await interaction.reply({
          content:
            liveSessions > 0
              ? `Restarting... (stopping ${liveSessions} session(s) first — their context is resumed after the restart)`
              : "Restarting...",
          ephemeral: true,
        });
        triggerRestart();
        break;
      }
      case "caveman":
        await handleCaveman(interaction);
        break;
      case "local":
        await handleLocal(interaction);
        break;
      case "thread":
        await handleThread(interaction);
        break;
      case "progress":
        await handleProgress(interaction);
        break;
      default:
        await interaction.reply({
          content: `Unknown command: \`/${commandName}\``,
          ephemeral: true,
        });
    }
  } catch (err) {
    console.error(`[bot] Error handling /${commandName}:`, err);
    const content = "Sorry, something went wrong processing that command.";
    if (interaction.replied || interaction.deferred) {
      await interaction.editReply({ content });
    } else {
      await interaction.reply({ content, ephemeral: true });
    }
  }
}

// ---------------------------------------------------------------------------
// Autocomplete
// ---------------------------------------------------------------------------

/**
 * Route autocomplete requests. Always responds — Discord leaves the dropdown
 * stuck on "loading options" if a request goes unanswered.
 */
async function handleAutocomplete(interaction: AutocompleteInteraction): Promise<void> {
  try {
    const focused = interaction.options.getFocused(true);
    const wantsModel =
      (interaction.commandName === "model" && focused.name === "name") ||
      (interaction.commandName === "cron" && focused.name === "model");

    if (interaction.commandName === "thread" && focused.name === "model") {
      await respondWithThreadModelChoices(interaction, focused.value);
      return;
    }

    if (wantsModel) {
      // `auto` means "the router decides", which only /model has — a cron job
      // with no model inherits the chain, it is never routed.
      await respondWithModelChoices(interaction, focused.value, {
        offerAuto: interaction.commandName === "model",
      });
      return;
    }

    await interaction.respond([]);
  } catch (err) {
    console.error("[bot] Autocomplete failed:", err);
    if (!interaction.responded) {
      await interaction.respond([]).catch(() => {});
    }
  }
}

/** `/thread model:` — local and auto first, then the cached catalog. */
async function respondWithThreadModelChoices(
  interaction: AutocompleteInteraction,
  query: string,
): Promise<void> {
  const cached = getCachedSelectableModelIds();
  if (!cached) warmModelCache();
  const q = query.trim().toLowerCase();
  const choices: { name: string; value: string }[] = [];
  const local = getLocalModelConfig();
  if (!q || "local".includes(q) || "qwen".includes(q)) {
    choices.push({ name: `local — ${local.model} on your own hardware (private, free)`, value: "local" });
  }
  if (!q || "auto".includes(q)) {
    choices.push({ name: "auto — router picks per thread (default)", value: "auto" });
  }
  for (const id of rankModelIds(cached ?? FALLBACK_MODEL_IDS, query)) {
    if (choices.length >= AUTOCOMPLETE_LIMIT) break;
    choices.push({ name: id, value: id });
  }
  await interaction.respond(choices);
}

/**
 * Offer model choices from the cached catalog only.
 *
 * This path never awaits the network: autocomplete must answer within ~3s and
 * the catalog fetch timeout alone is 5s. A cold cache falls back to the
 * built-in list and triggers a background warm so the next keystroke is live.
 */
async function respondWithModelChoices(
  interaction: AutocompleteInteraction,
  query: string,
  opts: { offerAuto?: boolean } = {},
): Promise<void> {
  const cached = getCachedSelectableModelIds();
  if (!cached) warmModelCache();

  // The ● marks what is *pinned*, not what resolveModel() falls back to —
  // when nothing is pinned the answer is "auto" (or the env/default chain),
  // and marking the fallback model made auto mode look like a pin.
  const pinned = getSelectedModel();
  const q = query.trim().toLowerCase();
  const auto = isAutoMode();
  const choices: { name: string; value: string }[] = [];

  if (opts.offerAuto && (q.length === 0 || AUTO_MODEL_VALUE.includes(q))) {
    const m = getRouterModels();
    choices.push({
      name: `${auto ? "● " : ""}auto — router picks ${shortModelName(m.coding)} / ${shortModelName(m.common)} per thread`,
      value: AUTO_MODEL_VALUE,
    });
  }

  for (const id of rankModelIds(cached ?? FALLBACK_MODEL_IDS, query)) {
    if (choices.length >= AUTOCOMPLETE_LIMIT) break;
    choices.push({ name: id === pinned ? `● ${id}` : id, value: id });
  }

  await interaction.respond(choices);
}

// ---------------------------------------------------------------------------
// /model
// ---------------------------------------------------------------------------

/** Option values meaning "no explicit model — inherit whatever is configured". */
const INHERIT_MODEL_VALUES = new Set([
  "default",
  "auto",
  "inherit",
  "global",
  "none",
  "clear",
  "reset",
]);

type ModelOptionResult =
  | { ok: true; model?: string; warning?: string }
  | { ok: false; error: string };

/**
 * Validate a user-supplied model id against the proxy catalog.
 *
 * `model: undefined` means the sentinel was used and the caller should clear
 * whatever override it manages. Awaits the catalog, so callers must already
 * have deferred the interaction.
 */
async function validateModelOption(raw: string): Promise<ModelOptionResult> {
  const cleaned = cleanModelName(raw);
  if (!cleaned || INHERIT_MODEL_VALUES.has(cleaned.toLowerCase())) {
    return { ok: true, model: undefined };
  }

  const list = await listModels();
  if (list.models.some((m) => m.id === cleaned)) {
    return { ok: true, model: cleaned };
  }

  // Proxy unreachable — accept rather than block a legitimate id, but say so.
  if (list.source === "fallback") {
    return {
      ok: true,
      model: cleaned,
      warning: "the proxy was unreachable so this could not be verified",
    };
  }

  const suggestions = rankModelIds(selectableModelIds(list), cleaned).slice(0, 8);
  const hint = suggestions.length
    ? `\n\nClosest matches:\n${suggestions.map((s) => `• \`${s}\``).join("\n")}`
    : "\n\nRun `/model` to see what is available.";
  return { ok: false, error: `❌ \`${cleaned}\` is not a model this proxy offers.${hint}` };
}

function describeSource(source: string): string {
  switch (source) {
    case "override":
      return "Per-job override";
    case "config":
      return "Saved selection";
    case "env":
      return "`ANTHROPIC_MODEL` env";
    default:
      return "Built-in default";
  }
}

/** Appended to /model replies when SDK_ANTHROPIC_MODEL is in effect (no saved selection). */
function pinWarning(): string {
  const w = describeSdkPinOverride(getEffectiveSdkModelPin(), getSelectedModel());
  return w ? `\n${w}` : "";
}

function routerTierSummary(): string {
  const m = getRouterModels();
  return `\`${shortModelName(m.coding)}\` for coding, \`${shortModelName(m.common)}\` for everything else`;
}

/** The router field of the /model embed — what the next new thread will do. */
function routerStatusLine(pinned: boolean): string {
  const m = getRouterModels();
  const f = getRouterFamilies();
  const tiers =
    `coding (${f.coding}) → \`${m.coding}\`\ncommon (${f.common}) → \`${m.common}\`\njudge (${f.judge}) → \`${m.judge}\` · bias: ${getRouterBias()}`;
  if (!isModelRouterEnabled()) return `Off — every new thread uses the Active model above.\n${tiers}`;
  if (pinned) return `Standing down: the saved selection is pinned. \`/model name:auto\` re-enables routing.\n${tiers}`;
  return `New threads are routed per message; "use a smarter model" mid-thread escalates.\n${tiers}`;
}

async function handleModel(
  interaction: import("discord.js").ChatInputCommandInteraction,
): Promise<void> {
  // The set/show paths await the catalog, which can exceed the 3s ack deadline.
  await interaction.deferReply({ ephemeral: true });

  const name = interaction.options.getString("name");
  const reset = interaction.options.getBoolean("reset") ?? false;
  const refresh = interaction.options.getBoolean("refresh") ?? false;
  const router = interaction.options.getBoolean("router");

  if (router !== null) {
    setModelRouterEnabled(router);
    const pinned = getSelectedModel();
    await interaction.editReply({
      content: (router
        ? `✅ Model router **on** — new threads start on ${routerTierSummary()}.` +
          (pinned
            ? `\n-# \`${pinned}\` is still pinned via /model, so the router stands down until \`/model name:auto\`.`
            : "")
        : `✅ Model router **off** — new threads use \`${describeModelResolution().model}\` ` +
          `(${describeSource(describeModelResolution().source).toLowerCase()}).`) +
        pinWarning(),
    });
    return;
  }

  if (reset) {
    clearSelectedModel();
    const after = describeModelResolution();
    await interaction.editReply({
      content:
        `✅ Cleared the saved selection. ` +
        (isAutoMode()
          ? `Auto mode — new threads are routed per message (${routerTierSummary()}); cron jobs without their own model use \`${after.model}\`.`
          : `Now using \`${after.model}\` (${describeSource(after.source).toLowerCase()}).`) +
        pinWarning(),
    });
    return;
  }

  if (refresh) invalidateModelCache();

  const list = await listModels({ force: refresh });

  if (name) {
    const result = await validateModelOption(name);
    if (!result.ok) {
      await interaction.editReply({ content: result.error });
      return;
    }

    // `auto` is a mode, not a clear: it also switches the router on.
    if (cleanModelName(name).toLowerCase() === AUTO_MODEL_VALUE) {
      enableAutoMode();
      const after = describeModelResolution();
      await interaction.editReply({
        content: isAutoMode()
          ? `✅ **Auto mode** — new threads are routed per message: ${routerTierSummary()}. ` +
            `Cron jobs without their own model use \`${after.model}\`.` +
            (getSdkModelPin() ? `\n-# Overrides \`SDK_ANTHROPIC_MODEL\` (\`${getSdkModelPin()}\`) for interactive threads.` : "") +
            `\n-# Threads already running keep their model; \`/model name:<id>\` pins one again.`
          : `⚠️ Router switched on and the saved selection cleared, but auto mode is not active.\n` +
            (describeSdkPinOverride(getEffectiveSdkModelPin()) ?? ""),
      });
      return;
    }

    // Other sentinel values (`default`, `inherit`, …) — same effect as reset:true.
    if (!result.model) {
      clearSelectedModel();
      const after = describeModelResolution();
      await interaction.editReply({
        content:
          `✅ Cleared the saved selection. ` +
          (isAutoMode()
            ? `Auto mode — new threads are routed per message (${routerTierSummary()}).`
            : `Now using \`${after.model}\` (${describeSource(after.source).toLowerCase()}).`) +
          pinWarning(),
      });
      return;
    }

    setSelectedModel(result.model);
    await interaction.editReply({
      content:
        `${result.warning ? "⚠️" : "✅"} Model set to \`${result.model}\` for all channels, ` +
        `threads, and DMs${result.warning ? ` — ${result.warning}` : ""}.\n` +
        `-# Takes effect on the next message — replies already in flight keep the previous model. ` +
        `A running session keeps its model until it restarts (\`/clear\` in the channel forces that). ` +
        (isModelRouterEnabled()
          ? `The model router stands down while a selection is pinned — \`/model name:auto\` hands control back to it. `
          : "") +
        pinWarning(),
    });
    return;
  }

  // No arguments — report the current resolution.
  const resolution = describeModelResolution();
  const selectable = selectableModelIds(list);
  const sdkPin = resolution.saved ? undefined : getEffectiveSdkModelPin();
  const active = list.models.find((m) => m.id === (sdkPin ?? resolution.model));
  const envUnknown =
    resolution.env && list.source !== "fallback" && !list.models.some((m) => m.id === resolution.env);

  const availability =
    list.source === "fallback"
      ? `⚠️ Proxy unreachable — showing ${selectable.length} built-in fallback models`
      : `${selectable.length} selectable · ${list.models.length} total from proxy`;

  const auto = isAutoMode();
  const tiers = getRouterModels();
  const embed = new EmbedBuilder()
    .setTitle("🧠 Model")
    .addFields(
      {
        name: "Active",
        value: auto
          ? `**auto** — \`${shortModelName(tiers.coding)}\` coding / \`${shortModelName(tiers.common)}\` common`
          : `\`${sdkPin ?? resolution.model}\``,
        inline: true,
      },
      {
        name: "Source",
        value: auto
          ? "Router (per thread)"
          : sdkPin
            ? "`SDK_ANTHROPIC_MODEL` env"
            : describeSource(resolution.source),
        inline: true,
      },
      {
        name: "Saved selection",
        value: resolution.saved ? `\`${resolution.saved}\`` : "_Not set_",
        inline: false,
      },
      {
        name: "Env `ANTHROPIC_MODEL`",
        value: resolution.env
          ? `${envUnknown ? "⚠️ " : ""}\`${resolution.env}\`${envUnknown ? " — not offered by the proxy" : ""}`
          : "_Not set_",
        inline: false,
      },
      ...(sdkPin
        ? [
            {
              name: "Env pin",
              value: describeSdkPinOverride(sdkPin, resolution.saved) ?? "",
              inline: false,
            },
          ]
        : []),
      { name: "Available", value: availability, inline: false },
      {
        name: `Router (${isModelRouterEnabled() ? "on" : "off"})`,
        value: routerStatusLine(Boolean(resolution.saved)),
        inline: false,
      },
    )
    .setColor(resolution.healed || envUnknown || sdkPin ? 0xfee75c : 0x5865f2)
    .setFooter({
      text: "/model name:auto to route per thread · /model name:<model> to pin · cron jobs keep their own override",
    });

  if (active?.maxInputTokens) {
    embed.addFields({
      name: "Context window",
      value: `${active.maxInputTokens.toLocaleString()} in / ${
        active.maxOutputTokens?.toLocaleString() ?? "?"
      } out`,
      inline: false,
    });
  }

  if (resolution.healed) {
    embed.setDescription(
      `⚠️ The configured model is not offered by the proxy — falling back to \`${resolution.model}\`.`,
    );
  }

  await interaction.editReply({ embeds: [embed] });
}

// ---------------------------------------------------------------------------
// /ping
// ---------------------------------------------------------------------------

function formatUptime(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const secs = seconds % 60;

  const parts: string[] = [];
  if (days > 0) parts.push(`${days}d`);
  if (hours > 0) parts.push(`${hours}h`);
  if (minutes > 0) parts.push(`${minutes}m`);
  parts.push(`${secs}s`);
  return parts.join(" ");
}

async function handlePing(
  interaction: import("discord.js").ChatInputCommandInteraction,
): Promise<void> {
  const client = interaction.client;

  // WebSocket heartbeat latency
  const wsLatency = client.ws.ping;

  // Uptime
  const uptime = Date.now() - bootTime;

  // Health checks
  const dbOk = (() => {
    try {
      getDb().prepare("SELECT 1").get();
      return true;
    } catch {
      return false;
    }
  })();

  const discordOk = client.ws.status === 0;
  const allHealthy = dbOk && discordOk;

  const statusEmoji = allHealthy ? "🟢" : "🔴";
  const statusText = allHealthy ? "All systems operational" : "Degraded";

  const embed = new EmbedBuilder()
    .setTitle(`${statusEmoji} Bot Status`)
    .addFields(
      {
        name: "Latency",
        value: `🏓 **${wsLatency}ms** (WebSocket)`,
        inline: true,
      },
      {
        name: "Uptime",
        value: `⏱️ ${formatUptime(uptime)}`,
        inline: true,
      },
      {
        name: "Health",
        value: [
          `${dbOk ? "✅" : "❌"} Database`,
          `${discordOk ? "✅" : "❌"} Discord Gateway`,
        ].join("\n"),
        inline: false,
      },
      {
        name: "Status",
        value: statusText,
        inline: false,
      },
      ...(activeSdkSessionCount() > 0
        ? [
            {
              name: "Sessions",
              value: describeLiveSessions(),
              inline: false,
            },
          ]
        : []),
    )
    .setColor(allHealthy ? 0x57f287 : 0xed4245)
    .setTimestamp();

  await interaction.reply({ embeds: [embed] });
}

// ---------------------------------------------------------------------------
// /help
// ---------------------------------------------------------------------------

async function handleHelp(
  interaction: import("discord.js").ChatInputCommandInteraction,
): Promise<void> {
  const embed = new EmbedBuilder()
    .setTitle("Discordclaw Bot")
    .setDescription("An AI-powered Discord assistant built with Claude.")
    .addFields(
      {
        name: "Talking to the bot",
        value:
          "Mention me in a channel or send me a DM. I will respond using conversation context and memory.",
      },
      {
        name: "Commands",
        value: [
          "`/ping` — Show bot health status",
          "`/help` — Show this message",
          "`/config show` — View channel configuration",
          "`/config set-prompt <prompt>` — Set a channel system prompt",
          "`/config toggle` — Enable/disable bot in this channel",
          "`/clear` — Reset this channel's session and drop its context",
          "`/stop` — Stop all active processing sessions",
          "`/interrupt` — Interrupt this channel's current turn (keeps context)",
          "`/soul` — Show the bot personality",
          "`/model` — Show the active model",
          "`/model name:<model>` — Switch models (persists across restarts; running sessions pick it up on their next session)",
          "`/skills list` — List installed skills",
          "`/skills add-github <url>` — Install skill from GitHub",
          "`/skills add-file <file>` — Install skill from upload",
          "`/skills remove <name>` — Remove a skill",
          "`/cron list` — List cron jobs",
          "`/cron show <id>` — Show job details",
          "`/cron add` — Create a new cron job",
          "`/cron remove <id>` — Delete a cron job",
          "`/cron enable/disable <id>` — Toggle a job",
          "`/cron run <id>` — Force-run a job now",
          "`/cron history <id>` — View run history",
          "`/cron set-model <id> <model>` — Override the model for one job",
          "`/progress mode:<concise|verbose|off|default>` — How tool activity is shown here",
          "`/thread prompt:<text> model:<local|auto|model>` — Start a thread on a chosen model (or prefix a message with `[local]`, `[opus]`…)",
          "`/local mode:<on|off|status>` — Run this thread/channel on the local Qwen model (default off)",
          "`/caveman` — Show caveman-speak status for this channel",
          "`/caveman level:<lite|full|ultra|off>` — Toggle terse caveman-speak mode",
          "`/restart` — Restart the bot process",
        ].join("\n"),
      },
      {
        name: "Features",
        value:
          "Persistent memory, per-channel configuration, conversation sessions, tool use, scheduled tasks, and voice-message transcription.",
      },
    )
    .setColor(0x5865f2);

  await interaction.reply({ embeds: [embed], ephemeral: true });
}

// ---------------------------------------------------------------------------
// /config
// ---------------------------------------------------------------------------

async function handleConfig(
  interaction: import("discord.js").ChatInputCommandInteraction,
): Promise<void> {
  const subcommand = interaction.options.getSubcommand();
  const channelId = interaction.channelId;

  switch (subcommand) {
    case "show": {
      const config = getChannelConfig(channelId);

      const embed = new EmbedBuilder()
        .setTitle("Channel Configuration")
        .addFields(
          {
            name: "Channel",
            value: `<#${channelId}>`,
            inline: true,
          },
          {
            name: "Enabled",
            value: config ? (config.enabled ? "Yes" : "No") : "Yes (default)",
            inline: true,
          },
          {
            name: "System Prompt",
            value: config?.systemPrompt || "_Not set_",
          },
        )
        .setColor(0x5865f2);

      await interaction.reply({ embeds: [embed], ephemeral: true });
      break;
    }

    case "set-prompt": {
      const prompt = interaction.options.getString("prompt", true);

      setChannelConfig(channelId, {
        guildId: interaction.guildId ?? undefined,
        systemPrompt: prompt,
      });

      await interaction.reply({
        content: "Channel system prompt updated." + sessionPromptNote(),
        ephemeral: true,
      });
      console.log(`[bot] System prompt set for channel ${channelId}`);
      break;
    }

    case "toggle": {
      const existing = getChannelConfig(channelId);
      const newEnabled = existing ? !existing.enabled : false;

      setChannelConfig(channelId, {
        guildId: interaction.guildId ?? undefined,
        enabled: newEnabled,
      });

      await interaction.reply({
        content: `Bot is now **${newEnabled ? "enabled" : "disabled"}** in this channel.`,
        ephemeral: true,
      });
      console.log(`[bot] Channel ${channelId} toggled to enabled=${newEnabled}`);
      break;
    }

    default:
      await interaction.reply({
        content: "Unknown config subcommand.",
        ephemeral: true,
      });
  }
}

// ---------------------------------------------------------------------------
// /clear
// ---------------------------------------------------------------------------

async function handleClear(
  interaction: import("discord.js").ChatInputCommandInteraction,
): Promise<void> {
  const isDM = !interaction.guildId;
  const isThread =
    interaction.channel &&
    "isThread" in interaction.channel &&
    typeof interaction.channel.isThread === "function"
      ? interaction.channel.isThread()
      : false;

  // The context the model reads lives inside the SDK session, not in our
  // conversation rows — so the reset that matters is stopping the session and
  // forgetting its resume id. Scope, not one channel: sessions are keyed to
  // threads, so /clear in the parent channel resets the channel *and* the
  // threads under it, which otherwise kept their context while this reported
  // success.
  const { stopped } = await resetSdkSessionScope(interaction.channelId);

  // Our own rows are still what /history and the archive read, so clear them
  // too — otherwise a cleared channel keeps replaying in the transcript.
  const session = resolveSession({
    threadId: isThread && interaction.channel ? interaction.channel.id : undefined,
    channelId: interaction.channelId,
    userId: interaction.user.id,
    guildId: interaction.guildId ?? undefined,
    isDM,
  });
  clearSession(session.id);
  if (isThread && interaction.channel) {
    clearThreadHistoryCache(interaction.channel.id);
  }

  await interaction.reply({
    content:
      stopped > 0
        ? `Stopped ${stopped} session(s) and dropped their context. The next message starts fresh.`
        : "No live session here — cleared the stored session id and conversation rows, so the next message starts fresh.",
    ephemeral: true,
  });
  console.log(
    `[bot] Session scope ${interaction.channelId} reset by ${interaction.user.tag}`,
  );
}

// ---------------------------------------------------------------------------
// /stop
// ---------------------------------------------------------------------------

async function handleStop(
  interaction: import("discord.js").ChatInputCommandInteraction,
): Promise<void> {
  const sdkChannels = activeSdkChannelIds();

  if (sdkChannels.length === 0) {
    await interaction.reply({
      content: "No active sessions to stop.",
      ephemeral: true,
    });
    return;
  }

  // A session is an SDK child process — stopping one kills the child and, with
  // it, any shell commands it spawned.
  const sdkCount = await stopAllSdkSessions();

  await interaction.reply({
    content: `🛑 Stopped **${sdkCount}** active session(s):\n${sdkChannels
      .map((channelId) => `\`${channelId}\``)
      .join("\n")}`,
    ephemeral: true,
  });
  console.log(`[bot] ${sdkCount} session(s) stopped by ${interaction.user.tag}`);
}

// ---------------------------------------------------------------------------
// /interrupt
//
// Unlike /stop (global, kills sessions) this is scoped to the channel or
// thread it is used in, and keeps the session and its context alive.
// ---------------------------------------------------------------------------

async function handleInterrupt(
  interaction: import("discord.js").ChatInputCommandInteraction,
): Promise<void> {
  const channelId = interaction.channelId;
  let result = await interruptSdkSession(channelId);

  if (!result) {
    // Sessions are keyed to threads. Used in the parent channel this command
    // used to answer "no active session" while a turn was streaming one level
    // down, so fall back to the sessions this channel owns.
    const under = await interruptSdkSessionsUnder(channelId);
    if (under.length > 1) {
      const ok = under.filter((entry) => entry.result.ok).length;
      const dropped = under.reduce((sum, e) => sum + e.result.dropped, 0);
      await interaction.reply({
        content: `⏹️ Interrupted **${ok}/${under.length}** session(s) in this channel's threads. Dropped **${dropped}** queued message(s).`,
      });
      console.log(
        `[bot] ${under.length} turn(s) under ${channelId} interrupted by ${interaction.user.tag}`,
      );
      return;
    }
    result = under[0]?.result ?? null;
  }

  if (!result) {
    await interaction.reply({
      content: "No active session here.",
      ephemeral: true,
    });
    return;
  }

  const was = result.lastTool ? ` (was **${result.lastTool}**)` : "";

  if (!result.ok) {
    await interaction.reply({
      content: `⚠️ Interrupt failed${was}. Dropped **${result.dropped}** queued message(s).`,
      ephemeral: true,
    });
    return;
  }

  const extra =
    result.stillQueued.length > 0
      ? ` **${result.stillQueued.length}** message(s) already handed to the CLI will still run.`
      : "";
  await interaction.reply({
    content: `⏹️ Interrupted mid-run${was}. Dropped **${result.dropped}** queued message(s).${extra}`,
  });
  console.log(
    `[bot] turn in ${channelId} interrupted by ${interaction.user.tag}`,
  );
}

// ---------------------------------------------------------------------------
// Session-scoped setting notes
// ---------------------------------------------------------------------------

/**
 * Suffix for settings a session only reads when it starts.
 *
 * A session's system prompt is fixed for its lifetime, so a caveman level or
 * channel prompt changed mid-session applies from the next one.
 */
function sessionPromptNote(): string {
  return "\n-# A running session keeps the prompt it started with — `/clear` here to apply it now.";
}

/**
 * Suffix for skill changes, which a session only sees in its start-up prompt.
 *
 * Skills are global, so this is keyed on live sessions rather than the invoking
 * channel — and stays empty when none are running.
 */
/**
 * Live sessions with the model each child *reported* in its handshake — read
 * from the session instance, never from `/model` or the env, so it shows what is
 * actually running. `pending` means the child has not handshaked yet.
 */
function describeLiveSessions(): string {
  const live = activeSdkSessions();
  if (live.length === 0) return "none";
  const lines = live.slice(0, 15).map((s) => {
    const model = s.model ? `\`${shortModelName(s.model)}\`` : "pending";
    return `${modelFamilyEmoji(s.model)} <#${s.channelId}> — ${model}`;
  });
  if (live.length > 15) lines.push(`… and ${live.length - 15} more`);
  return lines.join("\n");
}

function sessionSkillsNote(): string {
  const live = activeSdkSessionCount();
  return live > 0
    ? `\n-# ${live} running session(s) keep the skill list they started with — \`/clear\` in the channel to reload.`
    : "";
}

// ---------------------------------------------------------------------------
// /skills
// ---------------------------------------------------------------------------

async function handleSkills(
  interaction: import("discord.js").ChatInputCommandInteraction,
): Promise<void> {
  if (!skillService) {
    await interaction.reply({
      content: "Skills service is not available.",
      ephemeral: true,
    });
    return;
  }

  const subcommand = interaction.options.getSubcommand();

  switch (subcommand) {
    case "list": {
      const skills = skillService.list();

      if (skills.length === 0) {
        await interaction.reply({
          content: "No skills installed.",
          ephemeral: true,
        });
        return;
      }

      // Descriptions are truncated and chunked so we never exceed Discord's
      // 4096-char embed description limit (see src/bot/skills-list.ts).
      const descriptions = buildSkillListEmbedDescriptions(skills);
      const embeds = descriptions.map((description, i) =>
        new EmbedBuilder()
          .setTitle(
            descriptions.length > 1
              ? `Installed Skills (${i + 1}/${descriptions.length})`
              : "Installed Skills",
          )
          .setDescription(description)
          .setColor(0x5865f2),
      );
      embeds[embeds.length - 1]!.setFooter({
        text: `${skills.length} skill(s)`,
      });

      await interaction.reply({ embeds, ephemeral: true });
      break;
    }

    case "add-github": {
      const url = interaction.options.getString("url", true);
      const name = interaction.options.getString("name") ?? undefined;

      await interaction.deferReply({ ephemeral: true });

      try {
        const skill = await skillService.installFromGitHub({ url, name });
        await interaction.editReply({
          content: `Skill **${skill.name}** installed from GitHub.` + sessionSkillsNote(),
        });
        console.log(`[bot] Skill installed via /skills add-github: ${skill.name}`);
      } catch (err) {
        await interaction.editReply({
          content: `Failed to install skill: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
      break;
    }

    case "add-file": {
      const attachment = interaction.options.getAttachment("file", true);
      const name = interaction.options.getString("name") ?? undefined;

      await interaction.deferReply({ ephemeral: true });

      try {
        // Fetch the attachment content
        const response = await fetch(attachment.url);
        if (!response.ok) {
          await interaction.editReply({
            content: `Failed to download attachment: ${response.statusText}`,
          });
          return;
        }
        const content = await response.text();

        const skill = await skillService.installFromUpload({ content, name });
        await interaction.editReply({
          content: `Skill **${skill.name}** installed from upload.` + sessionSkillsNote(),
        });
        console.log(`[bot] Skill installed via /skills add-file: ${skill.name}`);
      } catch (err) {
        await interaction.editReply({
          content: `Failed to install skill: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
      break;
    }

    case "remove": {
      const name = interaction.options.getString("name", true);
      const skill = skillService.getByName(name);

      if (!skill) {
        await interaction.reply({
          content: `Skill **${name}** not found.`,
          ephemeral: true,
        });
        return;
      }

      const removed = skillService.remove(skill.id);
      if (!removed) {
        await interaction.reply({
          content: `Failed to remove skill **${name}**.`,
          ephemeral: true,
        });
        return;
      }

      await interaction.reply({
        content: `Skill **${name}** removed.` + sessionSkillsNote(),
        ephemeral: true,
      });
      console.log(`[bot] Skill removed via /skills remove: ${name}`);
      break;
    }

    default:
      await interaction.reply({
        content: "Unknown skills subcommand.",
        ephemeral: true,
      });
  }
}

// ---------------------------------------------------------------------------
// /cron
// ---------------------------------------------------------------------------

function formatSchedule(schedule: CronSchedule): string {
  switch (schedule.type) {
    case "at":
      return `Once at <t:${Math.floor(schedule.timestamp / 1000)}:F>`;
    case "every": {
      const ms = schedule.intervalMs;
      if (ms < 60_000) return `Every ${Math.round(ms / 1000)}s`;
      if (ms < 3_600_000) return `Every ${Math.round(ms / 60_000)}m`;
      if (ms < 86_400_000) return `Every ${Math.round(ms / 3_600_000)}h`;
      return `Every ${Math.round(ms / 86_400_000)}d`;
    }
    case "cron":
      return `\`${schedule.expression}\`${schedule.tz ? ` (${schedule.tz})` : ""}`;
    default:
      return "Unknown";
  }
}

function formatPayload(payload: CronPayload): string {
  if (payload.kind === "systemEvent") {
    return `System event: ${payload.text}`;
  }
  if (payload.kind === "agentTurn") {
    const msg = payload.message.length > 100
      ? payload.message.slice(0, 100) + "…"
      : payload.message;
    const model = payload.model ? ` · model: \`${payload.model}\`` : "";
    return `Agent turn: ${msg}${model}`;
  }
  return "Unknown";
}

/** Model a job will run on, distinguishing a per-job override from the global one. */
function formatJobModel(job: CronJob): string {
  if (job.payload.kind !== "agentTurn") return "—";
  return job.payload.model
    ? `\`${job.payload.model}\` (job override)`
    : `\`${resolveModel()}\` (global)`;
}

/**
 * True when this job's run is handed to a Claude Agent SDK session, in a thread
 * of its own. Every `agentTurn` job is; `systemEvent` jobs never run an agent at
 * all.
 */
function isAgentJob(job: CronJob): boolean {
  return job.payload.kind === "agentTurn";
}

/**
 * Parse a schedule string from the user into a CronSchedule.
 */
function parseScheduleInput(input: string, tz?: string): CronSchedule {
  const everyMatch = input.match(/^every\s+(\d+)\s*(s|sec|second|seconds|m|min|minute|minutes|h|hr|hour|hours|d|day|days)$/i);
  if (everyMatch) {
    const value = parseInt(everyMatch[1], 10);
    const unit = everyMatch[2].toLowerCase();
    let ms: number;
    if (unit.startsWith("s")) ms = value * 1000;
    else if (unit.startsWith("m")) ms = value * 60_000;
    else if (unit.startsWith("h")) ms = value * 3_600_000;
    else ms = value * 86_400_000;
    return { type: "every", intervalMs: ms };
  }

  // Otherwise treat as cron expression
  return { type: "cron", expression: input.trim(), tz };
}

async function handleCron(
  interaction: import("discord.js").ChatInputCommandInteraction,
): Promise<void> {
  if (!cronService) {
    await interaction.reply({
      content: "Cron service is not available.",
      ephemeral: true,
    });
    return;
  }

  const subcommand = interaction.options.getSubcommand();

  switch (subcommand) {
    case "list": {
      const jobs = cronService.list();

      if (jobs.length === 0) {
        await interaction.reply({
          content: "No cron jobs configured.",
          ephemeral: true,
        });
        return;
      }

      const lines = jobs.map((job) => {
        const status = job.enabled ? "🟢" : "🔴";
        const schedule = formatSchedule(job.schedule);
        const nextRun = job.state.nextRunAtMs
          ? `<t:${Math.floor(job.state.nextRunAtMs / 1000)}:R>`
          : "—";
        // Only annotate overrides, so jobs on the global model render unchanged.
        const model =
          job.payload.kind === "agentTurn" && job.payload.model
            ? ` · Model: \`${job.payload.model}\``
            : "";
        const agent = isAgentJob(job) ? " · agent" : "";
        return `${status} **${job.name}** (\`${job.id}\`)\n  Schedule: ${schedule} · Next: ${nextRun}${model}${agent}`;
      });

      const embed = new EmbedBuilder()
        .setTitle("⏰ Cron Jobs")
        .setDescription(lines.join("\n\n"))
        .setFooter({ text: `${jobs.length} job(s)` })
        .setColor(0x5865f2);

      await interaction.reply({ embeds: [embed], ephemeral: true });
      break;
    }

    case "show": {
      const id = interaction.options.getString("id", true);
      const job = cronService.get(id);

      if (!job) {
        await interaction.reply({
          content: `Job \`${id}\` not found.`,
          ephemeral: true,
        });
        return;
      }

      const embed = buildJobDetailEmbed(job);
      await interaction.reply({ embeds: [embed], ephemeral: true });
      break;
    }

    case "add": {
      const name = interaction.options.getString("name", true);
      const scheduleInput = interaction.options.getString("schedule", true);
      const message = interaction.options.getString("message", true);
      const channel = interaction.options.getChannel("channel");
      const timezone = interaction.options.getString("timezone") ?? undefined;
      const modelInput = interaction.options.getString("model");

      const deliveryChannelId = channel?.id ?? interaction.channelId;

      // Validating the model awaits the catalog, which can outlast the 3s
      // ack deadline, so defer before doing any of it.
      await interaction.deferReply({ ephemeral: true });

      let schedule: CronSchedule;
      try {
        schedule = parseScheduleInput(scheduleInput, timezone);
      } catch {
        await interaction.editReply({
          content: `Invalid schedule: \`${scheduleInput}\`. Use a cron expression or \`every <N>m/h/d\`.`,
        });
        return;
      }

      let model: string | undefined;
      let modelWarning: string | undefined;
      if (modelInput) {
        const result = await validateModelOption(modelInput);
        if (!result.ok) {
          await interaction.editReply({ content: result.error });
          return;
        }
        model = result.model;
        modelWarning = result.warning;
      }

      const payload: CronPayload = { kind: "agentTurn", message, model };
      const delivery: CronDelivery = {
        channelId: deliveryChannelId,
        mentionUser: interaction.user.id,
      };

      const job = cronService.add({
        name,
        enabled: true,
        schedule,
        payload,
        delivery,
      });

      const nextRun = job.state.nextRunAtMs
        ? `<t:${Math.floor(job.state.nextRunAtMs / 1000)}:R>`
        : "not scheduled";

      const modelNote = model
        ? `\nModel: \`${model}\`${modelWarning ? ` (⚠️ ${modelWarning})` : ""}`
        : "";

      const agentNote = isAgentJob(job)
        ? "\n-# Runs on a Claude Agent SDK session — each run gets its own thread and session."
        : "";

      await interaction.editReply({
        content: `✅ Cron job **${name}** created (\`${job.id}\`). Next run: ${nextRun}${modelNote}${agentNote}`,
      });
      console.log(`[bot] Cron job created via /cron add: "${name}" (${job.id})`);
      break;
    }

    case "set-model": {
      const id = interaction.options.getString("id", true);
      const modelInput = interaction.options.getString("model", true);
      const job = cronService.get(id);

      if (!job) {
        await interaction.reply({ content: `Job \`${id}\` not found.`, ephemeral: true });
        return;
      }

      if (job.payload.kind !== "agentTurn") {
        await interaction.reply({
          content: `Job **${job.name}** is a \`${job.payload.kind}\` job — only agent-turn jobs run a model.`,
          ephemeral: true,
        });
        return;
      }

      await interaction.deferReply({ ephemeral: true });

      const result = await validateModelOption(modelInput);
      if (!result.ok) {
        await interaction.editReply({ content: result.error });
        return;
      }

      // The store shallow-merges patches at the top level, so the whole
      // payload has to be spread — patching `payload` replaces it outright.
      const updated = cronService.update(id, {
        payload: { ...job.payload, model: result.model },
      });

      if (!updated) {
        await interaction.editReply({ content: `Failed to update job \`${id}\`.` });
        return;
      }

      const setModelNote = isAgentJob(job)
        ? "\n-# This job runs on a session that starts on this model."
        : "";

      await interaction.editReply({
        content:
          (result.model
            ? `${result.warning ? "⚠️" : "✅"} Job **${job.name}** will now run on \`${result.model}\`` +
              `${result.warning ? ` — ${result.warning}` : ""}.`
            : `✅ Job **${job.name}** now inherits the global model (\`${resolveModel()}\`).`) +
          setModelNote,
      });
      console.log(
        `[bot] Cron job model set via /cron set-model: "${job.name}" (${id}) → ${result.model ?? "inherit"}`,
      );
      break;
    }

    case "remove": {
      const id = interaction.options.getString("id", true);
      const job = cronService.get(id);

      if (!job) {
        await interaction.reply({
          content: `Job \`${id}\` not found.`,
          ephemeral: true,
        });
        return;
      }

      const removed = cronService.remove(id);
      await interaction.reply({
        content: removed
          ? `🗑️ Job **${job.name}** (\`${id}\`) removed.`
          : `Failed to remove job \`${id}\`.`,
        ephemeral: true,
      });
      if (removed) {
        console.log(`[bot] Cron job removed via /cron remove: "${job.name}" (${id})`);
      }
      break;
    }

    case "enable": {
      const id = interaction.options.getString("id", true);
      const job = cronService.update(id, { enabled: true });

      if (!job) {
        await interaction.reply({
          content: `Job \`${id}\` not found.`,
          ephemeral: true,
        });
        return;
      }

      const nextRun = job.state.nextRunAtMs
        ? `<t:${Math.floor(job.state.nextRunAtMs / 1000)}:R>`
        : "not scheduled";

      await interaction.reply({
        content: `🟢 Job **${job.name}** enabled. Next run: ${nextRun}`,
        ephemeral: true,
      });
      console.log(`[bot] Cron job enabled via /cron enable: "${job.name}" (${id})`);
      break;
    }

    case "disable": {
      const id = interaction.options.getString("id", true);
      const job = cronService.update(id, { enabled: false });

      if (!job) {
        await interaction.reply({
          content: `Job \`${id}\` not found.`,
          ephemeral: true,
        });
        return;
      }

      await interaction.reply({
        content: `🔴 Job **${job.name}** disabled.`,
        ephemeral: true,
      });
      console.log(`[bot] Cron job disabled via /cron disable: "${job.name}" (${id})`);
      break;
    }

    case "run": {
      const id = interaction.options.getString("id", true);
      const job = cronService.get(id);

      if (!job) {
        await interaction.reply({
          content: `Job \`${id}\` not found.`,
          ephemeral: true,
        });
        return;
      }

      await interaction.deferReply({ ephemeral: true });

      try {
        await cronService.forceRun(id);
        await interaction.editReply({
          content: `▶️ Job **${job.name}** executed successfully.`,
        });
      } catch (err) {
        await interaction.editReply({
          content: `❌ Job **${job.name}** failed: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
      console.log(`[bot] Cron job force-run via /cron run: "${job.name}" (${id})`);
      break;
    }

    case "history": {
      const id = interaction.options.getString("id", true);
      const limit = interaction.options.getInteger("limit") ?? 10;
      const job = cronService.get(id);

      if (!job) {
        await interaction.reply({
          content: `Job \`${id}\` not found.`,
          ephemeral: true,
        });
        return;
      }

      const runs = cronService.getRunHistory(id, limit);

      if (runs.length === 0) {
        await interaction.reply({
          content: `No run history for job **${job.name}**.`,
          ephemeral: true,
        });
        return;
      }

      const lines = runs.map((run) => {
        const status = run.status === "ok" ? "✅" : run.status === "error" ? "❌" : "⏭️";
        const time = `<t:${Math.floor(run.startedAt / 1000)}:R>`;
        const duration = `${Math.round((run.completedAt - run.startedAt) / 1000)}s`;
        const detail = run.error ? ` — \`${run.error.slice(0, 80)}\`` : "";
        return `${status} ${time} (${duration})${detail}`;
      });

      const embed = new EmbedBuilder()
        .setTitle(`📜 Run History — ${job.name}`)
        .setDescription(lines.join("\n"))
        .setFooter({ text: `Showing ${runs.length} most recent run(s)` })
        .setColor(0x5865f2);

      await interaction.reply({ embeds: [embed], ephemeral: true });
      break;
    }

    default:
      await interaction.reply({
        content: "Unknown cron subcommand.",
        ephemeral: true,
      });
  }
}

function buildJobDetailEmbed(job: CronJob): EmbedBuilder {
  const status = job.enabled ? "🟢 Enabled" : "🔴 Disabled";
  const schedule = formatSchedule(job.schedule);
  const payload = formatPayload(job.payload);
  const nextRun = job.state.nextRunAtMs
    ? `<t:${Math.floor(job.state.nextRunAtMs / 1000)}:F> (<t:${Math.floor(job.state.nextRunAtMs / 1000)}:R>)`
    : "—";
  const lastRun = job.state.lastRunAtMs
    ? `<t:${Math.floor(job.state.lastRunAtMs / 1000)}:R> — ${job.state.lastRunStatus ?? "unknown"}`
    : "Never";
  const delivery = job.delivery
    ? `<#${job.delivery.channelId}>${job.delivery.mentionUser ? ` (mention <@${job.delivery.mentionUser}>)` : ""}`
    : "None";

  const fields = [
    { name: "Status", value: status, inline: true },
    { name: "Schedule", value: schedule, inline: true },
    { name: "Next Run", value: nextRun, inline: false },
    { name: "Last Run", value: lastRun, inline: false },
    { name: "Payload", value: payload, inline: false },
    {
      name: "Model",
      value:
        formatJobModel(job) +
        (isAgentJob(job) ? " · applies to the session this job runs on" : ""),
      inline: false,
    },
    { name: "Delivery", value: delivery, inline: false },
  ];

  if (job.state.lastError) {
    fields.push({
      name: "Last Error",
      value: `\`\`\`${job.state.lastError.slice(0, 200)}\`\`\``,
      inline: false,
    });
  }

  if (job.state.consecutiveErrors && job.state.consecutiveErrors > 0) {
    fields.push({
      name: "Consecutive Errors",
      value: `${job.state.consecutiveErrors}`,
      inline: true,
    });
  }

  return new EmbedBuilder()
    .setTitle(`⏰ ${job.name}`)
    .setDescription(`ID: \`${job.id}\`${job.description ? `\n${job.description}` : ""}`)
    .addFields(fields)
    .setColor(job.enabled ? 0x57f287 : 0xed4245)
    .setFooter({ text: `Created ${new Date(job.createdAt).toISOString()}` });
}

// ---------------------------------------------------------------------------
// /thread
// ---------------------------------------------------------------------------

async function handleThread(
  interaction: import("discord.js").ChatInputCommandInteraction,
): Promise<void> {
  const prompt = interaction.options.getString("prompt", true).trim();
  const modelToken = interaction.options.getString("model")?.trim() || "auto";
  const file = interaction.options.getAttachment("file");
  const channel = interaction.channel;

  if (!interaction.inGuild() || !channel || channel.isThread() || channel.type !== ChannelType.GuildText) {
    await interaction.reply({ content: "Use `/thread` in a server text channel (not inside a thread or DM).", ephemeral: true });
    return;
  }

  const ids = getCachedSelectableModelIds() ?? [...FALLBACK_MODEL_IDS];
  if (!getCachedSelectableModelIds()) warmModelCache();
  const choice = resolveThreadModelChoice(modelToken, ids);
  if (!choice) {
    await interaction.reply({
      content: `Unknown model \`${modelToken}\`. Try \`local\`, \`auto\`, a family (\`opus\`, \`sonnet\`) or pick from the list.`,
      ephemeral: true,
    });
    return;
  }

  await interaction.deferReply({ ephemeral: true });
  const user = interaction.user;
  const displayName = interaction.member && "displayName" in interaction.member
    ? (interaction.member.displayName as string)
    : user.displayName ?? user.username;

  try {
    // Slash commands carry no message to thread on, so the opener is posted
    // by the bot, attributed to the user. Mentions are inert.
    const shown = prompt.length > 1800 ? `${prompt.slice(0, 1800)}…` : prompt;
    const starter = await channel.send({
      content: `**${displayName}** (${describeThreadModelChoice(choice)}): ${shown}`,
      allowedMentions: { parse: [] },
    });
    const thread = await starter.startThread({
      name: generateThreadName(prompt, displayName),
      autoArchiveDuration: 1440,
    });
    registerBotThread(thread.id);
    setChannelConfig(thread.id, {
      guildId: interaction.guildId ?? undefined,
      settings: applyThreadModelChoice(getChannelConfig(thread.id)?.settings, choice),
    });

    let text = prompt;
    if (file) {
      const result = await saveSdkAttachments(
        starter.id,
        [{ name: file.name, url: file.url, size: file.size, contentType: file.contentType }],
        { inboxDir: sdkSessionInboxDir(thread.id, channel.id) },
      );
      const block = formatAttachmentBlock(result);
      if (block) text = `${text}\n${block}`;
    }

    await dispatchToSdkSession({
      target: thread as unknown as SdkChannelTarget,
      replyTarget: thread,
      text,
      userId: user.id,
      userName: displayName,
      userTag: user.username,
      sessionThreadId: thread.id,
      channelId: channel.id,
      guildId: interaction.guildId ?? undefined,
      isDM: false,
      channelName: channel.name,
      discordMessageId: starter.id,
      attachmentNames: file ? [file.name] : [],
    });

    await interaction.editReply(`Started <#${thread.id}> on ${describeThreadModelChoice(choice)}.`);
    console.log(`[bot] /thread ${thread.id} by ${user.tag} with ${JSON.stringify(choice)}`);
  } catch (err) {
    console.error("[bot] /thread failed:", err);
    await interaction
      .editReply(`Couldn't start the thread: ${err instanceof Error ? err.message : String(err)}`)
      .catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// /local
// ---------------------------------------------------------------------------

async function handleLocal(
  interaction: import("discord.js").ChatInputCommandInteraction,
): Promise<void> {
  const channelId = interaction.channelId;
  const mode = interaction.options.getString("mode") ?? "status";
  const channel = interaction.channel;
  const parentId = channel && "isThread" in channel && channel.isThread() ? channel.parentId : null;
  const own = getChannelConfig(channelId);
  const cfg = getLocalModelConfig();
  const where = `\`${cfg.model}\` at ${cfg.baseUrl}`;

  if (mode === "status") {
    const on = resolveLocalModelFlag(own?.settings, parentId ? getChannelConfig(parentId)?.settings : undefined);
    const inherited = on && typeof own?.settings?.[LOCAL_MODEL_SETTING] !== "boolean";
    await interaction.reply({
      content: on
        ? `🏠 Local model **on** here${inherited ? " (inherited from the parent channel)" : ""} — ${where}. \`/local mode:off\` to go back to the cloud.`
        : `☁️ Local model **off** here (cloud models). \`/local mode:on\` to run on ${where}.`,
      ephemeral: true,
    });
    return;
  }

  if (mode !== "on" && mode !== "off") {
    await interaction.reply({ content: `Unknown mode \`${mode}\`. Use on, off or status.`, ephemeral: true });
    return;
  }

  const settings = { ...(own?.settings ?? {}) };
  // An explicit false on a thread opts it out under a local channel; on a
  // top-level channel "off" just clears the key (the default is off).
  if (mode === "on") settings[LOCAL_MODEL_SETTING] = true;
  else if (parentId) settings[LOCAL_MODEL_SETTING] = false;
  else delete settings[LOCAL_MODEL_SETTING];
  setChannelConfig(channelId, { guildId: interaction.guildId ?? undefined, settings });

  // A transcript cannot safely move between providers, so start fresh.
  const { stopped } = await resetSdkSessionScope(channelId);
  await interaction.reply({
    content:
      (mode === "on"
        ? `🏠 Local model **on** for this ${parentId ? "thread" : "channel and its threads"} — ${where}. Lean mode: shell/file tools + send_message/send_file/memory_search, no skills or evolve. First reply after a cold load can take a few minutes.`
        : `☁️ Local model **off** for this ${parentId ? "thread" : "channel"} — back to cloud models.`) +
      (stopped > 0 ? `\n-# Session reset (${stopped} stopped) — context starts fresh.` : ""),
    ephemeral: false,
  });
  console.log(`[bot] Local model ${mode} for channel ${channelId} by ${interaction.user.tag}`);
}

// ---------------------------------------------------------------------------
// /caveman
// ---------------------------------------------------------------------------

async function handleCaveman(
  interaction: import("discord.js").ChatInputCommandInteraction,
): Promise<void> {
  const channelId = interaction.channelId;
  const level = interaction.options.getString("level");

  if (!level) {
    const config = getChannelConfig(channelId);
    const active = getCavemanLevel(config);
    await interaction.reply({
      content: active
        ? `🪨 Caveman mode **on** in this channel — level \`${active}\`. Use \`/caveman level:off\` to disable.`
        : "Caveman mode is **off** in this channel. Use `/caveman level:<lite|full|ultra>` to enable.",
      ephemeral: true,
    });
    return;
  }

  const existing = getChannelConfig(channelId);
  const settings = { ...(existing?.settings ?? {}) };

  if (level === "off") {
    delete settings.cavemanLevel;
    setChannelConfig(channelId, {
      guildId: interaction.guildId ?? undefined,
      settings,
    });
    await interaction.reply({
      content:
        "🪨 Caveman mode **off** for this channel." + sessionPromptNote(),
      ephemeral: true,
    });
    console.log(`[bot] Caveman mode disabled for channel ${channelId} by ${interaction.user.tag}`);
    return;
  }

  if (!(CAVEMAN_LEVELS as readonly string[]).includes(level)) {
    await interaction.reply({
      content: `Unknown level \`${level}\`. Use lite, full, ultra, or off.`,
      ephemeral: true,
    });
    return;
  }

  settings.cavemanLevel = level;
  setChannelConfig(channelId, {
    guildId: interaction.guildId ?? undefined,
    settings,
  });

  await interaction.reply({
    content:
      `🪨 Caveman mode **on** for this channel — level \`${level}\`. Say "stop caveman" or run \`/caveman level:off\` to disable.` +
      sessionPromptNote(),
    ephemeral: true,
  });
  console.log(`[bot] Caveman mode set to "${level}" for channel ${channelId} by ${interaction.user.tag}`);
}

// ---------------------------------------------------------------------------
// /progress
// ---------------------------------------------------------------------------

const PROGRESS_DESCRIPTIONS: Record<ProgressMode, string> = {
  concise: "one live status line per stretch of work, collapsed into a summary",
  verbose: "every tool call with its exact command or path",
  off: "replies and the usage footer only",
};

async function handleProgress(
  interaction: import("discord.js").ChatInputCommandInteraction,
): Promise<void> {
  const channelId = interaction.channelId;
  const mode = interaction.options.getString("mode");
  const existing = getChannelConfig(channelId);

  if (!mode) {
    // Same resolution as the session: this channel/thread, then its parent.
    const own = getProgressMode(existing);
    const parentId =
      interaction.channel && "parentId" in interaction.channel
        ? (interaction.channel.parentId ?? null)
        : null;
    const inherited = !own && parentId ? getProgressMode(getChannelConfig(parentId)) : undefined;
    const active = own ?? inherited ?? DEFAULT_PROGRESS_MODE;
    const source = own ? "set here" : inherited ? "inherited from the parent channel" : "default";
    await interaction.reply({
      content: `⚙️ Tool progress is **${active}** (${source}) — ${PROGRESS_DESCRIPTIONS[active]}.`,
      ephemeral: true,
    });
    return;
  }

  const settings = { ...(existing?.settings ?? {}) };
  if (mode === "default") {
    delete settings.toolProgress;
  } else if ((PROGRESS_MODES as readonly string[]).includes(mode)) {
    settings.toolProgress = mode;
  } else {
    await interaction.reply({
      content: `Unknown mode \`${mode}\`. Use concise, verbose, off, or default.`,
      ephemeral: true,
    });
    return;
  }
  setChannelConfig(channelId, { guildId: interaction.guildId ?? undefined, settings });

  const applied = (mode === "default" ? DEFAULT_PROGRESS_MODE : mode) as ProgressMode;
  await interaction.reply({
    content:
      (mode === "default"
        ? `⚙️ Tool progress override cleared here — falls back to the parent channel, else **${DEFAULT_PROGRESS_MODE}**.`
        : `⚙️ Tool progress set to **${applied}** — ${PROGRESS_DESCRIPTIONS[applied]}.`) +
      "\n-# Applies from the next turn; no restart needed.",
    ephemeral: true,
  });
  console.log(`[bot] Tool progress set to "${mode}" for channel ${channelId} by ${interaction.user.tag}`);
}

// ---------------------------------------------------------------------------
// /soul
// ---------------------------------------------------------------------------

async function handleSoul(
  interaction: import("discord.js").ChatInputCommandInteraction,
): Promise<void> {
  const soul = getSoul();

  if (!soul) {
    await interaction.reply({
      content: "No soul content is currently loaded.",
      ephemeral: true,
    });
    return;
  }

  // Truncate if necessary (embed description limit is 4096)
  const display = soul.length > 4000
    ? soul.slice(0, 4000) + "\n\n_...truncated_"
    : soul;

  const embed = new EmbedBuilder()
    .setTitle("Soul")
    .setDescription(display)
    .setColor(0x5865f2);

  await interaction.reply({ embeds: [embed], ephemeral: true });
}

// ---------------------------------------------------------------------------
// ask_user answers (button / select menu)
// ---------------------------------------------------------------------------

/**
 * Resolve a pending ask_user question from a component interaction.
 * Must ack within 3s, so we update the message in a single call.
 */
async function handleQuestionAnswer(
  interaction: ButtonInteraction | StringSelectMenuInteraction,
  questionId: string,
  buttonIndex: number | null,
): Promise<void> {
  const options = getLiveQuestionOptions(questionId);
  if (!options) {
    // No live waiter: answered already, timed out, or lost to a restart.
    await interaction.reply({
      content:
        "That question is no longer waiting for an answer (already answered, timed out, or the bot restarted).",
      ephemeral: true,
    });
    return;
  }

  const index =
    buttonIndex !== null
      ? buttonIndex
      : Number.parseInt(interaction.isStringSelectMenu() ? interaction.values[0] ?? "" : "", 10);

  const answer = Number.isInteger(index)
    ? resolveQuestionByIndex(questionId, index, interaction.isButton() ? "button" : "select")
    : null;

  if (answer === null) {
    await interaction.reply({
      content: "Could not record that answer — please reply with text instead.",
      ephemeral: true,
    });
    return;
  }

  const baseEmbed = interaction.message.embeds[0];
  const updated = baseEmbed
    ? EmbedBuilder.from(baseEmbed).setFooter({
        text: `✅ Answered: ${answer}`.slice(0, 2048),
      })
    : new EmbedBuilder().setDescription(`✅ Answered: ${answer}`);

  await interaction.update({ embeds: [updated], components: [] });
}
