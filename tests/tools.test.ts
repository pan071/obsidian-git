import type { WorkspaceLeaf } from "obsidian";
import { TFile } from "obsidian";
import { describe, expect, it, vi } from "vitest";
import { SPLIT_DIFF_VIEW_CONFIG } from "../src/constants";
import { SimpleGit } from "../src/gitManager/simpleGit";
import Tools from "../src/tools";
import SplitDiffView from "../src/ui/diff/splitDiffView";
import { createFakePlugin } from "./helpers/createFakePlugin";

function createToolsContext(options: {
    tFiles?: Record<string, number>;
    statSizes?: Record<string, number | null>;
    remoteUrl?: string;
    lfsTracked?: boolean;
}) {
    const plugin = createFakePlugin();
    const branchInfo = vi.fn().mockResolvedValue({
        current: "main",
        tracking: "origin/main",
        branches: ["main"],
    });
    const getRemoteUrl = vi
        .fn()
        .mockResolvedValue(
            options.remoteUrl ?? "https://github.com/user/repo.git"
        );
    const isFileTrackedByLFS = vi
        .fn()
        .mockResolvedValue(options.lfsTracked ?? false);

    const manager = Object.create(SimpleGit.prototype) as SimpleGit;
    manager.branchInfo = branchInfo;
    manager.getRemoteUrl = getRemoteUrl;
    manager.isFileTrackedByLFS = isFileTrackedByLFS;
    plugin.gitManager = manager;

    (
        plugin.app as unknown as {
            vault: {
                getAbstractFileByPath(path: string): TFile | null;
                adapter: {
                    stat(path: string): Promise<{ size: number } | null>;
                };
            };
        }
    ).vault = {
        getAbstractFileByPath: (vaultPath: string) => {
            const size = options.tFiles?.[vaultPath];
            if (size === undefined) return null;
            const file = new TFile();
            file.path = vaultPath;
            file.stat.size = size;
            return file;
        },
        adapter: {
            stat: (vaultPath: string) => {
                const size = options.statSizes?.[vaultPath];
                if (size === undefined || size === null) {
                    return Promise.resolve(null);
                }
                return Promise.resolve({ size });
            },
        },
    };

    return {
        tools: new Tools(plugin),
        plugin,
        branchInfo,
        getRemoteUrl,
        isFileTrackedByLFS,
    };
}

describe("Tools.hasTooBigFiles", () => {
    it("short-circuits without spawning git commands when all files are under 100MB", async () => {
        const { tools, branchInfo, getRemoteUrl } = createToolsContext({
            tFiles: { "note.md": 2048 },
            statSizes: { "deleted.md": null, ".gitignore": 120 },
        });

        const result = await tools.hasTooBigFiles([
            { vaultPath: "note.md", path: "note.md" },
            { vaultPath: "deleted.md", path: "deleted.md" },
            { vaultPath: ".gitignore", path: ".gitignore" },
        ]);

        expect(result).toBe(false);
        expect(branchInfo).not.toHaveBeenCalled();
        expect(getRemoteUrl).not.toHaveBeenCalled();
    });

    it("blocks files >= 100MB on GitHub when not tracked by LFS", async () => {
        const { tools, plugin, branchInfo, getRemoteUrl, isFileTrackedByLFS } =
            createToolsContext({
                tFiles: { "huge.bin": 100_000_000, "note.md": 512 },
                lfsTracked: false,
            });

        const result = await tools.hasTooBigFiles([
            { vaultPath: "huge.bin", path: "huge.bin" },
            { vaultPath: "note.md", path: "note.md" },
        ]);

        expect(result).toBe(true);
        expect(branchInfo).toHaveBeenCalledOnce();
        expect(getRemoteUrl).toHaveBeenCalledExactlyOnceWith("origin");
        expect(isFileTrackedByLFS).toHaveBeenCalledExactlyOnceWith("huge.bin");
        expect(plugin.displayError).toHaveBeenCalledOnce();
    });

    it("allows files >= 100MB on GitHub when tracked by LFS", async () => {
        const { tools, plugin, isFileTrackedByLFS } = createToolsContext({
            tFiles: { "huge.bin": 150_000_000 },
            lfsTracked: true,
        });

        const result = await tools.hasTooBigFiles([
            { vaultPath: "huge.bin", path: "huge.bin" },
        ]);

        expect(result).toBe(false);
        expect(isFileTrackedByLFS).toHaveBeenCalledExactlyOnceWith("huge.bin");
        expect(plugin.displayError).not.toHaveBeenCalled();
    });
});

describe("Tools.openDiff", () => {
    it("activates a newly created tab before setViewState and rebuilds if mergeView is missing", async () => {
        const plugin = createFakePlugin();
        plugin.settings.diffStyle = "split";
        const events: string[] = [];

        const view = Object.create(SplitDiffView.prototype) as SplitDiffView;
        view.mergeView = undefined;
        const createMergeView = vi
            .spyOn(view, "createMergeView")
            .mockImplementation(() => {
                events.push("createMergeView");
                return Promise.resolve();
            });

        const createdLeaf = {
            view,
            getViewState: () => ({ type: "empty", state: {} }),
            setViewState: vi.fn(() => {
                events.push("setViewState");
                return Promise.resolve();
            }),
        } as unknown as WorkspaceLeaf;

        const parent = { children: [{}] };
        const setActiveLeaf = vi.fn(() => {
            events.push("setActiveLeaf");
        });
        const revealLeaf = vi.fn(() => {
            events.push("revealLeaf");
            return Promise.resolve();
        });
        const createLeafInParent = vi.fn(() => {
            events.push("createLeafInParent");
            return createdLeaf;
        });

        Object.assign(plugin.app.workspace, {
            iterateAllLeaves: vi.fn(),
            getMostRecentLeaf: () => ({ parent }),
            createLeafInParent,
            setActiveLeaf,
            revealLeaf,
        });

        new Tools(plugin).openDiff({ aFile: "note.md", aRef: "" });

        await vi.waitFor(() => expect(createMergeView).toHaveBeenCalledOnce());
        expect(events).toEqual([
            "createLeafInParent",
            "setActiveLeaf",
            "setViewState",
            "revealLeaf",
            "createMergeView",
        ]);
        expect(setActiveLeaf).toHaveBeenCalledWith(createdLeaf, {
            focus: true,
        });
    });

    it("reveals and refreshes an existing diff tab when clicked again", async () => {
        const plugin = createFakePlugin();
        plugin.settings.diffStyle = "split";
        const view = Object.create(SplitDiffView.prototype) as SplitDiffView;
        const refreshContent = vi
            .spyOn(view, "refreshContent")
            .mockResolvedValue();

        const existingLeaf = {
            view,
            isDeferred: false,
            getViewState: () => ({
                type: SPLIT_DIFF_VIEW_CONFIG.type,
                state: {
                    aFile: "note.md",
                    bFile: "note.md",
                    aRef: "",
                    bRef: undefined,
                },
            }),
        } as unknown as WorkspaceLeaf;

        const revealLeaf = vi.fn().mockResolvedValue(undefined);
        Object.assign(plugin.app.workspace, {
            iterateAllLeaves: (cb: (leaf: WorkspaceLeaf) => void) =>
                cb(existingLeaf),
            revealLeaf,
        });

        new Tools(plugin).openDiff({ aFile: "note.md", aRef: "" });

        await vi.waitFor(() => expect(refreshContent).toHaveBeenCalledOnce());
        expect(revealLeaf).toHaveBeenCalledExactlyOnceWith(existingLeaf);
    });
});
