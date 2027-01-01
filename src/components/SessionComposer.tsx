import {
  useRef,
  type ClipboardEvent,
  type FormEvent,
  type KeyboardEvent,
  type MutableRefObject,
  type ReactNode,
  type RefObject,
} from "react";
import { useTranslation } from "react-i18next";
import {
  ArrowUp,
  FileCode2,
  FileText,
  Loader2,
  Paperclip,
  Search,
  Sparkles,
  Terminal,
  X,
  Zap,
} from "lucide-react";
import type {
  AgentSkill,
  ChatMacro,
  PromptAttachment,
} from "../types";
import type { SlashCommandItem } from "../utils/slashCommands";
import {
  extractClipboardFiles,
  formatFileSize,
  isImageAttachment,
} from "../utils/attachments";
import { cn } from "../lib/utils";
import AttachmentThumbnail from "./AttachmentThumbnail";
import LiveTranscriptPreview from "./LiveTranscriptPreview";
import UnifiedModelPicker, {
  type UnifiedModelPickerProps,
} from "./UnifiedModelPicker";
import VoiceInputButton, {
  type VoiceInputHandle,
  type VoiceInputState,
} from "./VoiceInputButton";
import { Button } from "./ui/button";
import {
  WorkflowActiveChip,
  type WorkflowActiveChipProps,
} from "./workflows/WorkflowActiveChip";
import {
  CaptainProjectTargetChip,
  type CaptainProjectTargetChipProps,
} from "./captain/CaptainDispatchTargetControl";

export {
  WorkflowActiveChip,
  type WorkflowActiveChipProps,
  CaptainProjectTargetChip,
  type CaptainProjectTargetChipProps,
};

export interface SessionComposerProps {
  /** Ref for the outer composer menu container (used for click-outside closing). */
  composerMenuRef?: RefObject<HTMLDivElement | null>;
  /** Ref for the textarea element. */
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  /** Optional ref for the hidden file input element. */
  fileInputRef?: RefObject<HTMLInputElement | null>;
  /** Optional id for the textarea element. */
  textareaId?: string;
  /** Optional accessible name for the textarea element. */
  textareaAriaLabel?: string;
  /** Optional data-testid for the textarea element. */
  textareaTestId?: string;
  /** Optional data-testid for the form element. */
  formTestId?: string;
  /** Optional data-testid for the hidden file input element. */
  fileInputTestId?: string;
  /** Optional data-testid for the attach button. */
  attachButtonTestId?: string;
  /** Optional data-testid for the submit button. */
  submitButtonTestId?: string;

  /** Current composer text value. */
  input: string;
  placeholder: string;
  onInputChange: (nextValue: string, selectionStart: number) => void;
  onCursorChange: (selectionStart: number) => void;
  onKeyDown: (e: KeyboardEvent<HTMLTextAreaElement>) => void;
  onFocus?: () => void;
  onClearInput: () => void;
  onSubmit: () => void;

  /** Whether the textarea / clear button / submit are disabled. */
  disabled?: boolean;
  disableClear?: boolean;
  isSubmitting?: boolean;
  canSubmit?: boolean;
  submitAriaLabel?: string;
  submitTitle?: string;

  /** Visual layout states (used by SessionView tiles / mobile). */
  isInactiveTile?: boolean;
  isMobileCompactComposer?: boolean;
  isDraggingFiles?: boolean;
  onContainerClick?: () => void;

  /** Feature visibility toggles — hide ONLY irrelevant controls in specific modes (e.g. Plan & Brainstorm). */
  hideMcp?: boolean;
  hideTeamwork?: boolean;

  /** Attachments */
  attachments: PromptAttachment[];
  supportsImages?: boolean;
  onAttachFiles: (files: FileList | File[]) => void;
  onRemoveAttachment: (index: number) => void;
  onPreviewAttachment?: (att: PromptAttachment, label: string) => void;

  /** Attached chips (slash command, skill, macros) */
  attachedSlashCommand?: SlashCommandItem | null;
  onRemoveSlashCommand?: () => void;
  attachedSkill?: AgentSkill | null;
  onRemoveSkill?: () => void;
  attachedMacros?: ChatMacro[];
  onRemoveMacro?: (macroId: string) => void;

  /** Slash command popover (either custom slot or built-in list) */
  slashPopoverSlot?: ReactNode;
  isSlashOpen?: boolean;
  matchingSlashCommands?: SlashCommandItem[];
  selectedSlashIndex?: number;
  slashItemRefs?: MutableRefObject<Array<HTMLButtonElement | null>>;
  onSelectSlashCommand?: (cmd: SlashCommandItem) => void;
  onHoverSlashIndex?: (idx: number) => void;

  /** Chat Macros (!) popover */
  isMacroOpen?: boolean;
  matchingMacros?: ChatMacro[];
  selectedMacroIndex?: number;
  macroItemRefs?: MutableRefObject<Array<HTMLButtonElement | null>>;
  onSelectMacro?: (macro: ChatMacro) => void;
  onHoverMacroIndex?: (idx: number) => void;

  /** Agent Skills ($) popover */
  isSkillOpen?: boolean;
  matchingSkills?: AgentSkill[];
  selectedSkillIndex?: number;
  skillItemRefs?: MutableRefObject<Array<HTMLButtonElement | null>>;
  onSelectSkill?: (skill: AgentSkill) => void;
  onHoverSkillIndex?: (idx: number) => void;

  /** Captain workstream (#) popover slot */
  workstreamPopoverSlot?: ReactNode;

  /** Workspace Files (@) mention popover */
  isMentionOpen?: boolean;
  displayedFiles?: string[];
  fileSearchFilter?: string;
  onFileSearchFilterChange?: (next: string) => void;
  onMentionKeyDown?: (e: KeyboardEvent<HTMLInputElement>) => void;
  selectedFileIndex?: number;
  fileItemRefs?: MutableRefObject<Array<HTMLButtonElement | null>>;
  onSelectMentionFile?: (filePath: string) => void;
  onHoverMentionIndex?: (idx: number) => void;

  /** Voice input (all voice props are optional when voiceSupported is false) */
  voiceSupported?: boolean;
  voiceSessionId?: string;
  voiceLiveStreaming?: boolean;
  voiceInputRef?: RefObject<VoiceInputHandle | null>;
  voiceState?: VoiceInputState;
  showLiveTranscriptPreview?: boolean;
  onVoiceTranscript?: (transcript: string) => void;
  onVoiceNotice?: (notice: { kind: "info" | "error"; text: string }) => void;
  onVoiceStateChange?: (state: VoiceInputState) => void;

  /** Unified ACP Agent / Model / Thinking-Effort picker */
  modelPickerProps: UnifiedModelPickerProps;

  /** Extension slots for SessionView-specific controls */
  beforeFormSlot?: ReactNode;
  topSlot?: ReactNode;
  activeModifiersSlot?: ReactNode;
  workflowLaunchSlot?: ReactNode;
  /** Label shown above the composer textarea when it maps to a workflow's primary input. */
  primaryFieldLabel?: string | null;
  primaryFieldRequired?: boolean;
  middleChipsSlot?: ReactNode;
  inputRowRightSlot?: ReactNode;
  mcpControlSlot?: ReactNode;
  teamworkControlSlot?: ReactNode;
  dispatchTargetControlSlot?: ReactNode;
  rightToolbarPrefix?: ReactNode;
  submitSlot?: ReactNode;
}

function noopVoiceTranscript(_transcript: string): void {}

export default function SessionComposer({
  composerMenuRef,
  textareaRef,
  fileInputRef: externalFileInputRef,
  textareaId,
  textareaAriaLabel,
  textareaTestId,
  formTestId,
  fileInputTestId,
  attachButtonTestId,
  submitButtonTestId,
  input,
  placeholder,
  onInputChange,
  onCursorChange,
  onKeyDown,
  onFocus,
  onClearInput,
  onSubmit,
  disabled = false,
  disableClear = false,
  isSubmitting = false,
  canSubmit,
  submitAriaLabel,
  submitTitle,
  isInactiveTile = false,
  isMobileCompactComposer = false,
  isDraggingFiles = false,
  onContainerClick,
  hideMcp = false,
  hideTeamwork = false,
  attachments,
  supportsImages = true,
  onAttachFiles,
  onRemoveAttachment,
  onPreviewAttachment,
  attachedSlashCommand = null,
  onRemoveSlashCommand,
  attachedSkill = null,
  onRemoveSkill,
  attachedMacros = [],
  onRemoveMacro,
  slashPopoverSlot,
  isSlashOpen = false,
  matchingSlashCommands = [],
  selectedSlashIndex = 0,
  slashItemRefs,
  onSelectSlashCommand,
  onHoverSlashIndex,
  isMacroOpen = false,
  matchingMacros = [],
  selectedMacroIndex = 0,
  macroItemRefs,
  onSelectMacro,
  onHoverMacroIndex,
  isSkillOpen = false,
  matchingSkills = [],
  selectedSkillIndex = 0,
  skillItemRefs,
  onSelectSkill,
  onHoverSkillIndex,
  workstreamPopoverSlot,
  isMentionOpen = false,
  displayedFiles = [],
  fileSearchFilter = "",
  onFileSearchFilterChange,
  onMentionKeyDown,
  selectedFileIndex = 0,
  fileItemRefs,
  onSelectMentionFile,
  onHoverMentionIndex,
  voiceSupported = false,
  voiceSessionId,
  voiceLiveStreaming = false,
  voiceInputRef,
  voiceState,
  showLiveTranscriptPreview = false,
  onVoiceTranscript,
  onVoiceNotice,
  onVoiceStateChange,
  modelPickerProps,
  beforeFormSlot,
  topSlot,
  activeModifiersSlot,
  workflowLaunchSlot,
  primaryFieldLabel,
  primaryFieldRequired = false,
  middleChipsSlot,
  inputRowRightSlot,
  mcpControlSlot,
  teamworkControlSlot,
  dispatchTargetControlSlot,
  rightToolbarPrefix,
  submitSlot,
}: SessionComposerProps) {
  const { t } = useTranslation(["chat", "workflows"]);
  const internalFileInputRef = useRef<HTMLInputElement | null>(null);
  const effectiveFileInputRef = externalFileInputRef ?? internalFileInputRef;

  const hasDefaultContent = Boolean(
    input.trim() ||
      attachments.length > 0 ||
      attachedMacros.length > 0 ||
      attachedSkill !== null ||
      attachedSlashCommand !== null,
  );
  const resolvedCanSubmit =
    typeof canSubmit === "boolean" ? canSubmit : hasDefaultContent && !disabled && !isSubmitting;
  const resolvedSubmitLabel = submitAriaLabel ?? t("composer.send");
  const resolvedSubmitTitle = submitTitle ?? resolvedSubmitLabel;

  const handleFormSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    onSubmit();
  };

  const handlePaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = extractClipboardFiles(e.clipboardData);
    if (files.length > 0) {
      e.preventDefault();
      onAttachFiles(files);
    }
  };

  return (
    <>
      {slashPopoverSlot ??
        (isSlashOpen && matchingSlashCommands.length > 0 && (
          <div className="absolute bottom-full left-3 right-3 mb-1.5 rounded-lg border border-border bg-card text-card-foreground shadow-lg z-50 overflow-hidden flex flex-col">
            <div className="px-2.5 py-1.5 border-b border-border/70 bg-muted/30 flex items-center justify-between">
              <span className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                Slash Commands
              </span>
              <span className="text-[10px] font-mono text-muted-foreground">
                ({matchingSlashCommands.length})
              </span>
            </div>
            <div
              role="listbox"
              aria-label="Slash commands"
              className="max-h-56 overflow-y-auto p-1"
            >
              {matchingSlashCommands.map((cmd, idx) => {
                const isSelected = idx === selectedSlashIndex;
                return (
                  <button
                    key={cmd.name}
                    ref={(el) => {
                      if (slashItemRefs) {
                        slashItemRefs.current[idx] = el;
                      }
                    }}
                    type="button"
                    role="option"
                    tabIndex={-1}
                    aria-selected={isSelected}
                    onMouseDown={(e) => e.preventDefault()}
                    onMouseEnter={() => onHoverSlashIndex?.(idx)}
                    onClick={() => onSelectSlashCommand?.(cmd)}
                    className={cn(
                      "w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded text-left text-xs transition-colors",
                      isSelected
                        ? "bg-accent text-accent-foreground"
                        : "hover:bg-accent/60",
                    )}
                  >
                    <span className="font-mono font-medium flex items-center gap-1.5 whitespace-nowrap shrink-0">
                      /{cmd.name}
                      {cmd.source === "config" && (
                        <span className="px-1 py-0.5 rounded bg-success/15 text-success text-[9px] font-sans font-semibold">
                          Config
                        </span>
                      )}
                      {cmd.source === "helix" && (
                        <span className="px-1 py-0.5 rounded bg-primary/15 text-primary text-[9px] font-sans font-semibold">
                          Helix
                        </span>
                      )}
                      {cmd.source === "agent" && (
                        <span className="px-1 py-0.5 rounded bg-muted text-muted-foreground text-[9px] font-sans font-semibold">
                          Agent
                        </span>
                      )}
                      {cmd.source === "skill" && (
                        <span className="px-1 py-0.5 rounded bg-loop/15 text-loop text-[9px] font-sans font-semibold">
                          Skill
                        </span>
                      )}
                    </span>
                    {cmd.description && (
                      <span className="text-[11px] text-muted-foreground truncate">
                        {cmd.description}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        ))}

      {isMacroOpen && (
        <div className="absolute bottom-full left-3 right-3 mb-1.5 rounded-lg border border-border bg-card text-card-foreground shadow-lg z-50 overflow-hidden flex flex-col">
          <div className="px-2.5 py-1.5 border-b border-border/70 bg-muted/30 flex items-center justify-between">
            <span className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground flex items-center gap-1">
              <Zap className="h-3 w-3 text-primary" />
              Chat Macros
            </span>
            <span className="text-[10px] font-mono text-muted-foreground">
              ({matchingMacros.length})
            </span>
          </div>
          <div
            role="listbox"
            aria-label="Chat macros"
            className="max-h-56 overflow-y-auto p-1"
          >
            {matchingMacros.map((macro, idx) => {
              const isSelected = idx === selectedMacroIndex;
              return (
                <button
                  key={macro.id}
                  ref={(el) => {
                    if (macroItemRefs) {
                      macroItemRefs.current[idx] = el;
                    }
                  }}
                  type="button"
                  role="option"
                  tabIndex={-1}
                  aria-selected={isSelected}
                  onMouseDown={(e) => e.preventDefault()}
                  onMouseEnter={() => onHoverMacroIndex?.(idx)}
                  onClick={() => onSelectMacro?.(macro)}
                  className={cn(
                    "w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded text-left text-xs transition-colors",
                    isSelected
                      ? "bg-accent text-accent-foreground"
                      : "hover:bg-accent/60",
                  )}
                >
                  <div className="min-w-0 flex items-center gap-1.5">
                    <span className="font-mono font-semibold text-primary shrink-0">
                      !{macro.trigger}
                    </span>
                    {macro.description && (
                      <span className="text-muted-foreground truncate">
                        {macro.description}
                      </span>
                    )}
                  </div>
                  <span className="text-[11px] text-muted-foreground truncate max-w-[45%]">
                    {macro.template}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      )}

      {isSkillOpen && (
        <div className="absolute bottom-full left-3 right-3 mb-1.5 rounded-lg border border-border bg-card text-card-foreground shadow-lg z-50 overflow-hidden flex flex-col">
          <div className="px-2.5 py-1.5 border-b border-border/70 bg-muted/30 flex items-center justify-between">
            <span className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground flex items-center gap-1">
              <Sparkles className="h-3 w-3 text-loop" />
              Agent Skills
            </span>
            <span className="text-[10px] font-mono text-muted-foreground">
              ({matchingSkills.length})
            </span>
          </div>
          <div
            role="listbox"
            aria-label="Agent skills"
            className="max-h-56 overflow-y-auto p-1"
          >
            {matchingSkills.map((skill, idx) => {
              const isSelected = idx === selectedSkillIndex;
              return (
                <button
                  key={skill.skillKey}
                  ref={(el) => {
                    if (skillItemRefs) {
                      skillItemRefs.current[idx] = el;
                    }
                  }}
                  type="button"
                  role="option"
                  tabIndex={-1}
                  aria-selected={isSelected}
                  onMouseDown={(e) => e.preventDefault()}
                  onMouseEnter={() => onHoverSkillIndex?.(idx)}
                  onClick={() => onSelectSkill?.(skill)}
                  className={cn(
                    "w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded text-left text-xs transition-colors",
                    isSelected
                      ? "bg-accent text-accent-foreground"
                      : "hover:bg-accent/60",
                  )}
                >
                  <div className="min-w-0 flex items-center gap-1.5 shrink-0">
                    <span className="font-mono font-semibold text-loop whitespace-nowrap">
                      ${skill.name}
                    </span>
                    <span className="px-1 py-0.5 rounded bg-loop/15 text-loop text-[9px] font-sans font-semibold shrink-0">
                      {skill.scope === "project" ? "Project" : "Global"}
                    </span>
                  </div>
                  {skill.description && (
                    <span className="text-[11px] text-muted-foreground truncate">
                      {skill.description}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {workstreamPopoverSlot}

      {isMentionOpen && (
        <div className="absolute bottom-full left-3 right-3 mb-1.5 rounded-lg border border-border bg-card text-card-foreground shadow-lg z-50 overflow-hidden flex flex-col">
          <div className="px-2.5 py-2 border-b border-border/70 flex items-center justify-between gap-2 bg-muted/30">
            <div className="relative flex-1 max-w-xs">
              <Search className="h-3 w-3 text-muted-foreground absolute left-2 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                aria-label="Filter workspace files"
                placeholder="Filter files..."
                value={fileSearchFilter}
                onChange={(e) => onFileSearchFilterChange?.(e.target.value)}
                onKeyDown={onMentionKeyDown}
                className="w-full h-6 pl-6 pr-2 rounded border border-border bg-background text-xs placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-ring"
              />
            </div>
            <div className="flex items-center gap-1.5 shrink-0">
              <span className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                Workspace Files
              </span>
              <span className="text-[10px] font-mono text-muted-foreground">
                ({displayedFiles.length})
              </span>
            </div>
          </div>
          <div
            role="listbox"
            aria-label="Workspace files"
            className="max-h-56 overflow-y-auto p-1"
          >
            {displayedFiles.length === 0 ? (
              <div className="px-2.5 py-2 text-xs text-muted-foreground">
                No matching files
              </div>
            ) : (
              displayedFiles.map((filePath, idx) => {
                const isSelected = idx === selectedFileIndex;
                return (
                  <button
                    key={filePath}
                    ref={(el) => {
                      if (fileItemRefs) {
                        fileItemRefs.current[idx] = el;
                      }
                    }}
                    type="button"
                    role="option"
                    tabIndex={-1}
                    aria-selected={isSelected}
                    onMouseDown={(e) => e.preventDefault()}
                    onMouseEnter={() => onHoverMentionIndex?.(idx)}
                    onClick={() => onSelectMentionFile?.(filePath)}
                    className={cn(
                      "w-full flex items-center gap-2 px-2.5 py-1.5 rounded text-left text-xs font-mono transition-colors",
                      isSelected
                        ? "bg-accent text-accent-foreground"
                        : "hover:bg-accent/60",
                    )}
                  >
                    <FileCode2 className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                    <span className="truncate">{filePath}</span>
                  </button>
                );
              })
            )}
          </div>
        </div>
      )}

      {(() => {
        const formBlock = (
          <>
            {beforeFormSlot}
            <form
          data-testid={formTestId}
          data-composer-compact={isMobileCompactComposer ? "true" : "false"}
          className={cn(
            "transition-colors",
            isInactiveTile
              ? "rounded-lg border border-border/70 bg-card/60 hover:border-border"
              : isMobileCompactComposer
                ? "rounded-full border border-input bg-card/90 helix-glass-surface shadow-sm hover:border-border"
                : "rounded-xl border bg-card helix-glass-surface shadow-sm focus-within:ring-2 focus-within:ring-ring",
            isDraggingFiles
              ? "border-primary ring-2 ring-primary/40 bg-primary/[0.03]"
              : !isInactiveTile && !isMobileCompactComposer && "border-input",
          )}
          onSubmit={handleFormSubmit}
        >
          {showLiveTranscriptPreview && voiceState && (
            <LiveTranscriptPreview
              committed={voiceState.committedText}
              tentative={voiceState.tentativeText}
              levels={voiceState.levels}
              durationMs={voiceState.durationMs}
              phase={
                voiceState.phase === "transcribing"
                  ? "transcribing"
                  : "recording"
              }
              onCancel={() => voiceInputRef?.current?.discard()}
            />
          )}

          {topSlot}

          {!isInactiveTile && !isMobileCompactComposer && activeModifiersSlot && (
            <div
              data-testid="composer-active-modifiers-strip"
              aria-label={t("composer.activeModifiersAria")}
              className="flex flex-wrap items-center gap-1.5 px-2.5 sm:px-3 pt-2 pb-1.5 border-b border-border/60 min-w-0 max-w-full overflow-hidden"
            >
              {activeModifiersSlot}
            </div>
          )}

          {!isInactiveTile && !isMobileCompactComposer && workflowLaunchSlot}

          {(attachedSlashCommand !== null ||
            attachedSkill !== null ||
            attachedMacros.length > 0) && (
            <div className="flex flex-wrap gap-1.5 px-3 pt-2.5">
              {attachedSlashCommand && (
                <div
                  key={`cmd-${attachedSlashCommand.name}`}
                  title={
                    attachedSlashCommand.description ||
                    `/${attachedSlashCommand.name}`
                  }
                  className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md border border-info/30 bg-info/10 text-info text-xs max-w-[260px]"
                >
                  <Terminal className="h-3 w-3 shrink-0 opacity-85" />
                  <span className="font-mono font-medium truncate">
                    /{attachedSlashCommand.name}
                  </span>
                  <button
                    type="button"
                    aria-label={`Remove command /${attachedSlashCommand.name}`}
                    onClick={() => onRemoveSlashCommand?.()}
                    className="hover:text-foreground shrink-0"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </div>
              )}
              {attachedSkill && (
                <div
                  key={attachedSkill.skillKey}
                  title={attachedSkill.description || attachedSkill.name}
                  className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md border border-loop/30 bg-loop/10 text-loop text-xs max-w-[260px]"
                >
                  <Sparkles className="h-3 w-3 shrink-0 opacity-85" />
                  <span className="font-mono font-medium truncate">
                    ${attachedSkill.name}
                  </span>
                  <button
                    type="button"
                    aria-label={`Remove skill $${attachedSkill.name}`}
                    onClick={() => onRemoveSkill?.()}
                    className="hover:text-foreground shrink-0"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </div>
              )}
              {attachedMacros.map((macro) => (
                <div
                  key={macro.id}
                  title={macro.description || macro.template}
                  className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md border border-primary/25 bg-primary/10 text-primary text-xs max-w-[240px]"
                >
                  <Zap className="h-3 w-3 shrink-0 opacity-80" />
                  <span className="font-mono font-medium truncate">
                    !{macro.trigger}
                  </span>
                  <button
                    type="button"
                    aria-label={`Remove macro !${macro.trigger}`}
                    onClick={() => onRemoveMacro?.(macro.id)}
                    className="hover:text-foreground shrink-0"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </div>
              ))}
            </div>
          )}

          {middleChipsSlot}

          {attachments.length > 0 && (
            <div className="flex flex-wrap gap-1.5 px-3 pt-2.5">
              {attachments.map((att, idx) => {
                const isImg = isImageAttachment(att);
                const label = att.name ?? (isImg ? "image" : "file");
                const sizeText = formatFileSize(att.size);
                return (
                  <div
                    key={`${label}-${idx}`}
                    className="inline-flex items-center gap-1.5 px-2 py-1 rounded-md border border-border bg-muted/40 text-xs"
                  >
                    {isImg && onPreviewAttachment ? (
                      <button
                        type="button"
                        aria-label={`Preview ${label}`}
                        title={`Preview ${label}`}
                        onClick={() => onPreviewAttachment(att, label)}
                        className="inline-flex items-center gap-1.5 min-w-0 hover:text-foreground transition-colors cursor-pointer"
                      >
                        <AttachmentThumbnail
                          att={att}
                          alt={label}
                          className="h-5 w-5 rounded object-cover shrink-0"
                        />
                        <span className="max-w-[140px] truncate">{label}</span>
                        {sizeText && (
                          <span className="text-[10px] text-muted-foreground shrink-0">
                            {sizeText}
                          </span>
                        )}
                      </button>
                    ) : isImg ? (
                      <>
                        <AttachmentThumbnail
                          att={att}
                          alt={label}
                          className="h-5 w-5 rounded object-cover shrink-0"
                        />
                        <span className="max-w-[140px] truncate">{label}</span>
                        {sizeText && (
                          <span className="text-[10px] text-muted-foreground shrink-0">
                            {sizeText}
                          </span>
                        )}
                      </>
                    ) : (
                      <>
                        <FileText className="h-4 w-4 shrink-0 text-muted-foreground" />
                        <span className="max-w-[140px] truncate">{label}</span>
                        {sizeText && (
                          <span className="text-[10px] text-muted-foreground shrink-0">
                            {sizeText}
                          </span>
                        )}
                      </>
                    )}
                    <button
                      type="button"
                      aria-label={`Remove ${label}`}
                      onClick={() => onRemoveAttachment(idx)}
                      className="text-muted-foreground hover:text-foreground"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </div>
                );
              })}
            </div>
          )}

          {!isInactiveTile && !isMobileCompactComposer && workflowLaunchSlot && primaryFieldLabel && (
            <div
              data-testid="composer-primary-field-label"
              className="flex items-center gap-1 px-3 pt-2 pb-0 sm:px-3.5 text-[10.5px] font-semibold text-muted-foreground min-w-0"
            >
              <span className="truncate">{primaryFieldLabel}</span>
              {primaryFieldRequired ? (
                <span className="text-warning font-semibold" aria-hidden="true">
                  *
                </span>
              ) : (
                <span className="font-normal text-muted-foreground/80 whitespace-nowrap">
                  · {t("workflows:launchBar.optionalBadge")}
                </span>
              )}
            </div>
          )}
          <div
            onClick={() => {
              onContainerClick?.();
              textareaRef.current?.focus();
            }}
            className={cn(
              "flex gap-1.5 sm:gap-2 cursor-text min-w-0",
              isInactiveTile || isMobileCompactComposer
                ? "items-center"
                : "items-start",
              isInactiveTile
                ? "px-2.5 py-1.5"
                : isMobileCompactComposer
                  ? "px-3.5 py-1.5"
                  : activeModifiersSlot || workflowLaunchSlot
                    ? "px-3 pt-2 pb-1.5 sm:px-3.5 sm:pt-2.5 sm:pb-3"
                    : "px-3 pt-2.5 pb-1.5 sm:px-3.5 sm:pt-3 sm:pb-3",
            )}
          >
            <input
              ref={effectiveFileInputRef}
              data-testid={fileInputTestId}
              type="file"
              multiple
              className="hidden"
              onChange={(e) => {
                if (e.target.files) {
                  onAttachFiles(e.target.files);
                  e.target.value = "";
                }
              }}
            />
            <textarea
              ref={textareaRef}
              id={textareaId}
              data-testid={textareaTestId}
              aria-label={textareaAriaLabel}
              rows={1}
              spellCheck={true}
              data-allow-native-context-menu="true"
              disabled={disabled}
              className={cn(
                "flex-1 min-w-0 bg-transparent placeholder:text-muted-foreground focus:outline-none disabled:opacity-50 resize-none overflow-y-auto leading-relaxed whitespace-pre-wrap break-words",
                isInactiveTile
                  ? "text-xs max-h-24"
                  : isMobileCompactComposer
                    ? "text-base sm:text-sm min-h-[24px] max-h-[28px] overflow-hidden"
                    : "text-base sm:text-sm min-h-[24px] max-h-[200px]",
              )}
              onFocus={onFocus}
              placeholder={placeholder}
              value={input}
              onChange={(e) => {
                const next = e.target.value;
                onInputChange(next, e.target.selectionStart ?? next.length);
              }}
              onClick={(e) => {
                onCursorChange(
                  e.currentTarget.selectionStart ?? e.currentTarget.value.length,
                );
              }}
              onKeyUp={(e) => {
                onCursorChange(
                  e.currentTarget.selectionStart ?? e.currentTarget.value.length,
                );
              }}
              onKeyDown={onKeyDown}
              onPaste={handlePaste}
            />
            {((input.length > 0 && !disableClear) || inputRowRightSlot) && (
              <div
                data-testid="composer-corner-actions"
                className={cn(
                  "inline-flex items-center gap-0.5 shrink-0",
                  !isInactiveTile && !isMobileCompactComposer && "-mr-1 -mt-0.5",
                )}
              >
                {input.length > 0 && !disableClear && (
                  <button
                    type="button"
                    aria-label={t("composer.clearMessage")}
                    title={t("composer.clearMessage")}
                    onClick={(e) => {
                      e.stopPropagation();
                      onClearInput();
                    }}
                    className="h-7 w-7 inline-flex items-center justify-center rounded-lg shrink-0 text-muted-foreground hover:text-foreground hover:bg-accent/80 active:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60 transition-colors"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                )}
                {inputRowRightSlot}
              </div>
            )}
          </div>

          {!isInactiveTile && !isMobileCompactComposer && (
            <div
              data-testid="composer-bottom-toolbar"
              className="flex flex-nowrap items-center gap-1 sm:gap-1.5 px-2 sm:px-3 pb-2 sm:pb-2.5 pt-1 text-[11px] sm:text-xs min-w-0"
            >
              <div className="inline-flex items-center gap-0.5 sm:gap-1 shrink-0">
                <button
                  type="button"
                  data-testid={attachButtonTestId}
                  aria-label={t("composer.attachFiles")}
                  title={
                    supportsImages
                      ? t("composer.attachFiles")
                      : t("composer.attachFilesNoVision")
                  }
                  disabled={disabled || isSubmitting}
                  onClick={() => effectiveFileInputRef.current?.click()}
                  className="h-7 w-7 inline-flex items-center justify-center rounded-lg hover:bg-accent text-muted-foreground hover:text-foreground disabled:opacity-40 disabled:cursor-not-allowed transition-colors shrink-0"
                >
                  <Paperclip className="h-3.5 w-3.5" />
                </button>

                {!hideMcp && mcpControlSlot}
                {!hideTeamwork && teamworkControlSlot}
                {dispatchTargetControlSlot}
              </div>

              <div className="flex-1 min-w-0" />

              <div
                data-testid="composer-toolbar-right"
                className="inline-flex items-center gap-1 sm:gap-1.5 ml-auto min-w-0"
              >
                <div
                  data-testid="composer-model-cluster"
                  className="inline-flex items-center gap-1.5 min-w-0"
                >
                  {rightToolbarPrefix}
                  <UnifiedModelPicker {...modelPickerProps} />
                </div>

                <div className="inline-flex items-center gap-1 sm:gap-1.5 shrink-0">
                  {voiceSupported && voiceInputRef && voiceState && (
                    <VoiceInputButton
                      ref={voiceInputRef}
                      sessionId={voiceSessionId}
                      disabled={disabled || isSubmitting}
                      liveStreaming={voiceLiveStreaming}
                      compact
                      onTranscript={onVoiceTranscript ?? noopVoiceTranscript}
                      onNotice={onVoiceNotice}
                      onVoiceStateChange={onVoiceStateChange}
                    />
                  )}

                  {submitSlot ?? (
                    <Button
                      type="submit"
                      size="icon"
                      data-testid={submitButtonTestId}
                      className="h-8 w-8 rounded-full shrink-0"
                      aria-label={resolvedSubmitLabel}
                      title={resolvedSubmitTitle}
                      disabled={!resolvedCanSubmit}
                    >
                      {isSubmitting ? (
                        <Loader2 className="h-4 w-4 animate-spin" />
                      ) : (
                        <ArrowUp className="h-4 w-4" />
                      )}
                    </Button>
                  )}
                </div>
              </div>
            </div>
          )}
            </form>
          </>
        );
        return composerMenuRef ? (
          <div ref={composerMenuRef}>{formBlock}</div>
        ) : (
          formBlock
        );
      })()}
    </>
  );
}
