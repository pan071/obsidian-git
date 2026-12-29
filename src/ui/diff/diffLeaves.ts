import type { App, Workspace, WorkspaceLeaf, WorkspaceSplit } from "obsidian";
import { Keymap } from "obsidian";
import { DIFF_VIEW_CONFIG, SPLIT_DIFF_VIEW_CONFIG } from "src/constants";
import type { DiffViewState } from "src/types";

/**
 * 判断父节点是否为带 children 列表的桌面端 tab 分组。
 */
function hasTabChildren(
    parent: unknown
): parent is WorkspaceSplit & { children: unknown[] } {
    return (
        typeof parent === "object" &&
        parent !== null &&
        "children" in parent &&
        Array.isArray((parent as { children?: unknown }).children)
    );
}

/**
 * 判断两个 diff 视图状态是否描述同一份差异。
 *
 * @param left 第一个 diff 视图状态
 * @param right 第二个 diff 视图状态
 * @returns 两个状态完全一致时返回 `true`
 */
export function isSameDiffState(
    left: DiffViewState,
    right: DiffViewState
): boolean {
    // 逐项比较文件路径和 git ref，bRef 缺省值直接参与比较以区分工作区与暂存区
    return (
        left.aFile === right.aFile &&
        left.bFile === right.bFile &&
        left.aRef === right.aRef &&
        (left.bRef ?? undefined) === (right.bRef ?? undefined)
    );
}

/**
 * 查找已经打开的相同 diff 视图。
 *
 * @param workspace Obsidian 工作区
 * @param viewType 目标 diff 视图类型
 * @param state 目标 diff 视图状态
 * @returns 找到的 leaf，未找到时返回 `undefined`
 */
export function findExistingDiffLeaf(
    workspace: Workspace,
    viewType: string,
    state: DiffViewState
): WorkspaceLeaf | undefined {
    let match: WorkspaceLeaf | undefined;
    // 遍历所有 leaf，使用 viewState 判断以兼容被延迟加载的后台 tab
    workspace.iterateAllLeaves((leaf) => {
        if (match) return;
        const viewState = leaf.getViewState();
        // 只比较同类型视图
        if (viewState.type !== viewType) return;
        const leafState = viewState.state as unknown as
            DiffViewState | undefined;
        // 视图状态尚未就绪时跳过
        if (!leafState || !isSameDiffState(leafState, state)) return;
        match = leaf;
    });
    return match;
}

/**
 * 获取一个用于打开 diff 的 leaf，新 tab 始终追加到 tab 分组末尾。
 *
 * @param app Obsidian 应用实例
 * @param event 触发打开操作的鼠标事件
 * @returns 可用的 leaf，事件不合法时返回 `undefined`
 */
export function getNewDiffLeaf(
    app: App,
    event?: MouseEvent
): WorkspaceLeaf | undefined {
    // 沿用原逻辑，只响应左键与中键
    if (event && event.button !== 0 && event.button !== 1) return undefined;
    const modEvent = event ? Keymap.isModEvent(event) : false;
    // 分屏和新窗口属于显式操作，保持 Obsidian 原生行为
    if (modEvent === "split" || modEvent === "window") {
        return app.workspace.getLeaf(modEvent);
    }
    // 取最近活跃的 tab 分组作为新 diff tab 的落点
    const recentLeaf = app.workspace.getMostRecentLeaf();
    const parent = recentLeaf?.parent;
    // 桌面端 tab 分组包含 children，可直接插入到末尾并先激活，
    // 避免后续 setViewState 在未激活的隐藏容器内初始化 Diff 视图
    if (hasTabChildren(parent)) {
        const leaf = app.workspace.createLeafInParent(
            parent,
            parent.children.length
        );
        app.workspace.setActiveLeaf(leaf, { focus: true });
        return leaf;
    }
    // 移动端或布局结构异常时退回默认的新 tab 行为
    return app.workspace.getLeaf("tab");
}

/**
 * 关闭提交后已经失效的工作区 diff 与暂存区 diff 标签页，历史差异视图保留。
 *
 * @param workspace Obsidian 工作区
 */
export function closeStaleDiffLeaves(workspace: Workspace): void {
    const staleLeaves: WorkspaceLeaf[] = [];
    // 先收集需要关闭的 leaf，避免遍历过程中修改布局
    workspace.iterateAllLeaves((leaf) => {
        const viewState = leaf.getViewState();
        // 只处理两类 diff 视图
        if (
            viewState.type !== DIFF_VIEW_CONFIG.type &&
            viewState.type !== SPLIT_DIFF_VIEW_CONFIG.type
        ) {
            return;
        }
        const state = viewState.state as unknown as
            Partial<DiffViewState> | undefined;
        // 缺少 aRef 的状态无法判定来源，直接忽略
        if (!state || typeof state.aRef !== "string") return;
        // Changes 视图比较工作区与暂存区，提交后不再有效
        const isWorkingTreeDiff = state.aRef === "";
        // Staged 视图比较 HEAD 与暂存区，提交后不再有效
        const isIndexDiff = state.aRef === "HEAD" && (state.bRef ?? "") === "";
        if (isWorkingTreeDiff || isIndexDiff) staleLeaves.push(leaf);
    });
    // 收集完成后再统一关闭
    for (const leaf of staleLeaves) {
        leaf.detach();
    }
}
