import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from 'react';
import * as Crypto from 'expo-crypto';
import type { BatchDto } from '@gct/shared';

export interface CreatedBatch {
  batch: BatchDto;
  serials: string[];
}

export interface BatchTarget {
  projectId: string;
  siteId: string;
  projectNumber: string;
  /** The CLIENT's name — "McCains". Kept as `siteName` to match the DTOs. */
  siteName: string;
  /** Set when this batch's paperwork goes to someone other than the project's own
   *  manager; null for the normal case. */
  projectManagerId: string | null;
}

interface NewFlowValue {
  target: BatchTarget | null;
  /**
   * The batch's idempotency key, minted ONCE when the target is chosen — never at
   * submit time. A retry after a timeout replays it, and the server returns the batch
   * it already created rather than allocating a second set of serials and emailing a
   * duplicate QR sheet.
   */
  clientRequestId: string | null;
  result: CreatedBatch | null;
  setTarget: (v: BatchTarget) => void;
  setResult: (r: CreatedBatch) => void;
  reset: () => void;
}

const NewFlowContext = createContext<NewFlowValue | null>(null);

/**
 * The New batch flow's state across its two screens: who and where (the form), then
 * what (the gases). Held above the stack so the second screen can read the first.
 */
export function NewFlowProvider({ children }: { children: ReactNode }) {
  const [target, setTargetState] = useState<BatchTarget | null>(null);
  const [clientRequestId, setClientRequestId] = useState<string | null>(null);
  const [result, setResult] = useState<CreatedBatch | null>(null);

  const setTarget = useCallback((v: BatchTarget) => {
    setTargetState(v);
    setClientRequestId(Crypto.randomUUID());
    setResult(null);
  }, []);

  const reset = useCallback(() => {
    setTargetState(null);
    setClientRequestId(null);
    setResult(null);
  }, []);

  const value = useMemo<NewFlowValue>(
    () => ({ target, clientRequestId, result, setTarget, setResult, reset }),
    [target, clientRequestId, result, setTarget, reset],
  );

  return <NewFlowContext.Provider value={value}>{children}</NewFlowContext.Provider>;
}

export function useNewFlow(): NewFlowValue {
  const ctx = useContext(NewFlowContext);
  if (!ctx) throw new Error('useNewFlow must be used within <NewFlowProvider>');
  return ctx;
}
