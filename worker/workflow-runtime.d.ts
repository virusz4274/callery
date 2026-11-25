declare module 'cloudflare:workers' {
    export interface WorkflowEvent<Params> {
        instanceId: string;
        payload: Params;
    }

    export interface WorkflowStep {
        do<T>(name: string, callback: () => T | Promise<T>): Promise<T>;
        do<T>(name: string, config: { timeout?: string; retries?: { limit: number; delay: string } }, callback: () => T | Promise<T>): Promise<T>;
    }

    export abstract class WorkflowEntrypoint<Env, Params = unknown> {
        protected env: Env;
        abstract run(event: WorkflowEvent<Params>, step: WorkflowStep): Promise<unknown>;
    }
}
