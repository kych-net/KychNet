import { useEffect, useRef, useState } from "react";
import { api } from "@admin/api";
import { useResource } from "@shared/hooks/useResource";
import { ErrorState } from "@shared/ui/States";
import { ServerDiffView } from "./DiffView";
import { useConfirm } from "../confirm";
import { useBusy } from "../useBusy";
import type { CommitDetail, CommitSummary } from "./types";
import { copyText, errText, firstLine, formatTime, shortOid } from "./types";

const PAGE = 50;

type CommitPage = { items: CommitSummary[]; hasMore: boolean; offset: number };

export function HistoryView({
  projectId,
  refName,
  refreshKey,
  readOnly,
  onOpenRef,
  onChanged,
  onNotify,
}: {
  projectId: string;
  refName: string;
  refreshKey: number;
  readOnly: boolean;
  onOpenRef: (ref: string) => void;
  onChanged: () => void;
  onNotify: (message: string) => void;
}) {
  const [detail, setDetail] = useState<CommitDetail | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [message, setMessage] = useState("");
  const [branchName, setBranchName] = useState("");
  // 详情请求单独计数：慢响应不能覆盖用户后点的提交。
  const detailEpoch = useRef(0);
  const { busy: acting, error: actionError, setError, run } = useBusy();
  const { confirm, confirmNode } = useConfirm();

  // 分页请求描述：start=0 且 reset 时替换列表，否则追加「加载更多」结果。
  // 分支 / 刷新（listKey 变化）时在渲染期同步重置，保证 useResource 的
  // effect 触发时 fetcher 读到的是重置后的请求。
  const request = useRef({ start: 0, reset: true });
  const [loadKey, setLoadKey] = useState(0);
  const listKey = `${projectId}|${refName}|${refreshKey}`;
  const lastListKey = useRef(listKey);
  if (lastListKey.current !== listKey) {
    lastListKey.current = listKey;
    request.current = { start: 0, reset: true };
  }
  const pageData = useRef<CommitPage | null>(null);
  const commitsRes = useResource<CommitPage>(async () => {
    const { start, reset } = request.current;
    const res = await api.commits(projectId, refName, PAGE, start);
    const prev = reset ? [] : (pageData.current?.items ?? []);
    return {
      items: [...prev, ...res.items],
      hasMore: res.items.length === PAGE,
      offset: start + res.items.length,
    };
  }, [projectId, refName, refreshKey, loadKey]);
  pageData.current = commitsRes.data;
  const commits = commitsRes.data?.items ?? [];
  const hasMore = commitsRes.data?.hasMore ?? false;
  const offset = commitsRes.data?.offset ?? 0;
  const busy = commitsRes.loading;

  const reload = () => {
    request.current = { start: 0, reset: true };
    setLoadKey((value) => value + 1);
  };

  useEffect(() => {
    // 列表换了（分支 / 刷新）：作废所有在途详情请求。
    detailEpoch.current += 1;
    setDetail(null);
    setSelected(null);
  }, [projectId, refName, refreshKey]);

  const select = async (oid: string) => {
    if (selected === oid) {
      detailEpoch.current += 1;
      setSelected(null);
      setDetail(null);
      return;
    }
    const token = ++detailEpoch.current;
    setSelected(oid);
    setDetail(null);
    setMessage("");
    setError("");
    try {
      const res = await api.commitDetail(projectId, oid);
      if (detailEpoch.current !== token) return;
      setDetail(res.item);
    } catch (e) {
      if (detailEpoch.current === token) setError(errText(e));
    }
  };

  const revert = async () => {
    if (!selected) return;
    const target = commits.find((commit) => commit.oid === selected);
    const ok = await confirm({
      title: `还原提交 ${shortOid(selected)}？`,
      body: (
        <>
          <p>
            这会把 {shortOid(selected)}
            {target ? `「${firstLine(target.message)}」` : ""} 的改动反向应用，
            并在当前分支 <code className="pv-path">{refName}</code> 上生成一个新的还原提交。
          </p>
          <p>已有历史不会被改写，但工作区内容会随之变化。</p>
        </>
      ),
      confirmText: "生成还原提交",
      danger: true,
    });
    if (!ok) return;
    await run(async () => {
      await api.revertCommit(projectId, { ref: refName, commit: selected, message: message.trim() || undefined });
      setMessage("");
      onNotify("已生成还原提交");
      onChanged();
      reload();
    });
  };

  const createBranch = async () => {
    if (!selected || !branchName.trim()) return;
    await run(async () => {
      await api.createBranch(projectId, { name: branchName.trim(), from: selected });
      setBranchName("");
      onNotify(`已从 ${shortOid(selected)} 创建分支`);
      onChanged();
    });
  };

  const shownError = actionError;

  return (
    <div className="pv-history">
      <div className="pv-section-head">
        <div>
          <h2>提交历史</h2>
          <p className="pv-hint"><code className="pv-path">{refName}</code> · 点击提交查看差异</p>
        </div>
        <button type="button" className="pv-btn pv-btn-ghost" onClick={reload} disabled={busy}>刷新</button>
      </div>
      {shownError && <p className="pv-error" role="alert">{shownError}</p>}
      {/* 失败与「暂无提交」必须区分：加载失败给重试入口，而不是空态文案。 */}
      {commitsRes.error && <ErrorState message={commitsRes.error} onRetry={commitsRes.retry} />}

      <div className="pv-commit-list">
        {commits.map((commit) => (
          <div className="pv-commit-item" key={commit.oid}>
            <button type="button" className={`pv-commit-row${selected === commit.oid ? " is-active" : ""}`} aria-expanded={selected === commit.oid} onClick={() => void select(commit.oid)}>
              <span className="pv-oid">{shortOid(commit.oid)}</span>
              <span className="pv-commit-msg">{firstLine(commit.message)}</span>
              <span className="pv-commit-meta">{commit.author_name} · {formatTime(commit.committed_at)}</span>
              {commit.second_parent_oid && <span className="pv-chip">合并</span>}
            </button>
            {selected === commit.oid && (
              <div className="pv-commit-detail">
                <div className="pv-inline-actions">
                  <button type="button" className="pv-btn pv-btn-ghost" onClick={() => void copyText(commit.oid).then(() => onNotify("提交 OID 已复制")).catch((e) => setError(errText(e)))}>复制 OID</button>
                  <button type="button" className="pv-btn pv-btn-ghost" onClick={() => onOpenRef(commit.oid)}>浏览此版本</button>
                </div>
                {detail ? <ServerDiffView files={detail.files} /> : <p className="pv-hint">加载差异…</p>}

                <div className="pv-detail-forms">
                  <div className="pv-inline-form">
                    <input value={message} onChange={(e) => setMessage(e.target.value)} placeholder="还原提交说明（可留空）" disabled={readOnly || acting} aria-label="还原提交说明" />
                    <button type="button" className="pv-btn" onClick={() => void revert()} disabled={readOnly || acting}>还原此提交</button>
                  </div>
                  <div className="pv-inline-form">
                    <input value={branchName} onChange={(e) => setBranchName(e.target.value)} placeholder="从此提交新建分支名" disabled={acting} aria-label="新分支名" autoCapitalize="off" spellCheck={false} />
                    <button type="button" className="pv-btn" onClick={() => void createBranch()} disabled={acting || !branchName.trim()}>新建分支</button>
                  </div>
                  {readOnly && <p className="pv-hint">当前 ref 不是分支，还原提交需要切换到分支。</p>}
                </div>
              </div>
            )}
          </div>
        ))}
      </div>

      {busy && commits.length === 0 && !commitsRes.error && <p className="pv-hint">加载中…</p>}
      {commits.length === 0 && !busy && !commitsRes.error && !shownError && <p className="pv-hint">暂无提交。</p>}
      {hasMore && (
        <button
          type="button"
          className="pv-btn pv-btn-block"
          onClick={() => {
            request.current = { start: offset, reset: false };
            setLoadKey((value) => value + 1);
          }}
          disabled={busy}
        >
          加载更多
        </button>
      )}

      {confirmNode}
    </div>
  );
}
