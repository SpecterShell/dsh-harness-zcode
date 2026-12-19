/**
 * Self-owned settings form model, disclosure rows, tool cards, and icons for
 * `@spectershell/dsh-harness-zcode`.
 *
 * Keeps `lib/client.js` independent of internal DSH Client packages while
 * matching DSH's theme tokens (`--dsw-alias-*`), accessibility contracts, and
 * staged `configForms` save semantics.
 * @module @spectershell/dsh-harness-zcode/ui-primitives
 */
import { createElement as h, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties, KeyboardEvent, MouseEvent, ReactNode } from 'react'
import { structuredPatch } from 'diff'

const STYLE_ELEMENT_ID = 'dsh-harness-zcode-ui-primitives-style'

/** Parsed field mutation staged for the next form save. */
export type SettingsFieldWrite = { kind: 'set'; value: unknown } | { kind: 'clear' }

/** Codec connecting one config property to its editable text draft. */
export interface SettingsFieldSpec {
  field: string
  format: (value: unknown) => string
  parse: (text: string) => SettingsFieldWrite | undefined
}

/** Render-facing state for one staged settings field. */
export interface SettingsFieldState {
  text: string
  overridden: boolean
  invalid: boolean
}

/** Availability, writability, and save state shared by the whole form. */
export interface SettingsFormShell {
  available: boolean
  writable: boolean
  dirty: boolean
  invalid: boolean
  saving: boolean
  failed: boolean
}

export interface SettingsFormScopeSnapshot<T> {
  status: 'loading' | 'ready' | 'unavailable'
  value: T | undefined
  base: unknown
  user: unknown
  writable: boolean
  revision: number | undefined
}

export type SettingsFormMutationOp =
  | { op: 'set'; path: readonly string[]; value: unknown }
  | { op: 'unset'; path: readonly string[] }

/** Observable Host config document and optimistic mutation endpoint. */
export interface SettingsFormScope<T> {
  getSnapshot(): SettingsFormScopeSnapshot<T>
  subscribe(listener: () => void): () => void
  mutate(ops: readonly SettingsFormMutationOp[], expectedRevision?: number): Promise<boolean>
}

export interface SnapshotStore<S> {
  getSnapshot(): S
  subscribe(listener: () => void): () => void
  set(next: S): void
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function createSnapshotStore<S>(initial: S): SnapshotStore<S> {
  let value = initial
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => value,
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    set(next) {
      if (Object.is(value, next)) return
      value = next
      for (const listener of [...listeners]) listener()
    },
  }
}

type StagedEdit =
  | { kind: 'edit'; text: string; pending: boolean; seenValue?: unknown; seenUserHas?: boolean }
  | { kind: 'reset' }

interface PlannedField {
  field: string
  op: SettingsFormMutationOp | undefined
}

function readField(record: unknown, field: string): unknown {
  return isRecord(record) ? record[field] : undefined
}

function hasField(record: unknown, field: string): boolean {
  return isRecord(record) && Object.prototype.hasOwnProperty.call(record, field)
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    return a.every((item, index) => deepEqual(item, b[index]))
  }
  const aObj = a as Record<string, unknown>
  const bObj = b as Record<string, unknown>
  const aKeys = Object.keys(aObj)
  const bKeys = Object.keys(bObj)
  if (aKeys.length !== bKeys.length) return false
  return aKeys.every(key => Object.prototype.hasOwnProperty.call(bObj, key) && deepEqual(aObj[key], bObj[key]))
}

/** Create the standard numeric field codec. */
export function settingsNumberField(field: string): SettingsFieldSpec {
  return {
    field,
    format: value => typeof value === 'number' ? String(value) : '',
    parse: (text) => {
      const trimmed = text.trim()
      if (trimmed.length === 0) return { kind: 'clear' }
      const value = Number(trimmed)
      return Number.isFinite(value) ? { kind: 'set', value } : undefined
    },
  }
}

/** Controller that stages field edits and coordinates save or discard. */
export class SettingsFormModel<T> {
  private readonly scope: SettingsFormScope<T>
  private readonly specs: Map<string, SettingsFieldSpec>
  private readonly staged = new Map<string, StagedEdit>()
  private readonly listeners = new Set<() => void>()
  private baseline: SettingsFormScopeSnapshot<T> | undefined
  private readonly unsubscribe: () => void
  private saving = false
  private failed = false

  constructor(scope: SettingsFormScope<T>, specs: SettingsFieldSpec[]) {
    this.scope = scope
    this.specs = new Map(specs.map(spec => [spec.field, spec]))
    this.unsubscribe = scope.subscribe(() => {
      this.reconcile()
      this.publish()
    })
  }

  bind<S>(project: () => S): SnapshotStore<S> {
    const store = createSnapshotStore(project())
    this.listeners.add(() => { store.set(project()) })
    return store
  }

  shell(): SettingsFormShell {
    const snapshot = this.scope.getSnapshot()
    const plan = this.plan()
    return {
      available: snapshot.status === 'ready',
      writable: snapshot.writable,
      dirty: plan.length > 0,
      invalid: plan.some(item => item.op === undefined),
      saving: this.saving,
      failed: this.failed,
    }
  }

  field(field: string): SettingsFieldState {
    const staged = this.staged.get(field)
    const spec = this.specs.get(field)
    const snapshot = this.scope.getSnapshot()
    if (staged === undefined || spec === undefined) {
      return {
        text: spec ? spec.format(readField(snapshot.value, field)) : '',
        overridden: hasField(snapshot.user, field),
        invalid: false,
      }
    }
    if (staged.kind === 'reset') {
      return {
        text: spec.format(readField(snapshot.base, field)),
        overridden: false,
        invalid: false,
      }
    }
    const write = spec.parse(staged.text)
    if (write === undefined) {
      return { text: staged.text, overridden: hasField(snapshot.user, field), invalid: true }
    }
    if (write.kind === 'clear') {
      return { text: staged.text, overridden: false, invalid: false }
    }
    const userHas = hasField(snapshot.user, field)
    const effective = readField(snapshot.value, field)
    return {
      text: staged.text,
      overridden: userHas || !deepEqual(write.value, effective),
      invalid: false,
    }
  }

  actions(): {
    edit: (field: string, text: string) => void
    resetField: (field: string) => void
    save: () => void
    discard: () => void
  } {
    return {
      edit: (field, text) => { this.edit(field, text) },
      resetField: (field) => { this.resetField(field) },
      save: () => { void this.save() },
      discard: () => { this.discard() },
    }
  }

  edit(field: string, text: string): void {
    this.stage(field, { kind: 'edit', text })
  }

  resetField(field: string): void {
    this.stage(field, { kind: 'reset' })
  }

  discard(): void {
    if (this.staged.size === 0 && !this.failed) return
    this.staged.clear()
    this.baseline = undefined
    this.failed = false
    this.publish()
  }

  async save(): Promise<void> {
    const snapshot = this.scope.getSnapshot()
    const plan = this.plan()
    if (this.saving || snapshot.status !== 'ready' || !snapshot.writable || plan.length === 0) return
    const ops: SettingsFormMutationOp[] = []
    for (const item of plan) {
      if (item.op === undefined) return
      ops.push(item.op)
    }
    const submitted = new Map(this.staged)
    const revision = this.baseline?.revision ?? snapshot.revision
    this.saving = true
    this.failed = false
    this.publish()
    let ok = false
    try {
      ok = await this.scope.mutate(ops, revision)
    } catch {
      ok = false
    }
    this.saving = false
    if (ok) {
      for (const [key, entry] of submitted) {
        if (this.staged.get(key) === entry) this.staged.delete(key)
      }
      if (this.staged.size === 0) this.baseline = undefined
      this.failed = false
    } else {
      this.failed = true
    }
    this.reconcile()
    this.publish()
  }

  dispose(): void {
    this.unsubscribe()
    this.listeners.clear()
    this.staged.clear()
    this.baseline = undefined
  }

  private reconcile(): void {
    if (this.saving) return
    const snapshot = this.scope.getSnapshot()
    if (snapshot.status !== 'ready') return
    for (const [field, entry] of [...this.staged]) {
      const spec = this.specs.get(field)
      if (!spec) continue
      if (entry.kind === 'edit' && !entry.pending) {
        if (!deepEqual(readField(snapshot.value, field), entry.seenValue)
          || hasField(snapshot.user, field) !== entry.seenUserHas) {
          this.staged.delete(field)
        }
        continue
      }
      if (this.planField(field, entry, snapshot) === undefined) {
        if (entry.kind === 'reset' || entry.text === spec.format(readField(snapshot.value, field))) {
          this.staged.delete(field)
        } else {
          this.staged.set(field, {
            kind: 'edit',
            text: entry.text,
            pending: false,
            seenValue: readField(snapshot.value, field),
            seenUserHas: hasField(snapshot.user, field),
          })
        }
      }
    }
    if (this.plan().length === 0) this.baseline = undefined
  }

  private stage(field: string, entry: { kind: 'edit'; text: string } | { kind: 'reset' }): void {
    if (this.saving) return
    const spec = this.specs.get(field)
    if (!spec) return
    const snapshot = this.scope.getSnapshot()
    const probe: StagedEdit = entry.kind === 'reset' ? entry : { kind: 'edit', text: entry.text, pending: true }
    const planned = this.planField(field, probe, snapshot)
    const exactMatch = entry.kind === 'reset'
      ? !hasField(snapshot.user, field)
      : planned === undefined && entry.text === spec.format(readField(snapshot.value, field))
    if (exactMatch) {
      this.staged.delete(field)
    } else if (entry.kind === 'edit' && planned === undefined) {
      this.staged.set(field, {
        kind: 'edit',
        text: entry.text,
        pending: false,
        seenValue: readField(snapshot.value, field),
        seenUserHas: hasField(snapshot.user, field),
      })
    } else {
      this.staged.set(field, probe)
    }
    if (this.plan().length === 0) {
      this.baseline = undefined
    } else if (this.baseline === undefined && snapshot.status === 'ready') {
      this.baseline = snapshot
    }
    this.failed = false
    this.publish()
  }

  private planField(field: string, staged: StagedEdit, snapshot: SettingsFormScopeSnapshot<T>): PlannedField | undefined {
    const spec = this.specs.get(field)
    if (!spec) return undefined
    const userHas = hasField(snapshot.user, field)
    if (staged.kind === 'reset') {
      return userHas ? { field, op: { op: 'unset', path: [field] } } : undefined
    }
    if (!staged.pending) return undefined
    const write = spec.parse(staged.text)
    if (write === undefined) return { field, op: undefined }
    if (write.kind === 'clear') {
      return userHas ? { field, op: { op: 'unset', path: [field] } } : undefined
    }
    if (deepEqual(write.value, readField(snapshot.value, field))) return undefined
    return { field, op: { op: 'set', path: [field], value: write.value } }
  }

  private plan(): PlannedField[] {
    const snapshot = this.scope.getSnapshot()
    const out: PlannedField[] = []
    for (const [field, staged] of this.staged) {
      const planned = this.planField(field, staged, snapshot)
      if (planned !== undefined) out.push(planned)
    }
    return out
  }

  private publish(): void {
    for (const listener of [...this.listeners]) listener()
  }
}

const UI_PRIMITIVES_STYLE = `
.dsh-harness-zcode-ui-form { display: flex; flex-direction: column; }
.dsh-harness-zcode-ui-status { margin: 0 0 12px; font-size: 12px; line-height: 1.5; color: var(--dsw-alias-label-tertiary); }
.dsh-harness-zcode-ui-footer { display: flex; align-items: center; gap: 8px; padding-top: 16px; }
.dsh-harness-zcode-ui-failed { flex: 1; min-width: 0; margin: 0; font-size: 12px; line-height: 1.5; color: var(--dsw-alias-label-error, var(--dsw-alias-state-error-primary)); }
.dsh-harness-zcode-ui-save { appearance: none; border: 1px solid transparent; border-radius: var(--dsw-radius-md); padding: 5px 14px; font: inherit; font-size: 13px; line-height: 1.5; cursor: pointer; background: var(--dsw-alias-label-primary); color: var(--dsw-alias-bg-layer-3); }
.dsh-harness-zcode-ui-save:disabled { opacity: 0.4; cursor: default; }
.dsh-harness-zcode-ui-save:focus-visible { outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 1px; }
.dsh-harness-zcode-ui-field { display: flex; flex-direction: column; gap: 6px; padding: 12px 0; border-top: 0.5px solid var(--dsw-alias-border-l2); }
.dsh-harness-zcode-ui-head { display: flex; align-items: center; gap: 8px; }
.dsh-harness-zcode-ui-label-group { display: flex; align-items: center; gap: 4px; flex: 1; min-width: 0; }
.dsh-harness-zcode-ui-label { flex: 0 1 auto; min-width: 0; font-size: 13px; font-weight: 500; line-height: 1.5; color: var(--dsw-alias-label-primary); }
.dsh-harness-zcode-ui-badges { display: inline-flex; align-items: center; gap: 8px; }
.dsh-harness-zcode-ui-tag { display: inline-flex; align-items: center; border-radius: 999px; corner-shape: round; padding: 1px 8px; font-size: 11px; line-height: 17px; font-weight: 500; white-space: nowrap; background: var(--dsw-alias-bg-module-platform); color: var(--dsw-alias-label-secondary); }
.dsh-harness-zcode-ui-reset { border: none; background: none; padding: 0; font: inherit; font-size: 12px; line-height: 1.5; color: var(--dsw-alias-label-secondary); cursor: pointer; }
@media (hover: hover) { .dsh-harness-zcode-ui-reset:hover:not(:disabled) { color: var(--dsw-alias-label-primary); } }
.dsh-harness-zcode-ui-reset:disabled { cursor: default; }
.dsh-harness-zcode-ui-input { height: 34px; padding: 0 12px; border: 0.5px solid var(--dsw-alias-border-l4); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-layer-3); font: inherit; font-size: 13px; line-height: 1.5; color: var(--dsw-alias-label-primary); }
.dsh-harness-zcode-ui-input:focus-visible { outline: none; border-color: var(--dsw-alias-state-business-primary); }
.dsh-harness-zcode-ui-input:disabled { color: var(--dsw-alias-label-tertiary); cursor: default; }
.dsh-harness-zcode-ui-input[aria-invalid='true'] { border-color: var(--dsw-alias-state-error-primary); }
.dsh-harness-zcode-ui-hint { margin: 0; font-size: 12px; line-height: 1.5; color: var(--dsw-alias-label-tertiary); }
.dsh-harness-zcode-ui-invalid { margin: 0; font-size: 12px; line-height: 1.5; color: var(--dsw-alias-state-error-primary); }
.dsh-harness-zcode-ui-switch { box-sizing: border-box; position: relative; flex: 0 0 auto; width: 36px; height: 20px; padding: 2px; border: 0; border-radius: 999px; corner-shape: round; background: var(--dsw-alias-border-l3); cursor: pointer; }
.dsh-harness-zcode-ui-switch[aria-checked='true'] { background: var(--dsw-alias-brand-primary); }
.dsh-harness-zcode-ui-switch:disabled { cursor: default; opacity: 0.5; }
.dsh-harness-zcode-ui-switch:focus-visible { outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 2px; }
.dsh-harness-zcode-ui-switch-thumb { display: block; width: 16px; height: 16px; border-radius: 50%; corner-shape: round; background: var(--dsw-alias-label-primary-foreground); transition: transform 120ms ease; }
.dsh-harness-zcode-ui-switch[aria-checked='false'] .dsh-harness-zcode-ui-switch-thumb { background: var(--dsw-alias-switch-thumb, var(--dsw-alias-bg-layer-1)); }
.dsh-harness-zcode-ui-switch[aria-checked='true'] .dsh-harness-zcode-ui-switch-thumb { transform: translateX(16px); }
.dsh-harness-zcode-ui-seg { position: relative; display: inline-grid; grid-auto-flow: column; grid-auto-columns: 1fr; gap: 2px; padding: 4px; border-radius: var(--dsw-radius-md); background: var(--dsw-alias-interactive-bg-hover); }
.dsh-harness-zcode-ui-seg-ind { position: absolute; top: 4px; left: 4px; width: calc((100% - 8px - 2px * (var(--dsh-segment-count) - 1)) / var(--dsh-segment-count)); height: calc(100% - 8px); border: 0; border-radius: var(--dsw-radius-sm); background: var(--dsw-alias-bg-layer-1); box-shadow: var(--dsw-elevation-soft); transform: translateX(calc(var(--dsh-segment-index) * (100% + 2px))); transition: transform 160ms ease; pointer-events: none; }
.dsh-harness-zcode-ui-seg-tab { box-sizing: border-box; position: relative; z-index: 1; height: 28px; padding: 0 16px; border: 0; border-radius: var(--dsw-radius-sm); background: transparent; color: var(--dsw-alias-label-secondary); font: inherit; font-size: 13px; line-height: 20px; font-weight: 500; white-space: nowrap; cursor: pointer; transition: color 120ms ease; }
.dsh-harness-zcode-ui-seg-tab[aria-selected='true'] { color: var(--dsw-alias-label-primary); }
@media (hover: hover) { .dsh-harness-zcode-ui-seg-tab:hover:not(:disabled) { color: var(--dsw-alias-label-primary); } }
.dsh-harness-zcode-ui-seg-tab:disabled { cursor: default; opacity: 0.4; }
.dsh-harness-zcode-ui-seg-tab:focus-visible { outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: -2px; }
.dsh-harness-zcode-ui-shimmer { position: relative; display: inline-grid; width: max-content; max-width: 100%; min-width: 0; vertical-align: top; color: inherit; }
.dsh-harness-zcode-ui-shimmer-content { display: flex; align-items: center; min-width: 0; }
.dsh-harness-zcode-ui-shimmer-decor { position: absolute; inset: 0; overflow: clip; pointer-events: none; user-select: none; }
.dsh-harness-zcode-ui-shimmer-sweep { position: absolute; inset: 0; overflow: hidden; color: var(--dsw-alias-label-shimmer); mask-image: linear-gradient(105deg, transparent 0%, black 40% 60%, transparent 100%); transform: translateX(-100%); animation: dsh-harness-zcode-ui-shimmer-sweep 1.5s steps(48, end) 0.3s infinite; }
.dsh-harness-zcode-ui-shimmer-sweep * { color: inherit !important; }
.dsh-harness-zcode-ui-shimmer-hi { width: 100%; height: 100%; transform: translateX(100%); animation: dsh-harness-zcode-ui-shimmer-hi 1.5s steps(48, end) 0.3s infinite; }
@keyframes dsh-harness-zcode-ui-shimmer-sweep { 0% { transform: translateX(-100%); } 66.6667%, 100% { transform: translateX(100%); } }
@keyframes dsh-harness-zcode-ui-shimmer-hi { 0% { transform: translateX(100%); } 66.6667%, 100% { transform: translateX(-100%); } }
.dsh-harness-zcode-ui-disc { display: flex; flex-direction: column; width: 100%; min-width: 0; }
.dsh-harness-zcode-ui-disc-header { display: flex; align-items: center; min-width: 0; }
.dsh-harness-zcode-ui-disc-row { flex: 1 1 auto; position: relative; overflow: hidden; display: flex; align-items: center; height: calc(24px + var(--dsh-content-font-delta, 0px)); min-width: 0; color: var(--dsw-alias-label-tertiary); transition: color 100ms ease; }
.dsh-harness-zcode-ui-disc-row[data-expandable] { cursor: pointer; }
@media (hover: hover) { .dsh-harness-zcode-ui-disc-row:hover { color: var(--dsw-alias-label-secondary); } }
.dsh-harness-zcode-ui-disc-leading { position: relative; flex: none; width: calc(16px + var(--dsh-content-font-delta, 0px)); height: calc(16px + var(--dsh-content-font-delta, 0px)); display: inline-flex; align-items: center; justify-content: center; margin-right: 6px; padding: 0; border: none; background: none; color: inherit; }
.dsh-harness-zcode-ui-disc-leading svg { width: calc(14px + var(--dsh-content-font-delta, 0px)); height: calc(14px + var(--dsh-content-font-delta, 0px)); }
button.dsh-harness-zcode-ui-disc-leading { cursor: pointer; }
.dsh-harness-zcode-ui-disc-idle { display: inline-flex; opacity: 1; transition: opacity 100ms ease; }
.dsh-harness-zcode-ui-disc-chevron { position: absolute; inset: 0; margin: auto; opacity: 0; transition: opacity 100ms ease; }
@media (hover: hover) { .dsh-harness-zcode-ui-disc-row:hover .dsh-harness-zcode-ui-disc-idle { opacity: 0; } .dsh-harness-zcode-ui-disc-row:hover .dsh-harness-zcode-ui-disc-chevron { opacity: 1; } }
.dsh-harness-zcode-ui-disc-title { flex: none; font-size: var(--dsh-content-font-size-secondary, 13px); line-height: calc(24px + var(--dsh-content-font-delta, 0px)); color: inherit; }
.dsh-harness-zcode-ui-dot { position: relative; display: inline-block; flex: none; width: 10px; height: 10px; }
.dsh-harness-zcode-ui-dot::after { content: ''; position: absolute; inset: 20%; border-radius: 50%; corner-shape: round; background: currentColor; }
.dsh-harness-zcode-ui-dot[data-state='done'] { color: var(--dsw-alias-state-success-primary); }
.dsh-harness-zcode-ui-dot[data-state='error'] { color: var(--dsw-alias-state-error-primary); }
.dsh-harness-zcode-ui-dot[data-state='ongoing'] { color: var(--dsw-alias-label-tertiary); }
.dsh-harness-zcode-ui-dot[data-state='ongoing']::after { inset: 10%; background: transparent; border: 1.5px solid currentColor; border-top-color: transparent; animation: dsh-harness-zcode-ui-spin 1s linear infinite; }
@keyframes dsh-harness-zcode-ui-spin { to { transform: rotate(360deg); } }
.dsh-harness-zcode-ui-term { --dsl-terminal-radius: var(--dsw-radius-lg); --dsl-terminal-line-height: 22px; --dsl-terminal-font: var(--dsw-font-markdown-code-block); --dsl-terminal-gutter: 30px; position: relative; margin: 8px 0; padding-left: var(--dsl-terminal-gutter); color: var(--dsw-alias-label-primary); background: var(--dsw-alias-markdown-code-block); border-radius: var(--dsl-terminal-radius); overflow: hidden; }
.dsh-harness-zcode-ui-term-head { display: flex; align-items: flex-start; gap: 12px; margin-left: calc(-1 * var(--dsl-terminal-gutter)); padding: 9px 14px 9px var(--dsl-terminal-gutter); border-top-left-radius: var(--dsl-terminal-radius); border-top-right-radius: var(--dsl-terminal-radius); max-height: 150px; overflow-y: auto; }
.dsh-harness-zcode-ui-term[data-body] .dsh-harness-zcode-ui-term-head { border-bottom: 0.5px solid var(--dsw-alias-border-l2); }
.dsh-harness-zcode-ui-term-prompt { display: flex; flex-direction: column; min-width: 0; flex: 1; font: var(--dsl-terminal-font); }
.dsh-harness-zcode-ui-term-prow { position: relative; display: flex; align-items: baseline; gap: 8px; min-width: 0; line-height: var(--dsl-terminal-line-height); }
.dsh-harness-zcode-ui-term-dot { position: absolute; left: calc(-1 * var(--dsl-terminal-gutter) + 8px); top: calc(var(--dsl-terminal-line-height) / 2); transform: translateY(-50%); }
.dsh-harness-zcode-ui-sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
.dsh-harness-zcode-ui-term-cwd { flex: none; color: var(--dsw-alias-label-tertiary); }
.dsh-harness-zcode-ui-term-cmd { min-width: 0; flex: 1; white-space: var(--dsl-terminal-command-whitespace, pre); overflow-x: auto; overflow-wrap: anywhere; color: var(--dsw-alias-label-primary); }
.dsh-harness-zcode-ui-term-status { flex: none; position: sticky; top: 0; display: inline-flex; align-items: center; height: var(--dsl-terminal-line-height); padding: 0 8px; border-radius: 999px; font-size: 11px; color: var(--dsw-alias-state-error-primary); background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 10%, transparent); white-space: nowrap; }
.dsh-harness-zcode-ui-term-copy { flex: none; position: sticky; top: 0; background-color: var(--dsw-alias-markdown-code-block); border: none; padding: 0; margin: 0; color: var(--dsw-alias-label-secondary); cursor: pointer; font: var(--dsw-font-xs-13); line-height: var(--dsl-terminal-line-height); }
.dsh-harness-zcode-ui-term-out { max-height: var(--dsl-terminal-output-max-height, none); padding: 12px 14px 12px 0; font: var(--dsl-terminal-font); overflow-x: auto; overflow-y: auto; }
.dsh-harness-zcode-ui-term-line { min-height: var(--dsl-terminal-line-height); white-space: var(--dsl-terminal-line-whitespace, pre); overflow-wrap: anywhere; }
.dsh-harness-zcode-ui-term-empty { padding: 12px 14px 12px 0; font: var(--dsl-terminal-font); color: var(--dsw-alias-label-tertiary); }
.dsh-harness-zcode-ui-fold { display: block; width: 100%; padding: 0; border: none; background: transparent; color: var(--dsw-alias-label-tertiary); cursor: pointer; font: inherit; text-align: left; }
@media (hover: hover) { .dsh-harness-zcode-ui-fold:hover { color: var(--dsw-alias-label-secondary); } }
.dsh-harness-zcode-ui-card { position: relative; margin: 8px 0; color: var(--dsw-alias-label-primary); background: var(--dsw-alias-markdown-code-block); border-radius: var(--dsw-radius-lg); font: var(--dsw-font-markdown-code-block); overflow: hidden; }
.dsh-harness-zcode-ui-card-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 10px 18px 8px 22px; background: var(--dsw-alias-markdown-code-block); color: var(--dsw-alias-label-secondary); font: 11px/18px var(--dsw-font-family); }
.dsh-harness-zcode-ui-card-heading { display: flex; align-items: baseline; gap: 12px; min-width: 0; }
.dsh-harness-zcode-ui-card-lang { color: var(--dsw-alias-label-tertiary); flex: none; font-family: var(--ds-font-family-code); }
.dsh-harness-zcode-ui-card-title { color: var(--dsw-alias-label-tertiary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dsh-harness-zcode-ui-card-actions { display: flex; align-items: center; gap: 6px; flex: none; margin-left: auto; }
.dsh-harness-zcode-ui-card-status { margin-right: 6px; color: var(--dsw-alias-label-tertiary); white-space: nowrap; }
.dsh-harness-zcode-ui-card-btn { border: 0; padding: 2px 6px; border-radius: var(--dsw-radius-sm); background: transparent; color: var(--dsw-alias-label-secondary); font: inherit; cursor: pointer; }
@media (hover: hover) { .dsh-harness-zcode-ui-card-btn:hover { background: var(--dsw-alias-interactive-bg-hover); } }
.dsh-harness-zcode-ui-diff-body { display: grid; grid-template-columns: minmax(max-content, 1fr); padding: 6px 0 16px; font: var(--dsw-font-markdown-code-block); overflow-x: auto; }
.dsh-harness-zcode-ui-card[data-code-wrap='true'] .dsh-harness-zcode-ui-diff-body { grid-template-columns: minmax(0, 1fr); }
.dsh-harness-zcode-ui-diff-line { box-sizing: border-box; min-height: 1lh; padding: 0 22px; white-space: pre; }
.dsh-harness-zcode-ui-card[data-code-wrap='true'] .dsh-harness-zcode-ui-diff-line { white-space: pre-wrap; overflow-wrap: anywhere; }
.dsh-harness-zcode-ui-diff-path { color: var(--dsw-alias-label-secondary); font-weight: 500; }
.dsh-harness-zcode-ui-diff-gap { color: var(--dsw-alias-label-tertiary); }
.dsh-harness-zcode-ui-diff-del { color: var(--dsw-alias-state-error-primary); background: var(--dsw-alias-code-diff-deleted); box-shadow: inset 3px 0 0 var(--dsw-alias-state-error-primary); }
.dsh-harness-zcode-ui-diff-del::before { content: '- '; }
.dsh-harness-zcode-ui-diff-add { color: var(--dsw-alias-state-success-primary); background: var(--dsw-alias-code-diff-added); box-shadow: inset 3px 0 0 var(--dsw-alias-state-success-primary); }
.dsh-harness-zcode-ui-diff-add::before { content: '+ '; }
.dsh-harness-zcode-ui-diff-ctx { color: var(--dsw-alias-label-secondary); }
.dsh-harness-zcode-ui-diff-ctx::before { content: '  '; }
.dsh-harness-zcode-ui-diff-fold { padding: 0 22px; }
.dsh-harness-zcode-ui-read-body { padding: 6px 22px 16px; font: var(--dsw-font-markdown-code-block); overflow-x: auto; }
.dsh-harness-zcode-ui-read-line { display: flex; min-height: 1lh; white-space: pre; }
.dsh-harness-zcode-ui-read-gutter { flex: none; width: var(--dsl-read-gutter, 3ch); margin-right: 12px; text-align: right; color: var(--dsw-alias-label-tertiary); user-select: none; }
.dsh-harness-zcode-ui-read-content { min-width: 0; color: var(--dsw-alias-label-primary); }
.dsh-harness-zcode-ui-card[data-code-wrap='true'] .dsh-harness-zcode-ui-read-line { white-space: pre-wrap; }
.dsh-harness-zcode-ui-card[data-code-wrap='true'] .dsh-harness-zcode-ui-read-content { overflow-wrap: anywhere; }
.dsh-harness-zcode-ui-read-fold { padding-left: calc(var(--dsl-read-gutter, 3ch) + 12px); }
.dsh-harness-zcode-ui-search { --dsl-search-radius: var(--dsw-radius-lg); --dsl-search-line-height: 22px; position: relative; margin: 8px 0; color: var(--dsw-alias-label-primary); background: var(--dsw-alias-markdown-code-block); border-radius: var(--dsl-search-radius); overflow: hidden; }
.dsh-harness-zcode-ui-search-head { display: flex; align-items: center; gap: 12px; padding: 9px 14px; background: var(--dsw-alias-markdown-code-block-banner, var(--dsw-alias-markdown-code-block)); }
.dsh-harness-zcode-ui-search-summary { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font: var(--dsw-font-xs-13); color: var(--dsw-alias-label-secondary); }
.dsh-harness-zcode-ui-search-copy { flex: none; background: transparent; border: none; padding: 0; margin: 0; color: var(--dsw-alias-label-secondary); cursor: pointer; font: var(--dsw-font-xs-13); }
.dsh-harness-zcode-ui-search-body { padding: 8px 14px 12px 0; font: var(--dsw-font-markdown-code-block); overflow-x: auto; overflow-y: hidden; }
.dsh-harness-zcode-ui-search-line { min-height: var(--dsl-search-line-height); padding-left: 14px; white-space: pre; }
.dsh-harness-zcode-ui-search-ln { color: var(--dsw-alias-label-tertiary); }
.dsh-harness-zcode-ui-search-file { display: flex; align-items: baseline; gap: 8px; width: 100%; min-height: var(--dsl-search-line-height); padding: 0 14px; border: none; background: transparent; cursor: pointer; font: inherit; text-align: left; }
.dsh-harness-zcode-ui-search-path { min-width: 0; font-weight: 600; color: var(--dsw-alias-label-primary); white-space: pre; }
.dsh-harness-zcode-ui-search-count { flex: none; color: var(--dsw-alias-label-tertiary); }
.dsh-harness-zcode-ui-search-fold { padding: 0 14px; }
.dsh-harness-zcode-ui-search-empty { padding: 12px 14px; font: var(--dsw-font-markdown-code-block); color: var(--dsw-alias-label-tertiary); }
@media (prefers-reduced-motion: reduce) {
  .dsh-harness-zcode-ui-switch-thumb, .dsh-harness-zcode-ui-seg-ind, .dsh-harness-zcode-ui-seg-tab, .dsh-harness-zcode-ui-disc-row, .dsh-harness-zcode-ui-disc-idle, .dsh-harness-zcode-ui-disc-chevron { transition: none; }
  .dsh-harness-zcode-ui-shimmer-decor { display: none; }
  .dsh-harness-zcode-ui-shimmer-sweep, .dsh-harness-zcode-ui-shimmer-hi, .dsh-harness-zcode-ui-dot[data-state='ongoing']::after { animation: none; }
}
`

function ensurePrimitivesStyle(): void {
  if (typeof document === 'undefined' || document.getElementById(STYLE_ELEMENT_ID) !== null) return
  const style = document.createElement('style')
  style.id = STYLE_ELEMENT_ID
  style.textContent = UI_PRIMITIVES_STYLE
  document.head.append(style)
}

function joinClasses(...parts: Array<string | undefined | false>): string {
  return parts.filter((part): part is string => typeof part === 'string' && part.length > 0).join(' ')
}

function readInputValue(event: { target: unknown }): string {
  return isRecord(event.target) && typeof event.target.value === 'string' ? event.target.value : ''
}

function useClipboard(payload: string): { copied: boolean; onCopy: () => void } {
  const [copied, setCopied] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => () => {
    if (timer.current !== undefined) clearTimeout(timer.current)
  }, [])
  const onCopy = useCallback(() => {
    if (copied || typeof navigator === 'undefined' || navigator.clipboard === undefined) return
    void navigator.clipboard.writeText(payload).then(() => {
      setCopied(true)
      if (timer.current !== undefined) clearTimeout(timer.current)
      timer.current = setTimeout(() => { setCopied(false) }, 1200)
    }).catch(() => {})
  }, [copied, payload])
  return { copied, onCopy }
}

/** Render the common settings shell, status messages, and save actions. */
export function SettingsForm(props: {
  labels: { unavailable: string; readOnly: string; saveFailed: string; save: string; saving: string }
  state: SettingsFormShell
  onSave: () => void
  onDiscard: () => void
  children?: ReactNode
}): ReactNode {
  ensurePrimitivesStyle()
  const { state, labels } = props
  const discard = useRef(props.onDiscard)
  discard.current = props.onDiscard
  useEffect(() => () => { discard.current() }, [])
  if (!state.available) {
    return h('p', { className: 'dsh-harness-zcode-ui-status', role: 'status' }, labels.unavailable)
  }
  const blocked = !state.writable || !state.dirty || state.invalid || state.saving
  return h('div', { className: 'dsh-harness-zcode-ui-form' }, [
    !state.writable ? h('p', { key: 'ro', className: 'dsh-harness-zcode-ui-status', role: 'status' }, labels.readOnly) : null,
    props.children ?? null,
    h('div', { key: 'footer', className: 'dsh-harness-zcode-ui-footer' }, [
      state.failed ? h('p', { key: 'failed', className: 'dsh-harness-zcode-ui-failed', role: 'status' }, labels.saveFailed) : null,
      h('button', {
        key: 'save',
        type: 'button',
        className: 'dsh-harness-zcode-ui-save',
        disabled: blocked,
        onClick: props.onSave,
      }, state.saving ? labels.saving : labels.save),
    ]),
  ])
}

/** Render a standard text or number field with override reset support. */
export function SettingsValueField(props: {
  id: string
  label: string
  hint?: string
  text: string
  overridden: boolean
  invalid: boolean
  overriddenLabel: string
  resetLabel: string
  invalidLabel: string
  disabled: boolean
  numeric?: boolean
  onEdit: (text: string) => void
  onReset: () => void
}): ReactNode {
  ensurePrimitivesStyle()
  const messageId = `${props.id}-message`
  const hasMessage = props.invalid || Boolean(props.hint)
  return h('div', { className: 'dsh-harness-zcode-ui-field' }, [
    h('div', { key: 'head', className: 'dsh-harness-zcode-ui-head' }, [
      h('div', { key: 'lg', className: 'dsh-harness-zcode-ui-label-group' }, [
        h('label', { key: 'label', className: 'dsh-harness-zcode-ui-label', htmlFor: props.id }, props.label),
      ]),
      props.overridden
        ? h('span', { key: 'badges', className: 'dsh-harness-zcode-ui-badges' }, [
          h('span', { key: 'tag', className: 'dsh-harness-zcode-ui-tag' }, props.overriddenLabel),
          h('button', {
            key: 'reset',
            type: 'button',
            className: 'dsh-harness-zcode-ui-reset',
            disabled: props.disabled,
            onClick: props.onReset,
          }, props.resetLabel),
        ])
        : null,
    ]),
    h('input', {
      key: 'input',
      id: props.id,
      type: 'text',
      ...(props.numeric ? { inputMode: 'decimal' as const } : {}),
      className: 'dsh-harness-zcode-ui-input',
      value: props.text,
      disabled: props.disabled,
      ...(props.invalid ? { 'aria-invalid': 'true' as const } : {}),
      ...(hasMessage ? { 'aria-describedby': messageId } : {}),
      onChange: (event) => { props.onEdit(readInputValue(event)) },
    }),
    props.invalid
      ? h('p', { key: 'msg', id: messageId, className: 'dsh-harness-zcode-ui-invalid', role: 'alert' }, props.invalidLabel)
      : props.hint
        ? h('p', { key: 'msg', id: messageId, className: 'dsh-harness-zcode-ui-hint' }, props.hint)
        : null,
  ])
}

/** Render the platform two-state switch with a required accessible label. */
export function Switch(props: {
  checked: boolean
  onChange: (next: boolean) => void
  label: string
  disabled?: boolean
  title?: string
  className?: string
}): ReactNode {
  ensurePrimitivesStyle()
  const { checked, onChange, label, disabled = false, title, className } = props
  return h('button', {
    type: 'button',
    role: 'switch',
    'aria-checked': checked,
    'aria-label': label,
    disabled,
    ...(title !== undefined ? { title } : {}),
    className: joinClasses('dsh-harness-zcode-ui-switch', className),
    onClick: () => { if (!disabled) onChange(!checked) },
  }, h('span', { className: 'dsh-harness-zcode-ui-switch-thumb', 'aria-hidden': true }))
}

/** Render a compact single-choice segmented control. */
export function SegmentedControl<Value extends string>(props: {
  id: string
  value: Value
  options: readonly { value: Value; label: string; disabled?: boolean; title?: string }[]
  onChange: (next: Value) => void
  label: string
  disabled?: boolean
}): ReactNode {
  ensurePrimitivesStyle()
  const { id, value, options, onChange, label, disabled = false } = props
  const tabRefs = useRef<Array<{ focus?: () => void } | null>>([])
  const selectedIndex = options.findIndex(option => option.value === value)
  const focusableIndex = selectedIndex >= 0 && !options[selectedIndex]?.disabled
    ? selectedIndex
    : options.findIndex(option => !option.disabled)
  const indicatorIndex = selectedIndex >= 0 ? selectedIndex : 0

  const selectByIndex = (index: number) => {
    const option = options[index]
    if (!option || disabled || option.disabled) return
    onChange(option.value)
    tabRefs.current[index]?.focus?.()
  }

  const move = (from: number, step: 1 | -1) => {
    const count = options.length
    if (count === 0) return
    for (let offset = 1; offset <= count; offset++) {
      const next = (from + step * offset + count) % count
      if (!options[next]?.disabled) {
        selectByIndex(next)
        return
      }
    }
  }

  const onKeyDown = (event: KeyboardEvent, index: number) => {
    if (disabled) return
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
      event.preventDefault()
      move(index, 1)
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
      event.preventDefault()
      move(index, -1)
    } else if (event.key === 'Home') {
      event.preventDefault()
      const first = options.findIndex(option => !option.disabled)
      if (first >= 0) selectByIndex(first)
    } else if (event.key === 'End') {
      event.preventDefault()
      for (let i = options.length - 1; i >= 0; i--) {
        if (!options[i]?.disabled) {
          selectByIndex(i)
          break
        }
      }
    }
  }

  const style = {
    '--dsh-segment-count': Math.max(options.length, 1),
    '--dsh-segment-index': indicatorIndex,
  } as CSSProperties

  return h('div', {
    id,
    role: 'tablist',
    'aria-label': label,
    className: 'dsh-harness-zcode-ui-seg',
    style,
  }, [
    selectedIndex >= 0 ? h('span', { key: 'ind', className: 'dsh-harness-zcode-ui-seg-ind', 'aria-hidden': true }) : null,
    ...options.map((option, index) => {
      const selected = option.value === value
      const tabDisabled = disabled || Boolean(option.disabled)
      return h('button', {
        key: option.value,
        ref: (el: { focus?: () => void } | null) => { tabRefs.current[index] = el },
        type: 'button',
        role: 'tab',
        'aria-selected': selected,
        tabIndex: !tabDisabled && index === focusableIndex ? 0 : -1,
        disabled: tabDisabled,
        ...(option.title !== undefined ? { title: option.title } : {}),
        className: 'dsh-harness-zcode-ui-seg-tab',
        onClick: () => { if (!tabDisabled && !selected) onChange(option.value) },
        onKeyDown: (event: KeyboardEvent) => onKeyDown(event, index),
      }, option.label)
    }),
  ])
}

function outlineIcon(size: number | undefined, className: string | undefined, paths: ReactNode[]): ReactNode {
  const px = size ?? 14
  return h('svg', {
    width: px,
    height: px,
    viewBox: '0 0 16 16',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.5,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    ...(className !== undefined ? { className } : {}),
    'aria-hidden': true,
  }, paths)
}

function ChevronDown(props: { className?: string }): ReactNode {
  return outlineIcon(14, props.className, [h('polyline', { key: 'p', points: '4 6 8 10 12 6' })])
}

function ChevronUp(props: { className?: string }): ReactNode {
  return outlineIcon(14, props.className, [h('polyline', { key: 'p', points: '4 10 8 6 12 10' })])
}

export function IconApiOutlineRegular(props: { size?: number }): ReactNode {
  return outlineIcon(props.size, undefined, [
    h('polyline', { key: 'l', points: '3 5 6.5 8 3 11' }),
    h('line', { key: 'u', x1: 8, y1: 11, x2: 13, y2: 11 }),
  ])
}

export function IconBrowseOutlineRegular(props: { size?: number }): ReactNode {
  return outlineIcon(props.size, undefined, [
    h('path', { key: 'doc', d: 'M4 2.5h5.5L12.5 5.5v8a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-10a1 1 0 0 1 1-1Z' }),
    h('polyline', { key: 'fold', points: '9.5 2.5 9.5 5.5 12.5 5.5' }),
  ])
}

export function IconEditOutlineRegular(props: { size?: number }): ReactNode {
  return outlineIcon(props.size, undefined, [
    h('path', { key: 'pen', d: 'M11.3 2.7a1.4 1.4 0 0 1 2 2L6 12l-3 .7.7-3 7.6-7Z' }),
  ])
}

export function IconInspectOutlineRegular(props: { size?: number }): ReactNode {
  return outlineIcon(props.size, undefined, [
    h('path', { key: 'eye', d: 'M1.8 8s2.4-4 6.2-4 6.2 4 6.2 4-2.4 4-6.2 4-6.2-4-6.2-4Z' }),
    h('circle', { key: 'iris', cx: 8, cy: 8, r: 1.8 }),
  ])
}

export function IconSearchOutlineRegular(props: { size?: number }): ReactNode {
  return outlineIcon(props.size, undefined, [
    h('circle', { key: 'ring', cx: 7, cy: 7, r: 4.2 }),
    h('line', { key: 'handle', x1: 10.2, y1: 10.2, x2: 13.5, y2: 13.5 }),
  ])
}

function TextShimmer(props: { children?: ReactNode; active?: boolean; className?: string }): ReactNode {
  const { children, active = false, className } = props
  if (!active) {
    return h('span', { className: joinClasses('dsh-harness-zcode-ui-shimmer', className) }, [
      h('span', { key: 'content', className: 'dsh-harness-zcode-ui-shimmer-content' }, children),
    ])
  }
  return h('span', { className: joinClasses('dsh-harness-zcode-ui-shimmer', className), 'data-shimmer-active': '' }, [
    h('span', { key: 'content', className: 'dsh-harness-zcode-ui-shimmer-content' }, children),
    h('span', { key: 'decor', className: 'dsh-harness-zcode-ui-shimmer-decor', 'aria-hidden': true }, [
      h('span', { key: 'sweep', className: 'dsh-harness-zcode-ui-shimmer-sweep' }, [
        h('span', { key: 'hi', className: 'dsh-harness-zcode-ui-shimmer-hi dsh-harness-zcode-ui-shimmer-content' }, children),
      ]),
    ]),
  ])
}

export function DisclosureRow(props: {
  rowClassName?: string
  leadingClassName?: string
  titleClassName?: string
  icon: ReactNode
  title: string
  running: boolean
  open: boolean
  expandable: boolean
  expandOnRowClick?: boolean
  keepContentWhenOpen?: boolean
  onToggle: () => void
  collapsedContent?: ReactNode
  children?: ReactNode
}): ReactNode {
  ensurePrimitivesStyle()
  const {
    rowClassName, leadingClassName, titleClassName,
    icon, title, running, open, expandable,
    expandOnRowClick = false, keepContentWhenOpen = false,
    onToggle, collapsedContent, children,
  } = props
  const rowExpands = expandable && expandOnRowClick
  const toggleFromLeading = (event: MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation()
    onToggle()
  }
  const toggleFromKeyboard = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!rowExpands || (event.key !== 'Enter' && event.key !== ' ')) return
    event.preventDefault()
    onToggle()
  }
  const collapsedLeading = expandable
    ? [
      h('span', { key: 'idle', className: 'dsh-harness-zcode-ui-disc-idle' }, icon),
      h(ChevronDown, { key: 'chev', className: 'dsh-harness-zcode-ui-disc-chevron' }),
    ]
    : icon
  const leading = open && expandable ? h(ChevronUp, {}) : collapsedLeading

  return h('div', {
    className: 'dsh-harness-zcode-ui-disc',
    ...(open ? { 'data-open': 'true' } : {}),
  }, [
    h('div', { key: 'header', className: 'dsh-harness-zcode-ui-disc-header', 'data-disclosure-header': '' }, [
      h('div', {
        key: 'row',
        className: joinClasses('dsh-harness-zcode-ui-disc-row', rowClassName),
        'data-disclosure-row': '',
        ...(rowExpands ? {
          'data-expandable': 'true',
          role: 'button',
          tabIndex: 0,
          'aria-expanded': open,
          onClick: onToggle,
          onKeyDown: toggleFromKeyboard,
        } : {}),
      }, [
        expandable && !rowExpands
          ? h('button', {
            key: 'leading',
            type: 'button',
            className: joinClasses('dsh-harness-zcode-ui-disc-leading', leadingClassName),
            'aria-label': title,
            'aria-expanded': open,
            onClick: toggleFromLeading,
          }, leading)
          : h('span', {
            key: 'leading',
            className: joinClasses('dsh-harness-zcode-ui-disc-leading', leadingClassName),
          }, leading),
        h(TextShimmer, { key: 'text', active: running }, [
          h('span', { key: 'title', className: joinClasses('dsh-harness-zcode-ui-disc-title', titleClassName) }, title),
          keepContentWhenOpen || !open ? collapsedContent : null,
        ]),
      ]),
    ]),
    open ? children : null,
  ])
}

export interface CodeToolbarLabels {
  codeLabel: string
  wrapLabel: string
  unwrapLabel: string
}

export interface DiffBlockLabels extends CodeToolbarLabels {
  copy: string
  copied: string
  collapseAria: string
  expandAria: (count: number) => string
  collapse: string
  expand: (count: number) => string
}

interface DiffHunk {
  path: string
  oldText: string | null
  newText: string
}

interface DiffRow {
  kind: 'path' | 'del' | 'add' | 'context' | 'gap'
  text: string
  filePath: string
}

const MAX_DIFF_EDIT_LENGTH = 256

function contentLines(text: string): string[] {
  if (text === '') return []
  const body = text.endsWith('\n') ? text.slice(0, -1) : text
  return body.split('\n')
}

function localHunks(diff: DiffHunk): Array<{ lines: string[] }> {
  const oldLines = contentLines(diff.oldText ?? '')
  const newLines = contentLines(diff.newText)
  const normalize = (lines: string[]): string => lines.map(line => `${line}\n`).join('')
  return structuredPatch('', '', normalize(oldLines), normalize(newLines),
    undefined, undefined, { context: 3, maxEditLength: MAX_DIFF_EDIT_LENGTH })?.hunks
    ?? [{ lines: [...oldLines.map(line => `-${line}`), ...newLines.map(line => `+${line}`)] }]
}

export function diffTotals(diffs: readonly DiffHunk[]): { added: number; removed: number } {
  let added = 0
  let removed = 0
  for (const diff of diffs) {
    for (const hunk of localHunks(diff)) {
      for (const line of hunk.lines) {
        if (line.startsWith('+')) added++
        if (line.startsWith('-')) removed++
      }
    }
  }
  return { added, removed }
}

function buildDiffRows(diffs: readonly DiffHunk[]): DiffRow[] {
  const rows: DiffRow[] = []
  let prevPath: string | undefined
  for (const diff of diffs) {
    if (diff.path !== prevPath) rows.push({ kind: 'path', text: diff.path, filePath: diff.path })
    else rows.push({ kind: 'gap', text: '⋯', filePath: diff.path })
    prevPath = diff.path
    for (const [index, hunk] of localHunks(diff).entries()) {
      if (index > 0) rows.push({ kind: 'gap', text: '⋯', filePath: diff.path })
      for (const line of hunk.lines) {
        const kind = line.startsWith('-') ? 'del' : line.startsWith('+') ? 'add' : 'context'
        rows.push({ kind, text: line.slice(1), filePath: diff.path })
      }
    }
  }
  return rows
}

function diffCopyText(rows: DiffRow[]): string {
  return rows.map((row) => {
    if (row.kind === 'del') return `- ${row.text}`
    if (row.kind === 'add') return `+ ${row.text}`
    if (row.kind === 'context') return `  ${row.text}`
    return row.text
  }).join('\n')
}

const DIFF_ROW_CLASS: Record<DiffRow['kind'], string> = {
  path: 'dsh-harness-zcode-ui-diff-path',
  del: 'dsh-harness-zcode-ui-diff-del',
  add: 'dsh-harness-zcode-ui-diff-add',
  context: 'dsh-harness-zcode-ui-diff-ctx',
  gap: 'dsh-harness-zcode-ui-diff-gap',
}

export function DiffBlock(props: {
  diffs: readonly DiffHunk[]
  labels: DiffBlockLabels
  maxLines?: number
  className?: string
}): ReactNode {
  ensurePrimitivesStyle()
  const { diffs, labels, maxLines = 16, className } = props
  const rows = useMemo(() => buildDiffRows(diffs), [diffs])
  const [expanded, setExpanded] = useState(false)
  const [wrapped, setWrapped] = useState(false)
  const payload = useMemo(() => diffCopyText(rows), [rows])
  const { copied, onCopy } = useClipboard(payload)
  if (rows.length === 0) return null

  const hidden = rows.length - maxLines
  const capped = hidden > 0 && !expanded
  const headLines = Math.ceil(maxLines / 2)
  const tailLines = maxLines - headLines
  const head = capped ? rows.slice(0, headLines) : rows
  const naturalTail = capped ? rows.slice(rows.length - tailLines) : []
  const lastHeadPath = [...head].reverse().find(row => row.kind === 'path')?.filePath
  const tailLead = naturalTail[0]
  const tailHeader: DiffRow | undefined = tailLead !== undefined && tailLead.kind !== 'path' && tailLead.filePath !== lastHeadPath
    ? { kind: 'path', text: tailLead.filePath, filePath: tailLead.filePath }
    : undefined
  const tail = tailHeader === undefined ? naturalTail : [tailHeader, ...naturalTail.slice(1)]

  return h('div', {
    className: joinClasses('dsh-harness-zcode-ui-card', className),
    'data-diff': '',
    'data-code-wrap': wrapped ? 'true' : 'false',
  }, [
    h('div', { key: 'head', className: 'dsh-harness-zcode-ui-card-head' }, [
      h('div', { key: 'actions', className: 'dsh-harness-zcode-ui-card-actions' }, [
        h('button', {
          key: 'wrap',
          type: 'button',
          className: 'dsh-harness-zcode-ui-card-btn',
          'aria-pressed': wrapped,
          onClick: () => setWrapped(value => !value),
        }, wrapped ? labels.unwrapLabel : labels.wrapLabel),
        h('button', {
          key: 'copy',
          type: 'button',
          className: 'dsh-harness-zcode-ui-card-btn',
          onClick: onCopy,
        }, copied ? labels.copied : labels.copy),
      ]),
    ]),
    h('div', { key: 'body', className: 'dsh-harness-zcode-ui-diff-body' }, [
      ...head.map((row, index) => h('div', { key: `h-${index}`, className: joinClasses('dsh-harness-zcode-ui-diff-line', DIFF_ROW_CLASS[row.kind]) }, row.text)),
      hidden > 0
        ? h('button', {
          key: 'fold',
          type: 'button',
          className: 'dsh-harness-zcode-ui-fold dsh-harness-zcode-ui-diff-fold',
          'aria-expanded': expanded,
          'aria-label': expanded ? labels.collapseAria : labels.expandAria(hidden),
          onClick: () => setExpanded(value => !value),
        }, expanded ? labels.collapse : labels.expand(hidden))
        : null,
      ...tail.map((row, index) => h('div', { key: `t-${index}`, className: joinClasses('dsh-harness-zcode-ui-diff-line', DIFF_ROW_CLASS[row.kind]) }, row.text)),
    ]),
  ])
}

export interface ReadBlockLabels extends CodeToolbarLabels {
  window: (shown: number, total: number) => string
  copy: string
  copied: string
  collapseAria: string
  expandAria: (count: number) => string
  collapse: string
  expand: (count: number) => string
}

export function ReadBlock(props: {
  label: string
  lines: readonly { number: number; text: string }[]
  totalLines: number
  lang?: string
  labels: ReadBlockLabels
  maxLines?: number
  className?: string
}): ReactNode {
  ensurePrimitivesStyle()
  const { label, lines, totalLines, lang, labels, maxLines = 16, className } = props
  const raw = useMemo(() => lines.map(line => line.text).join('\n'), [lines])
  const [expanded, setExpanded] = useState(false)
  const [wrapped, setWrapped] = useState(false)
  const { copied, onCopy } = useClipboard(raw)

  const hidden = lines.length - maxLines
  const capped = hidden > 0 && !expanded
  const headLines = Math.ceil(maxLines / 2)
  const tailLines = maxLines - headLines
  const windowed = lines.length < totalLines
  const gutterDigits = lines.reduce((digits, line) => Math.max(digits, String(line.number).length), 3)
  const gutterStyle = { '--dsl-read-gutter': `${gutterDigits}ch` } as CSSProperties

  const renderLines = (slice: readonly { number: number; text: string }[]) =>
    slice.map(line => h('div', { key: line.number, className: 'dsh-harness-zcode-ui-read-line' }, [
      h('span', { key: 'g', className: 'dsh-harness-zcode-ui-read-gutter', 'aria-hidden': true }, String(line.number)),
      h('span', { key: 'c', className: 'dsh-harness-zcode-ui-read-content' }, line.text),
    ]))

  return h('div', {
    className: joinClasses('dsh-harness-zcode-ui-card', className),
    'data-read': '',
    'data-code-wrap': wrapped ? 'true' : 'false',
    style: gutterStyle,
  }, [
    h('div', { key: 'head', className: 'dsh-harness-zcode-ui-card-head' }, [
      h('div', { key: 'heading', className: 'dsh-harness-zcode-ui-card-heading' }, [
        lang !== undefined ? h('span', { key: 'lang', className: 'dsh-harness-zcode-ui-card-lang' }, lang) : null,
        h('span', { key: 'title', className: 'dsh-harness-zcode-ui-card-title' }, label),
      ]),
      h('div', { key: 'actions', className: 'dsh-harness-zcode-ui-card-actions' }, [
        windowed ? h('span', { key: 'status', className: 'dsh-harness-zcode-ui-card-status' }, labels.window(lines.length, totalLines)) : null,
        h('button', {
          key: 'wrap',
          type: 'button',
          className: 'dsh-harness-zcode-ui-card-btn',
          'aria-pressed': wrapped,
          onClick: () => setWrapped(value => !value),
        }, wrapped ? labels.unwrapLabel : labels.wrapLabel),
        lines.length > 0
          ? h('button', {
            key: 'copy',
            type: 'button',
            className: 'dsh-harness-zcode-ui-card-btn',
            onClick: onCopy,
          }, copied ? labels.copied : labels.copy)
          : null,
      ]),
    ]),
    h('div', { key: 'body', className: 'dsh-harness-zcode-ui-read-body' }, [
      ...renderLines(capped ? lines.slice(0, headLines) : lines),
      hidden > 0
        ? h('button', {
          key: 'fold',
          type: 'button',
          className: 'dsh-harness-zcode-ui-fold dsh-harness-zcode-ui-read-fold',
          'aria-expanded': expanded,
          'aria-label': expanded ? labels.collapseAria : labels.expandAria(hidden),
          onClick: () => setExpanded(value => !value),
        }, expanded ? labels.collapse : labels.expand(hidden))
        : null,
      ...(capped ? renderLines(lines.slice(lines.length - tailLines)) : []),
    ]),
  ])
}

export interface SearchBlockLabels {
  pathsSummary: (shown: number, total: number, truncated: boolean) => string
  matchesSummary: (shown: number, total: number, files: number, truncated: boolean) => string
  copy: string
  copied: string
  noResults: string
  collapseAria: string
  expandAria: (count: number) => string
  collapse: string
  expand: (count: number) => string
}

export type SearchBlockProps = ({
  kind: 'paths'
  paths: readonly string[]
  truncated: boolean
  total: number
} | {
  kind: 'matches'
  files: readonly {
    path: string
    matches: readonly { lineNumber: number; line: string }[]
  }[]
  truncated: boolean
  total: number
}) & {
  labels: SearchBlockLabels
  maxLines?: number
  className?: string
}

type SearchRow =
  | { type: 'file'; path: string; count: number; index: number; collapsed: boolean }
  | { type: 'match'; lineNumber: number; line: string; key: string; fileIndex: number }
  | { type: 'path'; path: string }

function searchCopyText(props: SearchBlockProps): string {
  if (props.kind === 'paths') return props.paths.join('\n')
  return props.files
    .map(file => [file.path, ...file.matches.map(m => `${m.lineNumber}: ${m.line}`)].join('\n'))
    .join('\n\n')
}

function searchRowKey(row: SearchRow): string {
  if (row.type === 'match') return `match:${row.key}`
  if (row.type === 'file') return `file:${row.index}`
  return `path:${row.path}`
}

export function SearchBlock(props: SearchBlockProps): ReactNode {
  ensurePrimitivesStyle()
  const { truncated, total, maxLines = 16, className } = props
  const [expanded, setExpanded] = useState(false)
  const [collapsed, setCollapsed] = useState<ReadonlySet<number>>(() => new Set())
  const { copied, onCopy } = useClipboard(searchCopyText(props))

  const rows: SearchRow[] = []
  if (props.kind === 'paths') {
    for (const path of props.paths) rows.push({ type: 'path', path })
  } else {
    props.files.forEach((file, index) => {
      const isCollapsed = collapsed.has(index)
      rows.push({ type: 'file', path: file.path, count: file.matches.length, index, collapsed: isCollapsed })
      if (isCollapsed) return
      for (const match of file.matches) {
        rows.push({ type: 'match', lineNumber: match.lineNumber, line: match.line, key: `${index}:${match.lineNumber}`, fileIndex: index })
      }
    })
  }

  const shown = props.kind === 'paths'
    ? props.paths.length
    : props.files.reduce((sum, file) => sum + file.matches.length, 0)
  const empty = rows.length === 0
  const summary = props.kind === 'paths'
    ? props.labels.pathsSummary(shown, total, truncated)
    : props.labels.matchesSummary(shown, total, props.files.length, truncated)

  const toggleFile = (index: number) => {
    setCollapsed((prev) => {
      const next = new Set(prev)
      if (next.has(index)) next.delete(index)
      else next.add(index)
      return next
    })
  }

  const hidden = rows.length - maxLines
  const capped = hidden > 0 && !expanded
  const headLines = Math.ceil(maxLines / 2)
  const tailLines = maxLines - headLines
  const head = capped ? rows.slice(0, headLines) : rows
  const naturalTail = capped ? rows.slice(rows.length - tailLines) : []
  const tailLead = naturalTail[0]
  const tailHeader = tailLead?.type === 'match'
    && !head.some(row => row.type === 'file' && row.index === tailLead.fileIndex)
    ? rows.find((row): row is Extract<SearchRow, { type: 'file' }> =>
      row.type === 'file' && row.index === tailLead.fileIndex)
    : undefined
  const tail = tailHeader === undefined ? naturalTail : naturalTail.slice(1)

  const renderRow = (row: SearchRow): ReactNode => {
    if (row.type === 'path') return h('div', { className: 'dsh-harness-zcode-ui-search-line' }, row.path)
    if (row.type === 'match') {
      return h('div', { className: 'dsh-harness-zcode-ui-search-line' }, [
        h('span', { key: 'ln', className: 'dsh-harness-zcode-ui-search-ln' }, `${row.lineNumber}: `),
        row.line,
      ])
    }
    return h('button', {
      type: 'button',
      className: 'dsh-harness-zcode-ui-search-file',
      'aria-expanded': !row.collapsed,
      onClick: () => { toggleFile(row.index) },
    }, [
      h('span', { key: 'path', className: 'dsh-harness-zcode-ui-search-path' }, row.path),
      h('span', { key: 'count', className: 'dsh-harness-zcode-ui-search-count' }, String(row.count)),
    ])
  }

  return h('div', {
    className: joinClasses('dsh-harness-zcode-ui-search', className),
    'data-search': props.kind,
  }, [
    h('div', { key: 'head', className: 'dsh-harness-zcode-ui-search-head' }, [
      h('span', { key: 'summary', className: 'dsh-harness-zcode-ui-search-summary' }, summary),
      !empty
        ? h('button', { key: 'copy', type: 'button', className: 'dsh-harness-zcode-ui-search-copy', onClick: onCopy }, copied ? props.labels.copied : props.labels.copy)
        : null,
    ]),
    empty
      ? h('div', { key: 'empty', className: 'dsh-harness-zcode-ui-search-empty' }, props.labels.noResults)
      : h('div', { key: 'body', className: 'dsh-harness-zcode-ui-search-body' }, [
        ...head.map(row => h('div', { key: searchRowKey(row) }, renderRow(row))),
        hidden > 0
          ? h('button', {
            key: 'fold',
            type: 'button',
            className: 'dsh-harness-zcode-ui-fold dsh-harness-zcode-ui-search-fold',
            'aria-expanded': expanded,
            'aria-label': expanded ? props.labels.collapseAria : props.labels.expandAria(hidden),
            onClick: () => setExpanded(value => !value),
          }, expanded ? props.labels.collapse : props.labels.expand(hidden))
          : null,
        tailHeader !== undefined ? h('div', { key: `tailHeader:${searchRowKey(tailHeader)}` }, renderRow(tailHeader)) : null,
        ...tail.map(row => h('div', { key: searchRowKey(row) }, renderRow(row))),
      ]),
  ])
}

export interface TerminalBlockLabels {
  commandLine: (line: number) => string
  signal: (signal: string) => string
  exitCode: (code: number) => string
  noExitCode: string
  running: string
  failed: string
  done: string
  copy: string
  copied: string
  noOutput: string
  collapseAria: string
  collapse: string
  expandAria: (count: number) => string
  expand: (count: number) => string
}

const ANSI_FG: Record<number, string> = {
  30: 'var(--dsw-alias-label-primary)',
  31: 'var(--dsw-alias-state-error-primary)',
  32: 'var(--dsw-alias-state-success-primary)',
  33: 'var(--dsw-alias-state-warn-primary)',
  34: 'var(--dsw-alias-state-business-primary)',
  35: '#b44ec9',
  36: 'var(--dsw-static-blue-600, #0d9488)',
  37: 'var(--dsw-alias-label-primary)',
  90: 'var(--dsw-alias-label-tertiary)',
  91: 'var(--dsw-alias-state-error-secondary, var(--dsw-alias-state-error-primary))',
  92: 'var(--dsw-alias-state-success-secondary, var(--dsw-alias-state-success-primary))',
  93: 'var(--dsw-alias-state-warn-secondary, var(--dsw-alias-state-warn-primary))',
  94: 'var(--dsw-static-blue-400, var(--dsw-alias-state-business-primary))',
  95: '#d17ae3',
  96: 'var(--dsw-static-blue-500, #14b8a6)',
  97: 'var(--dsw-alias-label-primary)',
}

interface AnsiSpan {
  text: string
  style?: CSSProperties
}

const OSC_RE = /\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?/g
const NON_SGR_CSI_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g
const SGR_TOKEN_RE = /\u001b\[([0-9;]*)m/g
const NON_CSI_ESC_RE = /\u001b(?!\[)[ -/]*[0-~]?/g
const CTRL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001a\u001c-\u001f\u007f]/g

function stripNonSgr(input: string): string {
  return input
    .replace(OSC_RE, '')
    .replace(NON_SGR_CSI_RE, match => match.endsWith('m') ? match : '')
    .replace(NON_CSI_ESC_RE, '')
    .replace(CTRL_RE, '')
}

function parseAnsiLines(raw: string): AnsiSpan[][] {
  const cleaned = stripNonSgr(raw).replace(/\r\n/g, '\n')
  const rawLines = cleaned.split('\n')
  const state: { color?: string; bold?: boolean; dim?: boolean; italic?: boolean; underline?: boolean } = {}
  const lines: AnsiSpan[][] = []

  const currentStyle = (): CSSProperties | undefined => {
    const out: CSSProperties = {}
    if (state.color !== undefined) out.color = state.color
    if (state.bold) out.fontWeight = 700
    if (state.dim) out.opacity = 0.7
    if (state.italic) out.fontStyle = 'italic'
    if (state.underline) out.textDecoration = 'underline'
    return Object.keys(out).length === 0 ? undefined : out
  }

  for (const rawLine of rawLines) {
    const segments = rawLine.split('\r')
    let spans: AnsiSpan[] = []
    for (const segment of segments) {
      const segSpans: AnsiSpan[] = []
      let cursor = 0
      SGR_TOKEN_RE.lastIndex = 0
      let match: RegExpExecArray | null
      while ((match = SGR_TOKEN_RE.exec(segment)) !== null) {
        if (match.index > cursor) {
          const style = currentStyle()
          segSpans.push(style ? { text: segment.slice(cursor, match.index), style } : { text: segment.slice(cursor, match.index) })
        }
        const params = (match[1] ?? '').split(';').map(part => part === '' ? 0 : Number(part))
        for (let i = 0; i < params.length; i++) {
          const code = params[i] ?? 0
          if (code === 38 || code === 48) {
            const mode = params[i + 1]
            if (mode === 5) {
              i += 2
            } else if (mode === 2) {
              const r = params[i + 2]
              const g = params[i + 3]
              const b = params[i + 4]
              if (code === 38 && r !== undefined && g !== undefined && b !== undefined
                && r >= 0 && r <= 255 && g >= 0 && g <= 255 && b >= 0 && b <= 255) {
                state.color = `rgb(${r}, ${g}, ${b})`
              }
              i += 4
            }
            continue
          }
          if (code === 0) {
            delete state.color
            delete state.bold
            delete state.dim
            delete state.italic
            delete state.underline
          } else if (code === 1) state.bold = true
          else if (code === 2) state.dim = true
          else if (code === 3) state.italic = true
          else if (code === 4) state.underline = true
          else if (code === 22) { delete state.bold; delete state.dim }
          else if (code === 23) delete state.italic
          else if (code === 24) delete state.underline
          else if (code === 39) delete state.color
          else if (ANSI_FG[code] !== undefined) state.color = ANSI_FG[code]
        }
        cursor = SGR_TOKEN_RE.lastIndex
      }
      if (cursor < segment.length) {
        const style = currentStyle()
        segSpans.push(style ? { text: segment.slice(cursor), style } : { text: segment.slice(cursor) })
      }
      if (segSpans.some(span => span.text.length > 0)) {
        spans = segSpans
      }
    }
    lines.push(spans)
  }

  const last = lines[lines.length - 1]
  if (lines.length > 1 && last !== undefined && last.every(span => span.text === '')) {
    lines.pop()
  }
  return lines
}

function promptLabel(cwd: string): string {
  const trimmed = cwd.replace(/[/\\]+$/, '')
  const segment = trimmed.split(/[/\\]/).pop()
  return segment === undefined || segment === '' ? cwd : segment
}

function terminalStatusText(
  exitCode: number | null | undefined,
  signal: string | undefined,
  labels: TerminalBlockLabels,
): string | undefined {
  if (signal !== undefined) return labels.signal(signal)
  if (exitCode === null) return labels.noExitCode
  if (exitCode !== undefined && exitCode !== 0) return labels.exitCode(exitCode)
  return undefined
}

export function TerminalBlock(props: {
  command: string
  cwd?: string
  output?: string
  exitCode?: number | null
  signal?: string
  running: boolean
  background?: boolean
  labels: TerminalBlockLabels
  maxLines?: number
  className?: string
}): ReactNode {
  ensurePrimitivesStyle()
  const {
    command, cwd, output, exitCode, signal,
    running, background = false, labels, maxLines = 16, className,
  } = props
  const text = output ?? ''
  const lines = useMemo(() => parseAnsiLines(text), [text])
  const [expanded, setExpanded] = useState(false)
  const { copied, onCopy } = useClipboard(text)
  const commandLines = useMemo(() => {
    const body = command.endsWith('\n') ? command.slice(0, -1) : command
    return body.split('\n')
  }, [command])

  const status = background ? undefined : terminalStatusText(exitCode, signal, labels)
  const dotState = running ? 'ongoing' : status !== undefined ? 'error' : 'done'
  const dotLabel = running ? labels.running : status !== undefined ? labels.failed : labels.done
  const showState = !background || running
  const empty = lines.every(line => line.every(span => span.text.trim() === ''))
  const hidden = lines.length - maxLines
  const capped = hidden > 0 && !expanded
  const headLines = Math.ceil(maxLines / 2)
  const tailLines = maxLines - headLines
  const hasBody = !background && (!running || !empty)

  const renderLine = (line: AnsiSpan[]): ReactNode[] =>
    line.map((span, index) => span.style === undefined ? span.text : h('span', { key: index, style: span.style }, span.text))

  return h('div', {
    className: joinClasses('dsh-harness-zcode-ui-term', className),
    'data-terminal': '',
    ...(running ? { 'data-running': '' } : {}),
    ...(hasBody ? { 'data-body': '' } : {}),
  }, [
    h('div', { key: 'head', className: 'dsh-harness-zcode-ui-term-head', 'data-terminal-banner': '' }, [
      h('div', { key: 'prompt', className: 'dsh-harness-zcode-ui-term-prompt' }, [
        showState ? h('span', { key: 'state-label', className: 'dsh-harness-zcode-ui-sr', 'data-terminal-state-label': '' }, dotLabel) : null,
        ...commandLines.map((line, index) => h('div', { key: `cmd-${index}`, className: 'dsh-harness-zcode-ui-term-prow' }, [
          index === 0 && showState
            ? h('span', { key: 'dot', className: 'dsh-harness-zcode-ui-dot dsh-harness-zcode-ui-term-dot', 'data-state': dotState, 'aria-hidden': true })
            : null,
          h('span', { key: 'cwd', className: 'dsh-harness-zcode-ui-term-cwd', 'data-terminal-prompt': '' },
            index > 0 || cwd === undefined ? '$' : promptLabel(cwd)),
          h('span', { key: 'cmd', className: 'dsh-harness-zcode-ui-term-cmd', 'aria-label': labels.commandLine(index + 1) }, line),
        ])),
      ]),
      status !== undefined ? h('span', { key: 'status', className: 'dsh-harness-zcode-ui-term-status' }, status) : null,
      !background && !running && !empty
        ? h('button', { key: 'copy', type: 'button', className: 'dsh-harness-zcode-ui-term-copy', onClick: onCopy }, copied ? labels.copied : labels.copy)
        : null,
    ]),
    hasBody
      ? empty
        ? h('div', { key: 'empty', className: 'dsh-harness-zcode-ui-term-empty' }, labels.noOutput)
        : h('div', { key: 'out', className: 'dsh-harness-zcode-ui-term-out', 'data-terminal-output': '' }, [
          ...(capped ? lines.slice(0, headLines) : lines).map((line, index) =>
            h('div', { key: `h-${index}`, className: 'dsh-harness-zcode-ui-term-line' }, renderLine(line))),
          hidden > 0
            ? h('button', {
              key: 'fold',
              type: 'button',
              className: 'dsh-harness-zcode-ui-fold',
              'aria-expanded': expanded,
              'aria-label': expanded ? labels.collapseAria : labels.expandAria(hidden),
              onClick: () => setExpanded(value => !value),
            }, expanded ? labels.collapse : labels.expand(hidden))
            : null,
          ...(capped ? lines.slice(lines.length - tailLines) : []).map((line, index) =>
            h('div', { key: `t-${index}`, className: 'dsh-harness-zcode-ui-term-line' }, renderLine(line))),
        ])
      : null,
  ])
}
