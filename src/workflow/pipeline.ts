import { WorkflowStep } from "./step.js";

export interface PipelineRevision {
  name: string;
  revision: number;
  steps: WorkflowStep[];
  created_at: number;
  metadata: Record<string, unknown>;
}

export class PipelineManager {
  private pipelines: Map<string, PipelineRevision[]> = new Map();

  constructor(
    private readonly availableCapabilities: Set<string> = new Set(),
    private readonly llmProfiles: Set<string> = new Set(["default"])
  ) {}

  register(name: string, steps: Iterable<WorkflowStep>, initialStateKeys?: Set<string>): void {
    const list = [...steps];
    const meta: Record<string, unknown> = { initial_state_keys: new Set(initialStateKeys ?? new Set()) };
    this.validateSteps(list, meta.initial_state_keys as Set<string>);
    this.pipelines.set(name, [
      {
        name,
        revision: 1,
        steps: list,
        created_at: Date.now(),
        metadata: meta
      }
    ]);
  }

  build(name: string): WorkflowStep[] {
    const revision = this.currentRevision(name);
    return revision.steps.map((step) => step.copy());
  }

  configStep(name: string, stepId: string, configs: Record<string, unknown>): number {
    const mutator = (steps: WorkflowStep[]) => {
      const target = steps.find((step) => step.step_id === stepId);
      if (!target) {
        throw new Error(`Step '${stepId}' not found in pipeline '${name}'`);
      }
      target.config = { ...(target.config ?? {}), ...configs };
    };
    return this.mutate(name, mutator);
  }

  insertAfter(name: string, targetStepId: string, newStep: WorkflowStep): number {
    const mutator = (steps: WorkflowStep[]) => {
      const idx = steps.findIndex((step) => step.step_id === targetStepId);
      if (idx === -1) {
        throw new Error(`Step '${targetStepId}' not found in pipeline '${name}'`);
      }
      steps.splice(idx + 1, 0, newStep);
    };
    return this.mutate(name, mutator);
  }

  insertBefore(name: string, targetStepId: string, newStep: WorkflowStep): number {
    const mutator = (steps: WorkflowStep[]) => {
      const idx = steps.findIndex((step) => step.step_id === targetStepId);
      if (idx === -1) {
        throw new Error(`Step '${targetStepId}' not found in pipeline '${name}'`);
      }
      steps.splice(idx, 0, newStep);
    };
    return this.mutate(name, mutator);
  }

  replaceStep(name: string, targetStepId: string, newStep: WorkflowStep): number {
    const mutator = (steps: WorkflowStep[]) => {
      const idx = steps.findIndex((step) => step.step_id === targetStepId);
      if (idx === -1) {
        throw new Error(`Step '${targetStepId}' not found in pipeline '${name}'`);
      }
      steps[idx] = newStep;
    };
    return this.mutate(name, mutator);
  }

  removeStep(name: string, targetStepId: string): number {
    const mutator = (steps: WorkflowStep[]) => {
      const idx = steps.findIndex((step) => step.step_id === targetStepId);
      if (idx === -1) {
        throw new Error(`Step '${targetStepId}' not found in pipeline '${name}'`);
      }
      steps.splice(idx, 1);
    };
    return this.mutate(name, mutator);
  }

  private mutate(name: string, mutator: (steps: WorkflowStep[]) => void): number {
    const revision = this.currentRevision(name);
    const steps = revision.steps.map((step) => step.copy());
    const metadata = structuredClone(revision.metadata);
    mutator(steps);
    this.validateSteps(steps, metadata.initial_state_keys as Set<string> | undefined);
    const next: PipelineRevision = {
      name,
      revision: revision.revision + 1,
      steps,
      created_at: Date.now(),
      metadata
    };
    const revisions = this.pipelines.get(name) ?? [];
    revisions.push(next);
    this.pipelines.set(name, revisions);
    return next.revision;
  }

  private currentRevision(name: string): PipelineRevision {
    const revisions = this.pipelines.get(name);
    if (!revisions || revisions.length === 0) {
      throw new Error(`Pipeline '${name}' not registered`);
    }
    return revisions[revisions.length - 1];
  }

  private validateSteps(steps: WorkflowStep[], initialStateKeys?: Set<string> | null): void {
    const seen = new Set<string>();
    const availableKeys = new Set(initialStateKeys ?? []);

    for (const step of steps) {
      if (seen.has(step.step_id)) {
        throw new Error(`Duplicate step_id '${step.step_id}' found`);
      }
      seen.add(step.step_id);

      if (this.availableCapabilities.size) {
        const unknownCaps = [...step.capabilities].filter((cap) => !this.availableCapabilities.has(cap));
        if (unknownCaps.length) {
          throw new Error(
            `Step '${step.step_id}' requests unavailable capabilities: ${unknownCaps.sort().join(", ")}`
          );
        }
      }

      const profileName = step.config?.llm_profile as string | undefined;
      if (profileName && !this.llmProfiles.has(profileName)) {
        throw new Error(
          `Step '${step.step_id}' references unknown llm_profile '${profileName}'. Available profiles: ${[...this.llmProfiles].sort().join(", ")}`
        );
      }

      const missing = [...step.requires].filter((key) => !availableKeys.has(key));
      if (missing.length) {
        throw new Error(
          `Step '${step.step_id}' requires missing state keys: ${missing.sort().join(", ")}. Ensure previous steps produce them or initial_state_keys contains them.`
        );
      }

      for (const key of step.produces) {
        availableKeys.add(key);
      }
    }
  }

  revisionToken(): string {
    const parts: string[] = [];
    [...this.pipelines.entries()].sort(([a], [b]) => a.localeCompare(b)).forEach(([name, revisions]) => {
      const current = revisions[revisions.length - 1];
      parts.push(`${name}:v${current.revision}`);
    });
    return parts.join("|");
  }
}
