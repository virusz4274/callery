// Compatibility for callers that still live in the legacy Stripe settlement path.
export {
    acceptExecutionCall, closeExecutionPolicy, EXECUTION_POLICIES, getExecutionPolicy, prepareExecutionPolicy, recordExecutionOutcome,
    type ExecutionPolicySnapshot,
} from '@/lib/transcription/execution-policy';
