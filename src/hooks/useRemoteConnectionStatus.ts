import { useCallback, useSyncExternalStore } from "react";
import {
  getRemoteConnectionState,
  retryRemoteConnection,
  subscribeRemoteConnectionState,
  type RemoteConnectionState,
} from "../backend";

export function useRemoteConnectionStatus(): {
  status: RemoteConnectionState;
  retry: () => void;
} {
  const status = useSyncExternalStore(
    subscribeRemoteConnectionState,
    getRemoteConnectionState,
    getRemoteConnectionState,
  );
  const retry = useCallback(() => {
    retryRemoteConnection();
  }, []);
  return { status, retry };
}
