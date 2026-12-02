import type { ReactNode } from "react";

/** 资源三态的统一呈现：加载 / 失败可重试 / 空态。 */
export function Loading({ text = "加载中…" }: { text?: string }) {
  return (
    <p className="ui-state ui-loading" role="status">
      {text}
    </p>
  );
}

export function ErrorState({
  message,
  onRetry,
}: {
  message: string;
  onRetry?: () => void;
}) {
  return (
    <p className="ui-state ui-error" role="alert">
      {message}
      {onRetry && (
        <button type="button" className="ui-retry" onClick={onRetry}>
          重试
        </button>
      )}
    </p>
  );
}

export function EmptyState({ children }: { children: ReactNode }) {
  return <p className="ui-state ui-empty">{children}</p>;
}

type Resource<T> = {
  data: T | null;
  loading: boolean;
  error: string;
  retry: () => void;
};

/** 三态渲染helper：加载/错误/空/内容一次接线。 */
export function ResourceView<T>({
  resource,
  empty,
  children,
}: {
  resource: Resource<T>;
  empty: ReactNode;
  children: (data: T) => ReactNode;
}) {
  if (resource.loading) return <Loading />;
  if (resource.error) return <ErrorState message={resource.error} onRetry={resource.retry} />;
  if (resource.data == null) return <EmptyState>{empty}</EmptyState>;
  return <>{children(resource.data)}</>;
}