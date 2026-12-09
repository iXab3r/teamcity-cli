import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  CliError,
  command,
  createCli,
  helpLayout,
  integerParser,
  Permission,
  tokenAuth,
  type CliApplication,
  type CliDefinition,
  type CliRuntime,
  type CommandContext,
  type OptionDefinition,
  type Profile,
} from "@eyeauras/cli-factory";
import { teamCityUrl, teamCityUrlHelp } from "./server-url.js";
import { TeamCityClient } from "./client.js";
import { createAuthoringCommands } from "./authoring-commands.js";
import { createOperatorCommands } from "./operator-commands.js";
import { createBulkConfigurationCommands } from "./bulk-configuration-commands.js";
import { createTriageCommands } from "./triage-commands.js";
import { createAdminCommands } from "./admin-commands.js";
import { adminCategories } from "./admin-models.js";
import { createInfrastructureCommands } from "./infrastructure-commands.js";
import { createSystemCommands } from "./system-commands.js";
import { createFileCommands } from "./file-commands.js";
import { clientLeaf, integerValue, optionalText, booleanOption, nativeInput, jsonOption } from "./command-support.js";
import { projectTree, jobTable, agentTable, buildRecord, buildTable, problemTable, testTable, withView } from "./presentation.js";
import { createBuildFlowCommands } from "./build-flow.js";
import { fieldsFromOptions, fieldsOption } from "./projection.js";
import type {
  TeamCityBuildState,
  TeamCityBuildStatus,
  TeamCityTestStatus,
  TeamCityTriState,
} from "./models.js";

const pageOptions: readonly OptionDefinition[] = [
  {
    flags: "--limit <count>",
    description: "Limit returned results",
    defaultValue: 100,
    parse: integerParser({
      min: 0, max: Number.MAX_SAFE_INTEGER, signed: true,
      errorMessage: "TeamCity page limit must be a nonnegative safe integer.",
    }),
  },
  {
    flags: "--start <offset>",
    description: "Skip results by offset",
    defaultValue: 0,
    parse: integerParser({
      min: 0, max: Number.MAX_SAFE_INTEGER, signed: true,
      errorMessage: "Expected a non-negative integer within the safe integer range.",
    }),
  },
];

function profileUrl(profile: Profile): string {
  const value = profile.values.url;
  if (typeof value !== "string") {
    throw new Error(`Profile '${profile.name}' has no TeamCity URL.`);
  }
  return value;
}

async function client(context: CommandContext): Promise<TeamCityClient> {
  const guest = context.profile.values.guest === true;
  return new TeamCityClient({
    baseUrl: profileUrl(context.profile),
    ...(guest ? { guest: true } : { token: await context.secrets.require("token") }),
    fetch: context.fetch,
    signal: context.signal,
  });
}

function stringOption(options: Record<string, unknown>, name: string): string | undefined {
  const value = options[name];
  return typeof value === "string" ? value : undefined;
}

function numberOption(options: Record<string, unknown>, name: string): number | undefined {
  const value = options[name];
  return typeof value === "number" ? value : undefined;
}

function pageValues(options: Record<string, unknown>): { limit?: number; start?: number } {
  const limit = numberOption(options, "limit");
  const start = numberOption(options, "start");
  return {
    ...(limit === undefined ? {} : { limit }),
    ...(start === undefined ? {} : { start }),
  };
}

const git = promisify(execFile);
async function listBranch(name: string | undefined, context: CommandContext): Promise<string | { name: string } | undefined> {
  if (name !== "@this") return name;
  try {
    const { stdout } = await git("git", ["symbolic-ref", "--quiet", "HEAD"], {
      cwd: context.cwd, env: context.environment, signal: context.signal,
    });
    const ref = stdout.trimEnd();
    if (!ref.startsWith("refs/heads/")) throw new Error("HEAD is not a branch");
    return { name: ref.slice("refs/heads/".length) };
  } catch (cause) {
    if (context.signal.aborted) throw cause;
    throw new CliError("Cannot resolve --branch @this: the working directory is not in a Git repository with a current branch.", {
      code: "usage", exitCode: 2, cause,
    });
  }
}

function buildLookupLimit(environment: Readonly<NodeJS.ProcessEnv>): number {
  const value = environment.TEAMCITY_CLI_LOOKUP_LIMIT ?? "";
  const limit = /^\d+$/.test(value) ? Number(value) : 0;
  return Number.isSafeInteger(limit) && limit > 0 ? limit : 5000;
}

export function createTeamCityCli(runtime?: CliRuntime): CliApplication {
  return createCli(teamCityDefinition(runtime));
}

/** The declarations shared by terminal, JSON and RPC execution. */
export function teamCityDefinition(runtime?: CliRuntime): CliDefinition {
  const leaf = clientLeaf(client);
  const bulk = createBulkConfigurationCommands(client, pageOptions);
  const authoring = createAuthoringCommands(client, pageOptions, bulk);
  const files = createFileCommands(client);
  const system = createSystemCommands(client, pageOptions, files.avatar);
  const triage = createTriageCommands(client, pageOptions, system.mutes, files.buildLogDownload);
  const admin = createAdminCommands(client, pageOptions, system.users);
  const infrastructure = createInfrastructureCommands(client, pageOptions, files.instances);
  const operators = createOperatorCommands(client, pageOptions, bulk, triage, system.pools);
  const flow = createBuildFlowCommands(client);
  return {
    name: "teamcity-cli",
    description: "Work with TeamCity",
    examples: [
      "builds list --job Demo_Tests --branch main --limit 20",
      "builds show --job Demo_Tests --branch main --latest",
      "jobs run Demo_Tests --branch main --param env.MODE=test --wait --timeout 10m",
      "builds diagnose 101",
      "builds artifacts download 101 dist/app.zip --output app.zip",
    ],
    version: "0.12.0",
    applicationId: "teamcity-cli",
    permissions: { categories: adminCategories },
    profile: {
      fields: [
        {
          name: "url",
          flags: "--url <url>",
          description: teamCityUrlHelp,
          normalize: teamCityUrl,
          required: true,
        },
        {
          name: "guest",
          flags: "--guest",
          description: "Use TeamCity guest access without a token",
        },
        {
          name: "guest",
          flags: "--no-guest",
          description: "Use token authentication",
        },
      ],
      validate(values) {
        const url = values.url;
        if (url !== undefined) teamCityUrl(url);
        if (values.guest !== undefined && typeof values.guest !== "boolean") {
          throw new Error("TeamCity guest mode must be a boolean.");
        }
      },
    },
    auth: tokenAuth({
      env: "TEAMCITY_TOKEN",
      tokenSource: "TeamCity: My Settings & Tools > Access Tokens.",
      required: (profile) => profile.values.guest !== true,
      async validate({ profile, token, fetch, signal }) {
        return new TeamCityClient({
          baseUrl: profileUrl(profile),
          token,
          fetch,
          signal,
        }).currentUser();
      },
    }),
    commands: helpLayout([
      ["Everyday", ["builds", "jobs", "projects", "queue", "agents"]],
      ["Triage", ["changes", "investigations", "mutes", "tests", "problems"]],
    ], [
      command("server", "Inspect the TeamCity server", [
        ...admin.server,
        ...infrastructure.server,
        ...system.server,
        ...files.server,
        leaf(
          "status",
          "Show server version, role and clock",
          Permission.ReadOnly,
          (c, { options }) => c.getServerStatus(fieldsFromOptions(options)),
          [fieldsOption],
        ),
      ]),
      command("projects", "Work with TeamCity projects", helpLayout([["Everyday", ["list", "show"]]], [
        withView(projectTree, leaf(
          "list",
          "List projects",
          Permission.ReadOnly,
          (c, { options }) => {
            const parent = stringOption(options, "parent");
            return c.listProjects({
              fields: fieldsFromOptions(options),
              ...(parent === undefined ? {} : { parent }),
              ...(options.includeArchived === true ? { includeArchived: true } : {}),
              ...optionalText(options, "archived"),
              ...pageValues(options),
            });
          },
          [
            { flags: "--parent <id>", description: "Limit projects to one parent project" },
            { flags: "--include-archived", description: "Include archived projects" },
            { flags: "--archived <value>", description: "Filter by archived state" },
            fieldsOption,
            ...pageOptions,
          ],
        )),
        leaf(
          "show <id>",
          "Show one project",
          Permission.ReadOnly,
          (c, { args, options }) => c.getProject(args.id, fieldsFromOptions(options)),
          [fieldsOption],
        ),
        ...authoring.projects,
        ...infrastructure.projects,
        ...system.projects,
        ...files.projects,
      ], "Configuration")),
      command("jobs", "Work with TeamCity build configurations", helpLayout([
        ["Everyday", ["list", "show", "run"]],
      ], [
        withView(jobTable, leaf(
          "list",
          "List jobs; templates: jobs templates / --template-flag any",
          Permission.ReadOnly,
          (c, { options }) => {
            const project = stringOption(options, "project");
            return c.listJobs({
              ...optionalText(options, "templateFlag"),
              ...(project === undefined ? {} : { project }),
              ...pageValues(options),
              fields: fieldsFromOptions(options),
            });
          },
          [
            { flags: "--project <id>", description: "Limit jobs to a TeamCity project" },
            { flags: "--template-flag <value>", description: "Filter by template state" },
            ...pageOptions,
            fieldsOption,
          ],
        )),
        leaf(
          "show <id>",
          "Show one job",
          Permission.ReadOnly,
          (c, { args, options }) => c.getJob(args.id, fieldsFromOptions(options)),
          [fieldsOption],
        ),
        flow.run,
        ...authoring.jobs,
        ...system.jobs,
        ...files.jobs,
      ], "Configuration"), {
        examples: [
          "jobs list --project Demo",
          "jobs run Demo_Tests --branch main --param env.MODE=test --wait",
        ],
      }),
      command("builds", "Inspect and control TeamCity builds", helpLayout([
        ["Everyday", ["list", "show", "wait", "diagnose", "tests", "problems", "changes"]],
        ["Files", ["artifacts", "artifacts-path", "source", "icon", "aggregate-icon"]],
        ["Control", [
          "cancel", "batch", "tags", "pin", "comment", "number", "status-text", "log", "finish",
          "finish-at", "set-status", "start-agentless", "reset-finish-cache", "delete",
        ]],
      ], [
        ...operators.builds,
        ...files.builds,
        withView(buildTable, leaf(
          "list",
          "List builds across all branches and states",
          Permission.ReadOnly,
          async (c, { options }, context) => {
            const job = stringOption(options, "job");
            const project = stringOption(options, "project");
            const branch = await listBranch(stringOption(options, "branch"), context);
            const state = stringOption(options, "state") as TeamCityBuildState | undefined;
            const status = stringOption(options, "status") as TeamCityBuildStatus | undefined;
            return c.listBuilds({
              ...optionalText(options, "number"),
              ...optionalText(options, "pinned"),
              ...optionalText(options, "failedToStart"),
              ...optionalText(options, "snapshotDependency"),
              ...optionalText(options, "defaultFilter"),
              ...(job === undefined ? { lookupLimit: buildLookupLimit(context.environment) } : {}),
              ...(job === undefined ? {} : { job }),
              ...(project === undefined ? {} : { project }),
              ...(branch === undefined ? {} : { branch }),
              ...(state === undefined ? {} : { state }),
              ...(status === undefined ? {} : { status }),
              ...optionalText(options, "fields"),
              ...pageValues(options),
            });
          },
          [
            { flags: "--job <id>", description: "Limit builds to one job" },
            { flags: "--number <number>", description: "Select a displayed build number" },
            { flags: "--pinned <value>", description: "Select pinned builds (true, false or any)" },
            { flags: "--failed-to-start <value>", description: "Filter by failed-to-start state" },
            { flags: "--snapshot-dependency <locator>", description: "Select snapshot graph dimensions (from or to)" },
            { flags: "--default-filter <value>", description: "Set defaultFilter (default: false)" },
            { flags: "--project <id>", description: "Limit builds to one affected project" },
            { flags: "--branch <name>", description: "Select name, @default, or @this (Git branch)" },
            {
              flags: "--state <state>",
              description: "Filter by build state",
            },
            {
              flags: "--status <status>",
              description: "Filter by build status",
            },
            fieldsOption,
            ...pageOptions,
          ],
        )),
        flow.show,
        flow.wait,
        flow.diagnose,
        withView(testTable, leaf(
          "tests [id]",
          "List build or test occurrences",
          Permission.ReadOnly,
          (c, { args, options }) => {
            const status = stringOption(options, "status") as TeamCityTestStatus | undefined;
            return c.listBuildTests(typeof args.id === "string" ? integerValue(args.id) : undefined, {
              ...optionalText(options, "test"),
              ...optionalText(options, "newFailure"),
              ...optionalText(options, "muted"),
              ...(status === undefined ? {} : { status }),
              ...pageValues(options),
              fields: fieldsFromOptions(options),
            });
          },
          [
            {
              flags: "--status <status>",
              description: "Select failure, success, error, warning, normal or unknown",
            },
            { flags: "--test <id>", description: "Select the history of a logical test" },
            { flags: "--new-failure <value>", description: "Select new or repeated failures" },
            { flags: "--muted <value>", description: "Select occurrences by historical mute state" },
            fieldsOption,
            ...pageOptions,
          ],
        )),
        withView(problemTable, leaf(
          "problems <id>",
          "List problem occurrences for a build",
          Permission.ReadOnly,
          (c, { args, options }) =>
            c.listBuildProblems(
              integerValue(args.id),
              { ...pageValues(options), fields: fieldsFromOptions(options) },
            ),
          [...pageOptions, fieldsOption],
        )),
        leaf(
          "changes <id>",
          "List source changes associated with a build",
          Permission.ReadOnly,
          (c, { args, options }) =>
            c.listBuildChanges(
              integerValue(args.id),
              { ...pageValues(options), ...optionalText(options, "changesFromDependencies"), fields: fieldsFromOptions(options) },
            ),
          [...pageOptions, fieldsOption, booleanOption("--changes-from-dependencies <boolean>", "Include changes from dependency builds")],
        ),
        withView(buildRecord, leaf(
          "cancel <id>",
          "Cancel a running build",
          Permission.Update,
          (c, { args, options }) => {
            const comment = stringOption(options, "comment");
            return c.cancelBuild(integerValue(args.id), {
              ...optionalText(options, "fields"),
              ...(comment === undefined ? {} : { comment }),
              ...(options.requeue === undefined ? {} : { requeue: options.requeue === "true" }),
            }, nativeInput(options));
          },
          [{ flags: "--comment <text>", description: "Explain the cancellation" }, booleanOption("--requeue <boolean>", "Queue the build again"), fieldsOption, jsonOption("--item <json>", "Supply a native body")],
        )),
      ], "Evidence"), {
        examples: [
          "builds list --job Demo_Tests --branch main --limit 20",
          "builds show --job Demo_Tests --branch main --latest",
          "builds wait 101 --timeout 10m",
          "builds diagnose 101",
          "builds artifacts list 101",
        ],
      }),
      command("queue", "Inspect and control the TeamCity build queue", helpLayout([
        ["Everyday", ["list", "show", "cancel"]],
      ], [
        ...operators.queue,
        withView(buildTable, leaf(
          "list",
          "List queued builds",
          Permission.ReadOnly,
          (c, { options }) => {
            const job = stringOption(options, "job");
            const project = stringOption(options, "project");
            return c.listQueue({
              ...(job === undefined ? {} : { job }),
              ...(project === undefined ? {} : { project }),
              ...pageValues(options),
              ...optionalText(options, "fields"),
            });
          },
          [
            { flags: "--job <id>", description: "Limit queued builds to one job" },
            { flags: "--project <id>", description: "Limit queued builds to one project" },
            ...pageOptions,
            fieldsOption,
          ],
        )),
        withView(buildRecord, leaf(
          "cancel <id>",
          "Cancel a queued build",
          Permission.Update,
          (c, { args, options }) => {
            const comment = stringOption(options, "comment");
            return c.cancelQueuedBuild(integerValue(args.id), {
              fields: fieldsFromOptions(options),
              ...(comment === undefined ? {} : { comment }),
              ...(options.requeue === undefined ? {} : { requeue: options.requeue === "true" }),
            }, nativeInput(options));
          },
          [{ flags: "--comment <text>", description: "Explain the cancellation" }, booleanOption("--requeue <boolean>", "Queue the build again"), fieldsOption, jsonOption("--item <json>", "Supply a native body")],
        )),
      ], "Control")),
      command("agents", "Inspect TeamCity build agents", helpLayout([
        ["Everyday", ["list", "show"]],
      ], [
        ...operators.agents,
        withView(agentTable, leaf(
          "list",
          "List all agents, including unauthorized agents",
          Permission.ReadOnly,
          (c, { options }) => {
            const connected = stringOption(options, "connected") as TeamCityTriState | undefined;
            const enabled = stringOption(options, "enabled") as TeamCityTriState | undefined;
            const authorized = stringOption(options, "authorized") as TeamCityTriState | undefined;
            return c.listAgents({
              ...(connected === undefined ? {} : { connected }),
              ...(enabled === undefined ? {} : { enabled }),
              ...(authorized === undefined ? {} : { authorized }),
              ...pageValues(options),
              fields: fieldsFromOptions(options),
            });
          },
          [
            {
              flags: "--connected <value>",
              description: "Select true, false or any",
            },
            {
              flags: "--enabled <value>",
              description: "Select true, false or any",
            },
            {
              flags: "--authorized <value>",
              description: "Select true, false or any",
            },
            fieldsOption,
            ...pageOptions,
          ],
        )),
        leaf(
          "show <id>",
          "Show one build agent",
          Permission.ReadOnly,
          (c, { args, options }) => c.getAgent(integerValue(args.id), fieldsFromOptions(options)),
          [fieldsOption],
        ),
      ], "Control")),
      command("vcs", "Inspect and configure version control", [
        command("roots", "Inspect VCS roots", [
          ...authoring.roots,
          ...files.roots,
          ...infrastructure.roots,
        ]),
        infrastructure.instances,
      ]),
      operators.pools,
      operators.changes,
      ...triage.roots,
      admin.users,
      admin.groups,
      ...infrastructure.rootsCommands,
      ...system.roots,
    ], "Administration"),
    ...(runtime === undefined ? {} : { runtime }),
  };
}
