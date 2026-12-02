import { useState, type Dispatch, type FormEvent, type MutableRefObject, type SetStateAction } from "react";
import { api, type BranchCompare, type Project, type ProjectFile } from "../../api";
import { useConfirm } from "@shared/ui/ConfirmProvider";
import { DiffList, firstLine, formatTime, type BusyLock, type GenRef, type SetMessage } from "./common";

export interface BranchManagerProps {
  selected: Project;
  branch: string;
  branches: string[];
  branchSelectKey: number;
  newBranch: string;
  setNewBranch: (value: string) => void;
  onSwitchBranch: (next: string) => Promise<void>;
  branchBusy: BusyLock;
  branchRef: MutableRefObject<string>;
  selectedRef: MutableRefObject<Project | null>;
  setBranches: Dispatch<SetStateAction<string[]>>;
  setBranch: (value: string) => void;
  setFile: Dispatch<SetStateAction<ProjectFile | null>>;
  setDraftPath: (value: string) => void;
  setContent: (value: string) => void;
  fileGen: GenRef;
  detailGen: GenRef;
  loadTree: (project: Project, ref: string, path: string) => Promise<void>;
  loadCommits: (project: Project, ref: string, append?: boolean) => Promise<void>;
  setError: SetMessage;
  setNotice: SetMessage;
}

/** 分支管理卡片：切换 / 基于当前分支创建 / 删除非默认分支。 */
export function BranchManager({
  selected,
  branch,
  branches,
  branchSelectKey,
  newBranch,
  setNewBranch,
  onSwitchBranch,
  branchBusy,
  branchRef,
  selectedRef,
  setBranches,
  setBranch,
  setFile,
  setDraftPath,
  setContent,
  fileGen,
  detailGen,
  loadTree,
  loadCommits,
  setError,
  setNotice,
}: BranchManagerProps) {
  const confirm = useConfirm();

  async function createBranch(event: FormEvent) {
    event.preventDefault();
    const project = selected;
    const name = newBranch.trim();
    await branchBusy.run(async () => {
      setError("");
      setNotice("");
      try {
        const result = await api.createBranch(project.id, { name, from: branchRef.current });
        if (selectedRef.current?.id !== project.id) return;
        setBranches(result.branches.length > 0 ? result.branches : [project.default_branch]);
        setNotice(`分支 ${name} 已创建`);
        setNewBranch("");
      } catch (e) {
        setError((e as Error).message);
      }
    });
  }

  async function removeBranch(name: string) {
    if (name === selected.default_branch) return;
    const project = selected;
    await branchBusy.run(async () => {
      if (
        !(await confirm(`删除分支 ${name}？`, {
          title: "删除分支",
          confirmLabel: "删除",
          danger: true,
        }))
      ) return;
      setError("");
      setNotice("");
      try {
        const result = await api.deleteBranch(project.id, name);
        if (selectedRef.current?.id !== project.id) return;
        const next = result.branches.length > 0 ? result.branches : [project.default_branch];
        setBranches(next);
        setNotice(`分支 ${name} 已删除`);
        if (branchRef.current === name) {
          const fallback = project.default_branch;
          setBranch(fallback);
          detailGen.current += 1;
          fileGen.current += 1;
          setFile(null);
          setDraftPath("");
          setContent("");
          await loadTree(project, fallback, "");
          await loadCommits(project, fallback);
        }
      } catch (e) {
        setError((e as Error).message);
      }
    });
  }

  return (
    <div className="collab-create">
      <h4>分支</h4>
      <div className="row align">
        <select
          key={`history-branch-${branchSelectKey}`}
          value={branch}
          onChange={(e) => void onSwitchBranch(e.target.value)}
        >
          {branches.map((name) => (
            <option key={name} value={name}>
              {name}
            </option>
          ))}
        </select>
        {branch !== selected.default_branch && (
          <button
            type="button"
            onClick={() => void removeBranch(branch)}
            disabled={branchBusy.busy}
          >
            删除分支
          </button>
        )}
      </div>
      <form className="row" onSubmit={createBranch}>
        <input
          value={newBranch}
          onChange={(e) => setNewBranch(e.target.value)}
          placeholder="新分支名"
        />
        <button type="submit" disabled={branchBusy.busy || !newBranch.trim()}>
          {branchBusy.busy ? "创建中…" : `基于 ${branch} 创建`}
        </button>
      </form>
      <p className="hint">默认分支为 {selected.default_branch}，不能删除。</p>
    </div>
  );
}

export interface BranchComparePanelProps {
  selected: Project;
  branches: string[];
  cmpResult: BranchCompare | null;
  setCmpResult: Dispatch<SetStateAction<BranchCompare | null>>;
  cmpBusy: boolean;
  setCmpBusy: (value: boolean) => void;
  compareGen: GenRef;
  compareAbort: MutableRefObject<AbortController | null>;
  branchRef: MutableRefObject<string>;
  selectedRef: MutableRefObject<Project | null>;
  setError: SetMessage;
}

/** 分支对比：source 相对 target 的领先提交与文件差异。 */
export function BranchComparePanel({
  selected,
  branches,
  cmpResult,
  setCmpResult,
  cmpBusy,
  setCmpBusy,
  compareGen,
  compareAbort,
  branchRef,
  selectedRef,
  setError,
}: BranchComparePanelProps) {
  // 来源/目标选择跨分支切换保留；切换项目时本组件按 key 重建，回到默认分支。
  const [cmpSource, setCmpSource] = useState(selected.default_branch);
  const [cmpTarget, setCmpTarget] = useState(selected.default_branch);

  async function runCompare() {
    if (!cmpSource || !cmpTarget) return;
    const project = selected;
    const source = cmpSource;
    const target = cmpTarget;
    const startedBranch = branchRef.current;
    const gen = ++compareGen.current;
    const controller = new AbortController();
    compareAbort.current?.abort();
    compareAbort.current = controller;
    setCmpBusy(true);
    setCmpResult(null);
    setError("");
    try {
      const result = await api.compare(project.id, source, target, controller.signal);
      if (
        compareGen.current !== gen ||
        selectedRef.current?.id !== project.id ||
        branchRef.current !== startedBranch
      ) return;
      setCmpResult(result.item);
    } catch (e) {
      if (
        gen === compareGen.current &&
        !controller.signal.aborted &&
        selectedRef.current?.id === project.id
      ) setError((e as Error).message);
    } finally {
      if (gen === compareGen.current) setCmpBusy(false);
    }
  }

  function changeSource(value: string) {
    compareGen.current += 1;
    compareAbort.current?.abort();
    setCmpBusy(false);
    setCmpResult(null);
    setCmpSource(value);
  }

  function changeTarget(value: string) {
    compareGen.current += 1;
    compareAbort.current?.abort();
    setCmpBusy(false);
    setCmpResult(null);
    setCmpTarget(value);
  }

  return (
    <div className="collab-layout">
      <div className="collab-list">
        <div className="collab-create">
          <h4>对比分支</h4>
          <div className="row">
            <label>
              来源（领先方）
              <select value={cmpSource} onChange={(e) => changeSource(e.target.value)}>
                {branches.map((name) => (
                  <option key={name} value={name}>
                    {name}
                  </option>
                ))}
              </select>
            </label>
            <label>
              目标（基准方）
              <select value={cmpTarget} onChange={(e) => changeTarget(e.target.value)}>
                {branches.map((name) => (
                  <option key={name} value={name}>
                    {name}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <button
            type="button"
            disabled={cmpBusy || !cmpSource || !cmpTarget || cmpSource === cmpTarget}
            onClick={() => void runCompare()}
          >
            {cmpBusy ? "对比中…" : "开始对比"}
          </button>
          {cmpSource === cmpTarget && (
            <p className="hint">来源与目标相同，请选择不同分支。</p>
          )}
        </div>

        {cmpResult && (
          <div className="collab-create">
            <h4>领先提交（{cmpResult.commits.length}）</h4>
            {cmpResult.merge_base && (
              <p className="hint">
                合并基点 {cmpResult.merge_base.slice(0, 8)}。
              </p>
            )}
            <ul className="collab-items">
              {cmpResult.commits.map((commit) => (
                <li key={commit.oid}>
                  <span>{firstLine(commit.message)}</span>
                  <small>
                    {commit.oid.slice(0, 8)} · {commit.author_name} ·{" "}
                    {formatTime(commit.committed_at)}
                  </small>
                </li>
              ))}
              {cmpResult.commits.length === 0 && (
                <li className="hint">{cmpSource} 没有领先 {cmpTarget} 的提交。</li>
              )}
            </ul>
          </div>
        )}
      </div>

      <div className="collab-detail">
        {!cmpResult ? (
          <p className="hint">选择两个分支后开始对比。</p>
        ) : cmpResult.files.length === 0 ? (
          <p className="hint">
            两个分支的文件内容完全一致（可能只有空的快进关系）。
          </p>
        ) : (
          <>
            <div className="row align">
              <span className="project-commit-kicker">Diff</span>
              <strong>文件差异（{cmpResult.files.length}）</strong>
            </div>
            <DiffList files={cmpResult.files} />
          </>
        )}
      </div>
    </div>
  );
}