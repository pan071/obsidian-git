import type { WorkspaceLeaf } from "obsidian";
import { Platform, TFile } from "obsidian";
import {
    DIFF_VIEW_CONFIG,
    READ_ONLY_FILE_VIEW_CONFIG,
    SPLIT_DIFF_VIEW_CONFIG,
} from "./constants";
import type ObsidianGit from "./main";
import { SimpleGit } from "./gitManager/simpleGit";
import { splitRemoteBranch } from "./utils";
import DiffView from "./ui/diff/diffView";
import { findExistingDiffLeaf, getNewDiffLeaf } from "./ui/diff/diffLeaves";
import SplitDiffView from "./ui/diff/splitDiffView";
import { GeneralModal } from "./ui/modals/generalModal";
import type { DiffViewState, ReadOnlyFileViewState } from "./types";

export default class Tools {
    constructor(private readonly plugin: ObsidianGit) {}

    async hasTooBigFiles(
        files: { vaultPath: string; path: string }[]
    ): Promise<boolean> {
        const over100mbFiles: { vaultPath: string; path: string }[] = [];
        for (const f of files) {
            const file = this.plugin.app.vault.getAbstractFileByPath(
                f.vaultPath
            );
            if (file instanceof TFile) {
                // Prefer the cached file size if available
                if (file.stat.size >= 100000000) {
                    over100mbFiles.push(f);
                }
            } else {
                const statRes = await this.plugin.app.vault.adapter
                    .stat(f.vaultPath)
                    .catch(() => null);
                if (statRes && statRes.size >= 100000000) {
                    over100mbFiles.push(f);
                }
            }
        }
        if (over100mbFiles.length === 0) {
            return false;
        }

        const branchInfo = await this.plugin.gitManager.branchInfo();
        const remote = branchInfo.tracking
            ? splitRemoteBranch(branchInfo.tracking)[0]
            : null;

        if (!remote) return false;

        const remoteUrl = await this.plugin.gitManager.getRemoteUrl(remote);

        //Check for files >100mb on GitHub remote
        if (remoteUrl?.includes("github.com")) {
            const tooBigFiles = [];

            const gitManager = this.plugin.gitManager;
            for (const f of over100mbFiles) {
                let isFileTrackedByLfs = false;
                if (gitManager instanceof SimpleGit) {
                    isFileTrackedByLfs = await gitManager.isFileTrackedByLFS(
                        f.path
                    );
                }
                if (!isFileTrackedByLfs) {
                    tooBigFiles.push(f);
                }
            }

            if (tooBigFiles.length > 0) {
                this.plugin.displayError(
                    `Aborted commit, because the following files are too big:\n- ${tooBigFiles
                        .map((e) => e.vaultPath)
                        .join(
                            "\n- "
                        )}\nPlease remove them or add to .gitignore.`
                );

                return true;
            }
        }
        return false;
    }
    openDiff({
        aFile,
        bFile,
        aRef,
        bRef,
        event,
    }: {
        aFile: string;
        bFile?: string;
        aRef: string;
        bRef?: string;
        event?: MouseEvent;
    }) {
        let diffStyle = this.plugin.settings.diffStyle;
        if (Platform.isMobileApp) {
            diffStyle = "git_unified";
        }

        const state: DiffViewState = {
            aFile: aFile,
            bFile: bFile ?? aFile,
            aRef: aRef,
            bRef: bRef,
        };

        // 根据差异样式选择对应的视图类型
        const viewType =
            diffStyle == "split"
                ? SPLIT_DIFF_VIEW_CONFIG.type
                : DIFF_VIEW_CONFIG.type;

        // 相同差异已经打开时直接激活原 tab 并同步刷新，避免复用到陈旧或未就绪的空视图
        const existingLeaf = findExistingDiffLeaf(
            this.plugin.app.workspace,
            viewType,
            state
        );
        if (existingLeaf) {
            void this.revealAndRefreshDiffLeaf(existingLeaf).catch(
                console.error
            );
            return;
        }

        // 新建 diff 视图并追加到当前 tab 组末尾
        const newLeaf = getNewDiffLeaf(this.plugin.app, event);
        if (!newLeaf) return;
        void this.openDiffInLeaf(newLeaf, viewType, state).catch(console.error);
    }

    private async revealAndRefreshDiffLeaf(leaf: WorkspaceLeaf): Promise<void> {
        const wasDeferred = leaf.isDeferred ?? false;
        await this.plugin.app.workspace.revealLeaf(leaf);
        const view = leaf.view;
        if (view instanceof SplitDiffView) {
            if (!wasDeferred || !view.mergeView) {
                await view.refreshContent();
            }
        } else if (view instanceof DiffView) {
            if (!wasDeferred || !view.contentEl.hasChildNodes()) {
                await view.refresh();
            }
        }
    }

    private async openDiffInLeaf(
        leaf: WorkspaceLeaf,
        viewType: string,
        state: DiffViewState
    ): Promise<void> {
        await leaf.setViewState({
            type: viewType,
            active: true,
            state: state,
        });
        await this.plugin.app.workspace.revealLeaf(leaf);
        const view = leaf.view;
        if (view instanceof SplitDiffView && !view.mergeView) {
            await view.createMergeView();
        } else if (
            view instanceof DiffView &&
            !view.contentEl.hasChildNodes()
        ) {
            await view.refresh();
        }
    }

    async openFileAtCommit(file: string, ref: string): Promise<void> {
        const state: ReadOnlyFileViewState = { file, ref };
        await this.plugin.app.workspace.getLeaf("tab").setViewState({
            type: READ_ONLY_FILE_VIEW_CONFIG.type,
            active: true,
            state,
        });
    }

    async runRawCommand() {
        if (!(this.plugin.gitManager instanceof SimpleGit)) {
            return;
        }
        const modal = new GeneralModal(this.plugin, {
            placeholder: "push origin master",
            allowEmpty: false,
        });
        const command = await modal.openAndGetResult();
        if (command === undefined) return;

        this.plugin.promiseQueue.addTask(() =>
            this.plugin.gitActions.runRawCommand(command)
        );
    }
}
