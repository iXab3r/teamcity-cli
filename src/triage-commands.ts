import { nativeInput, optionalText } from "./command-support.js";
import { fieldsOption, fieldsFromOptions } from "./projection.js";
import { stringList, withView } from "./presentation.js";
import {
  CliError,
  command,
  Permission,
  type CommandContext,
  type CommandDefinition,
  type OptionDefinition,
} from "@eyeauras/cli-factory";
import type { TeamCityClient } from "./client.js";
import { clientLeaf, option, text, repeatOption, jsonOption, booleanOption } from "./command-support.js";
import { booleanText } from "./advanced-authoring-models.js";

/** A batch that partly failed keeps every item's result and exits non-zero. */
async function partial<T>(
  result: Promise<T>
): Promise<T> {
  const value = await result;
  const counts = value as { count: number; errorCount: number } | null;
  if (counts && counts.errorCount > 0) {
    throw new CliError(
      `${counts.errorCount} of ${counts.count} builds failed; see items.`,
      {
      code: "batch.partial", result: value,
    });
  }
  return value;
}

async function statusPartial<T>(
  result: Promise<T>,
  fields?: string,
): Promise<T> {
  const value = await result;
  const errorCount = fields === undefined
    ? (value as { errorCount: number }).errorCount
    : (value as { errors?: { item?: unknown[] } } | null)?.errors?.item?.length ?? 0;
  if (errorCount > 0) {
    throw new CliError("The status changed with errors; see errorCount.", {
      code: "build.statusPartial", result: value,
    });
  }
  return value;
}

/** HTTP success can still contain failed labels. */
async function labelsPartial<T>(
  result: Promise<T>
): Promise<T> {
  const labels = await result;
  if (
    (Array.isArray(labels) ? labels : ((labels as { vcsLabel?: { status?: unknown }[] } | null)?.vcsLabel ?? [])).some(
      (label) => label.status === "FAILED",
    )) {
    throw new CliError("Some VCS labels failed; see their status.", {
      code: "labels.partial", result: labels,
    });
  }
  return labels;
}

export function createTriageCommands(
  clientFor: (context: CommandContext) => Promise<TeamCityClient>,
  pageOptions: readonly OptionDefinition[],
  muteCommands: readonly CommandDefinition[],
  downloadLog: CommandDefinition,
) {
  const leaf = clientLeaf(clientFor);
  const num = (values: Record<string, unknown>, key: string) => Number(text(values, key));
  const page = (options: Record<string, unknown>) => ({
    limit: Number(options.limit),
    start: Number(options.start),
  });
  const ids = (options: Record<string, unknown>) => ((options.build ?? []) as string[]).map(Number);
  const partialFields = (field: string): OptionDefinition =>
  ({
    ...fieldsOption, description: `Include ${field} for partial-failure detection`,
  });
  const batchIds = repeatOption("--build <id>", "Repeat build IDs", true);
  const comment = option("--comment <text>", "Attach a comment");
  const message = option("--text <text>", "Supply build log text");
  const item = jsonOption("--item <json>", "Supply an input object");
  const items = jsonOption("--item <json>", "Supply an item; repeat for more", true);
  const target = jsonOption("--target <json>", "Select a job, test or problem target");
  const builds = [
    command("batch", "Operate on selected builds", [
      leaf(
        "status",
        "Read aggregate status",
        Permission.ReadOnly,
        (c, { options }) => c.getBuildBatchStatus(ids(options), fieldsFromOptions(options)),
        [batchIds, fieldsOption],
      ),
      leaf(
        "show",
        "Read selected builds",
        Permission.ReadOnly,
        (c, { options }) => c.getBuildBatch(ids(options), fieldsFromOptions(options)),
        [batchIds, fieldsOption],
      ),
      leaf(
        "cancel",
        "Cancel selected builds",
        Permission.Update,
        (c, { options }) =>
          partial(c.cancelBuildBatch(ids(options), options.comment as string | undefined, fieldsFromOptions(options), options.requeue === undefined ? undefined : options.requeue === "true", nativeInput(options))),
        [batchIds, comment, booleanOption("--requeue <boolean>", "Queue canceled builds again"), partialFields("errorCount"), jsonOption("--item <json>", "Supply a native body")],
      ),
      leaf(
        "delete",
        "Delete selected builds and history",
        Permission.Update,
        (c, { options }) => partial(c.deleteBuildBatch(ids(options), fieldsFromOptions(options))),
        [batchIds, partialFields("errorCount")],
      ),
      command("comment", "Change selected build comments", [
        leaf(
          "set",
          "Set comments",
          Permission.Update,
          (c, { options }) =>
            partial(c.setBuildBatchComment(ids(options), options.text as string | undefined,
              fieldsFromOptions(options),
            )),
          [batchIds, message, partialFields("errorCount")],
        ),
        leaf(
          "clear",
          "Remove comments",
          Permission.Update,
          (c, { options }) => partial(c.clearBuildBatchComment(ids(options), fieldsFromOptions(options))),
          [batchIds, partialFields("errorCount")],
        ),
      ]),
      leaf(
        "pin",
        "Pin/unpin selected builds",
        Permission.Update,
        (c, { options }) =>
          partial(
            c.pinBuildBatch(
              ids(options),
              options.status === undefined ? undefined : booleanText(text(options, "status")) === "true",
              fieldsFromOptions(options),
              nativeInput(options),

            )
          ),
        [batchIds, partialFields("errorCount"), booleanOption("--status <boolean>", "Set true or false"), jsonOption("--item <json>", "Supply a native body")],
      ),
      command(
        "tags",
        "Change selected build tags",
        (["add", "remove"] as const).map((action) =>
          leaf(
            action,
            "Change public tags",
            Permission.Update,
            (c, { options }) =>
              partial(
                c.tagBuildBatch(
                  ids(options),
                  (options.tag ?? []) as string[],
                  action === "remove",
                  fieldsFromOptions(options),
                  nativeInput(options),

                )
              ),
            [batchIds, partialFields("errorCount"), repeatOption("--tag <name>", "Repeat public tags"), jsonOption("--item <json>", "Supply a native body")],
          ),
        ),
      ),
    ]),
    leaf(
      "artifact-changes <id>",
      "Inspect changed artifact dependency builds",
      Permission.ReadOnly,
      (c, { args, options }) => c.getArtifactDependencyChanges(num(args, "id"), fieldsFromOptions(options)),
      [fieldsOption],
    ),
    leaf(
      "reset-finish-cache <id>",
      "Reset the final-parameter cache",
      Permission.Update,
      (c, { args, options }) => c.resetBuildFinishCache(num(args, "id"), fieldsFromOptions(options)), [fieldsOption]
    ),
    leaf(
      "finish <id>",
      "Request build completion",
      Permission.Update,
      (c, { args, options }) => c.finishBuild(num(args, "id"), undefined, fieldsFromOptions(options)), [fieldsOption]
    ),
    leaf(
      "finish-at <id> <timestamp>",
      "Set finish time on a running build",
      Permission.Update,
      (c, { args, options }) => c.finishBuild(num(args, "id"), args.timestamp, fieldsFromOptions(options)), [fieldsOption]
    ),
    command("log", "Read or append build logs", [
      downloadLog,
      leaf(
        "append <id>",
        "Append build log text",
        Permission.Update,
        (c, { args, options }) =>
          c.appendBuildLog(num(args, "id"), options.text as string | undefined, fieldsFromOptions(options)),
        [fieldsOption, message],
      ),
    ]),
    command("problem-occurrences", "Inspect or report build problems", [
      leaf(
        "list <id>",
        "List problem occurrences",
        Permission.ReadOnly,
        (c, { args, options }) =>
          c.listBuildOccurrences(num(args, "id"), "problem", fieldsFromOptions(options)),
        [fieldsOption],
      ),
      leaf(
        "add <id>",
        "Report a build problem",
        Permission.Update,
        (c, { args, options }) =>
          c.addBuildProblem(num(args, "id"), options.text as string | undefined, fieldsFromOptions(options)),
        [fieldsOption, message],
      ),
    ]),
    leaf(
      "related-issues <id>",
      "Read related issue IDs",
      Permission.ReadOnly,
      (c, { args, options }) => c.getBuildRelatedIssues(num(args, "id"), fieldsFromOptions(options)),
      [fieldsOption],
    ),
    leaf(
      "start-agentless <id>",
      "Start an agentless build",
      Permission.Update,
      (c, { args, options }) =>
        c.startAgentlessBuild(num(args, "id"), options.requestor as string | undefined,
          fieldsFromOptions(options),
        ),
      [fieldsOption, option("--requestor <text>", "Set the requestor label")],
    ),
    leaf(
      "set-status <id> <status>",
      "Set the build status",
      Permission.Update,
      (c, { args, options }) =>
        statusPartial(
          c.setBuildStatus(
            num(args, "id"),
            args.status,
            options.comment as string | undefined,
            fieldsFromOptions(options),
            nativeInput(options),
          ),
          fieldsFromOptions(options)
        ),
      [partialFields("errors(item)"), comment, jsonOption("--item <json>", "Supply a native body")],
    ),
    leaf(
      "test-occurrences <id>",
      "List test occurrences",
      Permission.ReadOnly,
      (c, { args, options }) => c.listBuildOccurrences(num(args, "id"), "test", fieldsFromOptions(options)),
      [fieldsOption],
    ),
    command("vcs-labels", "Inspect and create VCS labels", [
      leaf(
        "list <id>",
        "Read labels with individual statuses",
        Permission.ReadOnly,
        (c, { args, options }) => c.getBuildVcsLabels(num(args, "id"), fieldsFromOptions(options)),
        [fieldsOption],
      ),
      leaf(
        "add <id>",
        "Create a VCS label",
        Permission.Update,
        (c, { args, options }) =>
          labelsPartial(c.addBuildVcsLabel(
            num(args, "id"),
            options.label as string | undefined,
            options.rootInstance as string | undefined,
            fieldsFromOptions(options),
          )),
        [
          partialFields("vcsLabel(status)"),
          option("--label <text>", "Set the label"),
          option("--root-instance <id>", "Select a VCS root instance"),
        ],
      ),
    ]),
    ...(["output-parameters", "resulting-properties"] as const).map((kind) =>
      command(kind, "Inspect runtime parameters", [
        leaf(
          "list <id>",
          "List parameter values",
          Permission.ReadOnly,
          (c, { args, options }) => c.listBuildRuntimeParameters(num(args, "id"), kind, fieldsFromOptions(options)),
          [fieldsOption],
        ),

        leaf(
          "exists <id> <name>",
          "Check parameter existence",
          Permission.ReadOnly,
          (c, { args, options }) => c.checkBuildRuntimeParameter(num(args, "id"), kind, args.name, fieldsFromOptions(options)), [fieldsOption]
        ),
      ]),
    ),
  ];
  const changes = [
    leaf(
      "duplicates <id>",
      "Read duplicate change metadata",
      Permission.ReadOnly,
      (c, { args, options }) =>
        c.getChangeDuplicates(num(args, "id"), fieldsFromOptions(options)),
      [fieldsOption],

    ),
    leaf(
      "first-builds <id>",
      "Read first containing builds",
      Permission.ReadOnly,
      (c, { args, options }) =>
        c.getChangeFirstBuilds(num(args, "id"), fieldsFromOptions(options)),
      [fieldsOption],

    ),
    leaf("issues <id>", "Read issue IDs", Permission.ReadOnly, (c, { args, options }) =>
      c.getChangeIssues(num(args, "id"), fieldsFromOptions(options)), [fieldsOption]
    ),
    leaf(
      "parent-revisions <id>",
      "Read parent revision strings",
      Permission.ReadOnly,
      (c, { args, options }) => c.getChangeParentRevisions(num(args, "id"), fieldsFromOptions(options)), [fieldsOption]
    ),
    leaf(
      "root-instance <id>",
      "Read root instance identity",
      Permission.ReadOnly,
      (c, { args, options }) => c.getChangeRootInstance(num(args, "id"), fieldsFromOptions(options)),
      [fieldsOption],
    ),
    leaf(
      "field <id> <field>",
      "Read id/version/date/personal/comment",
      Permission.ReadOnly,
      (c, { args, options }) => c.getChangeField(num(args, "id"), args.field, fieldsFromOptions(options)), [fieldsOption]
    ),
    withView(
      stringList,
      leaf(
        "attributes <id>",
        "Read attribute names only",
        Permission.ReadOnly,
        (c, { args, options }) =>
          c.listChangeAttributeNames(num(args, "id"), fieldsFromOptions(options)),
        [fieldsOption],

    )),
  ];
  const investigations = command("investigations", "Assign job, test or problem investigations", [
    leaf(
      "list",
      "List results",
      Permission.ReadOnly,
      (c, { options }) => c.listInvestigations({ ...page(options), fields: fieldsFromOptions(options) }),
      [...pageOptions, fieldsOption],
    ),
    leaf(
      "create",
      "Create an investigation",
      Permission.Update,
      (c, { options }) => c.createInvestigation(options.item ?? {}, false, fieldsFromOptions(options)),
      [item, fieldsOption],
    ),
    leaf(
      "create-many",
      "Create selected items",
      Permission.Update,
      (c, { options }) => c.createInvestigations((options.item ?? []) as unknown[], fieldsFromOptions(options)),
      [items, fieldsOption],
    ),
    leaf(
      "show",
      "Read one investigation target",
      Permission.ReadOnly,
      (c, { options }) => c.getInvestigation(options.target, fieldsFromOptions(options)),
      [target, fieldsOption],
    ),
    leaf(
      "replace",
      "Replace an investigation",
      Permission.Update,
      (c, { options }) => c.createInvestigation(options.item ?? {}, true, fieldsFromOptions(options)),
      [item, fieldsOption],
    ),
    leaf(
      "delete",
      "Delete an investigation",
      Permission.Update,
      (c, { options }) => c.deleteInvestigation(options.target, fieldsFromOptions(options)),
      [target, fieldsOption],
    ),
  ]);
  const mutes = command("mutes", "Mute tests or problems within a scope", [
    ...muteCommands,
    leaf(
      "list",
      "List results",
      Permission.ReadOnly,
      (c, { options }) => c.listMutes({ ...page(options), fields: fieldsFromOptions(options) }),
      [...pageOptions, fieldsOption],
    ),
    leaf(
      "create",
      "Create a mute",
      Permission.Update,
      (c, { options }) => c.createMute(options.item ?? {}, fieldsFromOptions(options)),
      [item, fieldsOption],
    ),
    leaf(
      "create-many",
      "Create selected items",
      Permission.Update,
      (c, { options }) => c.createMutes((options.item ?? []) as unknown[], fieldsFromOptions(options)),
      [items, fieldsOption],
    ),
    leaf(
      "show <id>",
      "Read one mute",
      Permission.ReadOnly,
      (c, { args, options }) =>
        c.getMute(num(args, "id"), fieldsFromOptions(options)),
      [fieldsOption],

    ),
    leaf(
      "delete <id>",
      "Unmute with an optional comment",
      Permission.Update,
      (c, { args, options }) =>
        c.deleteMute(
          num(args, "id"),
          typeof options.comment === "string" ? options.comment : undefined, fieldsFromOptions(options)
        ),
      [{ ...comment, required: false }, fieldsOption],
    ),
  ]);
  const entities = (["test", "problem"] as const).map((kind) =>
    command(kind + "s", "Inspect identities and build occurrences", [
      leaf(
        "list",
        "List results",
        Permission.ReadOnly,
        (c, { options }) =>
          c.listTriageEntities(kind, { ...page(options), ...optionalText(options, "project"), ...optionalText(options, "build"),
            ...optionalText(options, "currentlyFailing"), fields: fieldsFromOptions(options) }),
        [...pageOptions, fieldsOption, option("--project <id>", "Select an affected project"),
          booleanOption("--currently-failing <boolean>", "Select by current failure state"),
          ...(kind === "test" ? [option("--build <id>", "Select tests in a build")] : [])],
      ),
      leaf(
        "show <id>",
        "Read one identity",
        Permission.ReadOnly,
        (c, { args, options }) => c.getTriageEntity(kind, args.id, fieldsFromOptions(options)),
        [fieldsOption],
      ),
      leaf(
        "occurrence <id>",
        "Read one build + test/problem occurrence",
        Permission.ReadOnly,
        (c, { args, options }) =>
          c.getTriageOccurrence(kind, args.id, options.build === undefined ? undefined : num(options, "build"), fieldsFromOptions(options)),
        [fieldsOption, option("--build <id>", "Select a build for a logical ID", kind === "problem")],
      ),
    ]),
  );
  return { builds, changes, roots: [investigations, mutes, ...entities] };
}
