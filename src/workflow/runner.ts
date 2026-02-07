import type { WorkflowContext, WorkflowState } from "./step.js";
import { runSteps, WorkflowStep } from "./step.js";
import type { WorkflowInterceptorRegistry } from "./interceptor.js";

export interface WorkflowRunner {
  name: string;
  run(
    workflowName: string,
    steps: WorkflowStep[],
    initialState: WorkflowState,
    context?: WorkflowContext,
    interceptorRegistry?: WorkflowInterceptorRegistry | null
  ): Promise<WorkflowState>;
}

export class LocalWorkflowRunner implements WorkflowRunner {
  name = "local";

  async run(
    workflowName: string,
    steps: WorkflowStep[],
    initialState: WorkflowState,
    context: WorkflowContext = null,
    interceptorRegistry?: WorkflowInterceptorRegistry | null
  ): Promise<WorkflowState> {
    return runSteps(workflowName, steps, initialState, context, interceptorRegistry);
  }
}

export type RunnerFactory = () => WorkflowRunner;
export type WorkflowRunnerSpec = WorkflowRunner | string | null | undefined;

const runnerFactories: Record<string, RunnerFactory> = {
  local: () => new LocalWorkflowRunner(),
  sync: () => new LocalWorkflowRunner()
};

export const registerWorkflowRunner = (name: string, factory: RunnerFactory): void => {
  const key = name.trim().toLowerCase();
  if (!key) {
    throw new Error("Workflow runner name must be non-empty");
  }
  runnerFactories[key] = factory;
};

export const resolveWorkflowRunner = (spec?: WorkflowRunnerSpec): WorkflowRunner => {
  if (spec && typeof spec !== "string") {
    return spec;
  }
  const runnerName = (spec ?? "local").trim().toLowerCase();
  const factory = runnerFactories[runnerName];
  if (!factory) {
    throw new Error(`Unknown workflow runner '${runnerName}'. Register it with registerWorkflowRunner before use.`);
  }
  const runner = factory();
  if (!runner || typeof runner.run !== "function") {
    throw new Error(`Factory for runner '${runnerName}' must return a WorkflowRunner`);
  }
  return runner;
};
