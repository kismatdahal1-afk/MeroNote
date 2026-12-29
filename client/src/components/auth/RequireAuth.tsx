import { useState, type ReactElement } from "react";
import { Navigate, useLocation } from "react-router-dom";
import { useUser } from "../../state/UserProvider";
import { DashboardSkeleton } from "../skeletons/pages";
import { Button } from "../common/Button";

/**
 * Phase 3 route guards. Server session is the authority:
 * - RequireAuth: guests → /login (remembers where they were headed).
 * - RequireAdmin: non-admin authed users → /dashboard (USER portal).
 * Admin CMS pages additionally need server-side enforcement (already in
 * the API via requireAdmin) — these guards are navigation UX only.
 */

function loginTarget(pathname: string): string {
  return `/login?next=${encodeURIComponent(pathname)}`;
}

function SessionCheckFailed({ onRetry, busy }: { onRetry: () => void; busy: boolean }) {
  return (
    <div className="flex min-h-[60vh] items-center justify-center p-6">
      <div className="w-full max-w-md rounded-xl border border-border-strong bg-surface p-6 text-center">
        <h3 className="text-base font-bold text-foreground">Unable to verify your session</h3>
        <p className="mt-1.5 text-sm text-muted-foreground">
          We could not reach the server. Check your connection and try again.
        </p>
        <Button className="mt-5" loading={busy} onClick={onRetry}>
          Try again
        </Button>
      </div>
    </div>
  );
}

function useSessionRetry(): { retrying: boolean; retry: () => void } {
  const { refresh } = useUser();
  const [retrying, setRetrying] = useState(false);
  const retry = () => {
    if (retrying) return;
    setRetrying(true);
    void refresh().finally(() => setRetrying(false));
  };
  return { retrying, retry };
}

export function RequireAuth({ children }: { children: ReactElement }) {
  const { status } = useUser();
  const location = useLocation();
  const { retrying, retry } = useSessionRetry();

  if (status === "loading") return <DashboardSkeleton />;
  if (status === "error") return <SessionCheckFailed onRetry={retry} busy={retrying} />;
  if (status === "guest") return <Navigate to={loginTarget(location.pathname)} replace />;
  return children;
}

export function RequireAdmin({ children }: { children: ReactElement }) {
  const { status, role } = useUser();
  const location = useLocation();
  const { retrying, retry } = useSessionRetry();

  if (status === "loading") return <DashboardSkeleton />;
  if (status === "error") return <SessionCheckFailed onRetry={retry} busy={retrying} />;
  if (status === "guest") return <Navigate to={loginTarget(location.pathname)} replace />;
  if (role !== "ADMIN") return <Navigate to="/dashboard" replace />;
  return children;
}
