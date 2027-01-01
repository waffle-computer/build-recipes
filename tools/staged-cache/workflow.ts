import assert from "node:assert/strict";
import { YAML } from "bun";
import { asRecord } from "./primitives.ts";

export interface ExtractBuildFamilyRecipeOptions {
  readonly workflowText: string;
  readonly buildFamilyActionText?: string;
  readonly jobName?: string;
  readonly requiredAnchors: readonly string[];
  readonly label: string;
}

/**
 * Extracts workflow-level and `build-family` job + composite action configuration (including job
 * defaults, strategy, and action input defaults) affecting staged outputs in `build-recipes`.
 */
export function extractBuildFamilyProducerRecipe(options: ExtractBuildFamilyRecipeOptions) {
  const workflow = asRecord(YAML.parse(options.workflowText), "workflow");
  const jobs = asRecord(workflow.jobs, "workflow.jobs");
  const jobName = options.jobName ?? "build-family";
  const buildJob = jobs[jobName] ? asRecord(jobs[jobName], `workflow.jobs.${jobName}`) : undefined;
  const action = options.buildFamilyActionText
    ? asRecord(YAML.parse(options.buildFamilyActionText), "build-family action")
    : undefined;

  const extracted = {
    workflowEnv: workflow.env ?? null,
    workflowDefaults: workflow.defaults ?? null,
    buildJobRunsOn: buildJob?.["runs-on"] ?? null,
    buildJobDefaults: buildJob?.defaults ?? null,
    buildJobStrategy: buildJob?.strategy ?? null,
    buildJobEnv: buildJob?.env ?? null,
    buildJobSteps: buildJob?.steps ?? null,
    buildFamilyActionInputs: action?.inputs ?? null,
    buildFamilyActionRuns: action?.runs ?? null,
  };
  const serialized = JSON.stringify(extracted);
  for (const anchor of options.requiredAnchors) {
    assert.ok(
      serialized.includes(anchor),
      `${options.label} staged cache key recipe missed required producer anchor: ${anchor}`,
    );
  }
  return extracted;
}
