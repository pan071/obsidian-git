import type ObsidianGit from "src/main";

export class BranchStatusBar {
    constructor(
        private statusBarEl: HTMLElement,
        private readonly plugin: ObsidianGit
    ) {
        this.statusBarEl.addClass("mod-clickable");
        this.statusBarEl.onClickEvent((_) => {
            this.plugin.promiseQueue.addTask(() =>
                this.plugin.gitActions.switchBranch()
            );
        });
    }

    async display(currentBranch?: string | null) {
        if (this.plugin.gitReady) {
            const current =
                currentBranch === undefined
                    ? await this.plugin.gitManager.getCurrentBranchName()
                    : (currentBranch ?? undefined);
            if (current != undefined) {
                this.statusBarEl.setText(current);
            } else {
                this.statusBarEl.empty();
            }
        } else {
            this.statusBarEl.empty();
        }
    }

    remove() {
        this.statusBarEl.remove();
    }
}
