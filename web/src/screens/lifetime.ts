// A screen's lifetime: one AbortSignal for every fetch and wait it starts, and the object URLs it
// made, all revoked on unmount. After unmount, toUrl makes no URL at all (returns null).

import { useCallback, useEffect, useRef, useState } from "react";

export function useLifetime() {
  const urls = useRef<string[]>([]);
  const [controller] = useState(() => new AbortController());
  const live = useRef<AbortController>(controller);
  useEffect(() => {
    // StrictMode unmounts and remounts once: give the remount a fresh, live controller.
    if (live.current.signal.aborted) live.current = new AbortController();
    const ac = live.current;
    return () => {
      ac.abort();
      for (const u of urls.current) URL.revokeObjectURL(u);
      urls.current = [];
    };
  }, []);
  const toUrl = useCallback((bytes: Uint8Array, type: string, signal: AbortSignal): string | null => {
    if (signal.aborted) return null;
    const u = URL.createObjectURL(new Blob([bytes as BlobPart], { type }));
    urls.current.push(u);
    return u;
  }, []);
  return { lifetime: live, toUrl };
}
