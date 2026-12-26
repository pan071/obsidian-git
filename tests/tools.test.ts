import { TFile } from "obsidian";
import { describe, expect, it, vi } from "vitest";
import { SimpleGit } from "../src/gitManager/simpleGit";
import Tools from "../src/tools";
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
