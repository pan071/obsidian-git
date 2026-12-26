import type { Extension } from "@codemirror/state";
import type { TFile } from "obsidian";
import { coalesce } from "src/coalesce";
import { eventsPerFilePathSingleton } from "src/editor/eventsPerFilepath";
import type ObsidianGit from "src/main";
import {
    computeHunksDebouncerStateField,
    hunksState,
    type GitCompareResult,
} from "../signs/hunkState";
import { signsGutter, signsMarker } from "../signs/gutter";
import {
    cursorTooltipBaseTheme,
    diffTooltipField,
    selectedHunksState,
} from "./tooltip";

export { previewColor } from "src/editor/lineAuthor/view/gutter/coloring";
export class SignsProvider {
    private computeByPath = new Map<string, () => Promise<void>>();

    constructor(private plugin: ObsidianGit) {}

    public async trackChanged(file: TFile): Promise<void> {
        try {
            await this.trackChangedHelper(file);
        } catch (error) {
            console.warn("Git: Error in trackChanged.", error);
            throw error;
        }
    }

    private async trackChangedHelper(file: TFile) {
        if (!file) return;

        if (file.path === undefined) {
            console.warn(
                "Git: Attempted to track change of undefined filepath. Unforeseen situation."
            );
            return;
        }

        const filepath = file.path;
        let run = this.computeByPath.get(filepath);
        if (!run) {
            run = coalesce(() => this.computeSigns(filepath));
            this.computeByPath.set(filepath, run);
        }
        return run();
    }

    public destroy() {
        this.computeByPath.clear();
    }

    private async computeSigns(filepath: string) {
        const gitManager =
            this.plugin.editorIntegration.lineAuthoringFeature.isAvailableOnCurrentPlatform()
                .gitManager;

        // const headRevision =
        //     await gitManager.submoduleAwareHeadRevisonInContainingDirectory(
        //         filepath
        //     );

        const compareText = await gitManager
            .show("", filepath)
            .catch(() => undefined);
        // const compareTextHead = await gitManager
        //     .show(headRevision, filepath)
        //     .catch(() => undefined);
        const compareTextHead = undefined;
        this.notifySignComputationResultToSubscribers(filepath, {
            compareText,
            compareTextHead,
        });
    }

    private notifySignComputationResultToSubscribers(
        filepath: string,
        data: GitCompareResult
    ) {
        eventsPerFilePathSingleton.ifFilepathDefinedTransformSubscribers(
            filepath,
            (subs) => subs.forEach((sub) => sub.notifyGitCompare(data))
        );
    }
}

export const enabledSignsExtensions: Extension[] = [
    diffTooltipField,
    cursorTooltipBaseTheme,
    signsGutter,
    signsMarker,
    selectedHunksState,
];

export const enabledHunksExtensions = [
    hunksState,
    computeHunksDebouncerStateField,
];
