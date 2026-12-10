import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ApiError, apiScanIndex } from '../api/client';
import { getStore, type ScanIndex } from '../db';
import { buildLookup, type Lookup } from './session';

/**
 * The scan index — every live cylinder with its batch, client and site — loaded the
 * way Scan bottles loads it: the device's copy first, so the screen works at once and
 * with no signal, then the server's, which replaces it and is saved for next time.
 */
export function useScanIndex(): {
  index: ScanIndex | null;
  lookup: Lookup;
  loading: boolean;
  error: string | null;
  refresh: () => Promise<void>;
} {
  const [index, setIndex] = useState<ScanIndex | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const refreshing = useRef(false);

  const refresh = useCallback(async (): Promise<void> => {
    if (refreshing.current) return;
    refreshing.current = true;
    try {
      const fresh = await apiScanIndex();
      setIndex(fresh);
      setError(null);
      await (await getStore()).cacheScanIndex(fresh);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Could not load the bottle list.');
    } finally {
      refreshing.current = false;
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    let live = true;
    void (async () => {
      const cached = await (await getStore()).getScanIndex().catch(() => null);
      if (live && cached) {
        setIndex(cached);
        setLoading(false);
      }
      await refresh();
    })();
    return () => {
      live = false;
    };
  }, [refresh]);

  const lookup = useMemo(() => buildLookup(index), [index]);
  return { index, lookup, loading, error, refresh };
}
