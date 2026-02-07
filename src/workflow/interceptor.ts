import type { WorkflowState } from "./step.js";

export interface WorkflowStepContext {
  workflow_name: string;
  step_id: string;
  step_role: string;
  step_context: Record<string, unknown>;
}

interface WorkflowInterceptor {
  interceptor_id: number;
  fn: (...args: unknown[]) => unknown;
  name?: string | null;
}

interface WorkflowInterceptorSnapshot {
  before: WorkflowInterceptor[];
  after: WorkflowInterceptor[];
  on_error: WorkflowInterceptor[];
}

export class WorkflowInterceptorHandle {
  private disposed = false;

  constructor(private readonly registry: WorkflowInterceptorRegistry, private readonly interceptorId: number) {}

  dispose(): boolean {
    if (this.disposed) return false;
    this.disposed = true;
    return this.registry.remove(this.interceptorId);
  }
}

export class WorkflowInterceptorRegistry {
  private before: WorkflowInterceptor[] = [];
  private after: WorkflowInterceptor[] = [];
  private onError: WorkflowInterceptor[] = [];
  private seq = 0;

  constructor(private readonly strictMode = false) {}

  get strict(): boolean {
    return this.strictMode;
  }

  registerBefore(fn: (...args: unknown[]) => unknown, name?: string | null): WorkflowInterceptorHandle {
    return this.register("before", fn, name);
  }

  registerAfter(fn: (...args: unknown[]) => unknown, name?: string | null): WorkflowInterceptorHandle {
    return this.register("after", fn, name);
  }

  registerOnError(fn: (...args: unknown[]) => unknown, name?: string | null): WorkflowInterceptorHandle {
    return this.register("on_error", fn, name);
  }

  private register(kind: "before" | "after" | "on_error", fn: (...args: unknown[]) => unknown, name?: string | null) {
    if (typeof fn !== "function") {
      throw new TypeError("Interceptor must be callable");
    }
    this.seq += 1;
    const interceptor: WorkflowInterceptor = { interceptor_id: this.seq, fn, name };
    if (kind === "before") {
      this.before.push(interceptor);
    } else if (kind === "after") {
      this.after.push(interceptor);
    } else {
      this.onError.push(interceptor);
    }
    return new WorkflowInterceptorHandle(this, interceptor.interceptor_id);
  }

  remove(interceptorId: number): boolean {
    let removed = false;
    const before = this.before.filter((i) => i.interceptor_id !== interceptorId);
    if (before.length !== this.before.length) {
      removed = true;
      this.before = before;
    }
    const after = this.after.filter((i) => i.interceptor_id !== interceptorId);
    if (after.length !== this.after.length) {
      removed = true;
      this.after = after;
    }
    const onError = this.onError.filter((i) => i.interceptor_id !== interceptorId);
    if (onError.length !== this.onError.length) {
      removed = true;
      this.onError = onError;
    }
    return removed;
  }

  snapshot(): WorkflowInterceptorSnapshot {
    return {
      before: [...this.before],
      after: [...this.after],
      on_error: [...this.onError]
    };
  }
}

export const runBeforeInterceptors = async (
  interceptors: WorkflowInterceptor[],
  stepContext: WorkflowStepContext,
  state: WorkflowState,
  { strict }: { strict: boolean }
): Promise<void> => {
  for (const interceptor of interceptors) {
    await safeInvokeInterceptor(interceptor, strict, stepContext, state);
  }
};

export const runAfterInterceptors = async (
  interceptors: WorkflowInterceptor[],
  stepContext: WorkflowStepContext,
  state: WorkflowState,
  { strict }: { strict: boolean }
): Promise<void> => {
  for (const interceptor of [...interceptors].reverse()) {
    await safeInvokeInterceptor(interceptor, strict, stepContext, state);
  }
};

export const runOnErrorInterceptors = async (
  interceptors: WorkflowInterceptor[],
  stepContext: WorkflowStepContext,
  state: WorkflowState,
  error: Error,
  { strict }: { strict: boolean }
): Promise<void> => {
  for (const interceptor of [...interceptors].reverse()) {
    await safeInvokeInterceptor(interceptor, strict, stepContext, state, error);
  }
};

const safeInvokeInterceptor = async (
  interceptor: WorkflowInterceptor,
  strict: boolean,
  ...args: unknown[]
): Promise<void> => {
  try {
    const result = interceptor.fn(...args);
    if (result instanceof Promise) {
      await result;
    }
  } catch (error) {
    if (strict) {
      throw error;
    }
    console.error("Workflow interceptor failed", interceptor.name ?? interceptor.interceptor_id, error);
  }
};
