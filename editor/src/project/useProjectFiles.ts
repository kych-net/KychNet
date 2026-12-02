import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "@admin/api";
import { useToast } from "@shared/ui/Toast";
import type { ChangeMap, LocalChange } from "@shared/lib/drafts";
import { draftKey, flushPersist, loadChanges, normalizeChange, persistChanges, removeChanges } from "@shared/lib/drafts";
import type { OpenFile } from "./FileEditor";
import { errText } from "./types";

/**
 * 项目工作区的文件与本地草稿状态：
 * 打开/刷新文件（代际防覆盖）、草稿增删与落盘、提交 / 快速提交 / 移动 / 删除。
 * 桶按 项目 id + 分支名 隔离；切换分支时草稿留在原分支。
 */
export function useProjectFiles({
  projectId,
  refName,
  refNameRef,
  readOnly,
  refreshRefs,
}: {
  projectId: string;
  refName: string;
  /** 请求期间用户可能已切走：用 ref 读「当前」分支，避免污染新桶。 */
  refNameRef: { current: string };
  readOnly: boolean;
  refreshRefs: () => void;
}) {
  const toast = useToast();
  const [changes, setChanges] = useState<ChangeMap>({});
  const changesRef = useRef<ChangeMap>({});
  changesRef.current = changes;
  const [openPath, setOpenPath] = useState<string | null>(null);
  const [openFile, setOpenFile] = useState<OpenFile | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const openEpoch = useRef(0);

  const applyChanges = useCallback(
    (next: ChangeMap) => {
      changesRef.current = next;
      setChanges(next);
      persistChanges(draftKey(projectId, refName), next);
    },
    [projectId, refName],
  );

  // ref 变化时换一桶本地草稿。
  useEffect(() => {
    const loaded = loadChanges(draftKey(projectId, refName));
    changesRef.current = loaded;
    setChanges(loaded);
  }, [refName, projectId]);

  const refresh = useCallback(async () => {
    setRefreshKey((value) => value + 1);
    refreshRefs();
    if (openPath) {
      const token = ++openEpoch.current;
      try {
        const res = await api.projectFile(projectId, refName, openPath);
        if (openEpoch.current !== token) return;
        const item = res.item;
        setOpenFile({
          path: openPath,
          content: item?.content ?? "",
          oid: item?.oid ?? "",
          isNew: !item,
        });
      } catch {
        // 文件可能在提交里被删掉，保留编辑器里的当前内容。
      }
    }
  }, [refreshRefs, openPath, projectId, refName]);

  const openFileAt = useCallback(
    async (path: string, targetRef = refName) => {
      const token = ++openEpoch.current;
      setOpenPath(path);
      setOpenFile(null);
      try {
        const res = await api.projectFile(projectId, targetRef, path);
        if (openEpoch.current !== token) return;
        const item = res.item;
        setOpenFile({
          path,
          content: item?.content ?? "",
          oid: item?.oid ?? "",
          isNew: !item,
        });
      } catch (e) {
        if (openEpoch.current === token) toast(errText(e), "danger");
      }
    },
    [projectId, refName, toast],
  );

  const closeFile = useCallback(() => {
    openEpoch.current += 1;
    setOpenPath(null);
    setOpenFile(null);
  }, []);

  const openNewFile = useCallback((path: string) => {
    openEpoch.current += 1;
    setOpenPath(path);
    setOpenFile({ path, content: "", oid: "", isNew: true });
  }, []);

  const onDraft = useCallback(
    (value: string) => {
      if (!openFile || readOnly) return;
      const path = openFile.path;
      const next = { ...changes };
      const existing = next[path];
      const candidate: LocalChange = {
        path,
        kind: existing?.kind ?? (openFile.isNew ? "add" : "modify"),
        base: existing?.base ?? openFile.content,
        baseOid: existing?.baseOid ?? openFile.oid,
        content: value,
      };
      const normalized = normalizeChange(candidate);
      if (normalized) next[path] = normalized;
      else delete next[path];
      applyChanges(next);
    },
    [openFile, readOnly, changes, applyChanges],
  );

  const discard = useCallback(
    (paths: string[]) => {
      const next = removeChanges(draftKey(projectId, refName), paths);
      changesRef.current = next;
      setChanges(next);
    },
    [projectId, refName],
  );

  const commit = useCallback(
    async (paths: string[], message: string) => {
      const payload = paths.map((path) => {
        const change = changes[path];
        return change.kind === "delete"
          ? { path, delete: true }
          : { path, content: change.content };
      });
      await api.commitProjectChanges(projectId, { ref: refName, message, changes: payload });
      const next = removeChanges(draftKey(projectId, refName), paths);
      changesRef.current = next;
      setChanges(next);
      toast(`已提交 ${paths.length} 个变更`, "ok");
      await refresh();
    },
    [changes, projectId, refName, toast, refresh],
  );

  const quickCommit = useCallback(
    async (message: string) => {
      if (!openFile || !openPath) return;
      const content = changes[openPath]?.content ?? openFile.content;
      await api.saveProjectFile(projectId, {
        ref: refName,
        path: openPath,
        content,
        message,
        base_oid: openFile.oid || undefined,
      });
      discard([openPath]);
      toast("文件已提交", "ok");
      await refresh();
    },
    [openFile, openPath, changes, projectId, refName, discard, toast, refresh],
  );

  const renameFile = useCallback(
    async (to: string) => {
      if (!openPath) return;
      if (changesRef.current[to]) {
        toast(`目标路径已有未提交改动：${to}`, "danger");
        return;
      }
      // move 只提交服务端原文；本地编辑必须迁移到新路径，不能顺手丢弃。
      // 请求失败时不做任何清理，用户可直接重试。
      const sourceKey = draftKey(projectId, refName);
      const openToken = openEpoch.current;
      const result = await api.moveProjectFile(projectId, { ref: refName, from: openPath, to });
      // 若请求期间切走，changesRef 已属于新分支；从原分支草稿桶读取并迁移。
      const next = refNameRef.current === refName
        ? { ...changesRef.current }
        : loadChanges(sourceKey);
      const existing = next[openPath];
      if (existing && next[to]) {
        if (refNameRef.current !== refName) {
          persistChanges(sourceKey, next);
          flushPersist();
        } else {
          applyChanges(next);
        }
        toast(`目标路径已有未提交改动：${to}；服务端文件已移动，源路径改动仍保留在本地，请先处理冲突`, "danger");
        if (refNameRef.current === refName) refreshRefs();
        return;
      }
      if (existing) next[to] = { ...existing, path: to, baseOid: result.item.oid };
      delete next[openPath];
      // 若用户已切到别的 ref，只更新原分支草稿桶，不污染当前工作区。
      if (refNameRef.current !== refName) {
        persistChanges(sourceKey, next);
        flushPersist();
        toast("文件已移动，未提交改动已保留在原分支", "ok");
        return;
      }
      applyChanges(next);
      flushPersist();
      if (openEpoch.current === openToken) {
        setOpenPath(to);
        setOpenFile({
          path: to,
          content: openFile?.content ?? existing?.base ?? "",
          oid: result.item.oid,
          isNew: false,
        });
        setRefreshKey((value) => value + 1);
      }
      toast(existing ? "文件已移动，未提交改动已保留" : "文件已移动", "ok");
      refreshRefs();
    },
    [openPath, openFile, projectId, refName, refNameRef, applyChanges, toast, refreshRefs],
  );

  const deleteFile = useCallback(async () => {
    if (!openPath) return;
    await api.deleteProjectFile(projectId, refName, openPath);
    discard([openPath]);
    setOpenPath(null);
    setOpenFile(null);
    toast("文件已删除", "ok");
    await refresh();
  }, [openPath, projectId, refName, discard, toast, refresh]);

  return {
    changes,
    openPath,
    openFile,
    refreshKey,
    refresh,
    openFileAt,
    closeFile,
    openNewFile,
    onDraft,
    discard,
    commit,
    quickCommit,
    renameFile,
    deleteFile,
  };
}