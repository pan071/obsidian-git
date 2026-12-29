import type { Debouncer, Menu, ViewStateResult, WorkspaceLeaf } from "obsidian";
import { debounce, ItemView, Platform, setIcon } from "obsidian";
import { DEFAULT_SETTINGS, SPLIT_DIFF_VIEW_CONFIG } from "src/constants";
import { SimpleGit } from "src/gitManager/simpleGit";
import type ObsidianGit from "src/main";
import type { DiffViewState } from "src/types";
import {
    getSourceFile,
    mapLineBetweenTexts,
    mapLineThroughChunks,
    openFileAtLine,
} from "src/ui/diff/sourceLine";

import { history, indentWithTab, standardKeymap } from "@codemirror/commands";
import { Chunk, getChunks, MergeView } from "@codemirror/merge";
import { highlightSelectionMatches, search } from "@codemirror/search";
import { Compartment, EditorState, Transaction } from "@codemirror/state";
import {
    drawSelection,
    EditorView,
    keymap,
    lineNumbers,
    ViewPlugin,
} from "@codemirror/view";
import { diffLines } from "diff";
import { GitError } from "simple-git";
import { Hunks } from "src/editor/signs/hunks";
import { rawHunkFromChunk, rawHunksToHunks } from "src/editor/signs/diff";
import { diffContextMenu } from "src/ui/diff/contextMenu";
import { SplitDiffHorizontalScroll } from "src/ui/diff/splitDiffHorizontalScroll";
import { lineWrappingMenuItem } from "src/ui/diff/lineWrapping";

const readOnlyEditorTheme = EditorView.theme({
    "& .cm-content": { caretColor: "transparent !important" },
    "&.cm-focused .cm-cursor, & .cm-dropCursor": {
        display: "none !important",
    },
});

const READ_ONLY_DIFF_TIMEOUT_FACTOR = 10;

export function getSplitDiffTimeout(
    configuredTimeout: number,
    editable: boolean
): number {
    const timeout =
        Number.isInteger(configuredTimeout) && configuredTimeout > 0
            ? configuredTimeout
            : DEFAULT_SETTINGS.diffTimeout;
    return editable ? timeout : timeout * READ_ONLY_DIFF_TIMEOUT_FACTOR;
}

/**
 * Computes minimal character-level changes per modified line block between
 * `oldText` and `newText`. Dispatching minimal edits instead of replacing the
 * whole document preserves CodeMirror's `collapseUnchanged` ranges on both
 * sides of the MergeView and keeps incremental chunk updates fast.
 */
export function computeTextChanges(
    oldText: string,
    newText: string
): { from: number; to: number; insert: string }[] {
    const normalizedOld = oldText.replace(/\r\n?/g, "\n");
    const normalizedNew = newText.replace(/\r\n?/g, "\n");
    if (normalizedOld === normalizedNew) return [];

    const parts = diffLines(normalizedOld, normalizedNew);
    const changes: { from: number; to: number; insert: string }[] = [];
    let pos = 0;

    for (let i = 0; i < parts.length; i++) {
        const part = parts[i]!;
        if (!part.added && !part.removed) {
            pos += part.value.length;
            continue;
        }
        if (part.removed) {
            const next = parts[i + 1];
            const removed = part.value;
            const added = next?.added ? next.value : "";
            if (next?.added) {
                i++;
            }

            const minLen = Math.min(removed.length, added.length);
            let prefix = 0;
            while (
                prefix < minLen &&
                removed.charCodeAt(prefix) === added.charCodeAt(prefix)
            ) {
                prefix++;
            }
            let removedEnd = removed.length;
            let addedEnd = added.length;
            while (
                removedEnd > prefix &&
                addedEnd > prefix &&
                removed.charCodeAt(removedEnd - 1) ===
                    added.charCodeAt(addedEnd - 1)
            ) {
                removedEnd--;
                addedEnd--;
            }

            if (prefix < removedEnd || prefix < addedEnd) {
                changes.push({
                    from: pos + prefix,
                    to: pos + removedEnd,
                    insert: added.slice(prefix, addedEnd),
                });
            }
            pos += removed.length;
        } else if (part.added) {
            changes.push({
                from: pos,
                to: pos,
                insert: part.value,
            });
        }
    }

    return changes;
}

// This class is not extending `FileView', because it needs a `TFile`, which is not possible for dot files like `.gitignore`, which this editor should support as well.`
export default class SplitDiffView extends ItemView {
    refreshing = false;
    state!: DiffViewState;
    intervalRef: number;
    mergeView: MergeView | undefined;
    fileSaveDebouncer!: Debouncer<[string], void>;
    bIsEditable!: boolean;
    private indexUnmerged = false;
    private closed = false;
    private pendingRecreate = false;
    private pendingRefUpdate = false;
    private pendingModifiableUpdate = false;

    /**
     * The diff side, whose editor got focused last. Used to resolve the
     * cursor line, when the command palette took the focus.
     */
    private lastFocusedSide: "a" | "b" = "b";

    /**
     * Switches the line wrapping of both editors without recreating them.
     */
    private readonly lineWrappingCompartment = new Compartment();

    /**
     * The synchronized horizontal scrollbars, used without line wrapping.
     */
    private horizontalScroll: SplitDiffHorizontalScroll | undefined;

    /**
     * Prevent to load text from file if the modification event was caused by this instance
     */
    ignoreNextModification = false;

    constructor(
        leaf: WorkspaceLeaf,
        private plugin: ObsidianGit
    ) {
        super(leaf);
        this.navigation = true;
        this.registerEvent(
            this.app.workspace.on("obsidian-git:status-changed", () => {
                if (!this.mergeView || this.indexUnmerged) {
                    this.createMergeView().catch(console.error);
                } else {
                    this.updateRefEditors().catch(console.error);
                }
            })
        );
        this.intervalRef = window.setInterval(() => {
            if (this.mergeView) {
                this.updateRefEditors().catch(console.error);
            }
        }, 30 * 1000);

        this.registerEvent(
            this.app.vault.on("modify", (file) => {
                if (this.isWorkingTreeBFile(file.path)) {
                    if (this.ignoreNextModification) {
                        this.ignoreNextModification = false;
                    } else {
                        this.updateModifiableEditor().catch(console.error);
                    }
                }
            })
        );
        this.registerEvent(
            this.app.vault.on("delete", (file) => {
                if (this.isWorkingTreeBFile(file.path)) {
                    // If the file got deleted, we need to recreate the view to make the editor read-only
                    this.createMergeView().catch(console.error);
                }
            })
        );
        this.registerEvent(
            this.app.vault.on("create", (file) => {
                if (this.isWorkingTreeBFile(file.path)) {
                    // If the file got created, we need to recreate the view to make the editor editable
                    this.createMergeView().catch(console.error);
                }
            })
        );
        this.registerEvent(
            this.app.vault.on("rename", (file, oldPath) => {
                if (
                    this.isWorkingTreeBFile(file.path) ||
                    this.isWorkingTreeBFile(oldPath)
                ) {
                    // If the file got created, we need to recreate the view to make the editor editable
                    this.createMergeView().catch(console.error);
                }
            })
        );

        // Dragging the tab out or moving it to a new window keeps the editor DOM
        this.register(
            this.containerEl.onWindowMigrated((win) =>
                this.migrateToWindow(win)
            )
        );

        this.fileSaveDebouncer = debounce(
            (data: string) => {
                const file = this.state.bFile;
                if (file) {
                    this.ignoreNextModification = true;
                    this.plugin.app.vault.adapter
                        .write(
                            this.plugin.gitManager.getRelativeVaultPath(file),
                            data
                        )
                        .catch((e) => this.plugin.displayError(e));
                }
            },
            1000,
            false
        );
    }

    /**
     * Whether the given vault path is the working tree file shown on the b
     * side. `bFile` is relative to the repository, which may differ from the
     * vault root.
     */
    isWorkingTreeBFile(vaultPath: string): boolean {
        if (
            this.state?.bFile == undefined ||
            this.state.bRef != undefined ||
            !this.plugin.gitManager
        ) {
            return false;
        }
        return (
            vaultPath ===
            this.plugin.gitManager.getRelativeVaultPath(this.state.bFile)
        );
    }

    /**
     * Moves the existing editors to the document of another window. The
     * editors mount their styles and DOM observers only in the document they
     * got created in, so their content would not be rendered in the new
     * window otherwise.
     *
     * @param win The window, the view got moved to.
     */
    private migrateToWindow(win: Window): void {
        if (!this.mergeView) return;
        // Mount the styles and observers of both editors in the new window
        this.mergeView.a.setRoot(win.document);
        this.mergeView.b.setRoot(win.document);
        // Recreate the scrollbars, so their observers belong to the new window
        this.horizontalScroll?.destroy();
        this.horizontalScroll = new SplitDiffHorizontalScroll(
            this.mergeView,
            this.containerEl.children[1] as HTMLElement
        );
    }

    getViewType(): string {
        return SPLIT_DIFF_VIEW_CONFIG.type;
    }

    getDisplayText(): string {
        if (this.state?.bFile != null) {
            let fileName = this.state.bFile.split("/").last();
            if (fileName?.endsWith(".md")) fileName = fileName.slice(0, -3);
            let suffix: string;
            if (this.state.bRef == undefined) {
                suffix = " (Working Tree)";
            } else if (this.state.bRef == "") {
                suffix = " (Index)";
            } else {
                suffix = "(" + this.state.bRef.substring(0, 7) + ")";
            }

            return `Diff: ${fileName} ${suffix}`;
        }
        return SPLIT_DIFF_VIEW_CONFIG.name;
    }

    getIcon(): string {
        return SPLIT_DIFF_VIEW_CONFIG.icon;
    }

    async setState(state: DiffViewState, _: ViewStateResult): Promise<void> {
        this.state = state;

        if (Platform.isMobile) {
            //Update view title on mobile only to show the file name of the diff
            this.leaf.view.titleEl.textContent = this.getDisplayText();
        }
        await super.setState(state, _);

        await this.createMergeView();
    }

    getState(): Record<string, unknown> {
        return this.state;
    }

    onClose(): Promise<void> {
        this.closed = true;
        this.pendingRecreate = false;
        this.pendingRefUpdate = false;
        this.pendingModifiableUpdate = false;
        this.horizontalScroll?.destroy();
        this.horizontalScroll = undefined;
        this.mergeView?.destroy();
        this.mergeView = undefined;
        window.clearInterval(this.intervalRef);
        return super.onClose();
    }

    async onOpen(): Promise<void> {
        this.closed = false;
        await this.createMergeView();
        return super.onOpen();
    }

    private flushPendingRefresh(): void {
        if (this.closed || this.refreshing) return;
        if (this.pendingRecreate) {
            this.pendingRecreate = false;
            this.pendingRefUpdate = false;
            this.pendingModifiableUpdate = false;
            this.createMergeView().catch(console.error);
            return;
        }
        if (this.pendingRefUpdate) {
            this.pendingRefUpdate = false;
            this.updateRefEditors().catch(console.error);
            return;
        }
        if (this.pendingModifiableUpdate) {
            this.pendingModifiableUpdate = false;
            this.updateModifiableEditor().catch(console.error);
        }
    }

    /**
     * 重新同步当前差异视图；若尚未成功构建 MergeView 则重建，否则刷新两侧内容并重新测量布局。
     */
    async refreshContent(): Promise<void> {
        if (this.closed) return;
        if (!this.mergeView || this.indexUnmerged) {
            await this.createMergeView();
            return;
        }
        await this.updateRefEditors();
        if (this.state?.bRef == undefined) {
            await this.updateModifiableEditor();
        }
        if (this.mergeView) {
            this.mergeView.a.requestMeasure();
            this.mergeView.b.requestMeasure();
            this.horizontalScroll?.scheduleUpdate();
        }
    }

    async gitShow(commitHash: string, file: string): Promise<string> {
        try {
            return await (this.plugin.gitManager as SimpleGit).show(
                commitHash,
                file,
                false
            );
        } catch (error) {
            if (error instanceof GitError) {
                if (
                    commitHash === "" &&
                    error.message.includes(
                        "is in the index, but not at stage 0"
                    )
                ) {
                    this.indexUnmerged = true;
                    // An unmerged file has no stage 0 entry. Compare with our
                    // side, or an empty file if our side deleted it.
                    try {
                        return await this.plugin.gitManager.show(
                            ":2",
                            file,
                            false
                        );
                    } catch (stageError) {
                        if (
                            stageError instanceof GitError &&
                            stageError.message.includes(
                                "is in the index, but not at stage 2"
                            )
                        ) {
                            return "";
                        }
                        throw stageError;
                    }
                }
                if (
                    error.message.includes("does not exist") ||
                    error.message.includes("unknown revision or path") ||
                    error.message.includes("exists on disk, but not in") ||
                    error.message.includes("fatal: bad object")
                ) {
                    // Occurs when trying to run diff with an object that's actually a nested respository
                    if (error.message.includes("fatal: bad object")) {
                        this.plugin.displayError(error.message);
                    }
                    // If the file does not exist in the commit, return an empty string
                    return "";
                }
            }
            throw error;
        }
    }

    async bShouldBeEditable(): Promise<boolean> {
        if (this.state.bRef != undefined) {
            return false;
        }
        const bVaultPath = this.plugin.gitManager.getRelativeVaultPath(
            this.state.bFile
        );
        return await this.app.vault.adapter.exists(bVaultPath);
    }

    async updateModifiableEditor() {
        if (this.closed || !this.mergeView) return;
        if (this.refreshing) {
            this.pendingModifiableUpdate = true;
            return;
        }
        const bEditor = this.mergeView.b;

        this.refreshing = true;
        try {
            const newContent = await this.app.vault.adapter.read(
                this.plugin.gitManager.getRelativeVaultPath(this.state.bFile)
            );
            if (this.closed || !this.mergeView) return;
            const changes = computeTextChanges(
                bEditor.state.doc.toString(),
                newContent
            );
            if (changes.length > 0) {
                const transaction = bEditor.state.update({
                    changes,
                    // The remote annotation is used to mark that change as external
                    // so the new state is not written back to the file, because it
                    // just came from the file system
                    annotations: [Transaction.remote.of(true)],
                });
                bEditor.dispatch(transaction);
            }
        } finally {
            this.refreshing = false;
            this.flushPendingRefresh();
        }
    }

    /**
     * Only update the editors which show a file state of some git ref ike HEAD or index and not the current working tree.
     * So only the non editable editors.
     */
    async updateRefEditors() {
        if (this.closed || !this.mergeView) return;
        if (this.refreshing) {
            this.pendingRefUpdate = true;
            return;
        }
        const aEditor = this.mergeView.a;
        const bEditor = this.mergeView.b;

        this.refreshing = true;
        try {
            const aText = await this.gitShow(this.state.aRef, this.state.aFile);

            let bText: string | undefined;
            if (this.state.bRef != undefined) {
                bText = await this.gitShow(this.state.bRef, this.state.bFile);
            }
            if (this.closed || !this.mergeView) return;
            if (this.indexUnmerged) {
                this.pendingRecreate = true;
                return;
            }
            const aChanges = computeTextChanges(
                aEditor.state.doc.toString(),
                aText
            );
            if (aChanges.length > 0) {
                const aTransaction = aEditor.state.update({
                    changes: aChanges,
                });
                aEditor.dispatch(aTransaction);
            }

            if (bText != undefined) {
                const bChanges = computeTextChanges(
                    bEditor.state.doc.toString(),
                    bText
                );
                if (bChanges.length > 0) {
                    const bTransaction = bEditor.state.update({
                        changes: bChanges,
                    });
                    bEditor.dispatch(bTransaction);
                }
            }
        } finally {
            this.refreshing = false;
            this.flushPendingRefresh();
        }
    }

    renderButtons(container: Element): HTMLElement {
        const contentEl = container.createDiv();

        const stageButton = contentEl.createDiv();
        stageButton.addClass("clickable-icon");
        stageButton.setAttr(
            "aria-label",
            this.state.bRef == undefined ? "Stage hunk" : "Unstage hunk"
        );
        setIcon(stageButton, this.state.bRef == undefined ? "plus" : "minus");

        stageButton.onmousedown = async (_) => {
            const bEditor = this.mergeView!.b;
            const aEditor = this.mergeView!.a;
            const chunks = getChunks(bEditor.state)!;
            const index = contentEl.parentElement?.indexOf(contentEl);

            const chunk = chunks.chunks[index!]!;

            const rawHunk = rawHunkFromChunk(
                chunk,
                aEditor.state.doc,
                bEditor.state.doc
            );
            const hunk = rawHunksToHunks(
                this.mergeView!.a.state.doc.toString(),
                this.mergeView!.b.state.doc.toString(),
                [rawHunk]
            )[0]!;

            const patch =
                Hunks.createPatch(
                    this.state.bFile,
                    [hunk],
                    "100644",
                    this.state.bRef != undefined
                ).join("\n") + "\n";
            await (this.plugin.gitManager as SimpleGit).applyPatch(patch);

            this.plugin.app.workspace.trigger("obsidian-git:refresh");
        };

        if (this.state.bRef == undefined) {
            const resetButton = contentEl.createDiv();
            resetButton.addClass("clickable-icon");
            resetButton.setAttr("aria-label", "Reset hunk");
            setIcon(resetButton, "undo");
            resetButton.onmousedown = (_) => {
                const source = this.mergeView!.a;
                const dest = this.mergeView!.b;
                const chunks = getChunks(dest.state)!;
                const index = contentEl.parentElement?.indexOf(contentEl);

                const chunk = chunks.chunks[index!];

                if (chunk) {
                    const srcFrom = chunk.fromA;
                    const srcTo = chunk.toA;
                    const destFrom = chunk.fromB;
                    const destTo = chunk.toB;
                    let insert = source.state.sliceDoc(
                        srcFrom,
                        Math.max(srcFrom, srcTo - 1)
                    );
                    if (srcFrom != srcTo && destTo <= dest.state.doc.length)
                        insert += source.state.lineBreak;
                    dest.dispatch({
                        changes: {
                            from: destFrom,
                            to: Math.min(dest.state.doc.length, destTo),
                            insert,
                        },
                        userEvent: "revert",
                    });
                }
            };
        }

        // Prevent the default revert behavior by codemirror to apply
        contentEl.onmousedown = (event) => {
            event.preventDefault();
            event.stopPropagation();
        };
        return contentEl;
    }

    /**
     * Whether the file of this diff can be opened in a normal editor.
     */
    canOpenSourceFile(): boolean {
        return (
            this.mergeView !== undefined &&
            getSourceFile(this.plugin, this.state?.bFile) !== undefined
        );
    }

    /**
     * Opens the working tree file at the line of the cursor in the last
     * focused diff editor.
     */
    async openSourceFileAtCursor(): Promise<void> {
        if (!this.mergeView) return;
        // Use the cursor of the editor, which got focused last
        const editor =
            this.lastFocusedSide == "a" ? this.mergeView.a : this.mergeView.b;
        await this.openSourceFileAtPos(
            this.lastFocusedSide,
            editor.state.selection.main.head
        );
    }

    /**
     * Opens the working tree file at the line matching the given position.
     *
     * @param side The diff side the position belongs to.
     * @param pos The document position in the editor of that side.
     */
    async openSourceFileAtPos(side: "a" | "b", pos: number): Promise<void> {
        const file = getSourceFile(this.plugin, this.state.bFile);
        if (!this.mergeView || !file) return;

        const aDoc = this.mergeView.a.state.doc;
        const bDoc = this.mergeView.b.state.doc;
        const doc = side == "a" ? aDoc : bDoc;
        let line = doc.lineAt(Math.min(pos, doc.length)).number;

        // Map lines of the old side to the b side with the shown chunks
        if (side == "a") {
            const chunks =
                getChunks(this.mergeView.b.state)?.chunks ??
                Chunk.build(aDoc, bDoc);
            line = mapLineThroughChunks(chunks, aDoc, bDoc, line, "a");
        }

        // The b side is not the working tree, so map it to the current file
        if (this.state.bRef != undefined) {
            const workingTreeText = await this.app.vault.read(file);
            line = mapLineBetweenTexts(bDoc.toString(), workingTreeText, line);
        }

        await openFileAtLine(this.plugin, file, line);
    }

    /**
     * Adds the item to open the source file at the clicked line to the diff
     * context menu.
     *
     * @param side The diff side of the editor showing the menu.
     * @returns The context menu items callback for that side.
     */
    private sourceFileMenuItems(side: "a" | "b") {
        return (menu: Menu, _: EditorView, pos: number) => {
            menu.addItem((item) =>
                item
                    .setTitle("Open in editor at this line")
                    .setIcon("file-input")
                    .setDisabled(!this.canOpenSourceFile())
                    .onClick(() =>
                        this.openSourceFileAtPos(side, pos).catch((e) =>
                            this.plugin.displayError(e)
                        )
                    )
            );
            menu.addItem((item) => lineWrappingMenuItem(this.plugin, item));
        };
    }

    /**
     * Returns the line wrapping extension matching the setting.
     */
    private lineWrappingExtension() {
        return this.plugin.settings.diffLineWrapping
            ? EditorView.lineWrapping
            : [];
    }

    /**
     * Applies the line wrapping setting to both editors. Without wrapping,
     * the editors scroll horizontally with synchronized scrollbars.
     */
    applyLineWrapping(): void {
        this.contentEl.toggleClass(
            "git-diff-no-wrap",
            !this.plugin.settings.diffLineWrapping
        );
        if (!this.mergeView) return;
        // Reconfigure both editors, so unsaved edits and the cursor are kept
        for (const editor of [this.mergeView.a, this.mergeView.b]) {
            editor.dispatch({
                effects: this.lineWrappingCompartment.reconfigure(
                    this.lineWrappingExtension()
                ),
            });
        }
        this.horizontalScroll?.scheduleUpdate();
    }

    /**
     * Creates the extensions, which differ between the two diff editors.
     *
     * @param side The diff side of the editor.
     * @returns The context menu and focus tracking extensions of that side.
     */
    private sideExtensions(side: "a" | "b") {
        return [
            diffContextMenu(this.sourceFileMenuItems(side)),
            // Remember the side to resolve the cursor for the command
            EditorView.domEventHandlers({
                focus: () => {
                    this.lastFocusedSide = side;
                },
            }),
            // Content changes may change the horizontal scroll width
            EditorView.updateListener.of((update) => {
                if (update.geometryChanged) {
                    this.horizontalScroll?.scheduleUpdate();
                }
            }),
        ];
    }

    async createMergeView() {
        if (
            this.closed ||
            !this.state?.aFile ||
            !this.state?.bFile ||
            !this.plugin.gitManager
        ) {
            return;
        }
        if (this.refreshing) {
            this.pendingRecreate = true;
            return;
        }

        this.refreshing = true;
        try {
            // cleanup
            this.horizontalScroll?.destroy();
            this.horizontalScroll = undefined;
            this.mergeView?.destroy();
            this.mergeView = undefined;
            const container = this.containerEl.children[1]!;
            container.empty();

            // new

            this.contentEl.addClass("git-split-diff-view", "git-diff");
            this.contentEl.toggleClass(
                "git-diff-no-wrap",
                !this.plugin.settings.diffLineWrapping
            );
            this.bIsEditable = await this.bShouldBeEditable();
            this.indexUnmerged = false;

            const aText = await this.gitShow(this.state.aRef, this.state.aFile);

            let bText: string;
            if (this.state.bRef != undefined) {
                bText = await this.gitShow(this.state.bRef, this.state.bFile);
            } else {
                const bVaultPath = this.plugin.gitManager.getRelativeVaultPath(
                    this.state.bFile
                );
                if (await this.app.vault.adapter.exists(bVaultPath)) {
                    bText = await this.app.vault.adapter.read(bVaultPath);
                } else {
                    bText = "";
                }
            }
            if (this.closed) return;

            const basicExtensions = [
                lineNumbers(),
                highlightSelectionMatches(),
                drawSelection(),
                keymap.of([...standardKeymap, indentWithTab]),
                history(),
                search(),
                this.lineWrappingCompartment.of(this.lineWrappingExtension()),
            ];

            const autoSavePlugin = ViewPlugin.define((view) => ({
                update: (update) => {
                    if (
                        update.docChanged &&
                        !update.transactions.some((tr) =>
                            tr.annotation(Transaction.remote)
                        )
                    ) {
                        const lhsContent = view.state.doc.toString();
                        this.fileSaveDebouncer(lhsContent);
                    }
                },
            }));

            const aState = {
                doc: aText,
                extensions: [
                    ...basicExtensions,
                    ...this.sideExtensions("a"),
                    EditorState.readOnly.of(true),
                    readOnlyEditorTheme,
                ],
            };

            const bExtensions = [
                ...basicExtensions,
                ...this.sideExtensions("b"),
            ];

            // Only make the editor modifiable when viewing the working tree version
            if (!this.bIsEditable) {
                bExtensions.push(
                    EditorState.readOnly.of(true),
                    readOnlyEditorTheme
                );
            } else {
                bExtensions.push(autoSavePlugin);
            }

            const bState = {
                doc: bText,
                extensions: bExtensions,
            };

            container.addClasses([
                "cm-s-obsidian",
                "mod-cm6",
                "markdown-source-view",
                "cm-content",
            ]);

            const showButtons =
                this.plugin.gitManager instanceof SimpleGit &&
                !this.indexUnmerged &&
                (this.state.bRef === undefined || this.state.bRef === "");

            this.mergeView = new MergeView({
                b: bState,
                a: aState,
                collapseUnchanged: {
                    minSize: 6,
                    margin: 4,
                },
                renderRevertControl: showButtons
                    ? () => this.renderButtons(container)
                    : undefined,
                revertControls: showButtons ? "a-to-b" : undefined,
                diffConfig: {
                    timeout: getSplitDiffTimeout(
                        this.plugin.settings.diffTimeout,
                        this.bIsEditable
                    ),
                },
                parent: container,
                root: container.doc,
            });
            // The scrollbars stick to the bottom of the vertically scrolling container
            this.horizontalScroll = new SplitDiffHorizontalScroll(
                this.mergeView,
                container as HTMLElement
            );
        } finally {
            this.refreshing = false;
            this.flushPendingRefresh();
        }
    }
}
