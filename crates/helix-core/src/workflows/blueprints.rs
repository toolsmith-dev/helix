#[derive(Debug, Clone, Copy)]
pub struct BuiltinBlueprint {
    pub slug: &'static str,
    pub raw_yaml: &'static str,
}

pub const BLUEPRINT_FEATURE_SHIP_YAML: &str = r##"apiVersion: helix.workflow/v1
id: feature-ship
name: Feature Ship Pipeline
description: Plan the feature, get human approval on the spec, implement in parallel worktrees, run automated checks, then review, fix, and open a PR.
version: 1
category: shipping
mode: strict

team:
  preset: full-stack-eng
  maxParallelWorkers: 3
  autoMergeWorktrees: true
  autoApproveWorkers: true

inputs:
  issue:
    type: string
    label: Issue / Ticket
    placeholder: "#412 or URL"
    required: true
  goal:
    type: text
    label: Feature Requirements
    placeholder: Describe the feature requirements, constraints, and acceptance criteria...
    required: true
    primary: true
  target_branch:
    type: string
    label: Base Branch
    default: main
  include_ui:
    type: boolean
    label: Includes UI Changes
    default: true

stages:
  - id: design
    name: Spec & Architecture
    steps:
      - id: draft_spec
        kind: agent
        title: Draft Implementation Spec
        role: architect
        useWorktree: false
        prompt: |
          Analyze issue ${{ inputs.issue }} and the feature requirements:
          ${{ inputs.goal }}

          Write a concise technical spec to `${{ run.artifactsDir }}/spec.md` covering
          affected files, API contracts, edge cases, and the verification plan.
        outputs:
          spec_path:
            type: file_path
            required: true
          backend_files:
            type: string_array
            required: true
          frontend_files:
            type: string_array
            required: false
          risk_level:
            type: enum
            values: [low, medium, high]
            required: true

  - id: spec_gate
    name: Spec Sign-Off
    steps:
      - id: approve_spec
        kind: human_gate
        title: Approve Technical Spec Before Coding
        prompt: |
          Review the proposed technical spec for ${{ inputs.issue }} (Risk: **${{ steps.draft_spec.outputs.risk_level }}**).
          Approve to begin parallel implementation, or request revisions from the Architect.
        previewArtifacts:
          - ${{ steps.draft_spec.outputs.spec_path }}
        actions:
          approve:
            label: Approve & Build
            next: continue
          rework:
            label: Revise Spec
            routeTo: draft_spec
          reject:
            label: Cancel Run
            next: cancel
        timeoutHours: 48

  - id: implement
    name: Parallel Implementation
    steps:
      - id: impl_backend
        kind: agent
        title: Implement Backend & Tests
        role: backend_engineer
        useWorktree: true
        prompt: |
          Implement the backend portion of `${{ steps.draft_spec.outputs.spec_path }}`.
          Target files: ${{ steps.draft_spec.outputs.backend_files }}.
          Add thorough unit and integration tests matching project conventions.
        outputs:
          changed_files:
            type: string_array
            required: true
          test_command:
            type: string
            required: true

      - id: impl_frontend
        kind: agent
        title: Implement UI & Component Tests
        role: frontend_engineer
        when: "${{ inputs.include_ui == true }}"
        useWorktree: true
        prompt: |
          Implement the frontend portion of `${{ steps.draft_spec.outputs.spec_path }}`.
          Target files: ${{ steps.draft_spec.outputs.frontend_files }}.
          Ensure dark/light theme parity, responsive layout, and component tests.
        outputs:
          changed_files:
            type: string_array
            required: true
          screenshots:
            type: file_path_array
            required: false

  - id: verify
    name: Deterministic Verification
    steps:
      - id: check_backend
        kind: check
        title: Backend Shell Check
        command: cargo test --workspace
        expect: exit_0
        timeoutSeconds: 600
        onFail:
          routeTo: impl_backend
          maxIterations: 3

      - id: check_frontend
        kind: check
        title: Frontend Shell Check
        when: "${{ inputs.include_ui == true }}"
        command: pnpm run build
        expect: exit_0
        timeoutSeconds: 300
        onFail:
          routeTo: impl_frontend
          maxIterations: 3

  - id: quality_loop
    name: Review-Fix Loop
    steps:
      - id: review_fix
        kind: loop
        title: Code Review & Fix Cycle
        maxIterations: 3
        onExhausted: human_gate
        evaluator:
          kind: agent
          role: reviewer
          useWorktree: false
          prompt: |
            Review the integrated diff against `${{ steps.draft_spec.outputs.spec_path }}`.
            Verify correctness, security, edge cases, tests, and UI screenshots (${{ steps.impl_frontend.outputs.screenshots }}).
            Return verdict `pass` or `needs_rework` with concrete file:line findings.
          outputs:
            verdict:
              type: enum
              values: [pass, needs_rework]
              required: true
            findings:
              type: string_array
              required: false
        optimizer:
          kind: agent
          role: implementer
          useWorktree: true
          prompt: |
            Address every finding reported by Reviewer (Iteration ${{ loop.iteration }}/${{ loop.maxIterations }}):
            ${{ loop.lastEvaluatorOutputs.findings }}
        postFixCheck:
          kind: check
          title: Post-Fix Deterministic Check
          command: pnpm run build
          expect: exit_0
          timeoutSeconds: 300

  - id: ship
    name: Open Pull Request
    steps:
      - id: open_pr
        kind: agent
        title: Push Branch & Open Pull Request
        role: release_engineer
        useWorktree: false
        prompt: |
          Push the integration branch `${{ run.integrationBranch }}` and open a pull request
          targeting `${{ inputs.target_branch }}` referencing `Closes ${{ inputs.issue }}`.
          Include the technical spec summary and deterministic verification results.
        outputs:
          pr_url:
            type: url
            required: true
"##;

pub const BLUEPRINT_PR_REVIEW_FIX_YAML: &str = r##"apiVersion: helix.workflow/v1
id: pr-review-fix
name: PR Review & Fix Loop
description: Fetch PR Diff & Comments -> Parallel Review (Security / Correctness / Tests) -> Bounded Review-Fix Loop -> Push & Reply
version: 1
category: review
mode: strict

team:
  preset: reviewers
  maxParallelWorkers: 3
  autoMergeWorktrees: true
  autoApproveWorkers: true

inputs:
  pr_number:
    type: string
    label: Pull Request #
    placeholder: "#123"
    required: true
  focus:
    type: text
    label: Review Focus
    placeholder: Optional areas or review comments to prioritize...
    required: false
    primary: true
  auto_push:
    type: boolean
    label: Push Verified Fixes
    default: false

stages:
  - id: fetch_context
    name: Fetch PR Context
    steps:
      - id: fetch_pr_diff
        kind: check
        title: Fetch PR Diff & Comments (Shell Check)
        command: gh pr view ${{ inputs.pr_number }} --comments
        expect: exit_0
        timeoutSeconds: 120

  - id: parallel_review
    name: Parallel Review
    steps:
      - id: review_security
        kind: agent
        title: Security & Trust Boundary Review
        role: security_reviewer
        useWorktree: false
        prompt: |
          Review pull request ${{ inputs.pr_number }} for security vulnerabilities, injection risks,
          path traversal, auth/permission regressions, and secret exposure.
          Additional focus: ${{ inputs.focus }}
          PR context tail: ${{ steps.fetch_pr_diff.outputs.stdout_tail }}
        outputs:
          findings:
            type: string_array
            required: true
          blocking_count:
            type: number
            required: true

      - id: review_correctness
        kind: agent
        title: Correctness & Edge-Case Review
        role: code_reviewer
        useWorktree: false
        prompt: |
          Review pull request ${{ inputs.pr_number }} for logic bugs, race conditions,
          error handling gaps, and backward-compatibility regressions.
          Additional focus: ${{ inputs.focus }}
          PR context tail: ${{ steps.fetch_pr_diff.outputs.stdout_tail }}
        outputs:
          findings:
            type: string_array
            required: true
          blocking_count:
            type: number
            required: true

      - id: review_tests
        kind: agent
        title: Test Coverage & Verification Review
        role: qa_engineer
        useWorktree: false
        prompt: |
          Audit test coverage for pull request ${{ inputs.pr_number }}.
          Identify missing unit, integration, or regression tests for changed paths.
          Additional focus: ${{ inputs.focus }}
        outputs:
          findings:
            type: string_array
            required: true
          missing_coverage:
            type: string_array
            required: true

  - id: fix_loop
    name: Bounded Review-Fix Loop
    steps:
      - id: resolve_findings
        kind: loop
        title: Resolve Review Findings Cycle
        maxIterations: 3
        onExhausted: human_gate
        evaluator:
          kind: agent
          role: reviewer
          useWorktree: false
          prompt: |
            Evaluate whether all blocking findings for PR ${{ inputs.pr_number }} have been resolved:
            - Security findings: ${{ steps.review_security.outputs.findings }}
            - Correctness findings: ${{ steps.review_correctness.outputs.findings }}
            - Test findings: ${{ steps.review_tests.outputs.findings }}
            Return verdict `pass` when all blocking issues are cleanly fixed and verified, or `needs_rework` with remaining items.
          outputs:
            verdict:
              type: enum
              values: [pass, needs_rework]
              required: true
            findings:
              type: string_array
              required: false
        optimizer:
          kind: agent
          role: implementer
          useWorktree: true
          prompt: |
            Apply minimal, well-tested fixes for PR ${{ inputs.pr_number }} (Iteration ${{ loop.iteration }}/${{ loop.maxIterations }}):
            ${{ loop.lastEvaluatorOutputs.findings }}
        postFixCheck:
          kind: check
          title: Whitespace & Diff Hygiene Shell Check
          command: git diff --check
          expect: exit_0
          timeoutSeconds: 120

  - id: publish
    name: Push & Reply
    steps:
      - id: push_and_reply
        kind: agent
        title: Summarize Fixes & Reply to PR
        role: release_engineer
        useWorktree: false
        prompt: |
          Prepare a concise summary of verified fixes for PR ${{ inputs.pr_number }}
          (auto_push=${{ inputs.auto_push }}, verdict=${{ steps.resolve_findings.outputs.verdict }}).
          Push commits only when `auto_push` is true, and post a structured reply listing resolved findings.
        outputs:
          summary:
            type: string
            required: true
"##;

pub const BLUEPRINT_BUG_REPRO_FIX_YAML: &str = r##"apiVersion: helix.workflow/v1
id: bug-repro-fix
name: Bug Repro, Fix & Verify
description: Root Cause Analysis -> Write Failing Test -> Inverted Shell Check -> Implement Fix -> Full Test Suite Check -> Human Approval Gate
version: 1
category: debugging
mode: strict

team:
  preset: full-stack-eng
  maxParallelWorkers: 2
  autoMergeWorktrees: true
  autoApproveWorkers: true

inputs:
  issue:
    type: string
    label: Bug Issue / Link
    placeholder: "#501 or URL"
    required: true
  symptoms:
    type: text
    label: Bug Description & Repro Notes
    placeholder: Describe observed behavior, expected behavior, and reproduction hints...
    required: true
    primary: true
  test_command:
    type: string
    label: Targeted Test Command
    placeholder: "e.g. cargo test bug_repro"
    required: true

stages:
  - id: triage
    name: Root Cause Analysis
    steps:
      - id: root_cause
        kind: agent
        title: Diagnose Root Cause
        role: debugger
        useWorktree: false
        prompt: |
          Investigate bug ${{ inputs.issue }}:
          ${{ inputs.symptoms }}

          Trace the exact failing code path, identify the root cause, list target files,
          and outline a deterministic test case that reproduces the failure before any fix.
        outputs:
          root_cause_summary:
            type: string
            required: true
          target_files:
            type: string_array
            required: true
          repro_plan:
            type: string
            required: true

  - id: repro
    name: Write Failing Reproduction Test
    steps:
      - id: write_repro_test
        kind: agent
        title: Add Failing Repro Test
        role: qa_engineer
        useWorktree: true
        prompt: |
          Add a focused automated test that reproduces bug ${{ inputs.issue }} without fixing it yet.
          Repro plan: ${{ steps.root_cause.outputs.repro_plan }}
          Target files: ${{ steps.root_cause.outputs.target_files }}
          Ensure `${{ inputs.test_command }}` fails reliably due to the bug.
        outputs:
          test_files:
            type: string_array
            required: true

  - id: verify_repro
    name: Deterministic Reproduction Check
    steps:
      - id: confirm_repro_fails
        kind: check
        title: Confirm Repro Fails (Inverted Shell Check)
        command: "${{ inputs.test_command }}"
        expect: exit_nonzero
        timeoutSeconds: 300
        onFail:
          routeTo: write_repro_test
          maxIterations: 2

  - id: fix
    name: Implement Minimal Fix
    steps:
      - id: implement_fix
        kind: agent
        title: Implement Fix for Root Cause
        role: implementer
        useWorktree: true
        prompt: |
          Fix the root cause of bug ${{ inputs.issue }} cleanly without weakening the reproduction test.
          Root cause: ${{ steps.root_cause.outputs.root_cause_summary }}
          Reproduction tests: ${{ steps.write_repro_test.outputs.test_files }}
          Target files: ${{ steps.root_cause.outputs.target_files }}
        outputs:
          changed_files:
            type: string_array
            required: true

  - id: verify_fix
    name: Deterministic Verification Check
    steps:
      - id: verify_tests_pass
        kind: check
        title: Confirm Test Suite Passes (Shell Check)
        command: "${{ inputs.test_command }}"
        expect: exit_0
        timeoutSeconds: 600
        onFail:
          routeTo: implement_fix
          maxIterations: 3

  - id: approval
    name: Human Approval Gate
    steps:
      - id: approve_bugfix
        kind: human_gate
        title: Approve Verified Bug Fix
        prompt: |
          Bug ${{ inputs.issue }} reproduction was proven failing (exit code ${{ steps.confirm_repro_fails.outputs.exit_code }})
          and now passes deterministic verification (exit code ${{ steps.verify_tests_pass.outputs.exit_code }}).

          Root cause: ${{ steps.root_cause.outputs.root_cause_summary }}
          Changed files: ${{ steps.implement_fix.outputs.changed_files }}

          Approve to complete the run or send back for adjustments.
        actions:
          approve:
            label: Approve Fix
            next: continue
          rework:
            label: Request Changes
            routeTo: implement_fix
          reject:
            label: Cancel Run
            next: cancel
        timeoutHours: 48
"##;

pub const BUILTIN_BLUEPRINTS: &[BuiltinBlueprint] = &[
    BuiltinBlueprint {
        slug: "feature-ship",
        raw_yaml: BLUEPRINT_FEATURE_SHIP_YAML,
    },
    BuiltinBlueprint {
        slug: "pr-review-fix",
        raw_yaml: BLUEPRINT_PR_REVIEW_FIX_YAML,
    },
    BuiltinBlueprint {
        slug: "bug-repro-fix",
        raw_yaml: BLUEPRINT_BUG_REPRO_FIX_YAML,
    },
];

pub fn find_builtin_blueprint(slug: &str) -> Option<&'static BuiltinBlueprint> {
    BUILTIN_BLUEPRINTS.iter().find(|b| b.slug == slug)
}
