import type { ReactNode } from "react";
import { Button } from "./controls";
import { Skeleton } from "./surfaces";

export function Loading({ text = "加载中…" }: { text?: string }) {
  return (
    <div className="k-stack" role="status" aria-label={text}>
      <Skeleton rows={3} />
    </div>
  );
}

export function ErrorState({ message, onRetry }: { message: string; onRetry?: () => void }) {
  return (
    <div className="k-empty k-error-state" role="alert">
      <strong className="k-danger-text">加载失败</strong>
      <p className="k-muted k-small">{message}</p>
      {onRetry && (
        <Button size="sm" onClick={onRetry}>
          重试
        </Button>
      )}
    </div>
  );
}

export function EmptyState({ children }: { children: ReactNode }) {
  return <div className="k-empty">{children}</div>;
}

type Resource<T> = {
  data: T | null;
  loading: boolean;
  error: string;
  retry: () => void;
};

export function ResourceView<T>({
  resource,
  empty,
  children,
}: {
  resource: Resource<T>;
  empty: ReactNode;
  children: (data: T) => ReactNode;
}) {
  if (resource.loading && resource.data == null) return <Loading />;
  if (resource.error && resource.data == null)
    return <ErrorState message={resource.error} onRetry={resource.retry} />;
  if (resource.data == null) return <EmptyState>{empty}</EmptyState>;
  return <>{children(resource.data)}</>;
}