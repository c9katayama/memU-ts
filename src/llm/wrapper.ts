import { createHash, randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import type { LLMClient } from "./client.js";

export interface LLMCallContext {
  profile: string;
  request_id: string;
  trace_id?: string | null;
  operation?: string | null;
  step_id?: string | null;
  provider?: string | null;
  model?: string | null;
  tags?: Record<string, unknown> | null;
}

export interface LLMRequestView {
  kind: string;
  input_items?: number | null;
  input_chars?: number | null;
  content?: string | string[] | null;
  content_hash?: string | null;
  metadata: Record<string, unknown>;
}

export interface LLMResponseView {
  output_items?: number | null;
  output_chars?: number | null;
  content?: string | null;
  content_hash?: string | null;
  metadata: Record<string, unknown>;
}

export interface LLMUsage {
  input_tokens?: number | null;
  output_tokens?: number | null;
  total_tokens?: number | null;
  cached_input_tokens?: number | null;
  reasoning_tokens?: number | null;
  latency_ms?: number | null;
  finish_reason?: string | null;
  status?: string | null;
  tokens_breakdown?: Record<string, unknown> | null;
}

export class LLMCallFilter {
  operations?: Set<string> | null;
  step_ids?: Set<string> | null;
  providers?: Set<string> | null;
  models?: Set<string> | null;
  statuses?: Set<string> | null;

  constructor(params: {
    operations?: Iterable<string> | null;
    step_ids?: Iterable<string> | null;
    providers?: Iterable<string> | null;
    models?: Iterable<string> | null;
    statuses?: Iterable<string> | null;
  }) {
    this.operations = normalizeSet(params.operations);
    this.step_ids = normalizeSet(params.step_ids);
    this.providers = normalizeSet(params.providers);
    this.models = normalizeSet(params.models);
    this.statuses = normalizeSet(params.statuses);
  }

  matches(ctx: LLMCallContext, status?: string | null): boolean {
    if (this.operations && !this.operations.has((ctx.operation ?? "").toLowerCase())) {
      return false;
    }
    if (this.step_ids && !this.step_ids.has(ctx.step_id ?? "")) {
      return false;
    }
    if (this.providers && !this.providers.has((ctx.provider ?? "").toLowerCase())) {
      return false;
    }
    if (this.models && !this.models.has((ctx.model ?? "").toLowerCase())) {
      return false;
    }
    if (this.statuses) {
      return status ? this.statuses.has(status.toLowerCase()) : false;
    }
    return true;
  }
}

export interface LLMCallMetadata {
  profile?: string | null;
  operation?: string | null;
  step_id?: string | null;
  trace_id?: string | null;
  tags?: Record<string, unknown> | null;
}

interface LLMInterceptor {
  interceptor_id: number;
  fn: (...args: unknown[]) => unknown;
  name?: string | null;
  priority: number;
  order: number;
  filter?: LLMCallFilter | ((ctx: LLMCallContext, status?: string | null) => boolean) | null;
}

interface LLMInterceptorSnapshot {
  before: LLMInterceptor[];
  after: LLMInterceptor[];
  on_error: LLMInterceptor[];
}

export class LLMInterceptorHandle {
  private disposed = false;

  constructor(private readonly registry: LLMInterceptorRegistry, private readonly interceptorId: number) {}

  dispose(): boolean {
    if (this.disposed) return false;
    this.disposed = true;
    return this.registry.remove(this.interceptorId);
  }
}

export class LLMInterceptorRegistry {
  private before: LLMInterceptor[] = [];
  private after: LLMInterceptor[] = [];
  private onError: LLMInterceptor[] = [];
  private seq = 0;

  constructor(private readonly strictMode = false) {}

  get strict(): boolean {
    return this.strictMode;
  }

  registerBefore(
    fn: (...args: unknown[]) => unknown,
    options?: {
      name?: string;
      priority?: number;
      where?: LLMCallFilter | ((ctx: LLMCallContext, status?: string | null) => boolean) | Record<string, unknown>;
    }
  ): LLMInterceptorHandle {
    return this.register("before", fn, options);
  }

  registerAfter(
    fn: (...args: unknown[]) => unknown,
    options?: {
      name?: string;
      priority?: number;
      where?: LLMCallFilter | ((ctx: LLMCallContext, status?: string | null) => boolean) | Record<string, unknown>;
    }
  ): LLMInterceptorHandle {
    return this.register("after", fn, options);
  }

  registerOnError(
    fn: (...args: unknown[]) => unknown,
    options?: {
      name?: string;
      priority?: number;
      where?: LLMCallFilter | ((ctx: LLMCallContext, status?: string | null) => boolean) | Record<string, unknown>;
    }
  ): LLMInterceptorHandle {
    return this.register("on_error", fn, options);
  }

  private register(
    kind: "before" | "after" | "on_error",
    fn: (...args: unknown[]) => unknown,
    options?: {
      name?: string;
      priority?: number;
      where?: LLMCallFilter | ((ctx: LLMCallContext, status?: string | null) => boolean) | Record<string, unknown>;
    }
  ): LLMInterceptorHandle {
    if (typeof fn !== "function") {
      throw new TypeError("Interceptor must be callable");
    }
    const where = coerceFilter(options?.where);
    this.seq += 1;
    const interceptor: LLMInterceptor = {
      interceptor_id: this.seq,
      fn,
      name: options?.name,
      priority: options?.priority ?? 0,
      order: this.seq,
      filter: where ?? null
    };
    if (kind === "before") {
      this.before = sortInterceptors([...this.before, interceptor]);
    } else if (kind === "after") {
      this.after = sortInterceptors([...this.after, interceptor]);
    } else {
      this.onError = sortInterceptors([...this.onError, interceptor]);
    }
    return new LLMInterceptorHandle(this, interceptor.interceptor_id);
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

  snapshot(): LLMInterceptorSnapshot {
    return {
      before: [...this.before],
      after: [...this.after],
      on_error: [...this.onError]
    };
  }
}

export class LLMClientWrapper implements LLMClient {
  private readonly provider?: string | null;
  private readonly chatModel?: string | null;
  private readonly embedModel?: string | null;

  constructor(
    private readonly client: LLMClient,
    private readonly registry: LLMInterceptorRegistry,
    private readonly metadata: LLMCallMetadata | null = null,
    provider?: string | null,
    chatModel?: string | null,
    embedModel?: string | null
  ) {
    this.provider = provider ?? null;
    this.chatModel = chatModel ?? (client as any).chat_model ?? null;
    this.embedModel = embedModel ?? (client as any).embed_model ?? null;
  }

  async summarize(text: string, options?: { max_tokens?: number | null; system_prompt?: string | null }): Promise<any> {
    const requestView = buildTextRequestView("summarize", text, {
      system_prompt_chars: options?.system_prompt?.length ?? 0,
      max_tokens: options?.max_tokens ?? null
    });

    const call = async () => this.client.summarize(text, options);
    return this.invoke({
      kind: "summarize",
      callFn: call,
      requestView,
      model: this.chatModel,
      responseBuilder: buildTextResponseView
    });
  }

  async vision(
    prompt: string,
    image_path: string,
    options?: { max_tokens?: number | null; system_prompt?: string | null }
  ): Promise<any> {
    const requestView = buildTextRequestView("vision", prompt, {
      image_path,
      image_bytes: safeFileSize(image_path),
      system_prompt_chars: options?.system_prompt?.length ?? 0,
      max_tokens: options?.max_tokens ?? null
    });
    const call = async () => this.client.vision(prompt, image_path, options);
    return this.invoke({
      kind: "vision",
      callFn: call,
      requestView,
      model: this.chatModel,
      responseBuilder: buildTextResponseView
    });
  }

  async embed(inputs: string[]): Promise<any> {
    const requestView = buildEmbeddingRequestView(inputs);
    const call = async () => this.client.embed(inputs);
    return this.invoke({
      kind: "embed",
      callFn: call,
      requestView,
      model: this.embedModel,
      responseBuilder: buildEmbeddingResponseView
    });
  }

  async transcribe(
    audio_path: string,
    options?: { prompt?: string | null; language?: string | null; response_format?: string }
  ): Promise<any> {
    const requestView = buildTextRequestView("transcribe", options?.prompt ?? "", {
      audio_path,
      audio_bytes: safeFileSize(audio_path),
      prompt_chars: options?.prompt?.length ?? 0,
      language: options?.language ?? null,
      response_format: options?.response_format ?? "text"
    });
    const call = async () => this.client.transcribe(audio_path, options);
    return this.invoke({
      kind: "transcribe",
      callFn: call,
      requestView,
      model: null,
      responseBuilder: buildTextResponseView
    });
  }

  private async invoke(params: {
    kind: string;
    callFn: () => Promise<any> | any;
    requestView: LLMRequestView;
    model: string | null | undefined;
    responseBuilder: (response: any) => LLMResponseView;
  }): Promise<any> {
    const callCtx = this.buildCallContext(params.model ?? null);
    const snapshot = this.registry.snapshot();
    await this.runBefore(snapshot.before, callCtx, params.requestView);
    const start = performance.now();
    try {
      let result = params.callFn();
      if (result instanceof Promise) {
        result = await result;
      }
      const latency = performance.now() - start;
      let pureResult = result;
      let rawResponse: any = null;
      if (Array.isArray(result) && result.length === 2) {
        [pureResult, rawResponse] = result;
      }
      const responseView = params.responseBuilder(pureResult);
      const extracted = extractUsageFromRawResponse(params.kind, rawResponse);
      const usage: LLMUsage = {
        input_tokens: extracted.input_tokens ?? null,
        output_tokens: extracted.output_tokens ?? null,
        total_tokens: extracted.total_tokens ?? null,
        cached_input_tokens: extracted.cached_input_tokens ?? null,
        reasoning_tokens: extracted.reasoning_tokens ?? null,
        latency_ms: latency,
        finish_reason: extracted.finish_reason ?? null,
        status: "success",
        tokens_breakdown: extracted.tokens_breakdown ?? null
      };
      await this.runAfter(snapshot.after, callCtx, params.requestView, responseView, usage);
      return pureResult;
    } catch (error) {
      const latency = performance.now() - start;
      const usage: LLMUsage = { latency_ms: latency, status: "error" };
      await this.runOnError(snapshot.on_error, callCtx, params.requestView, error as Error, usage);
      throw error;
    }
  }

  private buildCallContext(model: string | null): LLMCallContext {
    return {
      profile: this.metadata?.profile ?? "",
      request_id: randomUUID(),
      trace_id: this.metadata?.trace_id ?? null,
      operation: this.metadata?.operation ?? null,
      step_id: this.metadata?.step_id ?? null,
      provider: this.provider ?? null,
      model: model ?? null,
      tags: this.metadata?.tags ?? null
    };
  }

  private async runBefore(interceptors: LLMInterceptor[], ctx: LLMCallContext, requestView: LLMRequestView) {
    for (const interceptor of interceptors) {
      if (!shouldRunInterceptor(interceptor, ctx, null)) continue;
      await safeInvokeInterceptor(interceptor, this.registry.strict, ctx, requestView);
    }
  }

  private async runAfter(
    interceptors: LLMInterceptor[],
    ctx: LLMCallContext,
    requestView: LLMRequestView,
    responseView: LLMResponseView,
    usage: LLMUsage
  ) {
    for (const interceptor of [...interceptors].reverse()) {
      if (!shouldRunInterceptor(interceptor, ctx, "success")) continue;
      await safeInvokeInterceptor(interceptor, this.registry.strict, ctx, requestView, responseView, usage);
    }
  }

  private async runOnError(
    interceptors: LLMInterceptor[],
    ctx: LLMCallContext,
    requestView: LLMRequestView,
    error: Error,
    usage: LLMUsage
  ) {
    for (const interceptor of [...interceptors].reverse()) {
      if (!shouldRunInterceptor(interceptor, ctx, "error")) continue;
      await safeInvokeInterceptor(interceptor, this.registry.strict, ctx, requestView, error, usage);
    }
  }
}

const normalizeSet = (values?: Iterable<string> | null): Set<string> | null => {
  if (!values) return null;
  const set = new Set<string>();
  for (const value of values) {
    set.add(String(value).toLowerCase());
  }
  return set;
};

const sortInterceptors = (items: LLMInterceptor[]): LLMInterceptor[] => {
  return items.sort((a, b) => (a.priority - b.priority) || (a.order - b.order));
};

const hashText = (value?: string | null): string | null => {
  if (!value) return null;
  return createHash("sha256").update(value, "utf-8").digest("hex");
};

const hashTexts = (values: string[]): string | null => {
  if (!values.length) return null;
  const hash = createHash("sha256");
  for (const value of values) {
    hash.update(value, "utf-8");
    hash.update("\0");
  }
  return hash.digest("hex");
};

const safeFileSize = (path: string): number | null => {
  try {
    return statSync(path).size;
  } catch {
    return null;
  }
};

const buildTextRequestView = (kind: string, text: string, metadata?: Record<string, unknown>): LLMRequestView => ({
  kind,
  input_items: 1,
  input_chars: text.length,
  content: text,
  content_hash: hashText(text),
  metadata: metadata ?? {}
});

const buildTextResponseView = (response: string): LLMResponseView => ({
  output_items: 1,
  output_chars: response.length,
  content: response,
  content_hash: hashText(response),
  metadata: {}
});

const buildEmbeddingRequestView = (inputs: string[]): LLMRequestView => {
  const totalChars = inputs.reduce((acc, text) => acc + text.length, 0);
  return {
    kind: "embed",
    input_items: inputs.length,
    input_chars: totalChars,
    content: [...inputs],
    content_hash: hashTexts(inputs),
    metadata: {}
  };
};

const buildEmbeddingResponseView = (response: number[][]): LLMResponseView => ({
  output_items: response.length,
  output_chars: null,
  content_hash: null,
  metadata: { vector_dim: response.length ? response[0].length : 0 }
});

const getAttrOrKey = (obj: any, key: string): any => {
  if (!obj) return null;
  if (Object.prototype.hasOwnProperty.call(obj, key)) {
    return obj[key];
  }
  if (typeof obj === "object" && key in obj) {
    return (obj as any)[key];
  }
  return null;
};

const extractFinishReason = (raw: any): string | null => {
  const choices = getAttrOrKey(raw, "choices");
  if (Array.isArray(choices) && choices.length > 0) {
    const result = getAttrOrKey(choices[0], "finish_reason");
    return result != null ? String(result) : null;
  }
  return null;
};

const getUsageObject = (raw: any): any => {
  if (!raw) return null;
  if (raw.usage != null) return raw.usage;
  if (typeof raw === "object" && "usage" in raw) return (raw as any).usage;
  return null;
};

const extractTokenDetails = (usageObj: any, usageData: Record<string, any>) => {
  const completionDetails = getAttrOrKey(usageObj, "completion_tokens_details");
  if (completionDetails) {
    usageData.tokens_breakdown = { ...completionDetails };
    const reasoningTokens = getAttrOrKey(completionDetails, "reasoning_tokens");
    if (reasoningTokens != null) {
      usageData.reasoning_tokens = reasoningTokens;
    }
  }
  const promptDetails = getAttrOrKey(usageObj, "prompt_tokens_details");
  if (promptDetails) {
    const cached = getAttrOrKey(promptDetails, "cached_tokens");
    if (cached != null) {
      usageData.cached_input_tokens = cached;
    }
  }
};

const extractUsageFromRawResponse = (kind: string, raw: any): Record<string, any> => {
  const usageData: Record<string, any> = {};
  if (!raw) return usageData;
  try {
    const finishReason = extractFinishReason(raw);
    if (finishReason != null) {
      usageData.finish_reason = finishReason;
    }
    const usageObj = getUsageObject(raw);
    if (!usageObj) return usageData;
    const promptTokens = getAttrOrKey(usageObj, "prompt_tokens");
    if (promptTokens != null) usageData.input_tokens = promptTokens;
    const completionTokens = getAttrOrKey(usageObj, "completion_tokens");
    if (completionTokens != null) usageData.output_tokens = completionTokens;
    const totalTokens = getAttrOrKey(usageObj, "total_tokens");
    if (totalTokens != null) usageData.total_tokens = totalTokens;
    if (kind === "embed" && usageData.total_tokens && !usageData.input_tokens) {
      usageData.input_tokens = usageData.total_tokens;
    }
    extractTokenDetails(usageObj, usageData);
  } catch {
    return usageData;
  }
  return usageData;
};

const coerceFilter = (
  where?: LLMCallFilter | ((ctx: LLMCallContext, status?: string | null) => boolean) | Record<string, unknown>
): LLMCallFilter | ((ctx: LLMCallContext, status?: string | null) => boolean) | null => {
  if (!where) return null;
  if (where instanceof LLMCallFilter) return where;
  if (typeof where === "function") return where;
  if (typeof where === "object") {
    return new LLMCallFilter({
      operations: ensureSet((where as any).operations ?? (where as any).operation),
      step_ids: ensureSet((where as any).step_ids ?? (where as any).step_id),
      providers: ensureSet((where as any).providers ?? (where as any).provider),
      models: ensureSet((where as any).models ?? (where as any).model),
      statuses: ensureSet((where as any).statuses ?? (where as any).status)
    });
  }
  throw new TypeError("Filter must be a callable, mapping, or LLMCallFilter");
};

const ensureSet = (value: any): Set<string> | null => {
  if (value == null) return null;
  if (value instanceof Set) {
    return new Set([...value].map((item) => String(item)));
  }
  if (Array.isArray(value)) {
    return new Set(value.map((item) => String(item)));
  }
  return new Set([String(value)]);
};

const shouldRunInterceptor = (
  interceptor: LLMInterceptor,
  ctx: LLMCallContext,
  status: string | null
): boolean => {
  const filt = interceptor.filter;
  if (!filt) return true;
  if (filt instanceof LLMCallFilter) {
    try {
      return filt.matches(ctx, status);
    } catch {
      console.error("LLM interceptor filter failed", interceptor.name ?? interceptor.interceptor_id);
      return false;
    }
  }
  try {
    return Boolean(filt(ctx, status ?? undefined));
  } catch {
    try {
      return Boolean(filt(ctx, undefined));
    } catch {
      console.error("LLM interceptor filter failed", interceptor.name ?? interceptor.interceptor_id);
      return false;
    }
  }
};

const safeInvokeInterceptor = async (
  interceptor: LLMInterceptor,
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
    console.error("LLM interceptor failed", interceptor.name ?? interceptor.interceptor_id, error);
  }
};
