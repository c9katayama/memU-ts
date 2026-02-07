import type { WorkflowInterceptorRegistry, WorkflowStepContext } from "./interceptor.js";

export type WorkflowState = Record<string, unknown>;
export type WorkflowContext = Record<string, unknown> | null;
export type WorkflowHandler = (
  state: WorkflowState,
  context: WorkflowContext
) => WorkflowState | Promise<WorkflowState>;

export class WorkflowStep {
  step_id: string;
  role: string;
  handler: WorkflowHandler;
  description: string;
  requires: Set<string>;
  produces: Set<string>;
  capabilities: Set<string>;
  config: Record<string, unknown>;

  constructor(params: {
    step_id: string;
    role: string;
    handler: WorkflowHandler;
    description?: string;
    requires?: Iterable<string>;
    produces?: Iterable<string>;
    capabilities?: Iterable<string>;
    config?: Record<string, unknown>;
  }) {
    this.step_id = params.step_id;
    this.role = params.role;
    this.handler = params.handler;
    this.description = params.description ?? "";
    this.requires = new Set(params.requires ?? []);
    this.produces = new Set(params.produces ?? []);
    this.capabilities = new Set(params.capabilities ?? []);
    this.config = { ...(params.config ?? {}) };
  }

  copy(): WorkflowStep {
    return new WorkflowStep({
      step_id: this.step_id,
      role: this.role,
      handler: this.handler,
      description: this.description,
      requires: new Set(this.requires),
      produces: new Set(this.produces),
      capabilities: new Set(this.capabilities),
      config: { ...this.config }
    });
  }

  async run(state: WorkflowState, context: WorkflowContext): Promise<WorkflowState> {
    const result = this.handler(state, context);
    const resolved = result instanceof Promise ? await result : result;
    if (!resolved || typeof resolved !== "object") {
      throw new TypeError(`Workflow step '${this.step_id}' must return a mapping`);
    }
    return { ...(resolved as WorkflowState) };
  }
}

export const runSteps = async (
  name: string,
  steps: WorkflowStep[],
  initialState: WorkflowState,
  context: WorkflowContext = null,
  interceptorRegistry?: WorkflowInterceptorRegistry | null
): Promise<WorkflowState> => {
  const { runAfterInterceptors, runBeforeInterceptors, runOnErrorInterceptors } = await import(
    "./interceptor.js"
  );
  const snapshot = interceptorRegistry ? interceptorRegistry.snapshot() : null;
  const strict = interceptorRegistry ? interceptorRegistry.strict : false;

  let state: WorkflowState = { ...initialState };
  for (const step of steps) {
    const missing = [...step.requires].filter((key) => !(key in state));
    if (missing.length) {
      throw new Error(
        `Workflow '${name}' missing required keys for step '${step.step_id}': ${missing.sort().join(", ")}`
      );
    }
    const stepContext: Record<string, unknown> = context ? { ...context } : {};
    stepContext.step_id = step.step_id;
    if (Object.keys(step.config).length) {
      stepContext.step_config = step.config;
    }

    const interceptorCtx: WorkflowStepContext = {
      workflow_name: name,
      step_id: step.step_id,
      step_role: step.role,
      step_context: stepContext
    };

    if (snapshot?.before?.length) {
      await runBeforeInterceptors(snapshot.before, interceptorCtx, state, { strict });
    }

    try {
      state = await step.run(state, stepContext);
    } catch (error) {
      if (snapshot?.on_error?.length) {
        await runOnErrorInterceptors(snapshot.on_error, interceptorCtx, state, error as Error, { strict });
      }
      throw error;
    }

    if (snapshot?.after?.length) {
      await runAfterInterceptors(snapshot.after, interceptorCtx, state, { strict });
    }
  }
  return state;
};
