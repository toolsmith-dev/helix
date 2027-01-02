import { useCallback, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { Pencil, Plus, Trash2, X, Zap } from "lucide-react";
import type { ChatMacro } from "../types";
import {
  createChatMacro,
  deleteChatMacro,
  listChatMacros,
  updateChatMacro,
} from "../api";
import { Button } from "./ui/button";
import { Input } from "./ui/input";

export const CHAT_MACROS_CHANGED_EVENT = "helix:chat-macros-changed";

export function notifyChatMacrosChanged() {
  window.dispatchEvent(new CustomEvent(CHAT_MACROS_CHANGED_EVENT));
}

export default function ChatMacrosSettingsPanel() {
  const { t } = useTranslation("settings");
  const [macros, setMacros] = useState<ChatMacro[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [isModalOpen, setIsModalOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [trigger, setTrigger] = useState("");
  const [description, setDescription] = useState("");
  const [template, setTemplate] = useState("");
  const [saving, setSaving] = useState(false);

  const load = async () => {
    setLoading(true);
    setError(null);
    try {
      const list = await listChatMacros();
      setMacros(list);
    } catch (e) {
      setError(String(e));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, []);

  const closeModal = useCallback(() => {
    setIsModalOpen(false);
    setEditingId(null);
    setTrigger("");
    setDescription("");
    setTemplate("");
    setError(null);
  }, []);

  const openAddModal = () => {
    setEditingId(null);
    setTrigger("");
    setDescription("");
    setTemplate("");
    setError(null);
    setIsModalOpen(true);
  };

  const openEditModal = (macro: ChatMacro) => {
    setEditingId(macro.id);
    setTrigger(macro.trigger);
    setDescription(macro.description);
    setTemplate(macro.template);
    setError(null);
    setIsModalOpen(true);
  };

  useEffect(() => {
    if (!isModalOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) {
        e.preventDefault();
        e.stopPropagation();
        closeModal();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isModalOpen, closeModal]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!trigger.trim() || !template.trim()) {
      setError("Trigger and macro text are required.");
      return;
    }
    setSaving(true);
    setError(null);
    try {
      if (editingId) {
        await updateChatMacro(editingId, trigger, description, template);
      } else {
        await createChatMacro(trigger, description, template);
      }
      closeModal();
      await load();
      notifyChatMacrosChanged();
    } catch (err) {
      setError(String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (macro: ChatMacro) => {
    setError(null);
    try {
      await deleteChatMacro(macro.id);
      await load();
      notifyChatMacrosChanged();
    } catch (err) {
      setError(String(err));
    }
  };

  return (
    <div className="space-y-5">
      <div className="flex items-start justify-between gap-3 border-b border-border/60 pb-3">
        <div className="space-y-0.5">
          <div className="flex items-center gap-2">
            <Zap className="h-4 w-4 text-primary" />
            <h4 className="text-sm font-medium text-foreground">
              {t("macros.title")}
            </h4>
          </div>
          <p className="text-xs text-muted-foreground">
            Define reusable shortcuts you can insert in any chat by typing{" "}
            <code className="px-1 py-0.5 rounded bg-muted font-mono text-[11px]">
              !trigger
            </code>
            . Use{" "}
            <code className="px-1 py-0.5 rounded bg-muted font-mono text-[11px]">
              {"{{args}}"}
            </code>{" "}
            to substitute extra text you type after the macro chip.
          </p>
        </div>
        <Button
          type="button"
          size="sm"
          onClick={openAddModal}
          data-testid="macros-add-header-btn"
        >
          <Plus className="h-3.5 w-3.5" />
          {t("macros.addMacro")}
        </Button>
      </div>

      {!isModalOpen && error && (
        <div
          className="p-2.5 text-xs rounded-md bg-destructive/15 text-destructive border border-destructive/30"
          role="alert"
        >
          {error}
        </div>
      )}

      <div className="space-y-2">
        <div className="flex items-center justify-between gap-2">
          <h4 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
            {t("macros.savedMacros", { count: macros.length })}
          </h4>
        </div>

        {loading ? (
          <div className="text-xs text-muted-foreground py-6 text-center">
            {t("macros.loading")}
          </div>
        ) : macros.length === 0 ? (
          <div className="py-8 px-4 text-center space-y-2.5">
            <p className="text-xs text-muted-foreground">
              No global macros yet. Create reusable prompt shortcuts once, then
              type <code className="font-mono">!</code> in any chat to attach
              them as a chip.
            </p>
            <Button type="button" size="sm" onClick={openAddModal}>
              <Plus className="h-3.5 w-3.5" />
              {t("macros.addFirstMacro")}
            </Button>
          </div>
        ) : (
          <div className="space-y-1.5">
            {macros.map((macro) => (
              <div
                key={macro.id}
                className="rounded-lg border border-border/70 bg-card/60 px-3 py-2.5 flex items-start justify-between gap-3"
              >
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="font-mono text-xs font-semibold text-primary">
                      !{macro.trigger}
                    </span>
                    {macro.description && (
                      <span className="text-xs text-muted-foreground">
                        {macro.description}
                      </span>
                    )}
                  </div>
                  <p className="text-xs text-foreground/90 whitespace-pre-wrap break-words line-clamp-3">
                    {macro.template}
                  </p>
                </div>
                <div className="flex items-center gap-1 shrink-0">
                  <button
                    type="button"
                    aria-label={`Edit !${macro.trigger}`}
                    onClick={() => openEditModal(macro)}
                    className="p-1.5 rounded hover:bg-accent text-muted-foreground hover:text-foreground transition-colors"
                  >
                    <Pencil className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    aria-label={`Delete !${macro.trigger}`}
                    onClick={() => void handleDelete(macro)}
                    className="p-1.5 rounded hover:bg-destructive/15 text-muted-foreground hover:text-destructive transition-colors"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {isModalOpen &&
        createPortal(
          <div
            className="fixed inset-0 z-[60] flex items-center justify-center bg-black/60 backdrop-blur-xs p-2 sm:p-4"
            onMouseDown={(e) => {
              if (e.target === e.currentTarget) closeModal();
            }}
          >
            <div
              role="dialog"
              aria-modal="true"
              aria-label={editingId ? "Edit macro" : "Add macro"}
              className="w-full max-w-lg max-h-[92dvh] sm:max-h-[85dvh] flex flex-col bg-card text-card-foreground border border-border rounded-xl shadow-2xl overflow-hidden"
            >
              <div className="px-4 sm:px-5 py-3.5 sm:py-4 border-b border-border flex items-center justify-between gap-2 shrink-0">
                <div className="flex items-center gap-2.5 min-w-0">
                  <div className="h-8 w-8 rounded-lg bg-primary/10 text-primary flex items-center justify-center shrink-0">
                    <Zap className="h-4 w-4" />
                  </div>
                  <div className="min-w-0">
                    <h2 className="text-sm font-semibold leading-tight truncate">
                      {editingId ? "Edit Macro" : "Add Macro"}
                    </h2>
                    <p className="text-xs text-muted-foreground truncate">
                      Insert this shortcut in any chat with !trigger
                    </p>
                  </div>
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  aria-label="Close macro modal"
                  onClick={closeModal}
                  className="h-9 w-9 sm:h-7 sm:w-7 shrink-0"
                >
                  <X className="h-4 w-4" />
                </Button>
              </div>

              <form
                onSubmit={(e) => void handleSubmit(e)}
                className="flex-1 overflow-y-auto px-4 sm:px-5 py-4 space-y-3.5"
              >
                <div>
                  <label
                    htmlFor="macro-trigger-input"
                    className="block text-xs font-medium mb-1"
                  >
                    Trigger
                  </label>
                  <div className="relative">
                    <span className="absolute left-2.5 top-1/2 -translate-y-1/2 text-xs font-mono text-muted-foreground">
                      !
                    </span>
                    <Input
                      id="macro-trigger-input"
                      autoFocus
                      value={trigger}
                      onChange={(e) => setTrigger(e.target.value)}
                      placeholder="mergerelease"
                      className="pl-6 h-9 text-xs font-mono"
                    />
                  </div>
                </div>

                <div>
                  <label
                    htmlFor="macro-description-input"
                    className="block text-xs font-medium mb-1"
                  >
                    Description{" "}
                    <span className="text-muted-foreground font-normal">
                      (optional)
                    </span>
                  </label>
                  <Input
                    id="macro-description-input"
                    value={description}
                    onChange={(e) => setDescription(e.target.value)}
                    placeholder="Shown in the ! autocomplete menu"
                    className="h-9 text-xs"
                  />
                  <p className="text-[11px] text-muted-foreground mt-1">
                    Menu label only — not sent to the agent.
                  </p>
                </div>

                <div>
                  <div className="flex items-center justify-between gap-2 mb-1">
                    <label
                      htmlFor="macro-template-input"
                      className="block text-xs font-medium"
                    >
                      Prompt Template
                    </label>
                    <button
                      type="button"
                      onClick={() =>
                        setTemplate((prev) => {
                          if (!prev) return "{{args}}";
                          return /\s$/.test(prev)
                            ? `${prev}{{args}}`
                            : `${prev} {{args}}`;
                        })
                      }
                      className="text-[11px] font-mono text-primary hover:underline"
                    >
                      + Insert {"{{args}}"}
                    </button>
                  </div>
                  <textarea
                    id="macro-template-input"
                    value={template}
                    onChange={(e) => setTemplate(e.target.value)}
                    placeholder="e.g. Commit, merge to main, and tag release {{args}}"
                    rows={5}
                    className="w-full rounded-md border border-input bg-background px-2.5 py-2 text-xs focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring resize-y"
                  />
                  <p className="text-[11px] text-muted-foreground mt-1">
                    Write the full message sent to the agent. Place{" "}
                    <code className="font-mono">{"{{args}}"}</code> where extra
                    text typed after the chip should go (otherwise extra text is
                    appended at the end).
                  </p>
                  {template.trim() && (
                    <div className="mt-2 rounded-md border border-border/70 bg-muted/30 px-2.5 py-2 text-[11px] space-y-1">
                      <div className="font-medium text-muted-foreground">
                        Preview{" "}
                        {template.includes("{{args}}") ? (
                          <span>
                            (extra text replaces{" "}
                            <code className="font-mono text-primary">
                              {"{{args}}"}
                            </code>
                            )
                          </span>
                        ) : (
                          <span>(sent to agent)</span>
                        )}
                      </div>
                      <div className="text-foreground whitespace-pre-wrap break-words">
                        {template.split(/(\{\{args\}\})/g).map((part, idx) =>
                          part === "{{args}}" ? (
                            <code
                              key={idx}
                              className="px-1 py-0.5 rounded bg-primary/15 text-primary font-mono text-[10px]"
                            >
                              {"{{args}}"}
                            </code>
                          ) : (
                            <span key={idx}>{part}</span>
                          ),
                        )}
                      </div>
                      {template.trim() === "{{args}}" && (
                        <div className="text-amber-600 dark:text-amber-400">
                          Tip: add your prompt text around{" "}
                          <code className="font-mono">{"{{args}}"}</code> (for
                          example:{" "}
                          <code className="font-mono">
                            Commit, merge, and tag {"{{args}}"}
                          </code>
                          ).
                        </div>
                      )}
                    </div>
                  )}
                </div>

                {error && (
                  <div
                    className="p-2.5 text-xs rounded-md bg-destructive/15 text-destructive border border-destructive/30"
                    role="alert"
                  >
                    {error}
                  </div>
                )}

                <div className="flex items-center justify-end gap-2 pt-2 border-t border-border/60">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={closeModal}
                  >
                    Cancel
                  </Button>
                  <Button type="submit" size="sm" disabled={saving}>
                    {editingId ? "Save Changes" : "Save Macro"}
                  </Button>
                </div>
              </form>
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
}
